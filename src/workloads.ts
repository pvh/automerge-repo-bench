/**
 * Workload implementations.
 *
 * Each workload is a self-contained scenario: it mutates the topology's
 * writer, optionally creates additional ephemeral writers (closed by
 * the harness), and waits for every reader to see the expected final
 * state. It reports per-phase wall-clock timings plus free-form
 * `notes` for the reporter.
 *
 * Workloads should *not* sample memory or storage — the harness does
 * that around the workload's `run()` call so before/after deltas are
 * meaningful.
 */

import { next as Automerge } from "@automerge/automerge"
import type {
  AnyDocumentId,
  DocHandle,
  Repo,
} from "@automerge/automerge-repo"
import * as fs from "node:fs/promises"

import { InMemoryStorageAdapter, pause } from "./instrumentation.js"
import {
  type ClientNode,
  type Node,
  type Topology,
  startClientNode,
} from "./topologies.js"

// ── Shared types ───────────────────────────────────────────────────────

export interface WorkloadResult {
  /** Wall-clock time, ms, broken out by phase. */
  phases: Record<string, number>
  /** Free-form scalars (e.g. final document length, byte counts). */
  notes: Record<string, string | number>
}

export interface WorkloadOutput {
  result: WorkloadResult
  /** Extra nodes the workload spun up; the harness closes them. */
  extra: Node[]
}

export interface Workload {
  name: string
  /** Optional human-readable parameters (for reporters). */
  describe?(): Record<string, string | number>
  run(topology: Topology): Promise<WorkloadOutput>
}

// ── Helper: wait-until ─────────────────────────────────────────────────

/**
 * Poll `read()` until `predicate(value)` is true, with a hard timeout.
 * The default 20 ms interval is short enough not to dominate fast
 * scenarios but loose enough that polling cost is dwarfed by actual
 * sync work.
 */
export const waitForValue = async <T>(
  read: () => T | undefined | Promise<T | undefined>,
  predicate: (v: T) => boolean,
  timeoutMs: number,
  intervalMs = 20
): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const v = await read()
    if (v !== undefined && predicate(v)) return
    await pause(intervalMs)
  }
  throw new Error(`waitForValue timed out after ${timeoutMs}ms`)
}

/**
 * `Repo.find` that tolerates a transient "unavailable" state.
 *
 * Classic sync attaches the reader to a hub that already holds — or
 * can immediately request — the writer's state, so a freshly-created
 * doc resolves on first lookup. Subduction announces docs by pushing
 * commits from the writer's local store: if a reader queries before
 * that push has reached the hub, the source briefly reports
 * "unavailable", which is enough to make plain `repo.find()` reject.
 * Polling `findWithProgress` instead keeps us in the state machine
 * until the doc actually arrives (or a real timeout fires).
 */
export const findWhenReady = async <T>(
  repo: Repo,
  url: AnyDocumentId,
  timeoutMs = 60_000,
  intervalMs = 50
): Promise<DocHandle<T>> => {
  const progress = repo.findWithProgress<T>(url)
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const s = progress.peek()
    if (s.state === "ready") return s.handle
    await pause(intervalMs)
  }
  throw new Error(`findWhenReady(${url}) timed out after ${timeoutMs}ms`)
}

// ── Workload: bigCommit ────────────────────────────────────────────────

export interface BigCommitConfig {
  /** Size of the binary payload in bytes. */
  bodyBytes: number
}

export const bigCommitWorkload = (cfg: BigCommitConfig): Workload => ({
  name: "bigCommit",
  describe: () => ({ bodyBytes: cfg.bodyBytes }),
  async run(topology) {
    const { writer, readers } = topology
    type Doc = { blob: Uint8Array }

    const blob = new Uint8Array(cfg.bodyBytes)
    // Touch every page so Node doesn't lazily fault them in during
    // the timed section.
    for (let i = 0; i < blob.length; i += 4096) blob[i] = (i & 0xff) | 1

    const phases: Record<string, number> = {}

    const tCreate0 = performance.now()
    const handle = writer.repo.create<Doc>()
    handle.change(d => {
      d.blob = blob
    })
    phases.writeApply = performance.now() - tCreate0

    // Drain the writer's debounced save before the readers' find calls
    // race subduction's first sync. In classic sync this is a near
    // no-op (sync messages flow inline); in subduction it bounds the
    // window during which a reader could see an empty/announce-only
    // version of the doc and would have to fall back on heal-sync.
    await writer.repo.flush()

    const tProp0 = performance.now()
    const readerHandles = await Promise.all(
      readers.map(r => findWhenReady<Doc>(r.repo, handle.url, 5 * 60_000))
    )
    await Promise.all(
      readerHandles.map(rh =>
        waitForValue(
          () => rh.doc()?.blob?.byteLength,
          v => v === cfg.bodyBytes,
          5 * 60_000,
          50
        )
      )
    )
    phases.propagation = performance.now() - tProp0

    return {
      result: {
        phases,
        notes: { bodyBytes: cfg.bodyBytes, readers: readers.length },
      },
      extra: [],
    }
  },
})

