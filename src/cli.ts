/**
 * Command-line entry point for `automerge-repo-bench`.
 *
 * The bench is decoupled from any particular version of
 * `@automerge/automerge-repo`. Whichever version is installed in this
 * repo's `node_modules` is what gets exercised; the runner records
 * the resolved version in the JSON report so cross-version runs are
 * unambiguous.
 *
 * Typical workflow for comparing versions:
 *
 *   pnpm install @automerge/automerge-repo@2.6.0
 *   pnpm bench --tag v2.6.0 --report-json results/v2.6.0.json
 *
 *   pnpm install @automerge/automerge-repo@2.7.0
 *   pnpm bench --tag v2.7.0 --report-json results/v2.7.0.json
 *
 *   pnpm bench:diff results/v2.6.0.json results/v2.7.0.json
 *
 * To benchmark an unreleased / local branch, link it instead:
 *
 *   pnpm link ../path/to/automerge-repo/packages/automerge-repo
 *   pnpm bench --tag my-branch
 *
 * Example invocations:
 *
 *   pnpm bench                                # default battery, 3 iter + 1 warmup
 *   pnpm bench --workloads deepHistory
 *   pnpm bench --document /path/to/my-doc.am --iterations 5
 *   pnpm bench --document a.am --document b.am --topologies direct
 *   pnpm bench --report-json results.json
 *   pnpm bench --document my-doc.am --no-synthetic
 *
 * All knobs also exist as env vars (BENCH_*) — see `parseCli()`.
 */

import { parseArgs } from "node:util"
import { execFileSync } from "node:child_process"
import * as fs from "node:fs/promises"
import * as path from "node:path"
import { fileURLToPath } from "node:url"

import * as automergeRepoApi from "@automerge/automerge-repo"

import {
  runMatrix,
  type MatrixReport,
  type ScenarioSpec,
} from "./harness.js"
import { renderReport, renderScenario, reportToJson } from "./reporter.js"
import {
  bigCommitWorkload,
  deepHistoryWorkload,
  partialSyncWorkload,
  replayDocumentWorkload,
  wideCollabWorkload,
  type Workload,
} from "./workloads.js"
import type { SyncMode, TopologyConfig, TopologyName } from "./topologies.js"

// ── Arg parsing ────────────────────────────────────────────────────────

interface ParsedArgs {
  iterations: number
  warmup: number
  workloads: Set<string>
  topologies: TopologyName[]
  /**
   * Sync engines to exercise. May be `null` to mean "auto" — use both
   * classic and subduction when the linked `automerge-repo` exports
   * `initSubduction`, classic-only otherwise. An explicit value forces
   * the listed modes and errors out if any of them can't be honored
   * by the linked package.
   */
  syncModes: SyncMode[] | null
  documents: string[]
  noSynthetic: boolean
  reportJson: string | null
  tag: string | null
  // Workload sizing
  bigBytes: number
  wideWriters: number
  wideChanges: number
  deepChanges: number
  followUpEdits: number
  partialInitialChanges: number
  partialOfflineChanges: number
  // Topology sizing
  starReaders: number
  lineRelays: number
}

