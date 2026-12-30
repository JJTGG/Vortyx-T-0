import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { createServer } from "node:net"
import { DatabaseSync } from "node:sqlite"

const directory = mkdtempSync(path.join(tmpdir(), "vortyx-smoke-"))
const filename = path.join(directory, "runtime.sqlite")
const token = randomBytes(32).toString("hex")
const server = createServer()
server.listen(0, "127.0.0.1")
await once(server, "listening")
const port = server.address().port
await new Promise(resolve => server.close(resolve))
const base = `http://127.0.0.1:${port}`
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

// Seed an expired WAIT, as if the server had stopped while work was pending.
const db = new DatabaseSync(filename)
const past = new Date(Date.now() - 60_000).toISOString()
const event = { id: "recover", type: "signal", source: "smoke", timestamp: past, data: {} }
const snapshot = { version: 1, state: { userId: "smoke", preferences: { proactiveEnabled: true }, recentEvents: [event] },
  waits: [{ event, queuedAt: past, recommendation: { action: "WAIT", reason: "test", evidence: [], reconsiderWhen: { type: "event", eventType: "signal" }, expiresAt: new Date(Date.now() - 1000).toISOString() } }],
  interactions: [], feedback: [], decisions: [], receipts: [] }
db.exec("CREATE TABLE user_snapshots(user_id TEXT PRIMARY KEY,revision INTEGER NOT NULL CHECK(revision>=1),payload TEXT NOT NULL,next_due INTEGER) STRICT")
db.prepare("INSERT INTO user_snapshots VALUES (?,1,?,?)").run("smoke", JSON.stringify(snapshot), Date.now() - 1000)
db.close()

let child
let logs = ""
async function start() {
  child = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", String(port)], {
    env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1", VORTYX_DB_PATH: filename, VORTYX_API_TOKENS: JSON.stringify({ smoke: token }) },
    stdio: ["ignore", "pipe", "pipe"],
  })
  for (const stream of [child.stdout, child.stderr]) stream.on("data", data => { logs += data.toString() })
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw Error("Runtime exited before ready")
    try { if ((await fetch(base + "/api/state")).status === 401) return } catch { /* starting */ }
    await delay(200)
  }
  throw Error("Runtime did not become ready")
}
async function stop() {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  const exited = once(child, "exit")
  child.kill("SIGTERM")
  const timeout = setTimeout(() => child.kill("SIGKILL"), 5000)
  try { await exited } finally { clearTimeout(timeout) }
}
async function api(url, method = "GET", body) {
  return fetch(base + url, { method, headers: { Authorization: "Bearer " + token, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined })
}
try {
  await start()
  let recovered
  for (let i = 0; i < 50; i++) {
    const check = new DatabaseSync(filename, { readOnly: true })
    recovered = JSON.parse(check.prepare("SELECT payload FROM user_snapshots WHERE user_id='smoke'").get().payload)
    check.close()
    if (!recovered.waits.length) break
    await delay(200)
  }
  assert.equal(recovered.waits.length, 0, "startup scheduler must recover expired work")
  assert.equal(recovered.decisions.at(-1).reason, "WAIT has expired")
  assert.equal((await api("/api/state?userId=other")).status, 403)
  const input = { event: { id: "receipt", type: "system", source: "smoke", timestamp: new Date().toISOString(), data: {} } }
  const sent = await api("/api/events", "POST", input)
  assert.equal(sent.status, 200)
  assert.equal((await sent.json()).replayed, false)
  await stop()
  await start()
  const replay = await api("/api/events", "POST", input)
  assert.equal(replay.status, 200)
  assert.equal((await replay.json()).replayed, true)
  const state = await api("/api/state")
  assert.equal(state.headers.get("cache-control"), "no-store")
  assert.equal((await state.json()).state.recentEvents.at(-1).id, "receipt")
  const inspected = await api("/api/inspect?collection=receipts&limit=1")
  assert.equal(inspected.status, 200)
  const inspection = await inspected.json()
  assert.equal(inspection.page.items[0].eventId, "receipt")
  assert.equal(inspection.summary.counts.waits, 0)
  assert.equal((await api("/api/inspect?userId=other")).status, 403)
  console.log("Runtime smoke passed: authenticated inspection, startup scheduler, authorization, committed receipt across server restart")
} catch (error) {
  console.error(logs)
  throw error
} finally {
  await stop()
  rmSync(directory, { recursive: true, force: true })
}