// ── Workload: wideCollab ───────────────────────────────────────────────

export interface WideCollabConfig {
  /** Total writers (including topology.writer). >= 1. */
  writers: number
  /** Changes each writer applies. */
  changesPerWriter: number
}

export const wideCollabWorkload = (cfg: WideCollabConfig): Workload => ({
  name: "wideCollab",
  describe: () => ({
    writers: cfg.writers,
    changesPerWriter: cfg.changesPerWriter,
  }),
  async run(topology) {
    const { writer, readers, servers } = topology
    type Doc = { counters: Record<string, number> }

    const writerCount = Math.max(1, cfg.writers)
    const writers: ClientNode[] = [writer]
    const writerHub = servers[0].url
    for (let i = 1; i < writerCount; i++) {
      writers.push(
        startClientNode(`writer${i}`, writerHub, undefined, topology.syncMode)
      )
    }

    const phases: Record<string, number> = {}

    const tSeed0 = performance.now()
    const seedHandle = writers[0].repo.create<Doc>()
    seedHandle.change(d => {
      d.counters = {}
    })
    phases.seed = performance.now() - tSeed0

    const tFind0 = performance.now()
    const writerHandles = [
      seedHandle,
      ...(await Promise.all(
        writers
          .slice(1)
          .map(w => findWhenReady<Doc>(w.repo, seedHandle.url, 5 * 60_000))
      )),
    ]
    const readerHandles = await Promise.all(
      readers.map(r => findWhenReady<Doc>(r.repo, seedHandle.url, 5 * 60_000))
    )
    phases.findAll = performance.now() - tFind0

    const tWrite0 = performance.now()
    const writerKeys = writers.map((_, i) => `w${i}`)
    await Promise.all(
      writerHandles.map((h, i) => {
        const key = writerKeys[i]
        // setImmediate splits work across micro-task batches so every
        // writer makes progress concurrently rather than the first
        // monopolizing the event loop.
        return new Promise<void>(resolve => {
          setImmediate(() => {
            for (let j = 1; j <= cfg.changesPerWriter; j++) {
              h.change(d => {
                d.counters[key] = j
              })
            }
            resolve()
          })
        })
      })
    )
    phases.writeApply = performance.now() - tWrite0

    const tProp0 = performance.now()
    const allConverged = (h: { doc: () => Doc | undefined }): boolean => {
      const d = h.doc()
      if (!d || !d.counters) return false
      return writerKeys.every(k => d.counters[k] === cfg.changesPerWriter)
    }
    await Promise.all([
      ...writerHandles.map(h =>
        waitForValue(() => h.doc(), () => allConverged(h), 5 * 60_000, 50)
      ),
      ...readerHandles.map(h =>
        waitForValue(() => h.doc(), () => allConverged(h), 5 * 60_000, 50)
      ),
    ])
    phases.propagation = performance.now() - tProp0

    return {
      result: {
        phases,
        notes: {
          writers: writerCount,
          changesPerWriter: cfg.changesPerWriter,
          readers: readers.length,
        },
      },
      extra: writers.slice(1),
    }
  },
})

// ── Workload: deepHistory ──────────────────────────────────────────────

export interface DeepHistoryConfig {
  /** Total edits (≈ keystrokes). */
  changes: number
}

export const deepHistoryWorkload = (cfg: DeepHistoryConfig): Workload => ({
  name: "deepHistory",
  describe: () => ({ changes: cfg.changes }),
  async run(topology) {
    const { writer, readers } = topology
    type Doc = { text: string; n: number }

    const phases: Record<string, number> = {}

    const handle = writer.repo.create<Doc>()
    handle.change(d => {
      d.text = ""
      d.n = 0
    })

    const tFind0 = performance.now()
    const readerHandles = await Promise.all(
      readers.map(r => findWhenReady<Doc>(r.repo, handle.url, 5 * 60_000))
    )
    phases.findAll = performance.now() - tFind0

    const tWrite0 = performance.now()
    const N = cfg.changes
    const ALPHA =
      "the quick brown fox jumps over the lazy dog 0123456789 .,;!?"
    for (let i = 0; i < N; i++) {
      const ch = ALPHA[i % ALPHA.length]
      handle.change(d => {
        d.text = d.text + ch
        d.n = i + 1
        // Periodic backspace + retype mimics real editing rhythm and
        // exercises the txn-merging code paths.
        if (i % 47 === 46 && d.text.length > 2) {
          d.text = d.text.slice(0, -1)
          d.text = d.text + ch
        }
      })
    }
    phases.writeApply = performance.now() - tWrite0

    const finalN = handle.doc()?.n
    const finalLen = handle.doc()?.text.length ?? 0

    const tProp0 = performance.now()
    await Promise.all(
      readerHandles.map(rh =>
        waitForValue(
          () => rh.doc()?.n,
          v => v === finalN,
          5 * 60_000,
          50
        )
      )
    )
    phases.propagation = performance.now() - tProp0

    return {
      result: {
        phases,
        notes: { changes: N, finalLen, readers: readers.length },
      },
      extra: [],
    }
  },
})

