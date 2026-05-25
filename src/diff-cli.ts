/**
 * Compare two JSON reports produced by `bench --report-json`.
 *
 * Usage:
 *   pnpm bench:diff <baseline.json> <candidate.json>
 *
 * Output (per scenario):
 *
 *   ═══ deepHistory × star                   v2.6.0 → v2.7.0
 *     wallClock:    1240ms → 1107ms       -10.7% ✓
 *     propagation:   980ms → 1102ms       +12.4% ✗
 *     net.bytesOut:  124KiB →  118KiB      -4.8%
 *     storage.bytes: 1.2MiB → 1.4MiB      +16.7% ✗
 *
 * The threshold below which a delta is considered "noise" is
 * configurable via `--threshold` (default 5%); deltas inside the
 * threshold render plain, deltas crossing it get ✓ (improvement) or
 * ✗ (regression) markers.
 *
 * Exit codes:
 *   0 — clean run
 *   1 — at least one regression beyond the threshold
 *   2 — input error
 */

import { parseArgs } from "node:util"
import * as fs from "node:fs/promises"

import { fmtBytes, fmtMs } from "./instrumentation.js"
import type { Stats } from "./stats.js"

interface ScenarioJSON {
  workload: string
  topology: string
  /**
   * Optional in older reports; the diff treats a missing syncMode as
   * "classic" so cross-version diffs against pre-syncMode reports
   * still pair scenarios correctly.
   */
  syncMode?: string
  describe?: Record<string, string | number>
  stats: {
    phases: Record<string, Stats>
    wallClock: Stats
    net: {
      bytesIn: Stats
      bytesOut: Stats
      messagesIn: Stats
      messagesOut: Stats
    }
    storage: {
      bytes: Stats
      saves: Stats
      ops?: Stats
      liveBytes?: Stats
      liveEntries?: Stats
    }
    memDelta: { heapUsed: Stats; rss: Stats }
  }
}

interface ReportJSON {
  meta: {
    automergeRepoVersion?: string
    tag?: string
    startedAt: string
    iterations: number
    benchGit?: {
      sha: string
      dirty: boolean
      branch?: string
    }
  }
  scenarios: ScenarioJSON[]
}

// ── Diff machinery ─────────────────────────────────────────────────────

interface MetricSpec {
  label: string
  /** "lower is better" (latency/bytes) → true; "higher is better" → false. */
  lowerIsBetter: boolean
  /** Formatter for the absolute values. */
  fmt: (n: number) => string
  /** Extract a single representative value from a Stats record. */
  pick: (s: Stats) => number
}

const ms = (n: number) => fmtMs(n)
const bytes = (n: number) => fmtBytes(n)
const count = (n: number) => n.toFixed(1)

const medianMs: MetricSpec = {
  label: "median",
  lowerIsBetter: true,
  fmt: ms,
  pick: s => s.median,
}
const medianBytes: MetricSpec = {
  label: "median",
  lowerIsBetter: true,
  fmt: bytes,
  pick: s => s.median,
}
const medianCount: MetricSpec = {
  label: "median",
  lowerIsBetter: true,
  fmt: count,
  pick: s => s.median,
}

interface Row {
  /** "deepHistory × star". */
  scenario: string
  metric: string
  baseline: number
  candidate: number
  pctDelta: number
  /** Negative pct == better for "lower is better" metrics. */
  isRegression: boolean
  isImprovement: boolean
  fmt: (n: number) => string
}

/**
 * Treat a missing `syncMode` field as "classic" so reports produced
 * before the sync-mode split still match scenarios from current
 * reports. This makes pre-/post-feature diffs work transparently and
 * means a single-mode (classic-only) run still diffs cleanly against
 * an older report.
 */
const normalizedSyncMode = (s: ScenarioJSON): string => s.syncMode ?? "classic"

const findScenario = (
  report: ReportJSON,
  workload: string,
  topology: string,
  syncMode: string
): ScenarioJSON | undefined =>
  report.scenarios.find(
    s =>
      s.workload === workload &&
      s.topology === topology &&
      normalizedSyncMode(s) === syncMode
  )

const diffMetric = (
  scenario: string,
  metric: string,
  base: Stats | undefined,
  cand: Stats | undefined,
  spec: MetricSpec,
  threshold: number
): Row | null => {
  if (!base || !cand || base.n === 0 || cand.n === 0) return null
  const bVal = spec.pick(base)
  const cVal = spec.pick(cand)
  if (bVal === 0 && cVal === 0) return null
  const denom = Math.abs(bVal) > 0 ? Math.abs(bVal) : 1
  const pctDelta = ((cVal - bVal) / denom) * 100
  const beyondThreshold = Math.abs(pctDelta) >= threshold
  const isRegression =
    beyondThreshold &&
    ((spec.lowerIsBetter && pctDelta > 0) ||
      (!spec.lowerIsBetter && pctDelta < 0))
  const isImprovement =
    beyondThreshold &&
    ((spec.lowerIsBetter && pctDelta < 0) ||
      (!spec.lowerIsBetter && pctDelta > 0))
  return {
    scenario,
    metric,
    baseline: bVal,
    candidate: cVal,
    pctDelta,
    isRegression,
    isImprovement,
    fmt: spec.fmt,
  }
}

