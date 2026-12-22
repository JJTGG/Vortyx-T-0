import { parseTimestamp } from "@/time/timestamp"
import { validateRecommendation } from "@/engine/validate-recommendation"
import type {
  WaitQueue,
  WaitQueueEntry,
  WaitQueueTrigger,
} from "@/wait/types"

export class InMemoryWaitQueue implements WaitQueue {
  private readonly entries: WaitQueueEntry[] = []

  enqueue(entry: WaitQueueEntry): void {
    if (!Number.isFinite(parseTimestamp(entry.queuedAt))) {
      throw new Error("Wait queue requires a valid queued timestamp")
    }
    if (this.entries.some(previous => previous.event.id === entry.event.id)) return
    this.entries.push(structuredClone(entry))
  }

  getDue(trigger: WaitQueueTrigger): WaitQueueEntry[] {
    const nowTime = typeof trigger.now === "string"
      ? parseTimestamp(trigger.now)
      : NaN

    if (Number.isNaN(nowTime)) {
      throw new Error(
        "Wait queue requires a valid current timestamp",
      )
    }

    return this.entries.filter((entry) => {
      if (entry.recommendation.action !== "WAIT") {
        return false
      }

      const recommendation = entry.recommendation
      const queuedTime = parseTimestamp(entry.queuedAt)
      if (!Number.isFinite(queuedTime) || nowTime < queuedTime) return false

      // Invalid WAITs are due for terminal cleanup, not execution.
      if (!validateRecommendation(recommendation)) {
        return true
      }

      const expiryTime = parseTimestamp(
        recommendation.expiresAt,
      )

      if (
        !Number.isNaN(expiryTime) &&
        expiryTime <= nowTime
      ) {
        return true
      }

      if (recommendation.reconsiderWhen.type !== "time") {
        const triggerTime = parseTimestamp(trigger.event?.timestamp)
        if (!Number.isFinite(triggerTime) || triggerTime <= queuedTime || triggerTime > nowTime) return false
      }
      switch (recommendation.reconsiderWhen.type) {
        case "time": {
          const reconsiderTime = parseTimestamp(
            recommendation.reconsiderWhen.at,
          )

          return (
            !Number.isNaN(reconsiderTime) &&
            reconsiderTime <= nowTime
          )
        }

        case "event":
          return (
            trigger.event?.type ===
            recommendation.reconsiderWhen.eventType
          )

        case "state_change":
          return (
            trigger.event !== undefined &&
            Object.prototype.hasOwnProperty.call(
              trigger.event.data,
              recommendation.reconsiderWhen.field,
            )
          )

        case "new_evidence":
          return (
            trigger.event !== undefined &&
            Object.keys(trigger.event.data).length > 0
          )
      }
    }).map(entry => structuredClone(entry))
  }

  remove(eventId: string): void {
    const index = this.entries.findIndex(
      (entry) => entry.event.id === eventId,
    )

    if (index !== -1) {
      this.entries.splice(index, 1)
    }
  }

  getAll(): WaitQueueEntry[] {
    return structuredClone(this.entries)
  }

  clear(): void {
    this.entries.length = 0
  }
}