/**
 * One-off inspector that runs a single (workload × topology) scenario,
 * then dumps the per-prefix breakdown of every node's storage so we
 * can answer questions like "how big is the average fragment blob vs
 * the average loose-commit blob?" directly, instead of estimating.
 *
 * Usage:
 *   pnpm vite-node scripts/inspect-storage.ts -- \
 *     [--workload deepHistory|bigCommit|wideCollab|replayDocument] \
 *     [--topology direct|star|line] \
 *     [--deep-changes 500] \
 *     [--big-bytes 500000] \
 *     [--wide-writers 3] \
 *     [--wide-changes 50] \
 *     [--document /path/to/sample.am] \
 *     [--follow-up-edits 50]
 *
 * Output: one table per node showing the records bucketed by
 *   `<prefix-segment-1>/<prefix-segment-2>` with count, total bytes,
 *   mean/median/p95/min/max record size.
 */

import { parseArgs } from "node:util"
import * as fs from "node:fs/promises"

import * as automergeRepoApi from "@automerge/automerge-repo"

import {
  bigCommitWorkload,
  deepHistoryWorkload,
  wideCollabWorkload,
  replayDocumentWorkload,
  type Workload,
} from "../src/workloads.js"
import {
  buildDirect,
  buildLine,
  buildStar,
  type Topology,
  type TopologyName,
} from "../src/topologies.js"

interface Args {
  workload: string
  topology: TopologyName
  deepChanges: number
  bigBytes: number
  wideWriters: number
  wideChanges: number
  document?: string
  followUpEdits: number
  starReaders: number
  lineRelays: number
}

const parse = (): Args => {
  const { values } = parseArgs({
    options: {
      workload: { type: "string", default: "deepHistory" },
      topology: { type: "string", default: "direct" },
      "deep-changes": { type: "string", default: "500" },
      "big-bytes": { type: "string", default: "500000" },
      "wide-writers": { type: "string", default: "3" },
      "wide-changes": { type: "string", default: "50" },
      document: { type: "string" },
      "follow-up-edits": { type: "string", default: "50" },
      "star-readers": { type: "string", default: "3" },
      "line-relays": { type: "string", default: "2" },
    },
    allowPositionals: true,
    strict: false,
  })
  return {
    workload: values.workload as string,
    topology: values.topology as TopologyName,
    deepChanges: parseInt(values["deep-changes"] as string, 10),
    bigBytes: parseInt(values["big-bytes"] as string, 10),
    wideWriters: parseInt(values["wide-writers"] as string, 10),
    wideChanges: parseInt(values["wide-changes"] as string, 10),
    document: values.document as string | undefined,
    followUpEdits: parseInt(values["follow-up-edits"] as string, 10),
    starReaders: parseInt(values["star-readers"] as string, 10),
    lineRelays: parseInt(values["line-relays"] as string, 10),
  }
}

const buildWorkload = async (args: Args): Promise<Workload> => {
  switch (args.workload) {
    case "bigCommit":
      return bigCommitWorkload({ bodyBytes: args.bigBytes })
    case "wideCollab":
      return wideCollabWorkload({
        writers: args.wideWriters,
        changesPerWriter: args.wideChanges,
      })
    case "deepHistory":
      return deepHistoryWorkload({ changes: args.deepChanges })
    case "replayDocument": {
      if (!args.document) {
        throw new Error("--document is required for replayDocument")
      }
      await fs.access(args.document)
      return replayDocumentWorkload({
        path: args.document,
        followUpEdits: args.followUpEdits,
      })
    }
    default:
      throw new Error(`unknown workload: ${args.workload}`)
  }
}

const buildTopology = async (args: Args): Promise<Topology> => {
  switch (args.topology) {
    case "direct":
      return buildDirect()
    case "star":
      return buildStar({ starReaders: args.starReaders })
    case "line":
      return buildLine({ lineRelays: args.lineRelays })
    default:
      throw new Error(`unknown topology: ${args.topology}`)
  }
}

const fmtBytes = (n: number): string => {
  if (n < 1024) return `${n.toFixed(0)}B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KiB`
  return `${(n / 1024 / 1024).toFixed(2)}MiB`
}

const stats = (sizes: number[]): {
  min: number
  max: number
  mean: number
  median: number
  p95: number
} => {
  if (sizes.length === 0) {
    return { min: 0, max: 0, mean: 0, median: 0, p95: 0 }
  }
  const sorted = [...sizes].sort((a, b) => a - b)
  const sum = sorted.reduce((a, b) => a + b, 0)
  const idx = (q: number): number =>
    sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]
  return {
    min: sorted[0],
    max: sorted[sorted.length - 1],
    mean: sum / sorted.length,
    median: idx(0.5),
    p95: idx(0.95),
  }
}

