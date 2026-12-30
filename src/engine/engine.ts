import { isDeepStrictEqual } from "node:util"
import { parseTimestamp } from "@/time/timestamp"
import type { Event } from "@/events/types"
import type { Decision, Recommendation } from "@/engine/types"
import { determineIntelligenceNeed } from "@/engine/intelligence-gate"
import { reconsiderWait } from "@/engine/reconsider-wait"
import { snapshotRecommendation } from "@/engine/validate-recommendation"
import { createWaitRecommendation } from "@/engine/wait"
import { isWithinProactiveCooldown } from "@/engine/cooldown"
import type { IntelligenceProvider } from "@/intelligence/provider"
import type { EvaluationContext } from "@/intelligence/context"
import { RuleBasedIntelligenceProvider } from "@/intelligence/rule-based"
import type { FeedbackQuery } from "@/feedback/query"
import { getFeedbackContext } from "@/feedback/context"
import type { InteractionHistory } from "@/interaction/history"
import type { UserState } from "@/state/types"

// Provisional local guard, not a service-level guarantee.
const DEFAULT_PROVIDER_TIMEOUT_MS = 10_000
type EngineOptions = { providerTimeoutMs?: number }

const WAIT_RECONSIDER_DELAY_MS = 5 * 60 * 1000
const WAIT_EXPIRY_DELAY_MS = 60 * 60 * 1000

function areEventDataEqual(
  left: Record<string, unknown>,
  right: Record<string, unknown>,
): boolean {
  return isDeepStrictEqual(left, right)
}

function createBoundedWait(
  event: Event,
  reason: string,
  decisionEventId = event.id,
  now = event.timestamp,
): Decision {
  const eventTime = parseTimestamp(now)

  if (Number.isNaN(eventTime) || eventTime + WAIT_EXPIRY_DELAY_MS > 253402300799999) {
    return {
      action: "SILENCE",
      reason: "Cannot create bounded WAIT from an invalid event timestamp",
      eventId: decisionEventId,
      source: "deterministic",
    }
  }

  const reconsiderAt = new Date(
    eventTime + WAIT_RECONSIDER_DELAY_MS,
  ).toISOString()

  const expiresAt = new Date(
    eventTime + WAIT_EXPIRY_DELAY_MS,
  ).toISOString()

  const recommendation = createWaitRecommendation(
    reason,
    {
      type: "time",
      at: reconsiderAt,
    },
    expiresAt,
  )

  return {
    action: "WAIT",
    reason,
    eventId: decisionEventId,
    source: "deterministic",
    recommendation,
  }
}

export class ProactivityEngine {
  private readonly intelligenceProvider: IntelligenceProvider
  private readonly feedbackQuery?: FeedbackQuery
  private readonly interactionHistory?: InteractionHistory
  private readonly providerTimeoutMs: number

  constructor(
    intelligenceProvider?: IntelligenceProvider,
    feedbackQuery?: FeedbackQuery,
    interactionHistory?: InteractionHistory,
    options: EngineOptions = {},
  ) {
    this.intelligenceProvider =
      intelligenceProvider ??
      new RuleBasedIntelligenceProvider()

    this.feedbackQuery = feedbackQuery
    this.interactionHistory = interactionHistory
    const timeout = options.providerTimeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS
    if (!Number.isInteger(timeout) || timeout <= 0 || timeout > 2_147_483_647) {
      throw new RangeError("Provider timeout must be a positive timer duration")
    }
    this.providerTimeoutMs = timeout
  }

  private buildEvaluationContext(
    eventId: string,
    now: string,
  ): EvaluationContext {
    if (!this.feedbackQuery) {
      return {
        feedback: [],
      }
    }

    return {
      feedback: getFeedbackContext(
        eventId,
        this.feedbackQuery,
        now,
      ),
    }
  }

