# Proposal: Single-walk bundling in `Automerge::bundle_fragments`

**Status:** Single-walk refactor landed in `automerge` core
(`Bundle::from_many_meta`); the predicted ~100× JS-side speedup did
NOT materialize. The Rust core path is already cheap (~12 ms for 15 k
changes); the per-fragment `iter_ctr_range` cost is not the JS
bottleneck. See "Measured impact" below for what we actually got and
where the real cost lives.
**Owner:** _(unassigned)_
**Date:** 2026-05-22
**Related:** `proposals/variable-k-fanout.md` (this proposal makes
deeper levels affordable, which is what variable-K fanout wants);
`packages/automerge-repo/src/subduction/source.ts` Fix A
(a JS-side workaround that ships today and motivates this).

## Problem

`Automerge.getFragments(doc)` and `Automerge.getCommits(doc)` —
introduced for the Subduction integration — are O(N × F) where
`N` = total ops in the document and `F` = number of fragments
(or loose commits). Concretely on a 12 k-change linear-counter doc:

| API call                                    | wall time |
| ------------------------------------------- | --------: |
| `Automerge.save(doc)`                       |   289 ms  |
| `Automerge.getFragmentMetadata(doc, …)`     |   ~7 ms   |
| `Automerge.bundleFragmentMetadata(doc, [1 frag])`|   ~3 ms   |
| `Automerge.bundleFragmentMetadata(doc, [all 36 frags])` | **31 539 ms** |
| `Automerge.getFragments(doc)`               | **31 190 ms** |
| `Automerge.getCommits(doc)`                 | **825 ms**    |

So `getFragments` is **~100× slower than `save()`** on the same
document, and `bundleFragmentMetadata` on the same 36 fragments
costs ~108× more than 36 × the per-fragment cost. (Singleton
bundling at the same N gives equivalent total wall time as the
bulk call, i.e. ~17 s for 42 frags @ 10 k changes — the per-call
cost is dominated by op-set scan, not by call overhead.)

At ≥ 12 k changes the cumulative allocations inside the
`automerge_wasm` linear-memory heap also overflow internal
`try_reserve` / `RawVec::grow` budgets, surfacing as a panic in
`rust/hexane/src/slab/writer.rs:365` (`capacity overflow`) or
`rust/automerge/src/op_set2/change/collector.rs:642`
(`OutOfMemory` in `from_build_meta`).

## Root cause

In `rust/automerge/src/automerge.rs::bundle_fragments`:

```rust
pub fn bundle_fragments<I>(&self, fragments: I) -> Vec<Vec<u8>>
where I: IntoIterator<Item = Fragment>,
{
    fragments
        .into_iter()
        .filter_map(|f| {
            if f.head.fragment_level() == 0 && f.members.len() == 1 {
                Some(self.get_change_by_hash(&f.head)?.bytes().to_vec())
            } else {
                Some(self.bundle(f.members).ok()?.bytes().to_vec())
            }
        })
        .collect()
}
```

Each level-≥ 1 fragment dispatches to `self.bundle(f.members)`,
which calls `Bundle::for_hashes` → `Bundle::from_meta`, which runs:

```rust
for op in op_set.iter_ctr_range(min..max) {
    let op_id = op.id;
    let op_succ = op.succ();
    collector.process_op(op);
    for id in op_succ {
        collector.process_succ(op_id, id);
    }
}
```

`OpSet::iter_ctr_range` (in `op_set2/op_set.rs`) wraps `self.iter()`
with a `SkipIter`, but the `SkipIter` is driven by a `CtrWalker`
over the `id_ctr` column; the inner iterator is the full op-set
iterator and walks every op, the skip indicator merely fast-
forwards past out-of-range ones. Crucially, **the per-fragment
cost is dominated by traversal, not by encoding**, so the cost is
~Θ(N) per fragment regardless of how many ops fall in
`min..max`. Across F fragments the sum is Θ(N × F).

A second symptom: as F grows beyond ~50 on a multi-thousand-change
doc, repeated invocation of the encoder over the same op-set hits
internal `try_reserve` budgets and the WASM module panics rather
than just running slowly.

The level-0 fast path (single-change get-by-hash) is fine; only
level ≥ 1 (true bundles) is affected. And `Automerge::save` is
unaffected — `Document::new` runs a single op-set walk and
produces one column block.

## Proposal