const scenarioLabelFor = (s: ScenarioJSON): string =>
  `${s.workload} × ${s.topology} × ${normalizedSyncMode(s)}`

const diffScenario = (
  base: ScenarioJSON,
  cand: ScenarioJSON,
  threshold: number
): Row[] => {
  const scenarioLabel = scenarioLabelFor(base)
  const rows: Row[] = []

  // Phase timings (intersection of phase keys).
  const phaseKeys = new Set([
    ...Object.keys(base.stats.phases),
    ...Object.keys(cand.stats.phases),
  ])
  for (const phase of phaseKeys) {
    const row = diffMetric(
      scenarioLabel,
      phase,
      base.stats.phases[phase],
      cand.stats.phases[phase],
      medianMs,
      threshold
    )
    if (row) rows.push(row)
  }

  // Wall-clock.
  const wc = diffMetric(
    scenarioLabel,
    "wallClock",
    base.stats.wallClock,
    cand.stats.wallClock,
    medianMs,
    threshold
  )
  if (wc) rows.push(wc)

  // Network.
  for (const k of ["bytesIn", "bytesOut"] as const) {
    const row = diffMetric(
      scenarioLabel,
      `net.${k}`,
      base.stats.net[k],
      cand.stats.net[k],
      medianBytes,
      threshold
    )
    if (row) rows.push(row)
  }
  for (const k of ["messagesIn", "messagesOut"] as const) {
    const row = diffMetric(
      scenarioLabel,
      `net.${k}`,
      base.stats.net[k],
      cand.stats.net[k],
      medianCount,
      threshold
    )
    if (row) rows.push(row)
  }

  // Storage.
  const stBytes = diffMetric(
    scenarioLabel,
    "storage.bytes",
    base.stats.storage.bytes,
    cand.stats.storage.bytes,
    medianBytes,
    threshold
  )
  if (stBytes) rows.push(stBytes)
  const stSaves = diffMetric(
    scenarioLabel,
    "storage.entries",
    base.stats.storage.saves,
    cand.stats.storage.saves,
    medianCount,
    threshold
  )
  if (stSaves) rows.push(stSaves)
  // `storage.ops` is new; older reports may not have it.
  if (base.stats.storage.ops && cand.stats.storage.ops) {
    const stOps = diffMetric(
      scenarioLabel,
      "storage.ops",
      base.stats.storage.ops,
      cand.stats.storage.ops,
      medianCount,
      threshold
    )
    if (stOps) rows.push(stOps)
  }
  // Live footprint (post-delete) is newer still.
  if (base.stats.storage.liveBytes && cand.stats.storage.liveBytes) {
    const r = diffMetric(
      scenarioLabel,
      "storage.live",
      base.stats.storage.liveBytes,
      cand.stats.storage.liveBytes,
      medianBytes,
      threshold
    )
    if (r) rows.push(r)
  }
  if (base.stats.storage.liveEntries && cand.stats.storage.liveEntries) {
    const r = diffMetric(
      scenarioLabel,
      "storage.liveRec",
      base.stats.storage.liveEntries,
      cand.stats.storage.liveEntries,
      medianCount,
      threshold
    )
    if (r) rows.push(r)
  }

  return rows
}

// ── Rendering ──────────────────────────────────────────────────────────

const fmtPct = (n: number): string => {
  const sign = n > 0 ? "+" : ""
  return `${sign}${n.toFixed(1)}%`
}

const renderScenarioDiff = (
  scenario: string,
  rows: Row[],
  baseLabel: string,
  candLabel: string
): string => {
  const lines: string[] = []
  lines.push(``)
  lines.push(`═══ ${scenario}    ${baseLabel} → ${candLabel}`)

  // Column widths chosen so the absolute values + percentages line up.
  const widestMetric = Math.max(...rows.map(r => r.metric.length), 8)
  const widestBaseline = Math.max(...rows.map(r => r.fmt(r.baseline).length))
  const widestCandidate = Math.max(...rows.map(r => r.fmt(r.candidate).length))

  for (const r of rows) {
    const marker = r.isRegression ? " ✗" : r.isImprovement ? " ✓" : ""
    lines.push(
      `   ${r.metric.padEnd(widestMetric)} : ` +
        `${r.fmt(r.baseline).padStart(widestBaseline)} → ` +
        `${r.fmt(r.candidate).padStart(widestCandidate)}` +
        `  ${fmtPct(r.pctDelta).padStart(7)}` +
        marker
    )
  }

  return lines.join("\n")
}

// ── Main ───────────────────────────────────────────────────────────────

interface DiffArgs {
  baseline: string
  candidate: string
  threshold: number
  failOnRegression: boolean
}

