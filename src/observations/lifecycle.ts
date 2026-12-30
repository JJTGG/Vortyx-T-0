import type { DecisionAction, DecisionSource } from "@/engine/types"
import type { Snapshot } from "@/durable/store"

export type EvaluationPath = "initial" | "submission" | "scheduler"
export type ObservationEvaluation = {
  via: EvaluationPath
  action: DecisionAction
  source: DecisionSource
  recordedAt: string
  reasonCode: string | null
}
export type ObservationHistory = { complete: boolean; entries: ObservationEvaluation[] }
type DecisionMetadata = { action: DecisionAction; source: DecisionSource; reason: string }

// Only known deterministic outcomes are classified. Provider text and evidence
// never enter the compact lifecycle ledger or the observation inspection view.
const reasonCodes = new Map([
  ["WAIT has expired", "WAIT_EXPIRED"],
  ["WAIT retry limit reached", "WAIT_RETRY_LIMIT"],
  ["WAIT retry would exceed its deadline", "WAIT_DEADLINE"],
  ["WAIT contains an invalid recommendation", "INVALID_WAIT"],
  ["WAIT contains an invalid time boundary", "INVALID_WAIT"],
  ["Proactive interactions are disabled", "OPTED_OUT"],
  ["Duplicate event detected", "SEMANTIC_DUPLICATE"],
  ["Proactive interaction cooldown is active", "COOLDOWN"],
])

export function evaluationMetadata(decision: DecisionMetadata, recordedAt: string) {
  return { action: decision.action, source: decision.source, recordedAt,
    reasonCode: decision.source === "deterministic" ? reasonCodes.get(decision.reason) ?? null : null }
}

export function initialHistory(decision: DecisionMetadata, now: string): ObservationHistory {
  return { complete: true, entries: [{ via: "initial", ...evaluationMetadata(decision, now) }] }
}

/** Update the original receipt in the same transaction as queue/decision changes.
 * Never rewrite its initial decision or turn an idempotent replay into a mutation.
 */
export function recordObservationEvaluations(
  snapshot: Snapshot,
  results: readonly { eventId: string; decision: DecisionMetadata }[],
  now: string,
  via: Exclude<EvaluationPath, "initial">,
): void {
  for (const result of results) {
    const receipt = snapshot.receipts.find(entry => entry.event.id === result.eventId)
    if (!receipt?.provenance) continue
    const history = receipt.observationHistory ?? { complete: false, entries: [] }
    const entries: ObservationEvaluation[] = [...history.entries, { via, ...evaluationMetadata(result.decision, now) }]
    // The Core permits at most three reconsiderations after initial acceptance.
    // Defensively cap even unexpected/recovered histories, indicating any loss.
    receipt.observationHistory = { complete: history.complete && entries.length <= 4, entries: entries.slice(-4) }
  }
}
