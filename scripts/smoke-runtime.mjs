import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { execFile, spawn } from "node:child_process"
import { promisify } from "node:util"
import { once } from "node:events"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { createServer } from "node:net"
import { DatabaseSync } from "node:sqlite"
import { copyDatabase } from "./storage-recovery.mjs"

const directory = mkdtempSync(path.join(tmpdir(), "vortyx-smoke-"))
let filename = path.join(directory, "runtime.sqlite")
const token = randomBytes(32).toString("hex")
const otherToken = randomBytes(32).toString("hex")
const sourceToken = randomBytes(32).toString("hex")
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
  interactions: [{ eventId: "historical", message: "Prior local interaction", reason: "smoke fixture", initiatedAt: past }], feedback: [], decisions: [], receipts: [] }
db.exec("CREATE TABLE user_snapshots(user_id TEXT PRIMARY KEY,revision INTEGER NOT NULL CHECK(revision>=1),payload TEXT NOT NULL,next_due INTEGER) STRICT")
db.prepare("INSERT INTO user_snapshots VALUES (?,1,?,?)").run("smoke", JSON.stringify(snapshot), Date.now() - 1000)
db.close()

let child
let logs = ""
async function start() {
  child = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", String(port)], {
    env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1", VORTYX_SCHEDULER_MODE: "web", VORTYX_DB_PATH: filename, VORTYX_API_TOKENS: JSON.stringify({ smoke: token, other: otherToken }), VORTYX_EVENT_SOURCES: JSON.stringify({ filetest: { userId: "smoke", token: sourceToken, allowedTypes: ["system"] } }) },
    stdio: ["ignore", "pipe", "pipe"],
  })
  for (const stream of [child.stdout, child.stderr]) stream.on("data", data => { logs += data.toString() })
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw Error("Runtime exited before ready")
    try { if ((await fetch(base + "/api/v1/state")).status === 401) return } catch { /* starting */ }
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
async function api(url, method = "GET", body, credential = token) {
  const response = await fetch(base + url, { method, headers: { Authorization: "Bearer " + credential, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined })
  assert.equal(response.headers.get("x-vortyx-api-version"), "1")
  assert.equal(response.headers.get("cache-control"), "no-store")
  return response
}
const batchFile = path.join(directory, "producer.jsonl")
const runCommand = promisify(execFile)
async function runAdapter(credential = sourceToken, expectedExit = 2) {
  let output
  try {
    const result = await runCommand(process.execPath, ["scripts/ingest-observations.mjs", batchFile], {
      timeout: 30_000,
      env: { ...process.env, VORTYX_SOURCE_TOKEN: credential, VORTYX_API_ORIGIN: base },
    })
    assert.equal(expectedExit, 0)
    output = result.stdout
  } catch (error) {
    assert.equal(error.code, expectedExit)
    assert.equal(error.stderr, "")
    output = error.stdout
  }
  assert.ok(!output.includes(sourceToken) && !output.includes(token) && !output.includes("file-private") && !output.includes("source-local"))
  return output.trim().split("\n").map(line => JSON.parse(line))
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
  assert.equal((await api("/api/v1/state?userId=other")).status, 403)
  const input = { event: { id: "receipt", type: "system", source: "smoke", timestamp: new Date().toISOString(), data: {} } }
  const sent = await api("/api/v1/events", "POST", input)
  assert.equal(sent.status, 200)
  assert.equal((await sent.json()).replayed, false)
  const recorded = { eventId: "historical", outcome: "USER_RESPONDED", data: { useful: true } }
  const feedback = await api("/api/v1/feedback", "POST", recorded)
  assert.equal(feedback.status, 200)
  const originalFeedback = await feedback.json()
  assert.equal((await api("/api/v1/state", "PATCH", { proactiveEnabled: false })).status, 200)
  const observation = { observation: { id: "source-local", type: "system", timestamp: input.event.timestamp, data: {} } }
  // Simulate an independent producer writing a completed file, without invoking the Core.
  const record = observation.observation
  const second = { ...record, id: "file-second", data: { value: "file-private" } }
  const fileBytes = [JSON.stringify(record), "{malformed", JSON.stringify(record), JSON.stringify({ ...record, id: "forbidden", type: "signal" }),
    JSON.stringify(second), JSON.stringify({ ...record, data: { conflict: true } }), "", ""].join("\n")
  writeFileSync(batchFile, fileBytes, { mode: 0o600 })
  const unauthorizedBatch = await runAdapter(token, 3)
  assert.deepEqual(unauthorizedBatch.at(-1).summary, { lines: 7, accepted: 0, replayed: 0, rejected: 0, skipped: 0, stopped: 1, unprocessed: 6 })
  assert.equal(unauthorizedBatch[0].status, 401)
  const firstBatch = await runAdapter()
  assert.deepEqual(firstBatch.at(-1).summary, { lines: 7, accepted: 2, replayed: 1, rejected: 3, skipped: 1, stopped: 0, unprocessed: 0 })
  assert.deepEqual(firstBatch.slice(0, -1).map(entry => entry.outcome), ["accepted", "rejected", "replayed", "rejected", "accepted", "rejected", "skipped"])
  assert.equal(firstBatch[3].status, 403)
  assert.equal(firstBatch[5].status, 409)
  assert.equal(readFileSync(batchFile, "utf8"), fileBytes)
  const observed = await api("/api/v1/observations", "POST", observation, sourceToken)
  assert.equal(observed.status, 200)
  const ack = await observed.json()
  assert.deepEqual(ack, { eventId: ack.eventId, sourceId: "filetest", observationId: "source-local", replayed: true })
  assert.equal((await api("/api/v1/inspect", "GET", undefined, sourceToken)).status, 401)
  const lifecyclePath = "/api/v1/inspect?collection=observations&sourceId=filetest&observationId=source-local"
  const lifecycleReply = await api(lifecyclePath)
  assert.equal(lifecycleReply.status, 200)
  const lifecycle = await lifecycleReply.json()
  const lifecycleRecord = lifecycle.page.items[0]
  assert.equal(lifecycle.summary.counts.observations, 2)
  assert.equal(lifecycleRecord.eventId, ack.eventId)
  assert.equal(lifecycleRecord.currentLifecycle, "SILENCED")
  assert.equal(lifecycleRecord.initial.action, "SILENCE")
  assert.deepEqual(lifecycleRecord.history.entries.map(entry => [entry.via, entry.action, entry.reasonCode]), [["initial", "SILENCE", "OPTED_OUT"]])
  assert.equal(lifecycleRecord.history.complete, true)
  assert.equal((await api(lifecyclePath, "GET", undefined, sourceToken)).status, 401)
  assert.equal((await (await api(lifecyclePath, "GET", undefined, otherToken)).json()).page.total, 0)
  const disabled = await api("/api/v1/events", "POST", { event: { ...input.event, id: "disabled", type: "signal" } })
  assert.equal(disabled.status, 200)
  assert.equal((await disabled.json()).decision.reason, "Proactive interactions are disabled")
  await stop()
  await start()
  const repeatedBatch = await runAdapter()
  assert.deepEqual(repeatedBatch.at(-1).summary, { lines: 7, accepted: 0, replayed: 3, rejected: 3, skipped: 1, stopped: 0, unprocessed: 0 })
  assert.equal(readFileSync(batchFile, "utf8"), fileBytes)
  assert.deepEqual((await (await api(lifecyclePath)).json()).page.items, [lifecycleRecord])
  const sourceReplay = await api("/api/v1/observations", "POST", observation, sourceToken)
  assert.equal(sourceReplay.status, 200)
  assert.deepEqual(await sourceReplay.json(), { ...ack, replayed: true })
  const sourceConflict = await api("/api/v1/observations", "POST", { observation: { ...observation.observation, data: { changed: true } } }, sourceToken)
  assert.equal(sourceConflict.status, 409)
  const sourceReceipt = await api("/api/v1/inspect?collection=receipts&eventId=" + encodeURIComponent(ack.eventId))
  assert.deepEqual((await sourceReceipt.json()).page.items[0].provenance, { version: 1, sourceId: "filetest", observationId: "source-local" })
  // Legacy route and v1 must share the same committed receipt ledger.
  const replay = await api("/api/events", "POST", input)
  assert.equal(replay.status, 200)
  const replayed = await replay.json()
  assert.equal(replayed.replayed, true)
  assert.equal(replayed.state.preferences.proactiveEnabled, false)
  const repeatedFeedback = await api("/api/v1/feedback", "POST", recorded)
  assert.equal(repeatedFeedback.status, 200)
  assert.deepEqual(await repeatedFeedback.json(), originalFeedback)
  const conflicting = await api("/api/v1/feedback", "POST", { ...recorded, outcome: "IGNORED" })
  assert.equal(conflicting.status, 409)
  assert.equal((await conflicting.json()).code, "CONFLICT")
  const privateFeedback = await api("/api/v1/feedback", "POST", recorded, otherToken)
  assert.equal(privateFeedback.status, 404)
  assert.equal((await privateFeedback.json()).code, "NOT_FOUND")
  const state = await api("/api/v1/state")
  assert.equal(state.headers.get("cache-control"), "no-store")
  const loaded = await state.json()
  assert.equal(loaded.state.recentEvents.at(-1).id, "disabled")
  assert.equal(loaded.state.preferences.proactiveEnabled, false)
  assert.equal(loaded.inbox.length, 1)
  const isolated = await api("/api/v1/state", "GET", undefined, otherToken)
  assert.equal((await isolated.json()).inbox.length, 0)
  const inspected = await api("/api/v1/inspect?collection=receipts&limit=1")
  assert.equal(inspected.status, 200)
  const inspection = await inspected.json()
  assert.equal(inspection.page.items[0].eventId, "disabled")
  assert.equal(inspection.summary.counts.waits, 0)
  assert.equal((await api("/api/v1/inspect?userId=other")).status, 403)
  const history = await api("/api/v1/inspect?collection=feedback&eventId=historical")
  assert.deepEqual((await history.json()).page.items, [originalFeedback.feedback])
  const oldState = await api("/api/state")
  assert.deepEqual(await oldState.json(), loaded)
  const backupFile = path.join(directory, "backup.sqlite")
  const restoredFile = path.join(directory, "restored.sqlite")
  assert.deepEqual(await copyDatabase(filename, backupFile), { users: 1, integrity: "ok" })
  await stop()
  assert.deepEqual(await copyDatabase(backupFile, restoredFile), { users: 1, integrity: "ok" })
  filename = restoredFile
  await start()
  assert.deepEqual(await (await api("/api/v1/state")).json(), loaded)
  assert.equal((await (await api("/api/v1/events", "POST", input)).json()).replayed, true)
  assert.deepEqual(await (await api("/api/v1/feedback", "POST", recorded)).json(), originalFeedback)
  assert.deepEqual(await (await api("/api/v1/observations", "POST", observation, sourceToken)).json(), { ...ack, replayed: true })
  assert.deepEqual((await (await api(lifecyclePath)).json()).page.items, [lifecycleRecord])
  const restoredBatch = await runAdapter()
  assert.deepEqual(restoredBatch, repeatedBatch)
  assert.equal(readFileSync(batchFile, "utf8"), fileBytes)
  assert.deepEqual(await (await api("/api/v1/state")).json(), loaded)
  console.log("Runtime smoke passed: observation lifecycle inspection, local JSON Lines CLI, partial batch isolation, file preservation, restored batch replay, authenticated observations, provenance, source replay, v1/legacy interoperability, WAIT recovery, isolation, feedback, opt-out, restart, online backup and restored runtime")
} catch (error) {
  console.error(logs)
  throw error
} finally {
  await stop()
  rmSync(directory, { recursive: true, force: true })
}
