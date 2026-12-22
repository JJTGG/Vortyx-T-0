import type { DecisionAction } from "@/engine/types"
import type { EventLifecycleState } from "@/lifecycle/types"

export function transitionFromDecision(
  state: EventLifecycleState,
  action: DecisionAction,
): EventLifecycleState {
  if (state !== "EVALUATING" && state !== "RE_EVALUATING") {
    throw new Error(
      `Decision cannot be applied from lifecycle state: ${state}`,
    )
  }

  switch (action) {
    case "SPEAK":
      return "INITIATED"

    case "WAIT":
      return "QUEUED"

    case "SILENCE":
      return "SILENCED"
    default:
      throw new Error("Unknown decision action")
  }
}

export function beginEvaluation(
  state: EventLifecycleState,
): EventLifecycleState {
  if (state !== "OBSERVED" && state !== "QUEUED") {
    throw new Error(
      `Evaluation cannot begin from lifecycle state: ${state}`,
    )
  }

  return state === "QUEUED"
    ? "RE_EVALUATING"
    : "EVALUATING"
}

export function transitionFromInitiated(
  state: EventLifecycleState,
  outcome: "USER_RESPONDED" | "IGNORED",
): EventLifecycleState {
  if (state !== "INITIATED") {
    throw new Error(
      `Interaction outcome cannot be applied from lifecycle state: ${state}`,
    )
  }

  if (outcome !== "USER_RESPONDED" && outcome !== "IGNORED") {
    throw new Error("Unknown interaction outcome")
  }
  return outcome
}

export function transitionToFeedback(
  state: EventLifecycleState,
): EventLifecycleState {
  if (
    state !== "USER_RESPONDED" &&
    state !== "IGNORED"
  ) {
    throw new Error(
      `Feedback cannot begin from lifecycle state: ${state}`,
    )
  }

  return "FEEDBACK"
}