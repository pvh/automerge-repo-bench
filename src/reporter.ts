/**
 * Reporting helpers: print a `MatrixReport` as either a human-readable
 * table or as a JSON document suitable for diffing across runs.
 *
 * The text reporter prints one block per scenario:
 *
 *   ═══ workload × topology   (n=3 iterations, warmup=1)
 *      time:     <phase> = median (min..max, p95)
 *      net:      in = ...  out = ...
 *      disk:     savedBytes = ...
 *      mem(Δ):   heapUsed = ...  rss = ...
 */

import { fmtBytes, fmtMs } from "./instrumentation.js"
import type { Stats } from "./stats.js"
import type { MatrixReport, ScenarioReport } from "./harness.js"

// ── Formatting primitives ──────────────────────────────────────────────

const fmtStatsMs = (s: Stats): string => {
  if (s.n === 0) return "(none)"
  if (s.n === 1) return fmtMs(s.median)
  return `${fmtMs(s.median)} (${fmtMs(s.min)}..${fmtMs(s.max)}, p95=${fmtMs(
    s.p95
  )}, σ=${fmtMs(s.stdev)})`
}

const fmtStatsBytes = (s: Stats): string => {
  if (s.n === 0) return "(none)"
  if (s.n === 1) return fmtBytes(s.median)
  return `${fmtBytes(s.median)} (${fmtBytes(s.min)}..${fmtBytes(
    s.max
  )}, p95=${fmtBytes(s.p95)})`
}

const fmtStatsCount = (s: Stats): string => {
  if (s.n === 0) return "(none)"
  if (s.n === 1) return s.median.toFixed(0)
  return `${s.median.toFixed(1)} (${s.min.toFixed(0)}..${s.max.toFixed(
    0
  )}, p95=${s.p95.toFixed(1)})`
}

// ── Text report ────────────────────────────────────────────────────────

export const renderScenario = (s: ScenarioReport): string => {
  const lines: string[] = []
  const n = s.iterations.length
  lines.push(``)
  lines.push(
    `═══ ${s.workload} × ${s.topology} × ${s.syncMode}   ` +
      `(n=${n} iter${n === 1 ? "" : "s"})`
  )
  if (s.describe && Object.keys(s.describe).length > 0) {
    lines.push(
      `   cfg:      ` +
        Object.entries(s.describe)
          .map(([k, v]) => `${k}=${v}`)
          .join("  ")
    )
  }

  const phaseEntries = Object.entries(s.phaseStats)
  if (phaseEntries.length > 0) {
    const widest = Math.max(...phaseEntries.map(([k]) => k.length))
    for (const [phase, stats] of phaseEntries) {
      lines.push(`   ${phase.padEnd(widest)} : ${fmtStatsMs(stats)}`)
    }
  }
  lines.push(`   ${"wallClock".padEnd(12)}: ${fmtStatsMs(s.wallClockStats)}`)

  lines.push(``)
  lines.push(
    `   net:    in=${fmtStatsBytes(s.netBytesInStats)} / ` +
      `${fmtStatsCount(s.netMessagesInStats)}msg`
  )
  lines.push(
    `           out=${fmtStatsBytes(s.netBytesOutStats)} / ` +
      `${fmtStatsCount(s.netMessagesOutStats)}msg`
  )

  // Show per-server breakdown only when there's more than one hub
  // (line topology). Pick the *last* iteration to avoid averaging
  // across iterations with potentially different routing decisions.
  const last = s.iterations[s.iterations.length - 1]
  if (last && last.nodeNets.length > 1) {
    for (const n of last.nodeNets) {
      lines.push(
        `     [${n.label.padEnd(8)}] in=${fmtBytes(n.net.bytesIn)}/${
          n.net.messagesIn
        }msg  out=${fmtBytes(n.net.bytesOut)}/${n.net.messagesOut}msg  (last iter)`
      )
    }
  }

  lines.push(``)
  lines.push(
    `   disk:   live=${fmtStatsBytes(s.storageLiveBytesStats)}  ` +
      `liveEntries=${fmtStatsCount(s.storageLiveEntriesStats)}  ` +
      `(cumulative: saved=${fmtStatsBytes(s.storageBytesStats)}  ` +
      `ops=${fmtStatsCount(s.storageSaveOpsStats)}  ` +
      `entries=${fmtStatsCount(s.storageSavesStats)})`
  )
  // Per-Repo disk breakdown for the last iteration. `live` is what's
  // actually on disk after deletes; `cum` is total bytes ever written
  // (≥ live). The gap is your compaction churn.
  if (last) {
    for (const r of last.nodeStorage) {
      lines.push(
        `     [${r.label.padEnd(8)} ${r.role.padEnd(6)}] ` +
          `live=${fmtBytes(r.liveBytes).padStart(9)}/${String(
            r.liveEntries
          ).padStart(5)}rec  ` +
          `cum=${fmtBytes(r.savedBytes).padStart(9)}/${String(
            r.saveCount
          ).padStart(5)}rec/${String(r.saveOps).padStart(4)}op`
      )
    }
  }

  lines.push(``)
  lines.push(
    `   mem(Δ): heapUsed=${fmtStatsBytes(s.memHeapDeltaStats)}  ` +
      `rss=${fmtStatsBytes(s.memRssDeltaStats)}`
  )

  return lines.join("\n")
}

