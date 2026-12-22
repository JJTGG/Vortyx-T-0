import { parseTimestamp } from "@/time/timestamp"
import type { InteractionHistory } from "@/interaction/history"

export const PROACTIVE_COOLDOWN_MS = 30 * 60 * 1000

export function isWithinProactiveCooldown(
  eventTimestamp: string,
  history: InteractionHistory,
  failClosed = false,
): boolean {
  const eventTime = parseTimestamp(eventTimestamp)

  if (Number.isNaN(eventTime)) {
    return failClosed
  }

  const recentInteraction = history.getRecent(1)[0]

  if (!recentInteraction) {
    return false
  }

  const interactionTime = parseTimestamp(
    recentInteraction.initiatedAt,
  )

  if (Number.isNaN(interactionTime) || interactionTime > eventTime) {
    return failClosed
  }

  return (
    eventTime - interactionTime >= 0 &&
    eventTime - interactionTime < PROACTIVE_COOLDOWN_MS
  )
}