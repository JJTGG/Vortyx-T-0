import { parseTimestamp } from "@/time/timestamp"
import type { Event } from "@/events/types"
import type { ReconsiderCondition } from "@/engine/types"

export function shouldReconsider(
  condition: ReconsiderCondition,
  event: Event,
  now: string,
): boolean {
  const nowTime = parseTimestamp(now)
  const eventTime = parseTimestamp(event.timestamp)
  if (!Number.isFinite(nowTime) || !Number.isFinite(eventTime) || eventTime > nowTime) return false
  switch (condition.type) {
    case "time":
      return nowTime >= parseTimestamp(condition.at)

    case "event":
      return event.type === condition.eventType

    case "state_change":
      return Object.prototype.hasOwnProperty.call(
        event.data,
        condition.field,
      )

    case "new_evidence":
      return Object.keys(event.data).length > 0
  }
}