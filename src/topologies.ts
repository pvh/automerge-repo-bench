/**
 * Topology builders.
 *
 * Every topology returns a fully-connected set of `Repo`s wired
 * together over real `WebSocket` adapters, with byte/message counters
 * attached to every hub/relay and storage counters wrapping every
 * Repo.
 *
 * The harness creates a fresh topology per iteration; workloads
 * receive it and choose how to use it.
 */

import { once } from "events"
import { WebSocketServer } from "ws"

import { Repo } from "@automerge/automerge-repo"
import type {
  NetworkAdapterInterface,
  PeerId,
  RepoConfig,
  StorageAdapterInterface,
} from "@automerge/automerge-repo"
import {
  WebSocketClientAdapter,
  WebSocketServerAdapter,
} from "@automerge/automerge-repo-network-websocket"

import {
  CountingStorageAdapter,
  InMemoryStorageAdapter,
  instrumentWss,
  newNetCounter,
  newStorageCounter,
  type NetCounter,
  type StorageCounter,
} from "./instrumentation.js"

// ── Node types ─────────────────────────────────────────────────────────

export interface ServerNode {
  kind: "server"
  label: string
  url: string
  port: number
  repo: Repo
  wss: WebSocketServer
  net: NetCounter
  storage: StorageCounter
  adapter: CountingStorageAdapter
  close: () => Promise<void>
}

export interface ClientNode {
  kind: "client"
  label: string
  repo: Repo
  storage: StorageCounter
  adapter: CountingStorageAdapter
  close: () => Promise<void>
}

export type Node = ServerNode | ClientNode

export type TopologyName = "direct" | "star" | "line"

/**
 * Which sync engine the topology wires up.
 *
 * - `classic`: every Repo's WebSocket adapter goes into `network`, so
 *   sync runs through the legacy `CollectionSynchronizer`. Available
 *   in every released version of `@automerge/automerge-repo`.
 *
 * - `subduction`: WebSocket adapters are tunneled through
 *   `subductionAdapters` instead. Hub/relay nodes use `role: "accept"`
 *   (and additionally `role: "connect"` for their upstream link on
 *   line topologies); clients use the default `role: "connect"`. Only
 *   available on subduction-line releases (`initSubduction` exported
 *   from the package); the CLI gates this automatically.
 *
 * In both modes the on-the-wire topology is identical (same number of
 * WebSocket connections, same fan-out at each hub/relay) — only the
 * sync engine driving traffic over those connections changes.
 */
export type SyncMode = "classic" | "subduction"

export interface Topology {
  name: TopologyName
  /** Which sync engine is driving this topology. */
  syncMode: SyncMode
  /** Long-lived hub/relay nodes. */
  servers: ServerNode[]
  /** The single "writer" client the workload mutates from. */
  writer: ClientNode
  /** Readers under measurement. */
  readers: ClientNode[]
  /** Tear down every Repo + WebSocketServer this topology owns. */
  close: () => Promise<void>
}

// ── Node constructors ──────────────────────────────────────────────────

const wrapStorage = (
  inner: StorageAdapterInterface
): { storage: StorageCounter; adapter: CountingStorageAdapter } => {
  const counter = newStorageCounter()
  return {
    storage: counter,
    adapter: new CountingStorageAdapter(inner, counter),
  }
}

const listenInstrumented = async (
  net: NetCounter
): Promise<{ wss: WebSocketServer; port: number; url: string }> => {
  const wss = new WebSocketServer({ port: 0 })
  await once(wss, "listening")
  const address = wss.address()
  if (address === null || typeof address === "string") {
    throw new Error(`unexpected wss address: ${JSON.stringify(address)}`)
  }
  const port = address.port
  instrumentWss(wss, net)
  return { wss, port, url: `ws://localhost:${port}` }
}

const defaultStorage = (): StorageAdapterInterface =>
  new InMemoryStorageAdapter()

const defaultSyncMode: SyncMode = "classic"

/**
 * Build the `network` + `subductionAdapters` portions of a `Repo`
 * config so that a given list of WebSocket adapters runs under the
 * requested sync mode.
 *
 * `acceptAdapters` are server-side adapters (accept incoming peers);
 * `connectAdapters` are client-side adapters (initiate to upstreams).
 * In classic mode the distinction is meaningless — both go into
 * `network` as-is. In subduction mode the role determines whether the
 * subduction transport waits for the peer to greet first (`accept`)
 * or sends the greet itself (`connect`).
 *
 * Service names are derived from the URL host. Subduction uses them
 * to route messages between adapters internally and to identify
 * peers; making them unique per-port keeps relays unambiguous on line
 * topologies.
 */
