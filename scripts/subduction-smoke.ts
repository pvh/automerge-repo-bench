/**
 * Minimal subduction-sync smoke script.
 *
 *   writer ──WebSocketClientAdapter──┐
 *                                    ├─▸ hub Repo (WebSocketServerAdapter, role=accept)
 *   reader ──WebSocketClientAdapter──┘
 *
 * All three Repos are wired to subduction by routing the WebSocket
 * adapter through `subductionAdapters` (hub uses `role: "accept"`;
 * clients use the default `role: "connect"`) and leaving `network`
 * empty. This is the same pattern exercised by
 * `AdapterTopology.test.ts` in `@automerge/automerge-repo`.
 *
 * The script:
 *   1. Stands up the hub, writer, and reader on an ephemeral port.
 *   2. Pauses for the subduction handshake to settle.
 *   3. Has the writer create a doc, change it, and flush.
 *   4. Has the reader find the doc and poll until either the field
 *      arrives or a timeout expires.
 *   5. Prints per-stage timings + a verdict and exits.
 *
 * Run with:
 *   pnpm vite-node scripts/subduction-smoke.ts
 *
 * Tweak with env vars:
 *   SMOKE_BLOB_BYTES   payload size on the writer's change   (default 5_000)
 *   SMOKE_HANDSHAKE_MS pause between connect & first write    (default 1_500)
 *   SMOKE_TIMEOUT_MS   max wait for the reader to converge    (default 30_000)
 *   DEBUG="automerge-repo:subduction:*"  full subduction trace
 */

import { once } from "events"
import { WebSocketServer } from "ws"

import {
  Repo,
  initSubduction,
  type PeerId,
} from "@automerge/automerge-repo"
import {
  WebSocketClientAdapter,
  WebSocketServerAdapter,
} from "@automerge/automerge-repo-network-websocket"

import { InMemoryStorageAdapter } from "../src/instrumentation.js"

const env = (name: string, fallback: number): number => {
  const raw = process.env[name]
  if (!raw) return fallback
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

const BLOB_BYTES = env("SMOKE_BLOB_BYTES", 5_000)
const HANDSHAKE_MS = env("SMOKE_HANDSHAKE_MS", 1_500)
const TIMEOUT_MS = env("SMOKE_TIMEOUT_MS", 30_000)
const POLL_MS = 50

const pause = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

const main = async (): Promise<void> => {
  await initSubduction()

  // ── Hub ──────────────────────────────────────────────────────────────
  const wss = new WebSocketServer({ port: 0 })
  await once(wss, "listening")
  const port = (wss.address() as { port: number }).port
  const url = `ws://localhost:${port}`
  const serviceName = `localhost:${port}`
  console.log(`[smoke] hub listening on ${url}`)

  const hubAdapter = new WebSocketServerAdapter(wss as never)
  const hub = new Repo({
    peerId: `hub-${port}` as PeerId,
    storage: new InMemoryStorageAdapter(),
    network: [],
    subductionAdapters: [
      { adapter: hubAdapter, serviceName, role: "accept" },
    ],
    sharePolicy: async () => true,
  })

  // ── Writer & reader ──────────────────────────────────────────────────
  const writerAdapter = new WebSocketClientAdapter(url)
  const writer = new Repo({
    peerId: "writer" as PeerId,
    storage: new InMemoryStorageAdapter(),
    network: [],
    subductionAdapters: [{ adapter: writerAdapter, serviceName }],
    sharePolicy: async () => true,
  })

  const readerAdapter = new WebSocketClientAdapter(url)
  const reader = new Repo({
    peerId: "reader" as PeerId,
    storage: new InMemoryStorageAdapter(),
    network: [],
    subductionAdapters: [{ adapter: readerAdapter, serviceName }],
    sharePolicy: async () => true,
  })

  console.log(`[smoke] waiting ${HANDSHAKE_MS}ms for subduction handshake`)
  await pause(HANDSHAKE_MS)

  // ── Write ────────────────────────────────────────────────────────────
  type Doc = { title: string; blob: Uint8Array }
  const blob = new Uint8Array(BLOB_BYTES)
  for (let i = 0; i < blob.length; i += 4096) blob[i] = (i & 0xff) | 1

  const tWrite0 = performance.now()
  const handle = writer.create<Doc>()
  handle.change(d => {
    d.title = "hello from subduction-smoke"
    d.blob = blob
  })
  await writer.flush()
  const writeMs = performance.now() - tWrite0
  console.log(
    `[smoke] writer wrote ${handle.url} (${BLOB_BYTES}B blob) in ${writeMs.toFixed(1)}ms`
  )

  // ── Wait for the reader to converge ──────────────────────────────────
  const tFind0 = performance.now()
  const progress = reader.findWithProgress<Doc>(handle.url)

  let lastState = ""
  const deadline = Date.now() + TIMEOUT_MS
  let converged = false
  while (Date.now() < deadline) {
    const s = progress.peek()
    const sources = (s as { sources?: Record<string, string> }).sources ?? {}
    const stateStr = `${s.state} ${JSON.stringify(sources)}`
    if (stateStr !== lastState) {
      console.log(
        `[smoke] reader progress @${(performance.now() - tFind0).toFixed(0)}ms: ${stateStr}`
      )
      lastState = stateStr
    }
    if (s.state === "ready") {
      const doc = s.handle.doc()
      if (doc?.blob?.byteLength === BLOB_BYTES && doc.title) {
        converged = true
        break
      }
    }
    await pause(POLL_MS)
  }
  const findMs = performance.now() - tFind0

  if (converged) {
    console.log(
      `[smoke] CONVERGED in ${findMs.toFixed(1)}ms — reader has ${BLOB_BYTES}B blob`
    )
  } else {
    const s = progress.peek()
    const sources = (s as { sources?: Record<string, string> }).sources ?? {}
    const doc = s.state === "ready" ? s.handle.doc() : undefined
    console.error(
      `[smoke] FAILED after ${findMs.toFixed(1)}ms — final state=${s.state} ` +
        `sources=${JSON.stringify(sources)} ` +
        `doc.title=${doc?.title ?? "<absent>"} ` +
        `doc.blob.byteLength=${doc?.blob?.byteLength ?? "<absent>"}`
    )
  }

  // ── Teardown ─────────────────────────────────────────────────────────
  // We exit explicitly because subduction holds open per-doc heal-sync
  // timers that keep the event loop alive long past convergence.
  // `Repo.shutdown()` doesn't always cancel them, so a graceful
  // `await ... ; process.exit` can hang. Race the shutdown against a
  // 500ms cap and exit no matter what.
  const teardown = (async () => {
    await Promise.allSettled([
      writer.shutdown(),
      reader.shutdown(),
      hub.shutdown(),
    ])
    await new Promise<void>(r => wss.close(() => r()))
  })()
  await Promise.race([teardown, pause(500)])

  process.exit(converged ? 0 : 1)
}

main().catch(err => {
  console.error("[smoke] threw:", err)
  process.exit(1)
})
