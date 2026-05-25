/**
 * Iteration harness: runs (workload × topology) scenarios with proper
 * warmup, isolation between iterations, and per-iteration measurement
 * capture.
 *
 * Output is a `MatrixReport` containing every raw iteration plus
 * aggregated statistics, suitable for printing as a table and/or
 * dumping as JSON for cross-version comparison.
 */

import {
  addNet,
  diffMem,
  newNetCounter,
  pause,
  sampleMem,
  totalSavedBytes,
  totalSaveOps,
  totalSaves,
  type MemSnapshot,
  type NetCounter,
  type StorageCounter,
} from "./instrumentation.js"
import { aggregateBy, computeStats, type Stats } from "./stats.js"
import {
  TOPOLOGY_BUILDERS,
  type Node,
  type SyncMode,
  type Topology,
  type TopologyConfig,
  type TopologyName,
} from "./topologies.js"
import type { Workload, WorkloadResult } from "./workloads.js"

// ── Per-iteration measurement ──────────────────────────────────────────

export interface NodeNetMeasurement {
  label: string
  net: NetCounter
}

export interface NodeStorageMeasurement {
  label: string
  /** "server" / "client" — tags the role of this Repo. */
  role: "server" | "client"
  storage: StorageCounter
  /** Cumulative bytes written to the adapter (sum of `save` + entries
   *  inside `saveBatch`). Includes data later deleted via `remove`. */
  savedBytes: number
  /** Cumulative records written to the adapter. */
  saveCount: number
  /** Cumulative `save` / `saveBatch` call count. */
  saveOps: number
  /** Records currently live in storage (writes − deletes). */
  liveEntries: number
  /** Bytes currently live in storage (writes − deletes). */
  liveBytes: number
}

export interface IterationMeasurement {
  workload: string
  topology: TopologyName
  syncMode: SyncMode
  iteration: number
  /** Total wall-clock from topology-build to teardown trigger, ms. */
  wallClockMs: number
  result: WorkloadResult
  mem: MemSnapshot
  netTotals: NetCounter
  nodeNets: NodeNetMeasurement[]
  storageTotal: {
    savedBytes: number
    saves: number
    saveOps: number
    liveBytes: number
    liveEntries: number
  }
  nodeStorage: NodeStorageMeasurement[]
}

// ── Aggregated report ──────────────────────────────────────────────────

export interface ScenarioReport {
  workload: string
  topology: TopologyName
  syncMode: SyncMode
  describe?: Record<string, string | number>
  iterations: IterationMeasurement[]
  /** Stats over phase timings (ms), keyed by phase name. */
  phaseStats: Record<string, Stats>
  /** Stats over wall-clock (ms). */
  wallClockStats: Stats
  /** Stats over total network bytes at hubs. */
  netBytesInStats: Stats
  netBytesOutStats: Stats
  netMessagesInStats: Stats
  netMessagesOutStats: Stats
  /** Stats over total storage bytes saved across every Repo. */
  storageBytesStats: Stats
  storageSavesStats: Stats
  storageSaveOpsStats: Stats
  /** Stats over live (post-delete) bytes across every Repo. */
  storageLiveBytesStats: Stats
  storageLiveEntriesStats: Stats
  /** Stats over heap and rss deltas (bytes). */
  memHeapDeltaStats: Stats
  memRssDeltaStats: Stats
}

export interface MatrixReport {
  /** All scenarios, in declaration order. */
  scenarios: ScenarioReport[]
  /** Metadata about the harness run itself. */
  meta: {
    startedAt: string
    finishedAt: string
    nodeVersion: string
    platform: string
    iterations: number
    warmup: number
    /** Version of @automerge/automerge-repo the bench resolved against. */
    automergeRepoVersion?: string
    /** Optional tag (e.g. branch / sha) provided via --tag. */
    tag?: string
    /**
     * Git identity of the benchmark tool itself at the time of the
     * run. Lets us pin a results JSON back to the exact bench code
     * that produced it — important because harness-side changes
     * (instrumentation tweaks, flush semantics, etc.) can move
     * numbers without anything in the system-under-test changing.
     * `undefined` if the bench wasn't run from a git checkout or
     * `git` isn't on PATH.
     */
    benchGit?: {
      /** Short HEAD sha (7 chars). */
      sha: string
      /** True if the working tree had uncommitted changes. */
      dirty: boolean
      /** Branch name, or "HEAD" when detached. */
      branch?: string
    }
  }
}

// ── Harness ────────────────────────────────────────────────────────────

export interface ScenarioSpec {
  workload: Workload
  topology: TopologyName
  /**
   * Which sync engine to wire up. The harness passes this through to
   * the topology builder; aggregated reports tag each scenario with
   * it so cross-mode comparisons stay unambiguous.
   * Defaults to `classic` when omitted.
   */
  syncMode?: SyncMode
  topologyConfig?: TopologyConfig
}

