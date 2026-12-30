import { createHash } from "node:crypto"
import { snapshotJson } from "@/feedback/validate"
import { parseTimestamp } from "@/time/timestamp"
import type { Event } from "@/events/types"
import type { ObservationProvenance, SourceIdentity } from "./types"

export const SOURCE_ID_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/
export const OBSERVATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
export const EVENT_TYPE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/
const ID_PREFIX = "obs:v1:"
const SOURCE_PREFIX = "observation:"

export function reservedObservationNamespace(event: Event): boolean {
  return event.id.startsWith("obs:") || event.source.startsWith(SOURCE_PREFIX)
}

export function normalizeObservation(source: SourceIdentity, value: unknown): { event: Event; provenance: ObservationProvenance } {
  const input = snapshotJson(value)
  if (!input || typeof input !== "object" || Array.isArray(input)) throw Error("Invalid observation")
  const record = input as Record<string, unknown>
  if (Object.keys(record).length !== 4 || !["id", "type", "timestamp", "data"].every(key => Object.hasOwn(record, key)) ||
      typeof record.id !== "string" || !OBSERVATION_ID_PATTERN.test(record.id) ||
      typeof record.type !== "string" || !EVENT_TYPE_PATTERN.test(record.type) ||
      typeof record.timestamp !== "string" || !Number.isFinite(parseTimestamp(record.timestamp)) ||
      !record.data || typeof record.data !== "object" || Array.isArray(record.data) ||
      !SOURCE_ID_PATTERN.test(source.sourceId)) throw Error("Invalid observation")
  const digest = createHash("sha256").update(record.id, "utf8").digest("hex")
  return {
    event: { id: ID_PREFIX + source.sourceId + ":" + digest, source: SOURCE_PREFIX + source.sourceId,
      type: record.type, timestamp: new Date(parseTimestamp(record.timestamp)).toISOString(), data: record.data as Record<string, unknown> },
    provenance: { version: 1, sourceId: source.sourceId, observationId: record.id },
  }
}
