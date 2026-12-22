import type { Event } from "@/events/types"
import type { Recommendation } from "@/engine/types"
import type { IntelligenceProvider } from "@/intelligence/provider"
import type { UserState } from "@/state/types"
import type { EvaluationContext } from "@/intelligence/context"

export class RuleBasedIntelligenceProvider
  implements IntelligenceProvider
{
  async evaluate(
    event: Event,
    _state: UserState,
    context: EvaluationContext,
  ): Promise<Recommendation> {
    if (context.feedback.length > 0 && context.feedback.every(entry => Object.hasOwn(entry.data, "useful") && entry.data.useful === true)) {
      return {
        action: "SPEAK",
        reason: "Relevant feedback is available",
        evidence: [
          "Evaluation context contains relevant feedback",
        ],
        message:
          "This interaction is informed by previous feedback.",
      }
    }

    if (context.feedback.length > 0) {
      return { action: "SILENCE", reason: "Feedback does not consistently support an interaction", evidence: [] }
    }

    return {
      action: "SILENCE",
      reason: "No relevant feedback is available",
      evidence: [
        `Event type: ${event.type}`,
        "Evaluation context contains no feedback",
      ],
    }
  }
}