const printHelp = (): void => {
  // eslint-disable-next-line no-console
  console.log(
    [
      `bench-diff: compare two JSON reports from automerge-repo-bench`,
      ``,
      `usage:`,
      `  pnpm bench:diff [--threshold 5] [--fail-on-regression]`,
      `                  <baseline.json> <candidate.json>`,
      ``,
      `  --threshold N         percent delta considered "noise"; deltas`,
      `                        beyond this are marked ✓ (better) or ✗ (worse).`,
      `                        Default 5%.`,
      `  --fail-on-regression  exit 1 if any metric regresses beyond threshold.`,
      ``,
      `examples:`,
      `  pnpm bench:diff results/v2.6.0.json results/v2.7.0.json`,
      `  pnpm bench:diff --threshold 10 --fail-on-regression base.json cand.json`,
    ].join("\n")
  )
}

const parseDiffArgs = (argv: string[]): DiffArgs => {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      threshold: { type: "string" },
      "fail-on-regression": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
    strict: true,
    allowPositionals: true,
  })

  if (values.help) {
    printHelp()
    process.exit(0)
  }

  if (positionals.length !== 2) {
    console.error(
      `error: expected exactly two positional arguments (baseline, candidate)`
    )
    printHelp()
    process.exit(2)
  }

  const thresholdRaw = values.threshold as string | undefined
  const threshold = thresholdRaw ? Number(thresholdRaw) : 5
  if (!Number.isFinite(threshold) || threshold < 0) {
    console.error(`error: --threshold must be a non-negative number`)
    process.exit(2)
  }

  return {
    baseline: positionals[0],
    candidate: positionals[1],
    threshold,
    failOnRegression:
      (values["fail-on-regression"] as boolean | undefined) ?? false,
  }
}

const labelFor = (r: ReportJSON, path: string): string => {
  if (r.meta.tag) return r.meta.tag
  if (r.meta.automergeRepoVersion) return `v${r.meta.automergeRepoVersion}`
  return path.split("/").pop()?.replace(/\.json$/, "") ?? path
}

const main = async (argv: string[]): Promise<void> => {
  const args = parseDiffArgs(argv)

  const [baseRaw, candRaw] = await Promise.all([
    fs.readFile(args.baseline, "utf8"),
    fs.readFile(args.candidate, "utf8"),
  ])
  const base = JSON.parse(baseRaw) as ReportJSON
  const cand = JSON.parse(candRaw) as ReportJSON

  const baseLabel = labelFor(base, args.baseline)
  const candLabel = labelFor(cand, args.candidate)

  // eslint-disable-next-line no-console
  console.log(
    `# bench-diff: ${baseLabel} → ${candLabel}  (threshold ±${args.threshold}%)`
  )
  // Surface the bench-tool commit on each side. Mismatched bench
  // SHAs (or either side dirty) are a flag that the diff is partly
  // measuring harness drift, not just the system under test.
  const fmtGit = (r: ReportJSON): string => {
    const g = r.meta.benchGit
    if (!g) return "unknown"
    return `${g.sha}${g.dirty ? "-dirty" : ""}`
  }
  const baseGit = fmtGit(base)
  const candGit = fmtGit(cand)
  if (baseGit !== "unknown" || candGit !== "unknown") {
    const warn =
      baseGit !== candGit ||
      base.meta.benchGit?.dirty ||
      cand.meta.benchGit?.dirty
        ? "  ⚠ bench-tool changed between runs"
        : ""
    // eslint-disable-next-line no-console
    console.log(`# bench-tool: ${baseGit} → ${candGit}${warn}`)
  }

  let regressions = 0
  let improvements = 0
  let totalRows = 0

  // Iterate scenarios in the union of both reports. Scenarios missing
  // on either side print a note.
  const scenarioKey = (s: ScenarioJSON): string =>
    `${s.workload}|${s.topology}|${normalizedSyncMode(s)}`

  const seen = new Set<string>()
  for (const baseScenario of base.scenarios) {
    seen.add(scenarioKey(baseScenario))
    const candScenario = findScenario(
      cand,
      baseScenario.workload,
      baseScenario.topology,
      normalizedSyncMode(baseScenario)
    )
    if (!candScenario) {
      // eslint-disable-next-line no-console
      console.log(
        `\n--- ${scenarioLabelFor(baseScenario)}: present in baseline only`
      )
      continue
    }
    const rows = diffScenario(baseScenario, candScenario, args.threshold)
    if (rows.length === 0) continue
    totalRows += rows.length
    regressions += rows.filter(r => r.isRegression).length
    improvements += rows.filter(r => r.isImprovement).length
    // eslint-disable-next-line no-console
    console.log(
      renderScenarioDiff(
        scenarioLabelFor(baseScenario),
        rows,
        baseLabel,
        candLabel
      )
    )
  }
  for (const candScenario of cand.scenarios) {
    if (seen.has(scenarioKey(candScenario))) continue
    // eslint-disable-next-line no-console
    console.log(
      `\n--- ${scenarioLabelFor(candScenario)}: present in candidate only`
    )
  }

  // eslint-disable-next-line no-console
  console.log(``)
  // eslint-disable-next-line no-console
  console.log(
    `summary: ${totalRows} metrics compared  ` +
      `regressions=${regressions}  improvements=${improvements}`
  )

  if (args.failOnRegression && regressions > 0) {
    process.exit(1)
  }
}

main(process.argv.slice(2)).catch(err => {
  console.error(err)
  process.exit(1)
})
