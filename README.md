# automerge-repo-bench

Principled, repeatable benchmarks for [`@automerge/automerge-repo`](https://github.com/automerge/automerge-repo).

The bench is **decoupled from any particular version** of `automerge-repo` so the
same scripts can be run against many releases (or branches), and the results
compared directly.

## What it measures

- **Workloads**
  - `bigCommit` — one large binary payload in a single change.
  - `wideCollab` — `N` concurrent writers all mutating the same doc.
  - `deepHistory` — one writer applying many small text edits (writing-project shape).
  - `partialSync` — measures the incremental cost when a reader rejoins after the writer has applied changes offline (compared to the cold-start cost).
  - `replayDocument` — load a real `.am` file, sync to readers, optionally apply follow-up edits.

- **Topologies**
  - `direct` — writer ↔ hub ↔ reader.
  - `star` — writer + `N` readers on one hub.
  - `line` — writer → relay₁ → relay₂ → ... → reader.

- **Sync engines** (selected with `--sync-modes`)
  - `classic` — the legacy `CollectionSynchronizer` (WebSocket adapters via `network`). Available on every release.
  - `subduction` — the subduction sync engine (WebSocket adapters tunneled via `subductionAdapters`). Auto-detected from `initSubduction` on the linked `automerge-repo`; subduction-line releases only.
  - Each scenario is run once per selected mode and tagged with that mode in the JSON report.

- **Per-scenario metrics** (all reported with `{min, max, mean, median, p95, stdev}`)
  - Wall-clock time per phase + total.
  - Network bytes & messages in/out at every hub/relay.
  - **Cumulative** storage: bytes written and save-call counts at every Repo (the "write amplification" view).
  - **Live** storage: actual on-disk footprint at end-of-run — entries and bytes after the harness drains pending saves and (where applicable) compaction. The gap between cumulative and live is your churn budget.
  - Heap and RSS deltas around each iteration.

## Quick start

```bash
pnpm install
pnpm bench --help

# Smoke test: tiny sizes, one iteration
pnpm bench --iterations 1 --warmup 0 \
  --big-bytes 100000 --wide-changes 20 --deep-changes 100

# Full default battery (3 measured iterations + 1 warmup), all 9 scenarios.
# Against a subduction-line release this runs each scenario twice —
# once under classic sync, once under subduction.
pnpm bench

# Restrict to one sync engine
pnpm bench --sync-modes classic
pnpm bench --sync-modes subduction
```

## Real documents

```bash
# Generate a sample doc (or use one of your own)
pnpm vite-node scripts/make-sample-doc.ts /tmp/sample-doc.am 1000

# Subject it to all three topologies with 50 follow-up edits
pnpm bench --no-synthetic \
  --document /tmp/sample-doc.am \
  --follow-up-edits 50 \
  --iterations 5

# Multiple documents in one pass
pnpm bench --document docA.am --document docB.am --document docC.am
```

The convergence check uses `Automerge.getHeads()`, so the bench works for any
document shape — you don't have to tell it your schema.

## Reproducibility & tagging

Every JSON report carries enough metadata to reconstruct what produced it:

- `meta.automergeRepoVersion` — version string from the resolved `node_modules` package.
- `meta.benchGit` — `{ sha, dirty, branch? }` of this bench tool at run time, resolved from the script location (not `cwd`).
- `meta.tag` — your free-form label passed via `--tag` (e.g. branch name, experiment id).
- `meta.startedAt`/`finishedAt`, `nodeVersion`, `platform`, `iterations`, `warmup`.

`bench:diff` prints both sides' commit shas in its header and flags the diff with `⚠ bench-tool changed between runs` whenever the bench-tool SHAs differ or either side is dirty — so a comparison that's partly measuring harness drift is impossible to miss.

## Comparing versions

The bench resolves whichever version of `@automerge/automerge-repo` is in
`node_modules`. The resolved version is recorded in the JSON report, so
cross-version runs are unambiguous.

```bash
mkdir -p results

pnpm install @automerge/automerge-repo@2.6.0
pnpm bench --tag v2.6.0 --report-json results/v2.6.0.json

pnpm install @automerge/automerge-repo@2.7.0
pnpm bench --tag v2.7.0 --report-json results/v2.7.0.json

pnpm bench:diff results/v2.6.0.json results/v2.7.0.json
```

Output of `bench:diff`:

```
# bench-diff: v2.6.0 → v2.7.0  (threshold ±5%)
# bench-tool: 8f3a91c → 8f3a91c

═══ deepHistory × star               v2.6.0 → v2.7.0
   wallClock        :  1240ms →  1107ms    -10.7% ✓
   propagation      :   980ms →  1102ms    +12.4% ✗
   net.bytesOut     :  124KiB →  118KiB     -4.8%
   storage.bytes    :  1.2MiB →  1.4MiB    +16.7% ✗
   storage.live     :  860KiB →  720KiB    -16.3% ✓
   storage.liveRec  :   3204  →   2710    -15.4% ✓
```

`✓` = improvement, `✗` = regression beyond the threshold (default 5%, configurable with `--threshold N`). `storage.bytes` is **cumulative** writes (write amplification); `storage.live` / `storage.liveRec` are the **on-disk footprint** at end of run.

## Benchmarking unreleased code

To bench an unreleased branch of automerge-repo, link it directly:

```bash
# point the bench at a local checkout of the monorepo
pnpm bench:link ../automerge-repo

# now the bench resolves @automerge/automerge-repo (and its
# network-websocket / storage-nodefs siblings) to the local source
# via symlinks. edits in ../automerge-repo are picked up live.
pnpm bench --tag my-branch --report-json results/my-branch.json

# when done, restore registry versions
pnpm bench:unlink
```

Why not plain `pnpm link --global`? The monorepo's sibling packages
(`-network-websocket`, `-storage-nodefs`) declare
`"@automerge/automerge-repo": "workspace:*"`, which only resolves
inside the source workspace. `bench:link` installs `pnpm.overrides`
with `link:` entries for all three packages; those overrides apply
transitively, so the `workspace:*` declarations resolve to the same
linked source tree.

Or pin to a tarball:

```bash
cd ../automerge-repo
pnpm -F @automerge/automerge-repo pack
cd ../automerge-repo-bench
pnpm install file:../automerge-repo/packages/automerge-repo/automerge-automerge-repo-X.Y.Z.tgz
```

## CI / regression gate

`bench:diff --fail-on-regression` exits 1 if any metric regresses beyond the
threshold:

```bash
pnpm bench --tag main --report-json results/main.json
git checkout my-pr-branch
pnpm install
pnpm bench --tag pr --report-json results/pr.json
pnpm bench:diff --threshold 10 --fail-on-regression \
  results/main.json results/pr.json
```

## Layout

```
src/
  instrumentation.ts   # Counters, mem snapshots, formatters
  topologies.ts        # direct / star / line
  workloads.ts         # bigCommit, wideCollab, deepHistory, replayDocument
  stats.ts             # median / p95 / stdev / ...
  harness.ts           # runMatrix() with warmup & iterations
  reporter.ts          # text + JSON renderers
  cli.ts               # entry: `pnpm bench`
  diff-cli.ts          # entry: `pnpm bench:diff`
scripts/
  make-sample-doc.ts   # generate a sample .am for smoke tests
```

## Caveats

- **Memory deltas** sample the whole Node process. With many Repos in one
  process, treat heap/RSS numbers as order-of-magnitude only. For per-Repo
  footprint you'd want to spawn each scenario in its own subprocess.
- **Storage adapter**: defaults to an in-memory adapter so save bytes are
  "what would be persisted," not actual disk I/O. Pass
  `TopologyConfig.storage` programmatically to use `NodeFSStorageAdapter` if
  you want real disk numbers.
- **Run with `node --expose-gc`** if you need clean memory deltas; otherwise
  GC noise dominates at low iteration counts.
