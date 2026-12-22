import { snapshotFeedback } from "@/feedback/validate"
import type {
  FeedbackEntry,
  FeedbackRecorder,
} from "@/feedback/types"
import type { FeedbackQuery } from "@/feedback/query"

export class InMemoryFeedbackRecorder
  implements FeedbackRecorder, FeedbackQuery
{
  private readonly entries: FeedbackEntry[] = []

  record(entry: FeedbackEntry): void {
    this.entries.push(snapshotFeedback(entry))
  }

  getEntries(): FeedbackEntry[] {
    return structuredClone(this.entries)
  }

  getByEventId(eventId: string): FeedbackEntry[] {
    return structuredClone(this.entries.filter(
      (entry) => entry.eventId === eventId,
    ))
  }

  getRecent(limit: number): FeedbackEntry[] {
    if (!Number.isInteger(limit) || limit < 0) {
      throw new Error(
        "Feedback limit must be a non-negative integer",
      )
    }

    return limit === 0 ? [] : structuredClone(this.entries.slice(-limit).reverse())
  }

  clear(): void {
    this.entries.length = 0
  }
}