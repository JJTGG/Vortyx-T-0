import { parseTimestamp } from "@/time/timestamp"
import type { FeedbackEntry } from "@/feedback/types"

// Provisional local limits, not a public feedback contract.
const MAX_DEPTH = 8
const MAX_NODES = 512
const MAX_BYTES = 16_384

/** Validate and detach JSON data without invoking accessors or coercion hooks. */
export function snapshotJson(value: unknown): unknown {
  let nodes = 0
  let bytes = 0
  const seen = new Set<object>()
  function copy(value: unknown, depth: number): unknown {
    if (++nodes > MAX_NODES || depth > MAX_DEPTH) throw Error("Feedback exceeds structural limits")
    if (typeof value === "string") {
      bytes += Buffer.byteLength(value)
      if (bytes > MAX_BYTES) throw Error("Feedback exceeds size limit")
      return value
    }
    if (value === null || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) return value
    if (typeof value !== "object" || seen.has(value)) throw Error("Feedback must contain JSON data")
    const array = Array.isArray(value)
    if (!array && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
      throw Error("Feedback must contain plain JSON objects")
    }
    seen.add(value)
    const keys = Reflect.ownKeys(value)
    const entries: [string, unknown][] = []
    if (array && value.length > MAX_NODES) throw Error("Feedback exceeds structural limits")
    for (const key of keys) {
      if (array && key === "length") continue
      if (typeof key !== "string" || ["__proto__", "constructor", "prototype"].includes(key)) throw Error("Unsupported feedback key")
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (!descriptor?.enumerable || !("value" in descriptor)) throw Error("Feedback accessors are unsupported")
      bytes += Buffer.byteLength(key)
      if (bytes > MAX_BYTES) throw Error("Feedback exceeds size limit")
      if (array && key !== String(entries.length)) throw Error("Feedback arrays must be dense")
      entries.push([key, copy(descriptor.value, depth + 1)])
    }
    seen.delete(value)
    if (array && entries.length !== value.length) throw Error("Feedback arrays must be dense")
    return array ? entries.map(([, item]) => item) : Object.fromEntries(entries)
  }

  return copy(value, 0)
}

export function snapshotFeedback(value: unknown): FeedbackEntry {
  const entry = snapshotJson(value) as Partial<FeedbackEntry> | null
  if (!entry || typeof entry !== "object" || typeof entry.eventId !== "string" || !entry.eventId.trim() ||
      typeof entry.recordedAt !== "string" || !Number.isFinite(parseTimestamp(entry.recordedAt)) || !entry.data || typeof entry.data !== "object" || Array.isArray(entry.data)) {
    throw Error("Invalid feedback entry")
  }
  if (Object.hasOwn(entry.data, "useful") && typeof entry.data.useful !== "boolean") throw Error("Feedback usefulness must be boolean")
  return { eventId: entry.eventId, data: entry.data, recordedAt: entry.recordedAt }
}