const parseIntEnv = (
  name: string,
  fallback: number,
  override?: string
): number => {
  const raw = override ?? process.env[name]
  if (!raw) return fallback
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

const ALL_WORKLOADS = [
  "bigCommit",
  "wideCollab",
  "deepHistory",
  "partialSync",
] as const
const ALL_TOPOLOGIES: TopologyName[] = ["direct", "star", "line"]
const ALL_SYNC_MODES: SyncMode[] = ["classic", "subduction"]

const parseCli = (argv: string[]): ParsedArgs => {
  const { values } = parseArgs({
    args: argv,
    options: {
      iterations: { type: "string" },
      warmup: { type: "string" },
      workloads: { type: "string" },
      topologies: { type: "string" },
      "sync-modes": { type: "string" },
      document: { type: "string", multiple: true },
      "no-synthetic": { type: "boolean" },
      "report-json": { type: "string" },
      tag: { type: "string" },
      "big-bytes": { type: "string" },
      "wide-writers": { type: "string" },
      "wide-changes": { type: "string" },
      "deep-changes": { type: "string" },
      "follow-up-edits": { type: "string" },
      "partial-initial-changes": { type: "string" },
      "partial-offline-changes": { type: "string" },
      "star-readers": { type: "string" },
      "line-relays": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
    strict: true,
    allowPositionals: false,
  })

  if (values.help) {
    printHelp()
    process.exit(0)
  }

  const workloadsRaw =
    (values.workloads as string | undefined) ?? process.env.BENCH_WORKLOADS
  const topologiesRaw =
    (values.topologies as string | undefined) ?? process.env.BENCH_TOPOLOGIES

  const workloads = new Set<string>(
    workloadsRaw
      ? workloadsRaw
          .split(",")
          .map(s => s.trim())
          .filter(Boolean)
      : ALL_WORKLOADS
  )
  const topologies = (workloadsRaw && !topologiesRaw
    ? ALL_TOPOLOGIES
    : topologiesRaw
      ? topologiesRaw
          .split(",")
          .map(s => s.trim() as TopologyName)
          .filter(t => ALL_TOPOLOGIES.includes(t))
      : ALL_TOPOLOGIES) as TopologyName[]

  const syncModesRaw =
    (values["sync-modes"] as string | undefined) ?? process.env.BENCH_SYNC_MODES
  let syncModes: SyncMode[] | null
  if (syncModesRaw) {
    const parsed = syncModesRaw
      .split(",")
      .map(s => s.trim())
      .filter(Boolean)
    for (const m of parsed) {
      if (!ALL_SYNC_MODES.includes(m as SyncMode)) {
        throw new Error(
          `unknown --sync-modes value: '${m}' (allowed: ${ALL_SYNC_MODES.join(", ")})`
        )
      }
    }
    syncModes = parsed as SyncMode[]
  } else {
    syncModes = null
  }

  const docs =
    (values.document as string[] | undefined) ??
    (process.env.BENCH_DOCUMENTS
      ? process.env.BENCH_DOCUMENTS.split(",")
          .map(s => s.trim())
          .filter(Boolean)
      : [])

  return {
    iterations: parseIntEnv(
      "BENCH_ITERATIONS",
      3,
      values.iterations as string | undefined
    ),
    warmup: parseIntEnv("BENCH_WARMUP", 1, values.warmup as string | undefined),
    workloads,
    topologies,
    syncModes,
    documents: docs,
    noSynthetic:
      (values["no-synthetic"] as boolean | undefined) ??
      process.env.BENCH_NO_SYNTHETIC === "1",
    reportJson:
      (values["report-json"] as string | undefined) ??
      process.env.BENCH_REPORT_JSON ??
      null,
    tag: (values.tag as string | undefined) ?? process.env.BENCH_TAG ?? null,
    bigBytes: parseIntEnv(
      "BENCH_BIG_BYTES",
      2_000_000,
      values["big-bytes"] as string | undefined
    ),
    wideWriters: parseIntEnv(
      "BENCH_WIDE_WRITERS",
      5,
      values["wide-writers"] as string | undefined
    ),
    wideChanges: parseIntEnv(
      "BENCH_WIDE_CHANGES",
      200,
      values["wide-changes"] as string | undefined
    ),
    deepChanges: parseIntEnv(
      "BENCH_DEEP_CHANGES",
      2_000,
      values["deep-changes"] as string | undefined
    ),
    followUpEdits: parseIntEnv(
      "BENCH_FOLLOW_UP_EDITS",
      0,
      values["follow-up-edits"] as string | undefined
    ),
    partialInitialChanges: parseIntEnv(
      "BENCH_PARTIAL_INITIAL_CHANGES",
      2_000,
      values["partial-initial-changes"] as string | undefined
    ),
    partialOfflineChanges: parseIntEnv(
      "BENCH_PARTIAL_OFFLINE_CHANGES",
      200,
      values["partial-offline-changes"] as string | undefined
    ),
    starReaders: parseIntEnv(
      "BENCH_STAR_READERS",
      5,
      values["star-readers"] as string | undefined
    ),
    lineRelays: parseIntEnv(
      "BENCH_LINE_RELAYS",
      3,
      values["line-relays"] as string | undefined
    ),
  }
}

const printHelp = (): void => {
  // eslint-disable-next-line no-console
  console.log(
    [
      `automerge-repo-bench`,
      ``,
      `usage:`,
      `  pnpm bench [--iterations N] [--warmup N] [--tag <label>]`,
      `             [--workloads bigCommit,wideCollab,deepHistory]`,
      `             [--topologies direct,star,line]`,
      `             [--sync-modes classic,subduction]`,
      `             [--document path/to/doc.am]+`,
      `             [--no-synthetic]`,
      `             [--report-json results.json]`,
      ``,
      `workload sizing:`,
      `  --big-bytes N                  big-commit payload bytes (default 2_000_000)`,
      `  --wide-writers N               concurrent writers (default 5)`,
      `  --wide-changes N               changes per writer (default 200)`,
      `  --deep-changes N               edits in deep-history (default 2_000)`,
      `  --follow-up-edits N            edits applied after loading each document`,
      `  --partial-initial-changes N    initial changes before partial-sync reader connects (default 2_000)`,
      `  --partial-offline-changes N    changes added while partial-sync reader is offline (default 200)`,
      ``,
      `topology sizing:`,
      `  --star-readers N     readers in star (default 5)`,
      `  --line-relays N      relays in line (default 3)`,
      ``,
      `sync engine selection:`,
      `  --sync-modes classic,subduction`,
      `      Which sync engine(s) to drive each scenario through.`,
      `      Default: 'classic,subduction' when the linked automerge-repo`,
      `      exports initSubduction (subduction-line releases), 'classic'`,
      `      otherwise. Each scenario is run once per selected mode, and`,
      `      JSON reports tag every scenario with its mode for cross-mode`,
      `      diffs.`,
      ``,
      `comparing versions:`,
      `  pnpm install @automerge/automerge-repo@X.Y.Z`,
      `  pnpm bench --tag X.Y.Z --report-json results/X.Y.Z.json`,
      `  ... repeat for other versions ...`,
      `  pnpm bench:diff results/A.json results/B.json`,
      ``,
      `Every flag also has a BENCH_* env-var equivalent.`,
    ].join("\n")
  )
}

// ── Resolve installed automerge-repo version ───────────────────────────

/**
 * Find the version of `@automerge/automerge-repo` that resolved in
 * this process. Older releases don't expose `./package.json` via the
 * package `exports` map, so we walk up from the installed directory
 * directly rather than relying on a resolver subpath.
 */
/**
 * Capture the git identity of the bench tool at run time. We resolve
 * the repo root from this file's location (not `process.cwd()`) so
 * the answer doesn't drift when the user invokes the bench from
 * somewhere else. Returns `undefined` if `git` is unavailable or the
 * checkout isn't a repo — both fine, just means the result JSON
 * won't carry a bench-side commit pin.
 */
const resolveBenchGit = (): MatrixReport["meta"]["benchGit"] => {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const candidates = [
    here, // src/
    path.resolve(here, ".."), // repo root when running compiled output
    path.resolve(here, "../.."), // safety net
  ]
  const run = (cwd: string, args: string[]): string =>
    execFileSync("git", args, {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
    }).trim()
  for (const cwd of candidates) {
    try {
      // First confirm we're actually inside a git work tree; this
      // throws if not, letting us fall through to the next candidate.
      run(cwd, ["rev-parse", "--is-inside-work-tree"])

      // `--porcelain` is empty iff the working tree is clean. We
      // sample it regardless of whether HEAD exists yet — a freshly
      // `git init`'d repo has no commits but can still have edits.
      const status = run(cwd, ["status", "--porcelain"])
      const dirty = status.length > 0

      // HEAD doesn't exist on a brand-new repo with no commits. We
      // surface that as the literal string "none" rather than a sha
      // so the field is still useful (and so callers can tell the
      // difference between "I had no git info" and "the repo is
      // pre-first-commit").
      let sha = "none"
      try {
        sha = run(cwd, ["rev-parse", "--short=7", "HEAD"])
      } catch {
        // no commits yet; leave as "none"
      }

      let branch: string | undefined
      try {
        const b = run(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])
        if (b) branch = b
      } catch {
        // detached HEAD or pre-first-commit; fine
      }

      return { sha, dirty, branch }
    } catch {
      // try next candidate
    }
  }
  return undefined
}

const resolveRepoVersion = async (): Promise<string | undefined> => {
  const candidates = [
    // pnpm / npm flat layout in the bench's own node_modules
    path.resolve("node_modules/@automerge/automerge-repo/package.json"),
    // also try alongside the CLI itself (rare but possible if linked
    // into a parent's tree)
    path.resolve(
      path.dirname(new URL(import.meta.url).pathname),
      "../node_modules/@automerge/automerge-repo/package.json"
    ),
  ]
  for (const candidate of candidates) {
    try {
      const text = await fs.readFile(candidate, "utf8")
      const json = JSON.parse(text) as { version?: string }
      if (json.version) return json.version
    } catch {
      // try next candidate
    }
  }
  return undefined
}

// ── Scenario assembly ──────────────────────────────────────────────────

const buildSyntheticScenarios = (
  args: ParsedArgs,
  syncModes: SyncMode[]
): ScenarioSpec[] => {
  if (args.noSynthetic) return []

  const workloads: Workload[] = []
  if (args.workloads.has("bigCommit")) {
    workloads.push(bigCommitWorkload({ bodyBytes: args.bigBytes }))
  }
  if (args.workloads.has("wideCollab")) {
    workloads.push(
      wideCollabWorkload({
        writers: args.wideWriters,
        changesPerWriter: args.wideChanges,
      })
    )
  }
  if (args.workloads.has("deepHistory")) {
    workloads.push(deepHistoryWorkload({ changes: args.deepChanges }))
  }
  if (args.workloads.has("partialSync")) {
    workloads.push(
      partialSyncWorkload({
        initialChanges: args.partialInitialChanges,
        offlineChanges: args.partialOfflineChanges,
      })
    )
  }

  const topoCfg: TopologyConfig = {
    starReaders: args.starReaders,
    lineRelays: args.lineRelays,
  }

  // Group by sync-mode on the outside so the run log reads as
  // "all classic scenarios, then all subduction scenarios" rather
  // than interleaving — easier to scan when looking for protocol
  // anomalies, and the per-iteration warmups stay co-located.
  const out: ScenarioSpec[] = []
  for (const syncMode of syncModes) {
    for (const w of workloads) {
      for (const t of args.topologies) {
        out.push({
          workload: w,
          topology: t,
          syncMode,
          topologyConfig: topoCfg,
        })
      }
    }
  }
  return out
}

const buildDocumentScenarios = (
  args: ParsedArgs,
  syncModes: SyncMode[]
): ScenarioSpec[] => {
  if (args.documents.length === 0) return []

  const fileCache = new Map<string, Uint8Array>()
  const topoCfg: TopologyConfig = {
    starReaders: args.starReaders,
    lineRelays: args.lineRelays,
  }

  const out: ScenarioSpec[] = []
  for (const syncMode of syncModes) {
    for (const docPath of args.documents) {
      const workload = replayDocumentWorkload({
        path: docPath,
        followUpEdits: args.followUpEdits,
        cache: fileCache,
      })
      for (const t of args.topologies) {
        out.push({
          workload,
          topology: t,
          syncMode,
          topologyConfig: topoCfg,
        })
      }
    }
  }
  return out
}

// ── Main ───────────────────────────────────────────────────────────────

export const main = async (argv: string[]): Promise<void> => {
  const args = parseCli(argv)

  // Validate document paths up front so a typo fails fast rather
  // than after a multi-minute synthetic battery.
  for (const docPath of args.documents) {
    try {
      await fs.access(docPath)
    } catch {
      console.error(
        `error: document not found: ${docPath} (cwd=${process.cwd()})`
      )
      process.exit(2)
    }
  }

  const automergeRepoVersion = await resolveRepoVersion()
  const benchGit = resolveBenchGit()

  // Print run header up front so long unattended runs have an
  // identifiable banner near the top of their logs.
  const benchGitLabel = benchGit
    ? `${benchGit.sha}${benchGit.dirty ? "-dirty" : ""}` +
      (benchGit.branch && benchGit.branch !== "HEAD"
        ? ` (${benchGit.branch})`
        : "")
    : "unknown"
  console.log(
    `# bench against @automerge/automerge-repo@${automergeRepoVersion ?? "unknown"}` +
      `  bench=${benchGitLabel}` +
      (args.tag ? `  tag=${args.tag}` : "")
  )

  // `initSubduction` only exists on the subduction-line releases.
  // Skip it gracefully when benching older versions that pre-date
  // the subduction feature.
  const maybeInitSubduction = (
    automergeRepoApi as { initSubduction?: () => Promise<void> }
  ).initSubduction
  const subductionAvailable = typeof maybeInitSubduction === "function"
  if (subductionAvailable) {
    await maybeInitSubduction!()
  }

  // Resolve sync-mode selection:
  //   - no flag → both modes when available, classic otherwise
  //   - explicit flag → honor verbatim, but error on subduction
  //     against a pre-subduction release so the user notices rather
  //     than silently getting empty results.
  let syncModes: SyncMode[]
  if (args.syncModes === null) {
    syncModes = subductionAvailable ? ["classic", "subduction"] : ["classic"]
  } else {
    syncModes = args.syncModes
    if (!subductionAvailable && syncModes.includes("subduction")) {
      console.error(
        `error: --sync-modes includes 'subduction' but the linked ` +
          `@automerge/automerge-repo (v${automergeRepoVersion ?? "unknown"}) ` +
          `does not export initSubduction. Use a subduction-line release ` +
          `or drop 'subduction' from --sync-modes.`
      )
      process.exit(2)
    }
  }
  console.log(`# sync-modes: ${syncModes.join(", ")}`)

  const scenarios = [
    ...buildSyntheticScenarios(args, syncModes),
    ...buildDocumentScenarios(args, syncModes),
  ]

  if (scenarios.length === 0) {
    console.error(
      `error: no scenarios selected (combine --workloads / --document / --topologies)`
    )
    process.exit(2)
  }

  const report = await runMatrix(scenarios, {
    iterations: args.iterations,
    warmup: args.warmup,
    automergeRepoVersion,
    benchGit,
    tag: args.tag ?? undefined,
    onScenario: s => {
      // eslint-disable-next-line no-console
      console.log(renderScenario(s))
    },
  })

  // Trailing summary so it's easy to grep for run metadata at the
  // end of long logs.
  // eslint-disable-next-line no-console
  console.log(``)
  // eslint-disable-next-line no-console
  console.log(
    renderReport({ ...report, scenarios: [] })
      .split("\n")
      .slice(0, 8)
      .join("\n")
  )

  if (args.reportJson) {
    const json = reportToJson(report)
    const outPath = path.resolve(args.reportJson)
    await fs.mkdir(path.dirname(outPath), { recursive: true })
    await fs.writeFile(outPath, JSON.stringify(json, null, 2))
    // eslint-disable-next-line no-console
    console.log(`\nJSON report written to ${outPath}`)
  }
}

// This file IS the CLI entry point — vite-node runs the top-level
// module body, so unconditionally invoke main(). Force-exit on
// success because subduction's heal-sync timers (per-doc backoff
// schedules) keep the event loop alive long after the bench is done;
// without an explicit exit, the process appears to hang at the
// prompt despite having printed every measurement.
main(process.argv.slice(2))
  .then(() => process.exit(0))
  .catch(err => {
    console.error(err)
    process.exit(1)
  })