  private async evaluateEvent(
    event: Event,
    state: UserState,
    checkDuplicates: boolean,
    decisionEventId = event.id,
    now = event.timestamp,
  ): Promise<Decision> {
    const eventTime = parseTimestamp(event.timestamp)
    const nowTime = parseTimestamp(now)
    if (!Number.isFinite(eventTime) || !Number.isFinite(nowTime) || eventTime > nowTime) {
      return { action: "SILENCE", reason: !Number.isFinite(eventTime)
        ? "Cannot create bounded WAIT from an invalid event timestamp"
        : "Invalid evaluation time or future event", eventId: decisionEventId, source: "deterministic" }
    }
    if (!state.preferences.proactiveEnabled) {
      return {
        action: "SILENCE",
        reason: "Proactive interactions are disabled",
        eventId: decisionEventId,
        source: "deterministic",
      }
    }

    if (checkDuplicates) {
      const duplicate = state.recentEvents.some(
        (recentEvent) =>
          recentEvent.id === event.id || (recentEvent.type === event.type &&
          recentEvent.source === event.source &&
          areEventDataEqual(
            recentEvent.data,
            event.data,
          )),
      )

      if (duplicate) {
        return {
          action: "SILENCE",
          reason: "Duplicate event detected",
          eventId: decisionEventId,
          source: "deterministic",
        }
      }
    }

    if (
      this.interactionHistory &&
      isWithinProactiveCooldown(
        now,
        this.interactionHistory,
        true,
      )
    ) {
      return {
        action: "SILENCE",
        reason: "Proactive interaction cooldown is active",
        eventId: decisionEventId,
        source: "deterministic",
      }
    }

    const intelligenceNeed = determineIntelligenceNeed(event)

    if (!intelligenceNeed.required) {
      return {
        action: "SILENCE",
        reason: intelligenceNeed.reason,
        eventId: decisionEventId,
        source: "deterministic",
      }
    }

    let context: EvaluationContext
    try {
      context = this.buildEvaluationContext(decisionEventId, now)
    } catch {
      return { action: "SILENCE", reason: "Feedback context is invalid or unavailable", eventId: decisionEventId, source: "deterministic" }
    }

    let raw: unknown
    const controller = new AbortController()
    const deadlineError = new Error("Intelligence provider timed out")
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(deadlineError)
          controller.abort()
        }, this.providerTimeoutMs)
      })
      // Pass detached data so a provider cannot accidentally mutate engine state.
      const input = structuredClone({ event, state, context })
      const evaluation = Promise.resolve().then(() =>
        this.intelligenceProvider.evaluate(
          input.event, input.state, input.context, controller.signal,
        ),
      )
      raw = await Promise.race([evaluation, timeout])
    } catch (cause) {
      return createBoundedWait(
        event,
        cause === deadlineError
          ? "Intelligence provider timed out"
          : "Intelligence provider failed",
        decisionEventId,
        now,
      )
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }

    const recommendation = snapshotRecommendation(raw)
    if (!recommendation || (recommendation.action === "WAIT" &&
      (parseTimestamp(recommendation.expiresAt) <= nowTime ||
        parseTimestamp(recommendation.expiresAt) - nowTime > 86_400_000 ||
        (recommendation.reconsiderWhen.type === "time" && parseTimestamp(recommendation.reconsiderWhen.at) <= nowTime)))) {
      return {
        action: "SILENCE",
        reason: "Intelligence provider returned an invalid recommendation",
        eventId: decisionEventId,
        source: "deterministic",
      }
    }

    return {
      action: recommendation.action,
      reason: recommendation.reason,
      eventId: decisionEventId,
      source: "llm",
      recommendation,
    }
  }

  async evaluate(
    event: Event,
    state: UserState,
    now = event.timestamp,
  ): Promise<Decision> {
    return this.evaluateEvent(event, state, true, event.id, now)
  }

  async evaluateReconsideredWait(
    wait: Recommendation,
    event: Event,
    state: UserState,
    now: string,
    decisionEventId = event.id,
  ): Promise<Decision> {
    const reconsideration = reconsiderWait(
      wait,
      event,
      now,
    )

    switch (reconsideration.action) {
      case "KEEP_WAITING":
        return {
          action: "WAIT",
          reason: reconsideration.reason,
          eventId: decisionEventId,
          source: "deterministic",
          recommendation: wait,
        }

      case "EXPIRED":
        return {
          action: "SILENCE",
          reason: reconsideration.reason,
          eventId: decisionEventId,
          source: "deterministic",
        }

      case "RECONSIDER": {
        const decision = await this.evaluateEvent(
          event,
          state,
          false,
          decisionEventId,
          now,
        )
        if (wait.action !== "WAIT" || decision.recommendation?.action !== "WAIT") return decision
        const next = decision.recommendation
        const expiresAt = parseTimestamp(next.expiresAt) > parseTimestamp(wait.expiresAt)
          ? wait.expiresAt : next.expiresAt
        if (next.reconsiderWhen.type === "time" && parseTimestamp(next.reconsiderWhen.at) >= parseTimestamp(expiresAt)) {
          return { action: "SILENCE", reason: "WAIT retry would exceed its deadline", eventId: decisionEventId, source: "deterministic" }
        }
        return { ...decision, recommendation: { ...next, expiresAt } }
      }
    }
  }
}