export interface HarnessConfig {
  /** Number of measured iterations per scenario. */
  iterations?: number
  /** Number of unmeasured warmup iterations per scenario. */
  warmup?: number
  /**
   * Optional per-iteration timeout (ms). Default: 30 minutes.
   * Useful for catching hung scenarios in unattended runs.
   */
  iterationTimeoutMs?: number
  /** Called after each iteration completes (for streaming progress). */
  onIteration?: (m: IterationMeasurement) => void
  /** Called once per scenario after all iterations + warmup. */
  onScenario?: (s: ScenarioReport) => void
  /** Free-form tag stored in the report (e.g. branch / sha). */
  tag?: string
  /** Version of automerge-repo under test (stored in the report). */
  automergeRepoVersion?: string
  /** Git identity of the bench tool at run time (stored in the report). */
  benchGit?: MatrixReport["meta"]["benchGit"]
}

const DEFAULT_TIMEOUT_MS = 30 * 60_000

/**
 * Per-stage debug logger gated on `BENCH_DEBUG_HARNESS`. Cheap when
 * off. Flip the env var when a scenario appears hung to see which
 * stage (build / settle / workload / drain / flush / teardown) is
 * blocked.
 */
const dbg = (msg: string) => {
  if (process.env.BENCH_DEBUG_HARNESS)
    // eslint-disable-next-line no-console
    console.error(`[harness ${performance.now().toFixed(0)}ms] ${msg}`)
}

const runOnce = async (
  spec: ScenarioSpec,
  iteration: number,
  timeoutMs: number
): Promise<IterationMeasurement> => {
  const build = TOPOLOGY_BUILDERS[spec.topology]
  if (!build) throw new Error(`unknown topology: ${spec.topology}`)

  const syncMode = spec.syncMode ?? "classic"
  dbg(
    `runOnce start ${spec.workload.name}/${spec.topology}/${syncMode} iter=${iteration}`
  )
  const memBefore = sampleMem()
  const tBuild0 = performance.now()
  const topology: Topology = await build({
    ...(spec.topologyConfig ?? {}),
    syncMode,
  })
  dbg(`topology built`)
  let extra: Node[] = []

  try {
    // Let connections settle before we start the clock so workload
    // phases reflect steady-state behavior rather than handshake cost.
    // Subduction's handshake + initial session bring-up needs more
    // headroom than classic's sync message exchange — classic was
    // fine at 300ms, subduction wants closer to 1.5s on a star/line
    // topology before all peers have completed their handshakes and
    // are ready to route document subscriptions.
    await pause(syncMode === "subduction" ? 1500 : 300)
    dbg(`settle pause complete; invoking workload`)

    const workPromise = spec.workload.run(topology)
    const timeoutHandle: { id?: NodeJS.Timeout } = {}
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutHandle.id = setTimeout(() => {
        reject(
          new Error(
            `scenario ${spec.workload.name}/${spec.topology} iteration ${
              iteration + 1
            } timed out after ${timeoutMs}ms`
          )
        )
      }, timeoutMs)
    })
    const { result, extra: workloadExtras } = await Promise.race([
      workPromise,
      timeoutPromise,
    ])
    if (timeoutHandle.id) clearTimeout(timeoutHandle.id)
    extra = workloadExtras
    dbg(`workload done; phases=${JSON.stringify(result.phases)}`)

    // Let trailing acks / saves drain before sampling memory.
    await pause(200)
    dbg(`drain pause complete; flushing all repos`)

    // Drain every repo's pending saves + (subduction) compaction so
    // the storage measurement reflects steady-state footprint rather
    // than mid-flight cleanup. Repo.flush() recurses into every
    // attached source's flush(), which for SubductionSource awaits
    // both the bridge's pending writes and any in-flight compaction
    // passes.
    const reposToFlush = [
      ...topology.servers.map(s => s.repo),
      topology.writer.repo,
      ...topology.readers.map(r => r.repo),
      ...extra
        .filter((n): n is Node & { kind: "client" } => n.kind === "client")
        .map(n => n.repo),
    ]
    await Promise.allSettled(reposToFlush.map(r => r.flush()))
    dbg(`flushes complete`)

    const memAfter = sampleMem()
    const tEnd = performance.now()

    const netTotals = topology.servers.reduce(
      (acc, s) => addNet(acc, s.net),
      newNetCounter()
    )
    const nodeNets: NodeNetMeasurement[] = topology.servers.map(s => ({
      label: s.label,
      net: { ...s.net },
    }))

    const allRepos: NodeStorageMeasurement[] = [
      ...topology.servers.map(s => {
        const live = s.adapter.liveSnapshot()
        return {
          label: s.label,
          role: "server" as const,
          storage: { ...s.storage },
          savedBytes: totalSavedBytes(s.storage),
          saveCount: totalSaves(s.storage),
          saveOps: totalSaveOps(s.storage),
          liveEntries: live.liveEntries,
          liveBytes: live.liveBytes,
        } satisfies NodeStorageMeasurement
      }),
      ...[
        {
          label: topology.writer.label,
          storage: topology.writer.storage,
          adapter: topology.writer.adapter,
        },
        ...extra
          .filter(
            (n): n is Node & { kind: "client" } => n.kind === "client"
          )
          .map(n => ({
            label: n.label,
            storage: n.storage,
            adapter: n.adapter,
          })),
        ...topology.readers.map(r => ({
          label: r.label,
          storage: r.storage,
          adapter: r.adapter,
        })),
      ].map(x => {
        const live = x.adapter.liveSnapshot()
        return {
          label: x.label,
          role: "client" as const,
          storage: { ...x.storage },
          savedBytes: totalSavedBytes(x.storage),
          saveCount: totalSaves(x.storage),
          saveOps: totalSaveOps(x.storage),
          liveEntries: live.liveEntries,
          liveBytes: live.liveBytes,
        } satisfies NodeStorageMeasurement
      }),
    ]

    const storageTotal = {
      savedBytes: allRepos.reduce((n, r) => n + r.savedBytes, 0),
      saves: allRepos.reduce((n, r) => n + r.saveCount, 0),
      saveOps: allRepos.reduce((n, r) => n + r.saveOps, 0),
      liveBytes: allRepos.reduce((n, r) => n + r.liveBytes, 0),
      liveEntries: allRepos.reduce((n, r) => n + r.liveEntries, 0),
    }

    return {
      workload: spec.workload.name,
      topology: spec.topology,
      syncMode,
      iteration,
      wallClockMs: tEnd - tBuild0,
      result,
      mem: diffMem(memBefore, memAfter),
      netTotals,
      nodeNets,
      storageTotal,
      nodeStorage: allRepos,
    }
  } finally {
    dbg(`finally: closing extras (${extra.length})`)
    if (extra.length > 0) {
      await Promise.all(extra.map(n => n.close()))
    }
    dbg(`finally: closing topology`)
    await topology.close()
    dbg(`finally: topology closed`)
  }
}

