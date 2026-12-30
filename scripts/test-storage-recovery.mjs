import assert from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import { mkdtempSync, rmSync, statSync, writeFileSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { copyDatabase, verifyDatabase } from "./storage-recovery.mjs"

const dir = mkdtempSync(path.join(tmpdir(), "vortyx-recovery-"))
const live = path.join(dir, "live.sqlite")
const saved = path.join(dir, "backup.sqlite")
const restored = path.join(dir, "restored.sqlite")
const db = new DatabaseSync(live)
try {
  db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE user_snapshots(user_id TEXT PRIMARY KEY,revision INTEGER NOT NULL CHECK(revision>=1),payload TEXT NOT NULL,next_due INTEGER) STRICT")
  const event = { id: "pending", type: "signal", source: "test", timestamp: "2026-12-30T04:00:00Z", data: {} }
  const expiry = "2026-12-30T04:10:00Z"
  const snapshot = { version: 1, state: { userId: "test", preferences: { proactiveEnabled: false }, recentEvents: [event] },
    waits: [{ event, queuedAt: event.timestamp, recommendation: { action: "WAIT", reason: "test", evidence: [], reconsiderWhen: { type: "event", eventType: "signal" }, expiresAt: expiry } }],
    interactions: [{ eventId: "historical", message: "test", reason: "test", initiatedAt: event.timestamp }],
    feedback: [{ eventId: "historical", data: { outcome: "IGNORED" }, recordedAt: event.timestamp }],
    decisions: [], receipts: [{ event, result: { decision: { action: "WAIT", source: "deterministic", reason: "test", eventId: event.id }, interaction: null, lifecycle: "QUEUED" } }] }
  db.prepare("INSERT INTO user_snapshots VALUES (?,1,?,?)").run("test", JSON.stringify(snapshot), Date.parse(expiry))
  // Database connection stays open with committed data in the WAL.
  assert.ok(statSync(live + "-wal").size > 0)
  assert.deepEqual(await copyDatabase(live, saved), { users: 1, integrity: "ok" })
  db.prepare("UPDATE user_snapshots SET revision=2 WHERE user_id='test'").run()
  assert.deepEqual(await copyDatabase(saved, restored), { users: 1, integrity: "ok" })
  const recovered = new DatabaseSync(restored, { readOnly: true })
  try {
    const row = recovered.prepare("SELECT * FROM user_snapshots").get()
    assert.equal(row.revision, 1)
    assert.deepEqual(JSON.parse(row.payload), snapshot)
    assert.equal(row.next_due, Date.parse(expiry))
  } finally { recovered.close() }
  assert.equal(statSync(saved).mode & 0o777, 0o600)
  const original = readFileSync(restored)
  await assert.rejects(copyDatabase(live, restored), /already exists/)
  assert.deepEqual(readFileSync(restored), original)
  const collision = path.join(dir, "collision.sqlite")
  writeFileSync(collision + "-wal", "do not touch")
  await assert.rejects(copyDatabase(live, collision), /already exists/)
  assert.equal(readFileSync(collision + "-wal", "utf8"), "do not touch")
  const bad = path.join(dir, "invalid.sqlite")
  writeFileSync(bad, "not a database")
  assert.throws(() => verifyDatabase(bad))
  db.prepare("UPDATE user_snapshots SET next_due=NULL WHERE user_id='test'").run()
  assert.throws(() => verifyDatabase(live), /due index mismatch/)
  await assert.rejects(copyDatabase(live, path.join(dir, "invalid-backup.sqlite")), /due index mismatch/)
  console.log("Storage recovery passed: live WAL backup, independent restore, full payload equality, destination safety, corrupt/invalid snapshot rejection")
} finally {
  db.close()
  rmSync(dir, { recursive: true, force: true })
}
