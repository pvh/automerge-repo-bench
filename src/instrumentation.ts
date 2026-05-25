/**
 * Counters and samplers used across every workload + topology.
 *
 * The harness composes these into a measurement set per iteration,
 * which the workload then fills in. Isolating them here makes it easy
 * to swap in (e.g.) a real RSS-per-process sampler later, without
 * touching workload code.
 */

import type WebSocket from "ws"
import type { WebSocketServer } from "ws"

import type {
  Chunk,
  StorageAdapterInterface,
  StorageKey,
} from "@automerge/automerge-repo"

// ── Network counters ───────────────────────────────────────────────────

export interface NetCounter {
  bytesIn: number
  bytesOut: number
  messagesIn: number
  messagesOut: number
}

export const newNetCounter = (): NetCounter => ({
  bytesIn: 0,
  bytesOut: 0,
  messagesIn: 0,
  messagesOut: 0,
})

export const addNet = (a: NetCounter, b: NetCounter): NetCounter => ({
  bytesIn: a.bytesIn + b.bytesIn,
  bytesOut: a.bytesOut + b.bytesOut,
  messagesIn: a.messagesIn + b.messagesIn,
  messagesOut: a.messagesOut + b.messagesOut,
})

const byteLen = (data: unknown): number => {
  if (data == null) return 0
  if (typeof data === "string") return Buffer.byteLength(data)
  if (data instanceof ArrayBuffer) return data.byteLength
  if (ArrayBuffer.isView(data)) return data.byteLength
  if (Array.isArray(data)) return data.reduce((n, d) => n + byteLen(d), 0)
  return 0
}

/**
 * Attach byte/message counters to every connection on `wss`. Only
 * counts sockets created *after* this call; pre-existing sockets are
 * untouched.
 */
export const instrumentWss = (
  wss: WebSocketServer,
  counter: NetCounter
): void => {
  wss.on("connection", (ws: WebSocket) => {
    ws.on("message", data => {
      counter.bytesIn += byteLen(data)
      counter.messagesIn += 1
    })
    const origSend = ws.send.bind(ws)
    ws.send = ((data: unknown, ...rest: unknown[]) => {
      counter.bytesOut += byteLen(data)
      counter.messagesOut += 1
      return (origSend as (d: unknown, ...r: unknown[]) => unknown)(
        data,
        ...rest
      )
    }) as typeof ws.send
  })
}

// ── Storage counter (wrapping adapter) ─────────────────────────────────

export interface StorageCounter {
  saveCount: number
  saveBytes: number
  saveBatchCount: number
  saveBatchEntries: number
  saveBatchBytes: number
  loadCount: number
  loadBytes: number
  loadRangeCount: number
  loadRangeBytes: number
  removeCount: number
  removeRangeCount: number
}

export const newStorageCounter = (): StorageCounter => ({
  saveCount: 0,
  saveBytes: 0,
  saveBatchCount: 0,
  saveBatchEntries: 0,
  saveBatchBytes: 0,
  loadCount: 0,
  loadBytes: 0,
  loadRangeCount: 0,
  loadRangeBytes: 0,
  removeCount: 0,
  removeRangeCount: 0,
})

/** Total persisted bytes (sum of `save` and entries inside `saveBatch`). */
export const totalSavedBytes = (s: StorageCounter): number =>
  s.saveBytes + s.saveBatchBytes

/**
 * Total persisted *records* — counts every single key/value pair the
 * adapter stored, including each entry inside a `saveBatch`. This is
 * the count that's faithful to "how much state-tracking is on disk",
 * but it can dramatically overstate I/O cost on adapters where
 * `saveBatch` is a single atomic operation (NodeFS, sqlite, etc.).
 */
export const totalSaves = (s: StorageCounter): number =>
  s.saveCount + s.saveBatchEntries

/**
 * Total distinct *adapter operations* — counts each `save` and each
 * `saveBatch` as one op, regardless of how many entries the batch
 * contained. Closer to a real filesystem's write-syscall count and
 * the right thing to compare against `2.5.6`-style snapshotting
 * (which never uses `saveBatch` and so accumulates 1:1 with this).
 */
export const totalSaveOps = (s: StorageCounter): number =>
  s.saveCount + s.saveBatchCount

/**
 * "Live" footprint snapshot of a storage adapter — the current number
 * of records and total bytes held, taking deletes into account.
 *
 * Distinct from `StorageCounter`, which only ever grows: a save
 * followed by a remove leaves `saveBytes` non-zero. For comparing
 * compaction strategies you want the live state, not the lifetime
 * cumulative write traffic.
 */