const aggregate = (
  spec: ScenarioSpec,
  iterations: IterationMeasurement[]
): ScenarioReport => {
  const phaseRows = iterations.map(it => it.result.phases)
  const phaseStats = aggregateBy(phaseRows)
  const wallClockStats = computeStats(iterations.map(it => it.wallClockMs))

  const netBytesInStats = computeStats(iterations.map(it => it.netTotals.bytesIn))
  const netBytesOutStats = computeStats(
    iterations.map(it => it.netTotals.bytesOut)
  )
  const netMessagesInStats = computeStats(
    iterations.map(it => it.netTotals.messagesIn)
  )
  const netMessagesOutStats = computeStats(
    iterations.map(it => it.netTotals.messagesOut)
  )

  const storageBytesStats = computeStats(
    iterations.map(it => it.storageTotal.savedBytes)
  )
  const storageSavesStats = computeStats(
    iterations.map(it => it.storageTotal.saves)
  )
  const storageSaveOpsStats = computeStats(
    iterations.map(it => it.storageTotal.saveOps)
  )
  const storageLiveBytesStats = computeStats(
    iterations.map(it => it.storageTotal.liveBytes)
  )
  const storageLiveEntriesStats = computeStats(
    iterations.map(it => it.storageTotal.liveEntries)
  )

  const memHeapDeltaStats = computeStats(iterations.map(it => it.mem.heapUsed))
  const memRssDeltaStats = computeStats(iterations.map(it => it.mem.rss))

  return {
    workload: spec.workload.name,
    topology: spec.topology,
    syncMode: spec.syncMode ?? "classic",
    describe: spec.workload.describe?.(),
    iterations,
    phaseStats,
    wallClockStats,
    netBytesInStats,
    netBytesOutStats,
    netMessagesInStats,
    netMessagesOutStats,
    storageBytesStats,
    storageSavesStats,
    storageSaveOpsStats,
    storageLiveBytesStats,
    storageLiveEntriesStats,
    memHeapDeltaStats,
    memRssDeltaStats,
  }
}

export const runMatrix = async (
  scenarios: ScenarioSpec[],
  cfg: HarnessConfig = {}
): Promise<MatrixReport> => {
  const iterations = Math.max(1, cfg.iterations ?? 3)
  const warmup = Math.max(0, cfg.warmup ?? 1)
  const timeoutMs = cfg.iterationTimeoutMs ?? DEFAULT_TIMEOUT_MS

  const startedAt = new Date().toISOString()
  const reports: ScenarioReport[] = []

  for (const spec of scenarios) {
    // Warmup iterations are discarded but let Wasm init / JIT /
    // sockets stabilize so the first measured iteration isn't an
    // outlier.
    for (let w = 0; w < warmup; w++) {
      await runOnce(spec, -1 - w, timeoutMs)
    }

    const measured: IterationMeasurement[] = []
    for (let i = 0; i < iterations; i++) {
      const m = await runOnce(spec, i, timeoutMs)
      measured.push(m)
      cfg.onIteration?.(m)
    }

    const report = aggregate(spec, measured)
    reports.push(report)
    cfg.onScenario?.(report)
  }

  const finishedAt = new Date().toISOString()

  return {
    scenarios: reports,
    meta: {
      startedAt,
      finishedAt,
      nodeVersion: process.version,
      platform: `${process.platform}/${process.arch}`,
      iterations,
      warmup,
      automergeRepoVersion: cfg.automergeRepoVersion,
      tag: cfg.tag,
      benchGit: cfg.benchGit,
    },
  }
}
