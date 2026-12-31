import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { createServer } from "node:net"
import { once } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"

const directory = mkdtempSync(path.join(tmpdir(), "vortyx-worker-"))
const filename = path.join(directory, "runtime.sqlite")
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const children = new Set()
const env = { ...process.env, VORTYX_SCHEDULER_MODE: "worker", VORTYX_DB_PATH: filename }

function launch(overrides = {}, args = ["--experimental-transform-types", "scripts/worker.mjs"]) {
  const child = spawn(process.execPath, args, {
    env: { ...env, ...overrides }, stdio: ["ignore", "pipe", "pipe"],
  })
  children.add(child)
  let logs = ""
  for (const stream of [child.stdout, child.stderr]) stream.on("data", data => { logs += data.toString() })
  const closed = once(child, "close").then(([code, signal]) => ({ code, signal, logs }))
  return { child, closed, logs: () => logs }
}
async function waitFor(fn, label) {
  for (let i = 0; i < 100; i++) {
    if (await fn()) return
    await delay(100)
  }
  throw Error(label)
}
async function stop(run, signal = "SIGTERM") {
  if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill(signal)
  const timeout = setTimeout(() => run.child.kill("SIGKILL"), 5000)
  try { return await run.closed } finally { clearTimeout(timeout) }
}
function seed(userId) {
  const db = new DatabaseSync(filename)
  try {
    db.exec("CREATE TABLE IF NOT EXISTS user_snapshots(user_id TEXT PRIMARY KEY,revision INTEGER NOT NULL CHECK(revision>=1),payload TEXT NOT NULL,next_due INTEGER) STRICT")
    const past = new Date(Date.now() - 60_000).toISOString()
    const event = { id: "private-event", type: "signal", source: "smoke", timestamp: past, data: {} }
    const snapshot = {
      version: 1, state: { userId, preferences: { proactiveEnabled: true }, recentEvents: [event] },
      waits: [{ event, queuedAt: past, recommendation: { action: "WAIT", reason: "test", evidence: [],
        reconsiderWhen: { type: "event", eventType: "signal" }, expiresAt: new Date(Date.now() - 1000).toISOString() } }],
      interactions: [], feedback: [], decisions: [], receipts: [],
    }
    db.prepare("INSERT INTO user_snapshots VALUES (?,1,?,?)").run(userId, JSON.stringify(snapshot), Date.now() - 1000)
  } finally { db.close() }
}
function read(userId) {
  const db = new DatabaseSync(filename, { readOnly: true })
  try {
    const row = db.prepare("SELECT revision,payload,next_due FROM user_snapshots WHERE user_id=?").get(userId)
    return { ...row, snapshot: JSON.parse(row.payload) }
  } finally { db.close() }
}
try {
  for (const overrides of [
    { VORTYX_SCHEDULER_MODE: "web" },
    { VORTYX_SCHEDULER_MODE: "invalid" },
    { VORTYX_DB_PATH: "" },
    { VORTYX_DB_PATH: "relative.sqlite" },
  ]) {
    const rejected = launch(overrides)
    await waitFor(() => rejected.child.exitCode !== null, "invalid worker did not exit")
    const result = await rejected.closed
    assert.equal(result.code, 1)
    assert.match(result.logs, /worker startup failed/)
    assert.doesNotMatch(result.logs, /worker started/)
  }
  seed("private-first")
  const first = launch()
  await waitFor(() => first.logs().includes("worker started"), "worker did not start")
  await waitFor(() => read("private-first").snapshot.waits.length === 0, "worker did not recover expired WAIT")
  assert.equal(read("private-first").revision, 2)
  assert.equal(read("private-first").next_due, null)
  assert.equal(read("private-first").snapshot.decisions.at(-1).reason, "WAIT has expired")
  const firstExit = await stop(first)
  assert.equal(firstExit.code, 0)
  assert.equal(firstExit.signal, null)
  assert.match(firstExit.logs, /worker stopped/)
  assert.doesNotMatch(firstExit.logs, /private-first|private-event/)
  seed("private-second")
  const second = launch()
  await waitFor(() => second.logs().includes("worker started"), "worker did not restart")
  await waitFor(() => read("private-second").snapshot.waits.length === 0, "restart did not recover pending work")
  assert.equal(read("private-first").revision, 2, "restart must not repeat completed work")
  assert.equal(read("private-second").revision, 2)
  const secondExit = await stop(second, "SIGINT")
  assert.equal(secondExit.code, 0)
  assert.match(secondExit.logs, /worker stopped/)
  // The actual production HTTP process has no scheduler in worker mode.
  seed("private-third")
  const server = createServer()
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  const token = randomBytes(32).toString("hex")
  const base = "http://127.0.0.1:" + port
  const web = launch({ NEXT_TELEMETRY_DISABLED: "1", VORTYX_API_TOKENS: JSON.stringify({ "private-third": token }) },
    ["node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", String(port)])
  const inspect = async () => {
    const response = await fetch(base + "/api/v1/inspect", { headers: { Authorization: "Bearer " + token } })
    assert.equal(response.status, 200)
    return response.json()
  }
  await waitFor(async () => {
    try { return (await inspect()).summary.counts.waits === 1 } catch { return false }
  }, "web process did not serve pending WAIT")
  await delay(5500)
  assert.equal(read("private-third").revision, 1, "web must not schedule in worker mode")
  const concurrentWorker = launch()
  await waitFor(async () => (await inspect()).summary.counts.waits === 0, "independent worker did not update shared HTTP state")
  assert.equal(read("private-third").revision, 2)
  assert.equal((await stop(concurrentWorker)).code, 0)
  await stop(web)
  console.log("Independent worker recovery, shutdown and web ownership verified")
} finally {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = once(child, "close")
      child.kill("SIGKILL")
      await closed
    }
  }
  rmSync(directory, { recursive: true, force: true })
}