export interface StorageSnapshot {
  liveEntries: number
  liveBytes: number
}

export interface PrefixBucket {
  count: number
  totalBytes: number
  sizes: number[]
}

export interface InspectableStorage {
  liveSnapshot(): StorageSnapshot
  /**
   * Optional: bucket the current contents by leading key segments.
   * Only the in-memory adapter implements this today — disk-backed
   * adapters would need their own walker.
   */
  dumpByPrefix?(prefixDepth?: number): Map<string, PrefixBucket>
}

export const isInspectable = (
  x: unknown
): x is InspectableStorage =>
  typeof (x as { liveSnapshot?: unknown })?.liveSnapshot === "function"

export class CountingStorageAdapter implements StorageAdapterInterface {
  #inner: StorageAdapterInterface
  #counter: StorageCounter
  constructor(inner: StorageAdapterInterface, counter: StorageCounter) {
    this.#inner = inner
    this.#counter = counter
  }
  async load(key: StorageKey): Promise<Uint8Array | undefined> {
    this.#counter.loadCount += 1
    const data = await this.#inner.load(key)
    if (data) this.#counter.loadBytes += data.byteLength
    return data
  }
  async save(key: StorageKey, data: Uint8Array): Promise<void> {
    this.#counter.saveCount += 1
    this.#counter.saveBytes += data.byteLength
    await this.#inner.save(key, data)
  }
  async remove(key: StorageKey): Promise<void> {
    this.#counter.removeCount += 1
    await this.#inner.remove(key)
  }
  async loadRange(keyPrefix: StorageKey): Promise<Chunk[]> {
    this.#counter.loadRangeCount += 1
    const chunks = await this.#inner.loadRange(keyPrefix)
    for (const c of chunks) {
      if (c.data) this.#counter.loadRangeBytes += c.data.byteLength
    }
    return chunks
  }
  async removeRange(keyPrefix: StorageKey): Promise<void> {
    this.#counter.removeRangeCount += 1
    await this.#inner.removeRange(keyPrefix)
  }
  async saveBatch(entries: Array<[StorageKey, Uint8Array]>): Promise<void> {
    this.#counter.saveBatchCount += 1
    this.#counter.saveBatchEntries += entries.length
    for (const [, d] of entries) this.#counter.saveBatchBytes += d.byteLength
    const inner = this.#inner as StorageAdapterInterface & {
      saveBatch?: (e: Array<[StorageKey, Uint8Array]>) => Promise<void>
    }
    if (inner.saveBatch) await inner.saveBatch(entries)
    else for (const [k, d] of entries) await this.#inner.save(k, d)
  }
  liveSnapshot(): StorageSnapshot {
    if (isInspectable(this.#inner)) return this.#inner.liveSnapshot()
    return { liveEntries: 0, liveBytes: 0 }
  }
  dumpByPrefix(
    prefixDepth?: number
  ): Map<string, PrefixBucket> | undefined {
    if (isInspectable(this.#inner) && this.#inner.dumpByPrefix) {
      return this.#inner.dumpByPrefix(prefixDepth)
    }
    return undefined
  }
  /**
   * Expose raw entries for diagnostic tools. Returns `undefined` if
   * the inner adapter doesn't support iteration (i.e. disk-backed).
   */
  rawEntries(): IterableIterator<[string, Uint8Array]> | undefined {
    const inner = this.#inner as unknown as {
      entries?: () => IterableIterator<[string, Uint8Array]>
    }
    return inner.entries?.()
  }
}

/**
 * Minimal in-memory storage adapter (no disk I/O). Used as the default
 * inner adapter so storage measurements aren't polluted by filesystem
 * variance. Pass a different factory via `TopologyConfig.storage` to
 * benchmark a real persistence layer.
 */
export class InMemoryStorageAdapter implements StorageAdapterInterface {
  #data: Map<string, Uint8Array> = new Map()
  #key(k: StorageKey): string {
    return k.join("/")
  }
  async load(key: StorageKey): Promise<Uint8Array | undefined> {
    return this.#data.get(this.#key(key))
  }
  async save(key: StorageKey, data: Uint8Array): Promise<void> {
    this.#data.set(this.#key(key), data)
  }
  async remove(key: StorageKey): Promise<void> {
    this.#data.delete(this.#key(key))
  }
  async loadRange(prefix: StorageKey): Promise<Chunk[]> {
    const p = this.#key(prefix)
    const out: Chunk[] = []
    for (const [k, data] of this.#data) {
      if (k === p || k.startsWith(p + "/")) {
        out.push({ key: k.split("/"), data })
      }
    }
    return out
  }
  async removeRange(prefix: StorageKey): Promise<void> {
    const p = this.#key(prefix)
    for (const k of [...this.#data.keys()]) {
      if (k === p || k.startsWith(p + "/")) this.#data.delete(k)
    }
  }
  async saveBatch(entries: Array<[StorageKey, Uint8Array]>): Promise<void> {
    for (const [k, d] of entries) this.#data.set(this.#key(k), d)
  }
  liveSnapshot(): StorageSnapshot {
    let bytes = 0
    for (const v of this.#data.values()) bytes += v.byteLength
    return { liveEntries: this.#data.size, liveBytes: bytes }
  }
  /**
   * Per-prefix breakdown of the current contents. The `prefixDepth`
   * parameter controls how many leading key segments to group by:
   * for subduction's `["subduction", "commits", sid, idHex]` shape,
   * `depth=2` gives one row per record type (commits / blobs /
   * fragments / fragment-blobs), which is what we want when asking
   * "where are the bytes actually living?".
   *
   * Returns each bucket's count, total bytes, and a copy of the
   * individual record sizes so the caller can compute medians, p95s,
   * histograms, etc.
   */
  dumpByPrefix(prefixDepth = 2): Map<
    string,
    { count: number; totalBytes: number; sizes: number[] }
  > {
    const out = new Map<
      string,
      { count: number; totalBytes: number; sizes: number[] }
    >()
    for (const [k, v] of this.#data) {
      const parts = k.split("/")
      const bucket = parts.slice(0, prefixDepth).join("/")
      let row = out.get(bucket)
      if (!row) {
        row = { count: 0, totalBytes: 0, sizes: [] }
        out.set(bucket, row)
      }
      row.count += 1
      row.totalBytes += v.byteLength
      row.sizes.push(v.byteLength)
    }
    return out
  }
  /**
   * Raw entry iterator for diagnostic tools that need to look at the
   * stored bytes directly (hex dump, codec sniffing, etc.). Not
   * intended for hot-path use.
   */
  *entries(): IterableIterator<[string, Uint8Array]> {
    for (const e of this.#data) yield e
  }
}

// ── Process-level memory sampling ──────────────────────────────────────

export interface MemSnapshot {
  rss: number
  heapUsed: number
  heapTotal: number
  external: number
}

/**
 * Force a best-effort major GC if node was started with `--expose-gc`.
 * No-op otherwise. Doing this twice empirically gives cleaner deltas
 * (first cycle promotes survivors, second collects them).
 */
export const forceGc = (): void => {
  const maybeGc = (globalThis as { gc?: () => void }).gc
  if (maybeGc) {
    maybeGc()
    maybeGc()
  }
}

export const sampleMem = (): MemSnapshot => {
  forceGc()
  const m = process.memoryUsage()
  return {
    rss: m.rss,
    heapUsed: m.heapUsed,
    heapTotal: m.heapTotal,
    external: m.external,
  }
}

export const diffMem = (
  before: MemSnapshot,
  after: MemSnapshot
): MemSnapshot => ({
  rss: after.rss - before.rss,
  heapUsed: after.heapUsed - before.heapUsed,
  heapTotal: after.heapTotal - before.heapTotal,
  external: after.external - before.external,
})

// ── Tiny pause helper (no automerge-repo dep) ──────────────────────────

export const pause = (ms: number): Promise<void> =>
  new Promise(resolve => setTimeout(resolve, ms))

// ── Pretty formatters ──────────────────────────────────────────────────

export const fmtBytes = (n: number): string => {
  const sign = n < 0 ? "-" : ""
  const a = Math.abs(n)
  if (a < 1024) return `${sign}${a.toFixed(0)}B`
  if (a < 1024 * 1024) return `${sign}${(a / 1024).toFixed(1)}KiB`
  if (a < 1024 * 1024 * 1024)
    return `${sign}${(a / (1024 * 1024)).toFixed(2)}MiB`
  return `${sign}${(a / (1024 * 1024 * 1024)).toFixed(2)}GiB`
}

export const fmtMs = (n: number): string => `${n.toFixed(0)}ms`
