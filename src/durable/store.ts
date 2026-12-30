import { DatabaseSync } from "node:sqlite"
import { mkdirSync, chmodSync } from "node:fs"
import path from "node:path"
import type { UserState } from "@/state/types"
import type { Event } from "@/events/types"
import type { ProcessEventResult } from "@/application/process-event"
import type { WaitQueueEntry } from "@/wait/types"
import type { InteractionHistoryEntry } from "@/interaction/history"
import type { DecisionLogEntry } from "@/decision-log/types"
import type { FeedbackEntry } from "@/feedback/types"
import { parseTimestamp } from "@/time/timestamp"

import type { ObservationProvenance } from "@/observations/types"

import type { ObservationHistory } from "@/observations/lifecycle"

export type Receipt = { event: Event; result: ProcessEventResult; provenance?: ObservationProvenance; observationHistory?: ObservationHistory }
export type Snapshot = {
  version: 1
  state: UserState
  waits: WaitQueueEntry[]
  interactions: InteractionHistoryEntry[]
  feedback: FeedbackEntry[]
  decisions: DecisionLogEntry[]
  receipts: Receipt[]
}
export type Revision = { revision: number; snapshot: Snapshot }
export const MAX_RECEIPTS = 10_000
export const MAX_SNAPSHOT_BYTES = 32 * 1024 * 1024
export const ADMISSION_BYTES = 24 * 1024 * 1024

export class StorageCapacityError extends Error {}
export function isStorageCapacityError(error: unknown): boolean {
  // Node SQLite reports SQLITE_FULL (13), possibly with an extended code.
  return error instanceof StorageCapacityError || (error instanceof Error &&
    "errcode" in error && typeof error.errcode === "number" && (error.errcode & 255) === 13)
}

export function assertAdmission(snapshot: Snapshot): void {
  if (Buffer.byteLength(JSON.stringify(snapshot)) > ADMISSION_BYTES) {
    throw new StorageCapacityError("User storage admission threshold reached")
  }
}

export function emptySnapshot(state: UserState): Snapshot {
  return { version: 1, state, waits: [], interactions: [], feedback: [], decisions: [], receipts: [] }
}

function nextDue(snapshot: Snapshot): number | null {
  let due = Infinity
  for (const entry of snapshot.waits) {
    const rec = entry.recommendation
    if (rec.action !== "WAIT") throw Error("Invalid durable WAIT")
    due = Math.min(due, parseTimestamp(rec.expiresAt),
      rec.reconsiderWhen.type === "time" ? parseTimestamp(rec.reconsiderWhen.at) : Infinity)
  }
  if (Number.isNaN(due)) throw Error("Invalid durable WAIT boundary")
  return Number.isFinite(due) ? due : null
}

/** SQLite commits one entire user revision atomically; no external effects inside evaluation. */
export class DurableStore {
  private db: DatabaseSync
  constructor(filename: string) {
    if (filename !== ":memory:") mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(filename)
    if (filename !== ":memory:") chmodSync(filename, 0o600)
    this.db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;")
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS user_snapshots (
        user_id TEXT PRIMARY KEY,
        revision INTEGER NOT NULL CHECK(revision >= 1),
        payload TEXT NOT NULL,
        next_due INTEGER
      ) STRICT;
      CREATE INDEX IF NOT EXISTS user_due ON user_snapshots(next_due) WHERE next_due IS NOT NULL;
    `)
  }

  load(userId: string): Revision | null {
    const row = this.db.prepare("SELECT revision, payload FROM user_snapshots WHERE user_id=?").get(userId)
    if (!row) return null
    const snapshot = JSON.parse(String(row.payload)) as Snapshot
    if (snapshot.version !== 1 || snapshot.state?.userId !== userId ||
      typeof snapshot.state.preferences?.proactiveEnabled !== "boolean" ||
      !Array.isArray(snapshot.state.recentEvents) ||
      ![snapshot.waits, snapshot.interactions, snapshot.feedback, snapshot.decisions, snapshot.receipts].every(Array.isArray)) {
      throw Error("Invalid durable snapshot")
    }
    return { revision: Number(row.revision), snapshot }
  }

  commit(userId: string, expected: number, snapshot: Snapshot): boolean {
    if (snapshot.state.userId !== userId) throw Error("Snapshot user mismatch")
    const payload = JSON.stringify(snapshot)
    if (Buffer.byteLength(payload) > MAX_SNAPSHOT_BYTES) throw new StorageCapacityError("Durable user storage capacity reached")
    const due = nextDue(snapshot)
    const result = expected === 0
      ? this.db.prepare("INSERT INTO user_snapshots VALUES (?,1,?,?) ON CONFLICT(user_id) DO NOTHING").run(userId, payload, due)
      : this.db.prepare("UPDATE user_snapshots SET revision=revision+1,payload=?,next_due=? WHERE user_id=? AND revision=?").run(payload, due, userId, expected)
    return Number(result.changes) === 1
  }

  dueUsers(now: string, limit = 100): string[] {
    const time = parseTimestamp(now)
    if (!Number.isFinite(time)) throw Error("Invalid scheduler clock")
    return this.db.prepare("SELECT user_id FROM user_snapshots WHERE next_due<=? ORDER BY next_due,user_id LIMIT ?").all(time, limit).map(row => String(row.user_id))
  }

  /** Round-robin through due users, wrapping once without revisiting a user in a batch. */
  rotatingDueUsers(now: string, after: string, limit: number): string[] {
    const time = parseTimestamp(now)
    if (!Number.isFinite(time) || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw Error("Invalid scheduler batch")
    const next = this.db.prepare("SELECT user_id FROM user_snapshots WHERE user_id>? AND next_due<=? ORDER BY user_id LIMIT ?")
      .all(after, time, limit).map(row => String(row.user_id))
    if (next.length < limit && after) {
      next.push(...this.db.prepare("SELECT user_id FROM user_snapshots WHERE user_id<=? AND next_due<=? ORDER BY user_id LIMIT ?")
        .all(after, time, limit - next.length).map(row => String(row.user_id)))
    }
    return next
  }

  close(): void { this.db.close() }
}
