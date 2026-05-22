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
import type { PeerId, StorageAdapterInterface } from "@automerge/automerge-repo"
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

export interface Topology {
  name: TopologyName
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

/**
 * A "hub" Repo: listens on its own port, has `sharePolicy: true` so it
 * relays every doc to every connected client.
 */
export const startServerNode = async (
  label: string,
  storageFactory: () => StorageAdapterInterface = defaultStorage
): Promise<ServerNode> => {
  const net = newNetCounter()
  const { wss, port, url } = await listenInstrumented(net)
  const { storage, adapter } = wrapStorage(storageFactory())

  const repo = new Repo({
    peerId: `${label}-${port}` as PeerId,
    storage: adapter,
    // Cast around a known TS5+ pnpm quirk where `@types/ws` resolves
    // twice (once with `resolution-mode: import`, once without) and
    // the two `WebSocketServer` types are structurally identical but
    // nominally different. Runtime is unaffected.
    network: [new WebSocketServerAdapter(wss as never)],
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
  storageFactory: () => StorageAdapterInterface = defaultStorage
): Promise<ServerNode> => {
  const net = newNetCounter()
  const { wss, port, url } = await listenInstrumented(net)
  const { storage, adapter } = wrapStorage(storageFactory())

  const repo = new Repo({
    peerId: `${label}-${port}` as PeerId,
    storage: adapter,
    network: [
      // Same dual-resolution cast as in `startServerNode` above.
      new WebSocketServerAdapter(wss as never),
      ...upstreams.map(u => new WebSocketClientAdapter(u)),
    ],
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
  storageFactory: () => StorageAdapterInterface = defaultStorage
): ClientNode => {
  const { storage, adapter } = wrapStorage(storageFactory())
  const repo = new Repo({
    peerId: `${label}-${Math.random().toString(36).slice(2, 8)}` as PeerId,
    storage: adapter,
    network: [new WebSocketClientAdapter(url)],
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

const closeAll = async (nodes: Node[]): Promise<void> => {
  // Tear down clients before hubs to avoid spurious reconnect storms.
  const clients = nodes.filter((n): n is ClientNode => n.kind === "client")
  const servers = nodes.filter((n): n is ServerNode => n.kind === "server")
  await Promise.all(clients.map(c => c.close()))
  await Promise.all(servers.map(s => s.close()))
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
}

/** writer ↔ hub ↔ reader. */
export const buildDirect = async (
  cfg: TopologyConfig = {}
): Promise<Topology> => {
  const hub = await startServerNode("hub", cfg.storage)
  const writer = startClientNode("writer", hub.url, cfg.storage)
  const reader = startClientNode("reader", hub.url, cfg.storage)

  return {
    name: "direct",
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
  const numReaders = Math.max(1, cfg.starReaders ?? 5)
  const hub = await startServerNode("hub", cfg.storage)
  const writer = startClientNode("writer", hub.url, cfg.storage)
  const readers: ClientNode[] = []
  for (let i = 0; i < numReaders; i++) {
    readers.push(startClientNode(`reader${i}`, hub.url, cfg.storage))
  }
  return {
    name: "star",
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
  const numRelays = Math.max(1, cfg.lineRelays ?? 3)

  // Build the chain from the tail (reader-side) backwards so each
  // relay knows the URL of its downstream neighbor. relays[0] is the
  // head (writer side); relays[n-1] is the tail (reader side).
  const relays: ServerNode[] = []
  const tail = await startServerNode(`relay${numRelays - 1}`, cfg.storage)
  relays.unshift(tail)
  for (let i = numRelays - 2; i >= 0; i--) {
    const next = relays[0]
    const relay = await startRelayNode(`relay${i}`, [next.url], cfg.storage)
    relays.unshift(relay)
  }

  const writer = startClientNode("writer", relays[0].url, cfg.storage)
  const reader = startClientNode(
    "reader",
    relays[relays.length - 1].url,
    cfg.storage
  )

  return {
    name: "line",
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
