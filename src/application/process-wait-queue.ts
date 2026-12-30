import { runSerial } from "@/application/serial"
import { reconsiderWait } from "@/engine/reconsider-wait"
import type { Event } from "@/events/types"
import type { ProactivityEngine } from "@/engine/engine"
import type { Decision } from "@/engine/types"
import type { EventLifecycleState } from "@/lifecycle/types"
import {
  beginEvaluation,
  transitionFromDecision,
} from "@/lifecycle/transition"
import type { InteractionDelivery } from "@/interaction/delivery"
import { executeInteraction } from "@/interaction/execute"
import type { InteractionRequest } from "@/interaction/types"
import type { InteractionHistory } from "@/interaction/history"
import type { DecisionLog } from "@/decision-log/types"
import type { WaitQueue } from "@/wait/types"
import type { UserState } from "@/state/types"

// Provisional limit for local hardening, not a product SLA.
const MAX_RECONSIDERATIONS = 3

export type ProcessWaitQueueResult = {
  eventId: string
  decision: Decision
  interaction: InteractionRequest | null
  lifecycle: EventLifecycleState
}

export async function processWaitQueue(
  now: string,
  state: UserState,
  engine: ProactivityEngine,
  queue: WaitQueue,
  delivery: InteractionDelivery,
  decisionLog?: DecisionLog,
  interactionHistory?: InteractionHistory,
  triggerEvent?: Event,
  maxEntries = Infinity,
): Promise<ProcessWaitQueueResult[]> {
  return runSerial(queue, "queue", async () => {
    const dueEntries = queue.getDue({
      now,
      event: triggerEvent,
    })
    const results: ProcessWaitQueueResult[] = []

    for (const entry of dueEntries.slice(0, maxEntries)) {
      const evaluatingState = beginEvaluation("QUEUED")

      const evaluationEvent = entry.recommendation.action === "WAIT" &&
        entry.recommendation.reconsiderWhen?.type === "time"
        ? entry.event : triggerEvent ?? entry.event
      const reconsideration = reconsiderWait(entry.recommendation, evaluationEvent, now)

      let decision = await engine.evaluateReconsideredWait(
        entry.recommendation,
        evaluationEvent,
        state,
        now,
        entry.event.id,
      )

      const retryCount = (entry.reconsiderations ?? 0) + 1
      if (reconsideration.action === "RECONSIDER" && decision.action === "WAIT" && retryCount >= MAX_RECONSIDERATIONS) {
        decision = { action: "SILENCE", reason: "WAIT retry limit reached", eventId: entry.event.id, source: "deterministic" }
      }

      const lifecycle = transitionFromDecision(
        evaluatingState,
        decision.action,
      )

      decisionLog?.record({
        eventId: decision.eventId,
        action: decision.action,
        source: decision.source,
        reason: decision.reason,
        recommendation: decision.recommendation,
        recordedAt: now,
      })

      if (reconsideration.action !== "KEEP_WAITING") {
        queue.remove(entry.event.id)

        if (decision.action === "WAIT" && decision.recommendation?.action === "WAIT") {
          queue.enqueue({
            event: entry.event,
            recommendation: decision.recommendation,
            queuedAt: now,
            reconsiderations: retryCount,
          })
        }
      }

      const interaction = await executeInteraction(
        decision,
        delivery,
      )

      if (interaction !== null) {
        interactionHistory?.record({
          ...interaction,
          initiatedAt: now,
        })
      }

      results.push({
        eventId: entry.event.id,
        decision,
        interaction,
        lifecycle,
      })
    }

    return results
  })
}
