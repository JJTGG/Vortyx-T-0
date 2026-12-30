export type Observation = {
  id: string
  type: string
  timestamp: string
  data: Record<string, unknown>
}
export type SourceIdentity = { sourceId: string; userId: string; allowedTypes: readonly string[] }
export type ObservationProvenance = { version: 1; sourceId: string; observationId: string }