// ── Workload: partialSync ──────────────────────────────────────────────

export interface PartialSyncConfig {
  /** Changes written to the doc before any reader has joined. */
  initialChanges: number
  /** Changes written while the reader is "offline" (disconnected). */
  offlineChanges: number
}

/**
 * Models the "reader is partially caught up, then catches up the rest"
 * scenario that fragment-aware sync protocols are designed for.
 *
 *   1. Writer makes `initialChanges` edits.
 *   2. A reader joins, syncs to caught-up state, then disconnects.
 *   3. Writer makes `offlineChanges` more edits while the reader is gone.
 *   4. A new reader instance — pointed at the *same* on-disk storage as
 *      the first one, so it discovers the partially-synced doc on
 *      startup — connects and finishes catching up.
 *
 * `incrementalSync` is the headline: how cheap is it to catch up the
 * delta between two known states? With fragment-aware sync we'd expect
 * the reader to fetch only the new fragments rather than re-shipping
 * the whole history.
 */
export const partialSyncWorkload = (cfg: PartialSyncConfig): Workload => ({
  name: "partialSync",
  describe: () => ({
    initialChanges: cfg.initialChanges,
    offlineChanges: cfg.offlineChanges,
  }),
  async run(topology) {
    const { writer, servers } = topology
    type Doc = { text: string; n: number }

    // We deliberately leave the topology's pre-built reader alive —
    // our measurements run over our *own* lifecycle-managed readers
    // (in `extra`), and the topology reader's storage gets counted
    // alongside ours. Closing it mid-workload causes spurious
    // double-close + handshake-races we don't want to debug here.
    const hubUrl = servers[0].url
    const phases: Record<string, number> = {}

    // Phase 0: writer accumulates the initial doc body. We don't time
    // this — it's setup state for the actual sync phases that follow.
    const handle = writer.repo.create<Doc>()
    handle.change(d => {
      d.text = ""
      d.n = 0
    })
    for (let i = 0; i < cfg.initialChanges; i++) {
      handle.change(d => {
        d.text = d.text + "x"
        d.n = i + 1
      })
    }

    // Phase 1: cold reader joins and syncs to the writer's current
    // state. This is the baseline "full catch-up from zero" cost we
    // want to compare incrementalSync against.
    const sharedStorage = new InMemoryStorageAdapter()
    const reader1 = startClientNode(
      "reader-cold",
      hubUrl,
      () => sharedStorage,
      topology.syncMode
    )
    const t1 = performance.now()
    const handle1 = await findWhenReady<Doc>(
      reader1.repo,
      handle.url,
      5 * 60_000
    )
    await waitForValue(
      () => handle1.doc()?.n,
      v => v === cfg.initialChanges,
      5 * 60_000,
      50
    )
    phases.initialSync = performance.now() - t1

    // Disconnect: tear down the reader's Repo but keep its storage
    // around so the next reader can resume from it.
    await reader1.close()

    // Phase 2: writer adds more changes while the reader is gone.
    // Times the local write loop (no network involved); useful as a
    // sanity check that scale-up didn't regress the bare write path.
    const tOff = performance.now()
    for (let i = 0; i < cfg.offlineChanges; i++) {
      handle.change(d => {
        d.text = d.text + "y"
        d.n = cfg.initialChanges + i + 1
      })
    }
    phases.offlineWrite = performance.now() - tOff

    // Phase 3: a fresh reader, but with the *same* underlying storage
    // as reader1, comes online. It already has the initialChanges
    // history persisted; it should only need to fetch the offline
    // delta. This is the metric the fragment architecture is designed
    // to move.
    const reader2 = startClientNode(
      "reader-warm",
      hubUrl,
      () => sharedStorage,
      topology.syncMode
    )
    const t2 = performance.now()
    const handle2 = await findWhenReady<Doc>(
      reader2.repo,
      handle.url,
      5 * 60_000
    )
    const targetN = cfg.initialChanges + cfg.offlineChanges
    await waitForValue(
      () => handle2.doc()?.n,
      v => v === targetN,
      5 * 60_000,
      50
    )
    phases.incrementalSync = performance.now() - t2

    return {
      result: {
        phases,
        notes: {
          initialChanges: cfg.initialChanges,
          offlineChanges: cfg.offlineChanges,
          finalN: handle.doc()?.n ?? 0,
        },
      },
      // Both readers go in `extra` so the harness sees their storage
      // counters; reader1 is already closed but its in-memory storage
      // counts are still meaningful (they represent the initial-sync
      // persistence cost).
      extra: [reader1, reader2],
    }
  },
})