Rewrite `bundle_fragments` so it produces all F bundle outputs from
**one** op-set traversal.

Sketch:

```rust
pub fn bundle_fragments<I>(&self, fragments: I) -> Vec<Vec<u8>>
where I: IntoIterator<Item = Fragment>,
{
    // 1. Partition into the cheap level-0 hot path and the
    //    bundling path.
    let mut output: Vec<Option<Vec<u8>>> = Vec::with_capacity(/* … */);
    let mut bundles: Vec<(usize /* output slot */, BundleBuilder)> = Vec::new();
    let mut min_ctr = usize::MAX;
    let mut max_ctr = 0usize;

    for (slot, f) in fragments.into_iter().enumerate() {
        output.push(None);
        if f.head.fragment_level() == 0 && f.members.len() == 1 {
            let bytes = self
                .get_change_by_hash(&f.head)
                .map(|c| c.bytes().to_vec());
            output[slot] = bytes;
            continue;
        }
        let metas = self.change_graph
            .get_bundle_metadata(f.members.clone())
            .collect::<Result<Vec<_>, _>>()
            .expect("members come from this doc");
        min_ctr = min_ctr.min(metas.iter().map(|m| m.start_op as usize).min().unwrap_or(usize::MAX));
        max_ctr = max_ctr.max(metas.iter().map(|m| m.max_op  as usize).max().unwrap_or(0));
        bundles.push((slot, BundleBuilder::from_meta(metas, ActorMapper::new(&self.ops.actors))));
    }

    if bundles.is_empty() {
        return output.into_iter().map(|b| b.unwrap_or_default()).collect();
    }

    // 2. ONE op-set traversal across the union of all bundles' ctr
    //    ranges. Each op is dispatched to every bundle whose
    //    `members` contains the op's change index. (Each bundle
    //    keeps a small bitset / hashset over `BuildChangeMetadata`
    //    indices; per-op work stays O(F) in the worst case but is
    //    typically O(1) because bundles cover disjoint counter
    //    ranges.)
    for op in self.ops.iter_ctr_range(min_ctr..max_ctr + 1) {
        let op_id = op.id;
        let op_succ = op.succ();
        for (_, b) in bundles.iter_mut() {
            if b.contains_op(&op) {
                b.process_op(op.clone());
                for id in op_succ.iter() {
                    b.process_succ(op_id, *id);
                }
            }
        }
    }

    // 3. Finish each bundle, fill `output`, return.
    for (slot, b) in bundles {
        output[slot] = Some(b.finish().bytes().to_vec());
    }
    output.into_iter().map(|b| b.unwrap_or_default()).collect()
}
```

The implementation cost is moderate:

1. Extend `BundleBuilder` with a `contains_op(&Op) -> bool` predicate
   keyed off the bundle's `members` set (or a precomputed
   counter-range mask per bundle).
2. Allow `BundleBuilder` instances to coexist — currently
   `Bundle::from_meta` builds one then drops it; we want F of them
   alive simultaneously, dispatching from a single iterator.
3. Use disjoint actor mappers if `ActorMapper::new(&actors)` is
   stateful (it currently is `&[ActorId]`-backed, so cheap to
   construct per bundle).

Worst-case complexity drops from **O(N × F)** to **O(N + Σ ops in bundles)**
= **O(N)**.

## Bonus: optional bytes cache on `Fragment`

Even with the single-walk fix, callers like `SubductionSource`
repeatedly ask for the bundles of the same fragments
(`Fix A` mitigates by filtering against `knownHashes`; the user’s
mental model is that fragments are immutable, so re-deriving bytes
should be free). Once `bundle_fragments` is cheap enough, the
extra optimisation is:

- Add an LRU keyed by `(fragment.head, fragment.members)` →
  bundle bytes, sized for ~1 MiB worth of entries. Insert on
  emit, hit on subsequent `bundle_fragments` calls. This makes
  the *repeated* `getFragments` call (the SubductionSource live
  path before Fix A) trivially cheap.

Cache invalidation is straightforward: `Fragment` is content-
addressed by `head`, and `members` is fully determined by `head`,
so cache entries are never wrong, only sometimes stale (evicted).

This is **optional**; the single-walk fix alone is enough to
unblock high-N writers.

## Expected impact (anchored on `save()` — see "Measured impact" for what we got)

On the linear-counter doc from the table above:

| N      | F   | Current `getFragments` | After single-walk (est.) |
| -----: | --: | ---------------------: | -----------------------: |
|  2 000 |   7 |    723 ms              |                ~ 50 ms   |
|  6 000 |  18 |  11 338 ms             |                ~150 ms   |
| 12 000 |  49 |  31 539 ms             |                ~400 ms   |
| 15 000 |  57 |  ~52 000 ms (or panic) |                ~600 ms   |

Estimates are anchored on `save()` cost at the same N (a similar
single op-set traversal), with a small constant-factor allowance
for the multi-bundle dispatch.

The WASM-heap panic at ≥ 12 k changes also goes away: total
allocation is bounded by `Σ output_bundle_bytes`, which is the
same order as `save(doc)`.

## Measured impact (after landing)

The single-walk implementation (`Bundle::from_many_meta` in
`rust/automerge/src/storage/bundle.rs`) is byte-identical to the old
per-fragment path (see `bundle_fragments_matches_per_fragment_bundle_bytes`
in `change_graph.rs`). At the **Rust** core, both paths are already
fast and roughly equivalent:

```
── bundle_fragments timing (release, linear counter doc) ──
    N | frags | save() ms | single-walk ms | per-frag ms | speedup
  2000 |     7 |       0.1 |            1.3 |         1.3 |   0.97×
  6000 |    26 |       0.2 |            4.3 |         4.1 |   0.96×
 12000 |    52 |       0.4 |            9.3 |         9.0 |   0.96×
 15000 |    68 |       0.6 |           12.0 |        12.4 |   1.04×

── bundle_fragments timing (release, text doc) ──
  2000 |    12 |       0.1 |            1.0 |         0.9 |   0.99×
  6000 |    30 |       0.1 |            3.4 |         3.4 |   0.98×
 12000 |    54 |       0.2 |            7.2 |         6.6 |   0.92×
```

At the **JS surface** (via `bundleFragmentMetadata` in the WASM
build) the cost is ~2 000-3 000× worse than the Rust microbench and
does NOT follow the expected scaling — the cost grows
super-linearly with fragment position in the doc, even with a
single-fragment call:

```
── single fragment bundleFragmentMetadata, by position (10k text+counter doc) ──
  frag  0  members= 122  ms=    4   (0.03 ms/member)
  frag  1  members=  27  ms=    2   (0.06 ms/member)
  frag  2  members=  94  ms=    7   (0.08 ms/member)
  frag  3  members= 338  ms=   56   (0.17 ms/member)
  frag  4  members= 782  ms=  324   (0.41 ms/member)
  frag  5  members= 268  ms=  166   (0.62 ms/member)

── single-walk vs per-fragment at 10k, all 38 fragments ──
  bundle all (one call):       25.1 s
  bundle individually (38 ×):  19.5 s
  bundle pairs (19 × 2):       18.9 s
```

So per-fragment and single-walk are within ~30 % of each other at
the JS surface; both are ~3 000× slower than the Rust microbench
predicts. The bottleneck is not the per-fragment `iter_ctr_range`
setup that the proposal blamed — it lives somewhere downstream
(plausibly per-op encoder appends in
`BundleOpWriter::add` against the `automerge_wasm` linear-memory
heap; `op_writer.add` is also exactly where the OOM panics surface).
The proposal's claim that single-walk would deliver a ~100× JS-side
speedup was wrong.

## Why we still landed the refactor

- **Correctness is preserved** (byte-identical regression test).
- It makes the **dispatch point explicit**, which a future op-set
  / encoder-side optimisation can build on without having to
  re-derive the multi-bundle semantics.