export const renderReport = (r: MatrixReport): string => {
  const lines: string[] = []
  lines.push(`# bench run`)
  lines.push(`  started:   ${r.meta.startedAt}`)
  lines.push(`  finished:  ${r.meta.finishedAt}`)
  lines.push(`  node:      ${r.meta.nodeVersion}  platform: ${r.meta.platform}`)
  if (r.meta.automergeRepoVersion) {
    lines.push(`  bench-vs:  @automerge/automerge-repo@${r.meta.automergeRepoVersion}`)
  }
  if (r.meta.benchGit) {
    const g = r.meta.benchGit
    const dirty = g.dirty ? "-dirty" : ""
    const branch =
      g.branch && g.branch !== "HEAD" ? ` (${g.branch})` : ""
    lines.push(`  bench-git: ${g.sha}${dirty}${branch}`)
  }
  if (r.meta.tag) {
    lines.push(`  tag:       ${r.meta.tag}`)
  }
  lines.push(
    `  schedule:  ${r.meta.iterations} measured iter${
      r.meta.iterations === 1 ? "" : "s"
    } + ${r.meta.warmup} warmup`
  )
  for (const s of r.scenarios) {
    lines.push(renderScenario(s))
  }
  return lines.join("\n")
}

// ── JSON report ────────────────────────────────────────────────────────

/**
 * Convert a MatrixReport into a stable JSON-serializable shape.
 *
 * The raw `iterations` array is preserved so you can do your own
 * post-processing (e.g. plotting distributions). Stats are flattened
 * into the same shape so diff tools see a flat key set.
 */
export const reportToJson = (r: MatrixReport): unknown => {
  return {
    meta: r.meta,
    scenarios: r.scenarios.map(s => ({
      workload: s.workload,
      topology: s.topology,
      syncMode: s.syncMode,
      describe: s.describe ?? {},
      stats: {
        phases: s.phaseStats,
        wallClock: s.wallClockStats,
        net: {
          bytesIn: s.netBytesInStats,
          bytesOut: s.netBytesOutStats,
          messagesIn: s.netMessagesInStats,
          messagesOut: s.netMessagesOutStats,
        },
        storage: {
          bytes: s.storageBytesStats,
          saves: s.storageSavesStats,
          ops: s.storageSaveOpsStats,
          liveBytes: s.storageLiveBytesStats,
          liveEntries: s.storageLiveEntriesStats,
        },
        memDelta: {
          heapUsed: s.memHeapDeltaStats,
          rss: s.memRssDeltaStats,
        },
      },
      iterations: s.iterations.map(it => ({
        iteration: it.iteration,
        syncMode: it.syncMode,
        wallClockMs: it.wallClockMs,
        phases: it.result.phases,
        notes: it.result.notes,
        netTotals: it.netTotals,
        nodeNets: it.nodeNets,
        storageTotal: it.storageTotal,
        nodeStorage: it.nodeStorage.map(ns => ({
          label: ns.label,
          role: ns.role,
          savedBytes: ns.savedBytes,
          saveCount: ns.saveCount,
          saveOps: ns.saveOps,
          liveBytes: ns.liveBytes,
          liveEntries: ns.liveEntries,
        })),
        mem: it.mem,
      })),
    })),
  }
}
