import type {
  Recommendation,
  ReconsiderCondition,
} from "@/engine/types"

export function createWaitRecommendation(
  reason: string,
  reconsiderWhen: ReconsiderCondition,
  expiresAt: string,
): Extract<Recommendation, { action: "WAIT" }> {
  return {
    action: "WAIT",
    reason,
    evidence: [],
    reconsiderWhen,
    expiresAt,
  }
}