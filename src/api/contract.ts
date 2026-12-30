// Public v1 application contract; browser-safe (all domain imports are types).
import type { Observation } from "@/observations/types"
import type { Event } from "@/events/types"
import type { UserState } from "@/state/types"
import type { ProcessEventResult } from "@/application/process-event"
import type { InteractionHistoryEntry } from "@/interaction/history"
import type { FeedbackEntry } from "@/feedback/types"
import type { inspectPage, summary } from "@/durable/inspection"

export const API_VERSION = "1"
export const API_VERSION_HEADER = "X-Vortyx-API-Version"
export const API_V1 = {
  events: "/api/v1/events",
  observations: "/api/v1/observations",
  state: "/api/v1/state",
  feedback: "/api/v1/feedback",
  inspect: "/api/v1/inspect",
} as const

export const ERROR_CODES = {
  400: "INVALID_REQUEST",
  401: "UNAUTHENTICATED",
  403: "FORBIDDEN",
  404: "NOT_FOUND",
  409: "CONFLICT",
  413: "PAYLOAD_TOO_LARGE",
  415: "UNSUPPORTED_MEDIA_TYPE",
  503: "UNAVAILABLE",
  507: "CAPACITY_EXCEEDED",
} as const

export type ApiErrorCode = typeof ERROR_CODES[keyof typeof ERROR_CODES]
export type ApiError = { error: string; code: ApiErrorCode }
export type EventRequest = { userId?: string; event: Event }
export type EventResponse = ProcessEventResult & { eventId: string; state: UserState; replayed: boolean }
export type StateResponse = { state: UserState; inbox: InteractionHistoryEntry[] }
export type PreferenceRequest = { userId?: string; proactiveEnabled: boolean }
export type PreferenceResponse = { state: UserState }
export type FeedbackRequest = { userId?: string; eventId: string; outcome: "USER_RESPONDED" | "IGNORED"; data: Record<string, unknown> }
export type FeedbackResponse = { feedback: FeedbackEntry }
export type InspectionSummary = ReturnType<typeof summary>
export type InspectionPage = ReturnType<typeof inspectPage>
export type InspectionResponse = { summary: InspectionSummary; page?: InspectionPage }

export type ObservationRequest = { observation: Observation }
export type ObservationResponse = { eventId: string; sourceId: string; observationId: string; replayed: boolean }
