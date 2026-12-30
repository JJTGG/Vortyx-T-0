import type { InspectionResponse } from "@/api/contract"
import { durableRuntime } from "@/durable/runtime"
import { authenticate, requireScope, response, errorResponse } from "@/api/security"
import { ServiceError } from "@/durable/service"
import { COLLECTIONS, type Collection } from "@/durable/inspection"


function integer(value: string | null, fallback?: number): number | undefined {
  if (value === null) return fallback
  if (!/^(0|[1-9]\d*)$/.test(value) || !Number.isSafeInteger(Number(value))) throw new ServiceError(400, "Invalid pagination value")
  return Number(value)
}

export async function GET(request: Request): Promise<Response> {
  try {
    const user = authenticate(request)
    const params = new URL(request.url).searchParams
    const supported = ["userId", "collection", "limit", "offset", "revision", "eventId", "sourceId", "observationId"]
    for (const key of params.keys()) {
      if (!supported.includes(key) || params.getAll(key).length !== 1) throw new ServiceError(400, "Invalid inspection parameter")
    }
    requireScope(user, params.get("userId"))
    const collection = params.get("collection")
    if (collection === null) {
      if (["limit", "offset", "revision", "eventId", "sourceId", "observationId"].some(key => params.has(key))) throw new ServiceError(400, "Collection is required for pagination or filtering")
      return response(await durableRuntime().inspect(user) satisfies InspectionResponse)
    }
    if (!COLLECTIONS.includes(collection as Collection)) throw new ServiceError(400, "Unknown inspection collection")
    return response(await durableRuntime().inspect(user, {
      collection: collection as Collection,
      limit: integer(params.get("limit"), 20)!,
      offset: integer(params.get("offset"), 0)!,
      revision: integer(params.get("revision")),
      eventId: params.get("eventId") ?? undefined,
      sourceId: params.get("sourceId") ?? undefined,
      observationId: params.get("observationId") ?? undefined,
    }) satisfies InspectionResponse)
  } catch (error) { return errorResponse(error) }
}