// ── Workload: replayDocument (real-document benchmark) ─────────────────

export interface ReplayDocumentConfig {
  /** Path to an Automerge binary (`Automerge.save()` output). */
  path: string
  /** Additional edits to apply *after* the document is loaded. */
  followUpEdits?: number
  /**
   * Cache loaded files across iterations. Loading a multi-MB `.am`
   * from disk is itself measurable; we don't want to count it inside
   * the workload's timing.
   */
  cache?: Map<string, Uint8Array>
}

/**
 * Lazy-load the file once (using the optional shared cache) and
 * return the bytes. Reading happens *outside* the timed section by
 * design — call this once per workload-config in your driver code.
 */
export const loadDocumentBytes = async (
  path: string,
  cache?: Map<string, Uint8Array>
): Promise<Uint8Array> => {
  if (cache?.has(path)) return cache.get(path)!
  const buf = await fs.readFile(path)
  const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
  cache?.set(path, bytes)
  return bytes
}

export const replayDocumentWorkload = (
  cfg: ReplayDocumentConfig
): Workload => ({
  name: `replayDocument:${cfg.path.split("/").pop() ?? cfg.path}`,
  describe: () => ({
    path: cfg.path,
    followUpEdits: cfg.followUpEdits ?? 0,
  }),
  async run(topology) {
    const { writer, readers } = topology

    const bytes = await loadDocumentBytes(cfg.path, cfg.cache)
    const sizeBytes = bytes.byteLength

    // Reference doc: lets us extract a schema-independent convergence
    // predicate (matching heads) regardless of the loaded document
    // shape.
    const refDoc = Automerge.load<Record<string, unknown>>(bytes)
    const refHeads = Automerge.getHeads(refDoc)
    const refChangeCount = Automerge.getAllChanges(refDoc).length
    const refDocSize = Automerge.save(refDoc).byteLength

    const phases: Record<string, number> = {}

    const t0 = performance.now()
    const handle = writer.repo.import<Record<string, unknown>>(bytes)
    // Wait for the imported handle to be ready before measuring
    // propagation, so the initial-sync number is the cost of shipping
    // bytes to peers, not local create+ready.
    await handle.whenReady()
    phases.import = performance.now() - t0

    const tProp0 = performance.now()
    const readerHandles: Array<DocHandle<Record<string, unknown>>> =
      await Promise.all(
        readers.map(r =>
          findWhenReady<Record<string, unknown>>(r.repo, handle.url, 5 * 60_000)
        )
      )
    // Convergence: every reader's doc has the same heads as the
    // reference doc. Comparing heads is the only schema-independent
    // way to confirm we've fully synced an arbitrary document.
    const headsMatch = (h: {
      doc: () => Record<string, unknown> | undefined
    }): boolean => {
      const d = h.doc()
      if (!d) return false
      const heads = Automerge.getHeads(d as Automerge.Doc<unknown>)
      if (heads.length !== refHeads.length) return false
      const set = new Set(refHeads)
      return heads.every(x => set.has(x))
    }
    await Promise.all(
      readerHandles.map(h =>
        waitForValue(() => h.doc(), () => headsMatch(h), 5 * 60_000, 50)
      )
    )
    phases.initialSync = performance.now() - tProp0

    // Optional follow-up edits to measure incremental sync cost on
    // top of the loaded history. We write to a single benchmark-only
    // key (with an unlikely-to-collide name) so we don't touch the
    // doc's existing schema.
    const followUpEdits = cfg.followUpEdits ?? 0
    const BENCH_KEY = "__bench_followup_n__"
    if (followUpEdits > 0) {
      const tWrite0 = performance.now()
      for (let i = 0; i < followUpEdits; i++) {
        handle.change((d: Record<string, unknown>) => {
          d[BENCH_KEY] = i + 1
        })
      }
      phases.followUpApply = performance.now() - tWrite0

      const tProp1 = performance.now()
      await Promise.all(
        readerHandles.map(h =>
          waitForValue(
            () => h.doc()?.[BENCH_KEY] as number | undefined,
            v => v === followUpEdits,
            5 * 60_000,
            50
          )
        )
      )
      phases.followUpSync = performance.now() - tProp1
    }

    return {
      result: {
        phases,
        notes: {
          path: cfg.path,
          fileBytes: sizeBytes,
          savedBytes: refDocSize,
          changes: refChangeCount,
          followUpEdits,
          readers: readers.length,
        },
      },
      extra: [],
    }
  },
})