const main = async (): Promise<void> => {
  const args = parse()

  // initSubduction is only present on the subduction line. Skip
  // gracefully on classic.
  const maybeInit = (
    automergeRepoApi as { initSubduction?: () => Promise<void> }
  ).initSubduction
  if (typeof maybeInit === "function") await maybeInit()

  const workload = await buildWorkload(args)
  const topology = await buildTopology(args)

  console.log(
    `# inspect-storage: workload=${args.workload} topology=${args.topology}`
  )

  try {
    await workload.run(topology)
    // Drain pending saves + compaction so we measure steady state.
    const allRepos = [
      ...topology.servers.map(s => s.repo),
      topology.writer.repo,
      ...topology.readers.map(r => r.repo),
    ]
    await Promise.allSettled(allRepos.map(r => r.flush()))
    await new Promise(r => setTimeout(r, 200))

    const nodes = [
      ...topology.servers.map(s => ({ label: s.label, adapter: s.adapter })),
      { label: topology.writer.label, adapter: topology.writer.adapter },
      ...topology.readers.map(r => ({ label: r.label, adapter: r.adapter })),
    ]

    const hexDump = (bytes: Uint8Array, max = 96): string => {
      const slice = bytes.slice(0, Math.min(max, bytes.length))
      const hex = Array.from(slice)
        .map(b => b.toString(16).padStart(2, "0"))
        .join(" ")
      const ascii = Array.from(slice)
        .map(b => (b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : "."))
        .join("")
      const tail = bytes.length > max ? ` … (+${bytes.length - max}B)` : ""
      return `${hex}\n      ascii: ${ascii}${tail}`
    }

    const sampleByPrefix = (
      adapter: { rawEntries(): IterableIterator<[string, Uint8Array]> | undefined },
      prefix: string
    ): { key: string; bytes: Uint8Array } | undefined => {
      const it = adapter.rawEntries()
      if (!it) return undefined
      for (const [k, v] of it) {
        if (k === prefix || k.startsWith(prefix + "/")) {
          return { key: k, bytes: v }
        }
      }
      return undefined
    }

    // Only the writer's storage is needed for the per-prefix sample;
    // the other nodes have identical content for fully-synced docs.
    const sampleNode = nodes.find(n => n.label === "writer") ?? nodes[0]

    for (const { label, adapter } of nodes) {
      const buckets = adapter.dumpByPrefix(2)
      if (!buckets) {
        console.log(`\n--- ${label}: adapter doesn't expose dumpByPrefix`)
        continue
      }
      const rows = [...buckets.entries()].sort((a, b) =>
        b[1].totalBytes - a[1].totalBytes
      )
      const totalBytes = rows.reduce((acc, r) => acc + r[1].totalBytes, 0)
      const totalCount = rows.reduce((acc, r) => acc + r[1].count, 0)
      console.log(
        `\n=== ${label}  (${totalCount} records, ${fmtBytes(totalBytes)})`
      )
      console.log(
        "  " +
          "prefix".padEnd(28) +
          "count".padStart(8) +
          "  " +
          "total".padStart(10) +
          "  " +
          "mean".padStart(8) +
          "  " +
          "median".padStart(8) +
          "  " +
          "p95".padStart(8) +
          "  " +
          "max".padStart(8)
      )
      for (const [prefix, b] of rows) {
        const s = stats(b.sizes)
        console.log(
          "  " +
            prefix.padEnd(28) +
            String(b.count).padStart(8) +
            "  " +
            fmtBytes(b.totalBytes).padStart(10) +
            "  " +
            fmtBytes(s.mean).padStart(8) +
            "  " +
            fmtBytes(s.median).padStart(8) +
            "  " +
            fmtBytes(s.p95).padStart(8) +
            "  " +
            fmtBytes(s.max).padStart(8)
        )
      }
    }

    // Hex dump of a single sample record per bucket so we can sniff
    // the codec. Pulled from one representative node so we don't spam.
    console.log(`\n--- sample records (from ${sampleNode.label}) ---`)
    const inspected = sampleNode.adapter.dumpByPrefix(2)
    if (inspected) {
      const orderedPrefixes = [...inspected.entries()]
        .sort((a, b) => b[1].totalBytes - a[1].totalBytes)
        .map(([p]) => p)
      for (const p of orderedPrefixes) {
        const sample = sampleByPrefix(sampleNode.adapter, p)
        if (!sample) continue
        console.log(`\n  ${p}   (${sample.bytes.length}B)`)
        console.log(`    key: ${sample.key}`)
        console.log(`    bytes: ${hexDump(sample.bytes, 128)}`)
      }
    }
  } finally {
    await topology.close()
  }
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