const buildAdapterConfig = (
  syncMode: SyncMode,
  acceptAdapters: Array<{ adapter: NetworkAdapterInterface; url: string }>,
  connectAdapters: Array<{ adapter: NetworkAdapterInterface; url: string }>
): {
  network: NetworkAdapterInterface[]
  subductionAdapters: RepoConfig["subductionAdapters"]
} => {
  if (syncMode === "classic") {
    return {
      network: [
        ...acceptAdapters.map(a => a.adapter),
        ...connectAdapters.map(a => a.adapter),
      ],
      subductionAdapters: undefined,
    }
  }
  return {
    network: [],
    subductionAdapters: [
      ...acceptAdapters.map(a => ({
        adapter: a.adapter,
        serviceName: new URL(a.url).host,
        role: "accept" as const,
      })),
      ...connectAdapters.map(a => ({
        adapter: a.adapter,
        serviceName: new URL(a.url).host,
        role: "connect" as const,
      })),
    ],
  }
}

/**
 * A "hub" Repo: listens on its own port, has `sharePolicy: true` so it
 * relays every doc to every connected client.
 */
export const startServerNode = async (
  label: string,
  storageFactory: () => StorageAdapterInterface = defaultStorage,
  syncMode: SyncMode = defaultSyncMode
): Promise<ServerNode> => {
  const net = newNetCounter()
  const { wss, port, url } = await listenInstrumented(net)
  const { storage, adapter } = wrapStorage(storageFactory())

  // Cast around a known TS5+ pnpm quirk where `@types/ws` resolves
  // twice (once with `resolution-mode: import`, once without) and
  // the two `WebSocketServer` types are structurally identical but
  // nominally different. Runtime is unaffected.
  const serverAdapter = new WebSocketServerAdapter(wss as never)
  const { network, subductionAdapters } = buildAdapterConfig(
    syncMode,
    [{ adapter: serverAdapter, url }],
    []
  )

  const repo = new Repo({
    peerId: `${label}-${port}` as PeerId,
    storage: adapter,
    network,
    subductionAdapters,
    sharePolicy: async () => true,
  })

  let closed = false
  return {
    kind: "server",
    label,
    url,
    port,
    repo,
    wss,
    net,
    storage,
    adapter,
    async close() {
      // Idempotent: workloads may close nodes they manage explicitly
      // before the harness's topology teardown runs over the same list.
      // Errors from a half-handshaked WebSocketClientAdapter on the
      // second close are benign — we still want the rest of the
      // teardown to proceed.
      if (closed) return
      closed = true
      try {
        await repo.shutdown()
      } catch {
        // swallow — repo's network adapters may assert on partial
        // handshake state during shutdown; not actionable here
      }
      await new Promise<void>(resolve => wss.close(() => resolve()))
    },
  }
}

/**
 * A "relay" Repo: listens on its own port AND connects (as a client) to
 * one or more upstream URLs. Used to build chain/line topologies.
 */
export const startRelayNode = async (
  label: string,
  upstreams: string[],
  storageFactory: () => StorageAdapterInterface = defaultStorage,
  syncMode: SyncMode = defaultSyncMode
): Promise<ServerNode> => {
  const net = newNetCounter()
  const { wss, port, url } = await listenInstrumented(net)
  const { storage, adapter } = wrapStorage(storageFactory())

  // Same dual-resolution cast as in `startServerNode` above.
  const serverAdapter = new WebSocketServerAdapter(wss as never)
  const upstreamAdapters = upstreams.map(u => ({
    adapter: new WebSocketClientAdapter(u),
    url: u,
  }))
  const { network, subductionAdapters } = buildAdapterConfig(
    syncMode,
    [{ adapter: serverAdapter, url }],
    upstreamAdapters
  )

  const repo = new Repo({
    peerId: `${label}-${port}` as PeerId,
    storage: adapter,
    network,
    subductionAdapters,
    sharePolicy: async () => true,
  })

  let closed = false
  return {
    kind: "server",
    label,
    url,
    port,
    repo,
    wss,
    net,
    storage,
    adapter,
    async close() {
      if (closed) return
      closed = true
      try {
        await repo.shutdown()
      } catch {
        // see comment in startServerNode.close
      }
      await new Promise<void>(resolve => wss.close(() => resolve()))
    },
  }
}

export const startClientNode = (
  label: string,
  url: string,
  storageFactory: () => StorageAdapterInterface = defaultStorage,
  syncMode: SyncMode = defaultSyncMode
): ClientNode => {
  const { storage, adapter } = wrapStorage(storageFactory())
  const clientAdapter = new WebSocketClientAdapter(url)
  const { network, subductionAdapters } = buildAdapterConfig(
    syncMode,
    [],
    [{ adapter: clientAdapter, url }]
  )
  const repo = new Repo({
    peerId: `${label}-${Math.random().toString(36).slice(2, 8)}` as PeerId,
    storage: adapter,
    network,
    subductionAdapters,
    // Subduction's announce/share path requires explicit per-peer
    // consent in both directions; without it the writer never
    // advertises its newly-created document to the hub. Classic mode
    // works fine without — but `true` is also the right answer for
    // benchmarks (we want the doc to flow freely), so we set it
    // unconditionally to keep both modes consistent.
    sharePolicy: async () => true,
  })
  let closed = false
  return {
    kind: "client",
    label,
    repo,
    storage,
    adapter,
    async close() {
      if (closed) return
      closed = true
      try {
        await repo.shutdown()
      } catch {
        // see comment in startServerNode.close
      }
    },
  }
}

