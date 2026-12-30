import type { Receipt, Revision, Snapshot } from "@/durable/store"
import { evaluationMetadata } from "@/observations/lifecycle"
import type { ObservationProvenance } from "@/observations/types"
import { parseTimestamp } from "@/time/timestamp"

export const COLLECTIONS = ["decisions", "waits", "receipts", "inbox", "feedback", "observations"] as const
export type Collection = typeof COLLECTIONS[number]
export type InspectionQuery = { collection: Collection; limit: number; offset: number; revision?: number; eventId?: string; sourceId?: string; observationId?: string }
const MAX_PAGE_BYTES = 512 * 1024

export function summary({ revision, snapshot }: Revision) {
  const dueTimes = snapshot.waits.flatMap(entry => {
    const recommendation = entry.recommendation
    if (recommendation.action !== "WAIT") return []
    return [parseTimestamp(recommendation.expiresAt), ...(recommendation.reconsiderWhen.type === "time" ? [parseTimestamp(recommendation.reconsiderWhen.at)] : [])]
  }).filter(Number.isFinite)
  return {
    revision,
    userId: snapshot.state.userId,
    preferences: snapshot.state.preferences,
    counts: {
      recentEvents: snapshot.state.recentEvents.length, waits: snapshot.waits.length,
      receipts: snapshot.receipts.length, decisions: snapshot.decisions.length,
      inbox: snapshot.interactions.length, feedback: snapshot.feedback.length,
      observations: snapshot.receipts.filter(entry => entry.provenance).length,
    },
    nextDueAt: dueTimes.length ? new Date(Math.min(...dueTimes)).toISOString() : null,
  }
}

function eventMetadata(event: { id: string; type: string; source: string; timestamp: string }) {
  return { eventId: event.id, type: event.type, source: event.source, timestamp: event.timestamp }
}

function observationRecords(snapshot: Snapshot, query: InspectionQuery) {
  // Index once: the receipt ledger can contain up to 10,000 observations.
  const waits = new Map(snapshot.waits.map(entry => [entry.event.id, entry]))
  const interactions = new Map(snapshot.interactions.map(entry => [entry.eventId, entry]))
  const feedback = new Map(snapshot.feedback.map(entry => [entry.eventId, entry]))
  const decisions = new Map(snapshot.decisions.map(entry => [entry.eventId, entry]))
  return snapshot.receipts.filter((entry): entry is Receipt & { provenance: ObservationProvenance } => !!entry.provenance &&
    (!query.eventId || entry.event.id === query.eventId) &&
    (!query.sourceId || entry.provenance.sourceId === query.sourceId) &&
    (!query.observationId || entry.provenance.observationId === query.observationId)).map(entry => {
    const id = entry.event.id
    const wait = waits.get(id)
    const interaction = interactions.get(id)
    const response = feedback.get(id)
    const decision = decisions.get(id)
    const history = entry.observationHistory ?? { complete: false, entries: [] }
    const latestStored = history.entries.at(-1)
    const latestEvaluation = latestStored ?? (decision ? { via: null, ...evaluationMetadata(decision, decision.recordedAt) } : null)
    const initialAction = entry.result.decision.action
    const latestAction = latestEvaluation?.action ?? initialAction
    // A legacy initial WAIT does not prove what happened after its queue entry
    // disappeared. Report UNKNOWN if neither retained decisions nor inbox prove it.
    const currentLifecycle = wait ? "QUEUED" : interaction ? "INITIATED" :
      latestAction === "SILENCE" ? "SILENCED" : "UNKNOWN"
    return {
      ...eventMetadata(entry.event),
      provenance: entry.provenance,
      initial: { action: initialAction, lifecycle: entry.result.lifecycle, source: entry.result.decision.source,
        recordedAt: history.entries.find(item => item.via === "initial")?.recordedAt ?? null },
      currentLifecycle, latestEvaluation, history,
      pendingWait: wait?.recommendation.action === "WAIT" ? {
        queuedAt: wait.queuedAt, reconsiderations: wait.reconsiderations ?? 0,
        expiresAt: wait.recommendation.expiresAt, triggerType: wait.recommendation.reconsiderWhen.type,
        reconsiderAt: wait.recommendation.reconsiderWhen.type === "time" ? wait.recommendation.reconsiderWhen.at : null,
      } : null,
      interaction: interaction ? { initiatedAt: interaction.initiatedAt } : null,
      feedback: response && (response.data.outcome === "USER_RESPONDED" || response.data.outcome === "IGNORED")
        ? { outcome: response.data.outcome, recordedAt: response.recordedAt } : null,
    }
  })
}

function records(snapshot: Snapshot, query: InspectionQuery) {
  // Never expose raw event payloads or provider evaluation context in an inspection listing.
  switch (query.collection) {
    case "observations": return observationRecords(snapshot, query)
    case "decisions": return snapshot.decisions
    case "waits": return snapshot.waits.map(entry => ({
      ...eventMetadata(entry.event), recommendation: entry.recommendation,
      queuedAt: entry.queuedAt, reconsiderations: entry.reconsiderations ?? 0,
    }))
    case "receipts": return snapshot.receipts.map(entry => ({
      ...eventMetadata(entry.event), lifecycle: entry.result.lifecycle,
      action: entry.result.decision.action, sourceOfDecision: entry.result.decision.source,
      reason: entry.result.decision.reason,
      ...(entry.provenance ? { provenance: entry.provenance } : {}),
    }))
    case "inbox": return snapshot.interactions
    case "feedback": return snapshot.feedback
  }
}

export function inspectPage({ revision, snapshot }: Revision, query: InspectionQuery) {
  // Stable newest-first insertion order within a committed revision.
  const matching = records(snapshot, query).filter(item => !query.eventId || item.eventId === query.eventId).reverse()
  const items: typeof matching = []
  let size = 2
  for (const item of matching.slice(query.offset, query.offset + query.limit)) {
    const bytes = Buffer.byteLength(JSON.stringify(item)) + 1
    if (size + bytes > MAX_PAGE_BYTES) break
    items.push(item)
    size += bytes
  }
  const end = query.offset + items.length
  return {
    revision, collection: query.collection, offset: query.offset, total: matching.length,
    items, nextOffset: items.length && end < matching.length ? end : null,
  }
}