- It removes a structural reason to fear `bundle_fragments` over
  many fragments (the old shape was "F independent calls;
  per-call cost claimed Θ(N)"); after this change the F-bundle
  case clearly inherits whatever bound the single-bundle case
  carries.
- The Rust-native cost drops modestly on the per-fragment overhead
  (~5 %), so anything that calls `bundle_fragments` directly from
  Rust (e.g. CLI tooling, future native sync paths) sees a small
  win at no cost.

## What still needs to happen

The JS-side slowness reported in the original "Problem" section
(31 s for 12 k changes via `bundleFragmentMetadata`) is **still
there** because the actual bottleneck is the per-op encoder work
in WASM, not the multi-fragment dispatch. Fix A in
`SubductionSource` remains load-bearing for any workload that
hits high change counts.

A follow-up investigation should:
1. Time `Bundle::from_meta` itself in WASM (vs the Rust release
   number of ~7 ms at 12 k changes) to confirm the per-op encoder
   work is the slowdown.
2. Compare against `Automerge::save` per-op work — `save()` runs at
   ~10× faster than `bundle_fragments` per op at the same N in
   the JS bench, even though they walk the same op-set. The delta
   is in the bundle-specific encoder path.
3. Decide whether to invest in shrinking the per-op bundle encoder
   work or to lean harder on Fix A's "filter against `knownHashes`
   first" pattern.

## Why we’re shipping Fix A first

Fix A (in `packages/automerge-repo/src/subduction/source.ts`)
sidesteps the issue from the consumer side: read just the
metadata (cheap), filter against `knownHashes`, then bundle only
the small handful of newly-formed commits/fragments per save
tick. That gets us past 30 k changes in our bench without
touching automerge-core.

But Fix A has two weaknesses:

1. **It only helps when saves interleave with writes.** Under a
   tight synchronous write loop (no event-loop turns), the
   throttle never fires mid-loop and the final `repo.flush()`
   ends up bundling every level-≥ 1 fragment that ever formed
   during the loop. Above ~50 fragments we’re back in the O(N ×
   F) regime — slow (~50 s at 15 k changes) but no longer
   crashing thanks to ample WASM heap headroom in the
   metadata-only paths around it.
2. **It only fixes the consumers we control.** Any direct
   user-facing call to `Automerge.getFragments` or
   `Automerge.getCommits` still hits the same wall — including
   the bench’s own diagnostic at high N (`getAllChanges` /
   `getFragments` for reporting).

Fix B closes both gaps and is the right long-term home for the
performance work.

## Non-goals

- Changing the bundle wire format. Output bytes must be
  byte-identical to today’s `bundle_fragments` (the existing
  test `bundle_size_is_independent_of_input_hash_order` in
  `change_graph.rs` already covers this for individual bundles;
  a sibling test should be added that round-trips
  `bundle_fragments` and asserts each output matches the prior
  per-bundle implementation byte-for-byte).
- Changing `Bundle::from_meta` itself. Single-bundle callers
  (e.g. `Automerge::bundle(hashes)`) keep their current
  implementation.
- Touching the JS bindings. The `bundleFragmentMetadata` Wasm
  export is unchanged; only its implementation gets faster.

## Risks / open questions

- **Memory:** F live `BundleBuilder`s instead of one. Each holds
  a per-column encoder pre-sized for its members’ ops. Worst-
  case memory ≈ Σ output bytes (the same as today’s peak inside
  a single `from_meta` call). Should be a small constant factor
  larger than today, well under the WASM limit.
- **Disjointness assumption in the sketch:** I assume each op in
  the doc belongs to at most one fragment. That holds today
  because fragments form a partition of `change_graph` indices.
  If we ever introduce overlapping fragments (e.g. a checkpoint
  feature), the dispatch loop becomes O(F) per op rather than
  O(1), but correctness is preserved.
- **Sort order:** Today’s `from_meta` sorts members by
  `(start_op, actor)` before encoding (commit `21bbbfc24`). The
  single-walk version must produce the same column ordering;
  the easiest way is to keep `BundleBuilder::from_meta` doing
  the sort, since we already build per-bundle metadata vectors
  up front.

## Implementation checklist

- [x] Reshape `bundle_fragments` per the sketch above
      (`Bundle::from_many_meta` in `rust/automerge/src/storage/bundle.rs`).
      Replaced the `contains_op` predicate with a counter-range check
      stored alongside each live `BundleBuilder` in a `DispatchEntry`.
- [x] Round-trip test: same bytes as the current implementation
      (`bundle_fragments_matches_per_fragment_bundle_bytes` in
      `change_graph.rs`).
- [x] Benchmark `bundle_fragments` at N ∈ {2 000, 6 000, 12 000,
      15 000} (`bundle_fragments_timing` in `tests/encoding_sizes.rs`)
      and capture the JS-side measurement that contradicted the table
      above (see "Measured impact").
- [ ] **Open**: find and fix the actual WASM-side per-op bundle
      encoder bottleneck (see "What still needs to happen"). Until
      that lands, do NOT simplify the Fix-A bundling-defence in
      `SubductionSource.#saveNewCommits` — it is the only thing
      keeping the writer side off the slow path at high N.