/**
 * Cap how long we wait for any individual node teardown before moving
 * on. Subduction's `Repo.shutdown()` can hang indefinitely waiting for
 * in-flight heal-sync timers / pending session requests to drain
 * (per-doc backoff timers stay armed even after the doc converges).
 * Without a cap, the harness's topology teardown blocks forever between
 * iterations and the bench appears hung — even though every workload
 * has already converged. Racing each shutdown against a short pause
 * lets the next iteration start; any leaked timers are still bounded
 * because each iteration rebuilds the entire topology with fresh
 * Repos and Wasm state.
 */
const NODE_CLOSE_TIMEOUT_MS = 1_500

const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T | undefined> =>
  Promise.race([
    p,
    new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), ms)),
  ])

const closeAll = async (nodes: Node[]): Promise<void> => {
  // Tear down clients before hubs to avoid spurious reconnect storms.
  const clients = nodes.filter((n): n is ClientNode => n.kind === "client")
  const servers = nodes.filter((n): n is ServerNode => n.kind === "server")
  await Promise.all(
    clients.map(c => withTimeout(c.close(), NODE_CLOSE_TIMEOUT_MS))
  )
  await Promise.all(
    servers.map(s => withTimeout(s.close(), NODE_CLOSE_TIMEOUT_MS))
  )
}

// ── Topology configs ───────────────────────────────────────────────────

export interface TopologyConfig {
  /** Number of readers in a star topology. Ignored for other topos. */
  starReaders?: number
  /** Number of relay hops in a line topology. Ignored for other topos. */
  lineRelays?: number
  /**
   * Storage adapter factory used for every Repo in the topology.
   * Defaults to in-memory, which keeps measurements clean (no disk
   * I/O variance). Pass e.g. `() => new NodeFSStorageAdapter(...)` to
   * benchmark real persistence.
   */
  storage?: () => StorageAdapterInterface
  /**
   * Which sync engine to wire up. Defaults to `classic`. Selecting
   * `subduction` requires that `@automerge/automerge-repo` exposes the
   * `subductionAdapters` constructor option (subduction-line
   * releases); the CLI gates the choice automatically.
   */
  syncMode?: SyncMode
}

/** writer ↔ hub ↔ reader. */
export const buildDirect = async (
  cfg: TopologyConfig = {}
): Promise<Topology> => {
  const syncMode = cfg.syncMode ?? defaultSyncMode
  const hub = await startServerNode("hub", cfg.storage, syncMode)
  const writer = startClientNode("writer", hub.url, cfg.storage, syncMode)
  const reader = startClientNode("reader", hub.url, cfg.storage, syncMode)

  return {
    name: "direct",
    syncMode,
    servers: [hub],
    writer,
    readers: [reader],
    close: () => closeAll([writer, reader, hub]),
  }
}

/** writer + N readers, all connected to one hub. */
export const buildStar = async (
  cfg: TopologyConfig = {}
): Promise<Topology> => {
  const syncMode = cfg.syncMode ?? defaultSyncMode
  const numReaders = Math.max(1, cfg.starReaders ?? 5)
  const hub = await startServerNode("hub", cfg.storage, syncMode)
  const writer = startClientNode("writer", hub.url, cfg.storage, syncMode)
  const readers: ClientNode[] = []
  for (let i = 0; i < numReaders; i++) {
    readers.push(startClientNode(`reader${i}`, hub.url, cfg.storage, syncMode))
  }
  return {
    name: "star",
    syncMode,
    servers: [hub],
    writer,
    readers,
    close: () => closeAll([writer, ...readers, hub]),
  }
}

/** writer → relay₁ → relay₂ → ... → relayₙ ← reader. */
export const buildLine = async (
  cfg: TopologyConfig = {}
): Promise<Topology> => {
  const syncMode = cfg.syncMode ?? defaultSyncMode
  const numRelays = Math.max(1, cfg.lineRelays ?? 3)

  // Build the chain from the tail (reader-side) backwards so each
  // relay knows the URL of its downstream neighbor. relays[0] is the
  // head (writer side); relays[n-1] is the tail (reader side).
  const relays: ServerNode[] = []
  const tail = await startServerNode(
    `relay${numRelays - 1}`,
    cfg.storage,
    syncMode
  )
  relays.unshift(tail)
  for (let i = numRelays - 2; i >= 0; i--) {
    const next = relays[0]
    const relay = await startRelayNode(
      `relay${i}`,
      [next.url],
      cfg.storage,
      syncMode
    )
    relays.unshift(relay)
  }

  const writer = startClientNode("writer", relays[0].url, cfg.storage, syncMode)
  const reader = startClientNode(
    "reader",
    relays[relays.length - 1].url,
    cfg.storage,
    syncMode
  )

  return {
    name: "line",
    syncMode,
    servers: relays,
    writer,
    readers: [reader],
    close: () => closeAll([writer, reader, ...relays]),
  }
}

export const TOPOLOGY_BUILDERS: Record<
  TopologyName,
  (cfg: TopologyConfig) => Promise<Topology>
> = {
  direct: buildDirect,
  star: buildStar,
  line: buildLine,
}
