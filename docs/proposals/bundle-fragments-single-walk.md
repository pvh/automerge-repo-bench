# Proposal: Single-walk bundling in `Automerge::bundle_fragments`

**Status:** Draft. Validated empirically in `automerge-repo-bench`; not
yet implemented in `automerge` core.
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

## Expected impact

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

- [ ] Add `BundleBuilder::contains_op` (or precomputed
      counter-range mask).
- [ ] Reshape `bundle_fragments` per the sketch above.
- [ ] Round-trip test: same bytes as the current implementation
      for a representative doc.
- [ ] Benchmark `getFragments` at N ∈ {2 000, 6 000, 12 000,
      15 000} and confirm the table above.
- [ ] Once landed in automerge-core, simplify or remove the
      Fix-A bundling-defence in `SubductionSource.#saveNewCommits`
      (the metadata-first filter is still worth keeping as a
      cheap fast-path, but the bundle batching no longer matters).
