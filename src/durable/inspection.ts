import type { Revision, Snapshot } from "@/durable/store"
import { parseTimestamp } from "@/time/timestamp"

export const COLLECTIONS = ["decisions", "waits", "receipts", "inbox", "feedback"] as const
export type Collection = typeof COLLECTIONS[number]
export type InspectionQuery = { collection: Collection; limit: number; offset: number; revision?: number; eventId?: string }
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
    },
    nextDueAt: dueTimes.length ? new Date(Math.min(...dueTimes)).toISOString() : null,
  }
}

function eventMetadata(event: { id: string; type: string; source: string; timestamp: string }) {
  return { eventId: event.id, type: event.type, source: event.source, timestamp: event.timestamp }
}

function records(snapshot: Snapshot, collection: Collection) {
  // Never expose raw event payloads or provider evaluation context in an inspection listing.
  switch (collection) {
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
  const matching = records(snapshot, query.collection).filter(item => !query.eventId || item.eventId === query.eventId).reverse()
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
