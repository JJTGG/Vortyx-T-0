// Operator-only local SQLite backup, verification and recovery. No credentials or HTTP exposure.
import { DatabaseSync, backup } from "node:sqlite"
import { chmodSync, closeSync, existsSync, fsyncSync, linkSync, mkdtempSync, openSync, rmSync, statSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"

const MAX_BYTES = 32 * 1024 * 1024
const sidecars = file => ["-wal", "-shm", "-journal"].map(suffix => file + suffix)
function assertNew(file) {
  if ([file, ...sidecars(file)].some(existsSync)) throw Error("Destination or SQLite sidecar already exists; choose a new path")
}
function assertSource(file) {
  if (!statSync(file).isFile()) throw Error("Source must be an existing database file")
}

export function verifyDatabase(file) {
  assertSource(file)
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    db.exec("PRAGMA busy_timeout=5000; BEGIN")
    const integrity = db.prepare("PRAGMA quick_check").all()
    if (integrity.length !== 1 || integrity[0].quick_check !== "ok") throw Error("SQLite integrity check failed")
    const columns = db.prepare("PRAGMA table_info(user_snapshots)").all().map(column => column.name)
    if (columns.join(",") !== "user_id,revision,payload,next_due") throw Error("Unexpected Vortyx snapshot schema")
    let users = 0
    for (const row of db.prepare("SELECT user_id,revision,payload,next_due FROM user_snapshots").iterate()) {
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(row.user_id) || !Number.isSafeInteger(row.revision) || row.revision < 1 ||
        typeof row.payload !== "string" || Buffer.byteLength(row.payload) > MAX_BYTES) throw Error("Invalid snapshot metadata")
      const s = JSON.parse(row.payload)
      if (s?.version !== 1 || s.state?.userId !== row.user_id || typeof s.state.preferences?.proactiveEnabled !== "boolean" ||
        !Array.isArray(s.state.recentEvents) || ![s.waits, s.interactions, s.feedback, s.decisions, s.receipts].every(Array.isArray)) {
        throw Error("Invalid snapshot envelope")
      }
      let due = Infinity
      for (const entry of s.waits) {
        const rec = entry.recommendation
        if (rec?.action !== "WAIT" || !rec.reconsiderWhen) throw Error("Invalid pending WAIT")
        const expiry = Date.parse(rec.expiresAt)
        const reconsider = rec.reconsiderWhen.type === "time" ? Date.parse(rec.reconsiderWhen.at) : Infinity
        if (!Number.isFinite(expiry) || Number.isNaN(reconsider)) throw Error("Invalid pending WAIT timestamp")
        due = Math.min(due, expiry, reconsider)
      }
      if ((Number.isFinite(due) ? due : null) !== row.next_due) throw Error("Snapshot due index mismatch")
      users++
    }
    db.exec("COMMIT")
    return { users, integrity: "ok" }
  } finally { db.close() }
}

// SQLite's online backup includes committed WAL content. Publish only a validated,
// self-contained new database; never replace an existing file or its sidecars.
export async function copyDatabase(sourceFile, targetFile) {
  const source = path.resolve(sourceFile)
  const target = path.resolve(targetFile)
  assertSource(source)
  assertNew(target)
  const staging = mkdtempSync(path.join(path.dirname(target), ".vortyx-copy-"))
  const staged = path.join(staging, "snapshot.sqlite")
  try {
    const sourceDb = new DatabaseSync(source, { readOnly: true })
    try {
      sourceDb.exec("PRAGMA busy_timeout=5000")
      await backup(sourceDb, staged)
    } finally { sourceDb.close() }
    chmodSync(staged, 0o600)
    // Normalize the staged copy, never the source, to a standalone journal mode.
    const destination = new DatabaseSync(staged)
    try {
      const mode = destination.prepare("PRAGMA journal_mode=DELETE").get().journal_mode
      if (mode !== "delete") throw Error("Could not finalize independent backup")
    } finally { destination.close() }
    const report = verifyDatabase(staged)
    const fd = openSync(staged, "r")
    try { fsyncSync(fd) } finally { closeSync(fd) }
    assertNew(target)
    linkSync(staged, target) // atomic creation; refuses an existing destination
    return report
  } finally { rmSync(staging, { recursive: true, force: true }) }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [command, source, target, ...unexpected] = process.argv.slice(2)
  try {
    if (unexpected.length || !source || !["backup", "restore", "verify"].includes(command) ||
      (command === "verify" ? target !== undefined : !target)) {
      throw Error("Usage: node scripts/storage-recovery.mjs verify SOURCE | backup SOURCE NEW_FILE | restore BACKUP NEW_FILE")
    }
    const report = command === "verify" ? verifyDatabase(source) : await copyDatabase(source, target)
    console.log(JSON.stringify({ operation: command, ...report }))
  } catch {
    // No file paths, payloads, user IDs, or raw SQLite exceptions in operator logs.
    console.error("Vortyx storage operation failed. Check arguments, file permissions, destination collisions and database integrity.")
    process.exitCode = 1
  }
}
