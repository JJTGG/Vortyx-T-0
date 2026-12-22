import { parseTimestamp } from "@/time/timestamp"
import { runSerial } from "@/application/serial"
import type { Event } from "@/events/types"
import type { ProactivityEngine } from "@/engine/engine"
import type { InteractionDelivery } from "@/interaction/delivery"
import type { InteractionHistory } from "@/interaction/history"
import type { DecisionLog } from "@/decision-log/types"
import type { WaitQueue } from "@/wait/types"
import type { UserStateStore } from "@/state/store"
import type { UserState } from "@/state/types"
import {
  appendRecentEvent,
} from "@/state/evolve"
import {
  processEvent,
  type ProcessEventResult,
} from "@/application/process-event"

export type ProcessUserEventDependencies = {
  stateStore: UserStateStore
  engine: ProactivityEngine
  delivery: InteractionDelivery
  decisionLog?: DecisionLog
  interactionHistory?: InteractionHistory
  waitQueue?: WaitQueue
  now?: () => string
  scopeUserId?: string
}

export type ProcessUserEventResult =
  ProcessEventResult & {
    state: UserState
  }

export async function processUserEvent(
  userId: string,
  event: Event,
  dependencies: ProcessUserEventDependencies,
): Promise<ProcessUserEventResult> {
  if (userId.trim().length === 0) {
    throw new Error(
      "User ID must not be empty",
    )
  }

  if (dependencies.scopeUserId !== undefined && dependencies.scopeUserId !== userId) {
    throw Error("Runtime dependencies belong to a different user")
  }
  return runSerial(dependencies.stateStore, userId, async () => {
    const state =
      await dependencies.stateStore.get(
        userId,
      )

    if (state.userId !== userId) {
      throw new Error(
        "State store returned state for a different user",
      )
    }

    const now = dependencies.now?.() ?? event.timestamp
    const result =
      await processEvent(
        event,
        state,
        dependencies.engine,
        dependencies.delivery,
        dependencies.decisionLog,
        dependencies.interactionHistory,
        dependencies.waitQueue,
        now,
      )

    const eventTime = parseTimestamp(event.timestamp)
    const nowTime = parseTimestamp(now)
    // Rejected timestamps must not reserve IDs or evict valid history.
    if (!Number.isFinite(eventTime) || !Number.isFinite(nowTime) || eventTime > nowTime) {
      return { ...result, state }
    }

    const nextState = state.recentEvents.some(previous => previous.id === event.id)
      ? state
      : appendRecentEvent(
        state,
        event,
      )

    await dependencies.stateStore.save(
      nextState,
    )

    return {
      ...result,
      state: nextState,
    }
  })
}
