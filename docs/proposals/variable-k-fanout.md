# Proposal: Variable-K fanout for subduction fragment levels

**Status:** Draft, not yet investigated in code.
**Owner:** _(unassigned)_
**Date:** 2026-05-22

## Problem

Subduction's fragment hierarchy currently uses a single fanout `K = 256` at
every level (default `HashMetric::leading_zero_bytes`). That choice makes two
opposite trade-offs simultaneously, neither of them optimal:

- **At low levels**, `K = 256` means we wait ~256 commits before any fragment
  forms. The unabsorbed loose-commit tail is the dominant cost on
  small-to-medium docs. Our 500-change `deepHistory` bench currently sits at
  237 loose commits even with compaction enabled, because we just haven't
  rolled the level-1 dice often enough.
- **At high levels**, `K = 256` means we need ~16.7 M changes before a
  level-3 fragment forms. In practice almost no Automerge doc will ever reach
  that. So the deeper levels where RLE compression would be most effective
  (tens of thousands of changes RLE'd together) are essentially unreachable.

Tuning to a smaller uniform `K` (e.g. 16) helps the loose tail but throws away
RLE benefit at every level. Tuning to a larger uniform `K` (e.g. 1024) helps
RLE but extends the loose tail and reduces the number of levels that ever
form. There is no good uniform answer.

## Proposal

`HashMetric` is just a function `hash -> level`. The level distribution does
not have to be geometric. We can choose a **per-level fanout schedule**
`(K_1, K_2, K_3, ...)` and encode it as a leading-zero-bit-counting metric
with non-uniform bin boundaries.

### Picking K₁

K₁ governs how quickly the loose-commit tail gets absorbed. There's a real
trade-off here:

- **K₁ too small (e.g. 16):** L1 fragments form quickly but each only holds
  16 changes — too few for RLE to do meaningful work on the payload. You
  save on metadata consolidation (one fragment signature instead of 16
  loose-commit signatures), but each L1 is essentially a thin wrapper
  around uncompressed change data. Extra entity layer with little
  compression to show for it.
- **K₁ too large (e.g. 256, today's default):** L1 fragments are great
  individually but the tail stays long. Our 500-change `deepHistory` bench
  sits at 237 loose commits because we just haven't rolled the level-1
  dice often enough.
- **K₁ = 64 is the sweet spot.** Loose tail stabilizes at ~64 commits ×
  ~265 B ≈ 17 KiB — still small in absolute terms. Each L1 holds 64
  changes, which is comfortably in the regime where RLE pays off
  (~30-50 B/change vs ~265 B loose). Per-fragment metadata (~165 B)
  amortizes to ~2.5 B/change, negligible.

### Schedule `(64, 256, 1024, ...)`

| Level | Cumulative threshold (bits) | Per-level fanout | Cumulative changes covered |
| ----: | -------------------------: | ---------------: | -------------------------: |
| 0 (loose) | 0 leading zero bits | (63/64 of hashes) | — |
| 1 | 6 leading zero bits | K₁ = 64 | 64 |
| 2 | 14 leading zero bits | K₂ = 256 | 16,384 |
| 3 | 24 leading zero bits | K₃ = 1,024 | 16,777,216 |
| 4 | 34 leading zero bits | K₄ = 1,024 | 17,179,869,184 |

Encoded as a metric:

```ts
function variableKMetric(hash: Uint8Array): number {
  const lzb = countLeadingZeroBits(hash)
  if (lzb < 6)  return 0
  if (lzb < 14) return 1
  if (lzb < 24) return 2
  if (lzb < 34) return 3
  return 4
}
```

The shape this gives:

- **Reasonable level-1 formation** keeps the loose-commit tail at ~64
  entries instead of ~256, and each L1 fragment is big enough to compress
  meaningfully.
- **Strong RLE at L2.** L2 fragments cover ~16k changes — Hexane/RLE
  territory where you get good compression on text-like edits.
- **L3 absorbs ~16M changes**, which is the practical ceiling for almost
  any Automerge doc. So the in-practice depth is 2-3 with very predictable
  entity counts.

## Steady-state inventory at 1 M changes

For a 1 M-change doc under `(64, 256, 1024)`:

| Layer | Count | Size each | Subtotal |
| --- | --: | --: | --: |
| Loose commits | ~64 | ~265 B | ~17 KiB |
| L1 fragments | ~256 | ~2 KiB (64 changes RLE'd) | ~540 KiB |
| L2 fragments | ~60 | ~160 KiB (16k changes RLE'd at ~10 B/ch) | ~10 MiB |
| L3 fragments | 0 (none expected until ~16 M changes) | — | — |
| **Total** | **~380 entities** | | **~10 MiB live** |

Note: at 1 M changes we're below the L3 threshold (16.7 M), so L2 fragments
accumulate rather than getting absorbed. ~60 L2s carry the bulk of the doc.

Compare uniform K = 256 at the same doc size: ~256 loose + ~256 L1 + ~3-4 L2,
similar total bytes but with the wasted mid-tier representation (the 256 L1
fragments at this fanout each cover ~256 changes — borderline useful for
RLE — and the loose layer carries 250 KiB of fully uncompressed commits).

## Comparison vs. uniform K

| Schedule | Cumulative at L1 | L2 | L3 | L4 | Notes |
| --- | --: | --: | --: | --: | --- |
| (256, 256, 256, 256) — _today_ | 256 | 65 k | 16.7 M | 4.3 B | uniform; long loose tail, L3 unreachable |
| **(64, 256, 1024)** — _proposal_ | 64 | 16 k | 16.7 M | — | balanced for 1k-10M change docs |
| (64, 256, 256, 1024) — _alt 1_ | 64 | 16 k | 4 M | 4 G | adds an L3 below the practical ceiling |
| (64, 64, 256, 1024) — _alt 2_ | 64 | 4 k | 1 M | 1 G | L3 absorbs at 1 M (sweet for huge docs) |
| (32, 128, 512, 2048) — _alt 3_ | 32 | 4 k | 2 M | 4 G | tighter loose tail, similar overall |

For typical 1k - 1 M change Automerge docs, `(64, 256, 1024)` is the simplest
balanced choice — three meaningful levels, L3 acts as a "ceiling that never
triggers" for almost all docs.

For docs that might routinely reach 10 M+ changes (long-running collaborative
text, append-heavy logs), `(64, 64, 256, 1024)` is more interesting because
its L3 actually forms at 1 M and bounds growth from there. Worth measuring
both.

## Open questions to investigate before implementing

1. **Does subduction-core assume uniform K anywhere?** The `HashMetric`
   abstraction is general, but verify:
   - Fragment-formation logic uses the metric's return value directly as
     "this commit is at level N" with no assumption that level transitions
     are geometric.
   - Compaction / subsumption logic walks the fragment tree by parent
     pointers, not by assuming each level is the same size.
   - Sync / advertise logic doesn't bake `K = 256` into any wire-format
     constants.

2. **Wire-format compatibility.** The HashMetric is per-document, but does it
   appear anywhere in the on-disk or on-wire representation? If two peers
   choose different schedules they'll see different fragment trees and sync
   will diverge. Likely we'd need to pin the schedule per doc at creation
   time and propagate it as part of the doc's metadata, or default it across
   the ecosystem.

3. **Migration story.** Existing subduction docs were created under
   `K = 256` everywhere; their fragment levels are baked into hashes.
   Changing the default only affects newly created docs. This is acceptable
   but should be deliberate.

4. **Schedule selection.** Should the schedule be:
   - Hard-coded in `subduction-core`?
   - A per-doc creation-time option?
   - Auto-tuned based on observed change rate?

   First pass: hard-code a sensible default in `subduction-core`, and expose
   it as a `Subduction` constructor option for power users / experimentation.

## Implementation sketch

1. Read `subduction-core` (Rust + WASM bindings) to confirm `HashMetric` is
   the only level-assignment input and to check the assumptions in §Open
   questions.
2. Add a `hashMetric?: HashMetric` option to `SubductionSource` and thread it
   through to the `Subduction` constructor.
3. Add `--hash-schedule=16,64,256,1024` to the bench CLI; build a
   `HashMetric` from the comma-separated list.
4. Benchmark matrix:
   - Workloads: `deepHistory` (100, 1k, 10k changes), `replayDocument`,
     `wideCollab`, `bigCommit`.
   - Schedules: `(256, 256, ...)` baseline, `(64, 256, 1024)`,
     `(64, 64, 256, 1024)`.
   - Topologies: `direct`, `star`.
5. Compare:
   - `storage.liveBytes` — does variable-K reduce footprint?
   - `storage.liveEntries` — does it reduce entity count?
   - `network.bytes`, `network.messages` — any cost from more frequent
     fragment formation messages?
   - `time.totalMs` — does the more aggressive fragment forming add CPU
     overhead?

## Predicted outcomes (to be validated)

- **deepHistory at 500 changes**, today: 237 loose + 3 L1 ≈ 240 entities,
  173 KiB live. Under `(64, 256, 1024)`: ~64 loose + ~6-7 L1 ≈ 70 entities,
  ~30 KiB live (loose layer dominates at this scale, but the L1s carry
  meaningful weight). Big win at the small/medium scale where subduction
  currently looks worst vs. classic.

- **deepHistory at 10k changes** (extrapolated): today ~256 loose + ~38 L1.
  Under proposal: ~64 loose + ~150 L1 + 0 L2 (10k is just below the 16k L2
  threshold). Total bytes likely similar or slightly better — the L1
  fragments compress better than today's because RLE benefits from being
  in stable bigger groups.

- **bigCommit** (already excellent with compaction): probably no change;
  this scenario is dominated by the single large commit, not by fragment
  structure.

- **wideCollab**: this is where variable-K may not help much. Concurrent
  writes already prevent absorption (see existing notes); fragment formation
  timing is gated by getting a "lucky hash" across all writers' commits, and
  that timing isn't really fanout-dependent.

## Decision: revisit after

- Confirming `subduction-core` supports non-uniform K cleanly.
- Resolving the wire-format / per-doc-schedule question.
- (Optional) Doing the easier wins first: the bigger storage gaps are still
  the redundant pubkey/SedimentreeId/blob-digest in `SignedLooseCommit`
  metadata (~96 B per record) and the redundant classic snapshot being
  written alongside subduction's per-commit storage. Variable-K is a
  refinement on top of those.
