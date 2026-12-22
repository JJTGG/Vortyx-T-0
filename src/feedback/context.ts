import type { FeedbackEntry } from "@/feedback/types"
import type { FeedbackQuery } from "@/feedback/query"
import { snapshotFeedback } from "@/feedback/validate"
import { parseTimestamp } from "@/time/timestamp"

// Overflow is ambiguous (including potentially omitted negative feedback).
// Fail closed rather than cherry-pick entries.
const MAX_CONTEXT_ENTRIES = 32

export function getFeedbackContext(
  eventId: string,
  feedbackQuery: FeedbackQuery,
  now?: string,
): FeedbackEntry[] {
  const entries = feedbackQuery.getByEventId(eventId)
  if (!Array.isArray(entries) || entries.length > MAX_CONTEXT_ENTRIES) throw Error("Invalid or excessive feedback context")
  const cutoff = now === undefined ? Infinity : parseTimestamp(now)
  if (Number.isNaN(cutoff)) throw Error("Invalid feedback context time")
  const unique = new Map<string, FeedbackEntry>()
  for (const raw of entries) {
    const entry = snapshotFeedback(raw)
    if (entry.eventId !== eventId || parseTimestamp(entry.recordedAt) > cutoff) continue
    unique.set(JSON.stringify(entry), entry)
  }
  return [...unique.values()]
}
