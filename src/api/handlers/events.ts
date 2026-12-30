import type { EventResponse } from "@/api/contract"
import { durableRuntime } from "@/durable/runtime"
import { authenticate, requireScope, readBody, response, errorResponse } from "@/api/security"
import { validateEvent } from "@/events/validate"
import { ServiceError } from "@/durable/service"

export async function POST(request: Request): Promise<Response> {
  try {
    const user = authenticate(request)
    const body = await readBody(request)
    requireScope(user, body.userId)
    let event
    try { event = validateEvent(body.event) }
    catch { throw new ServiceError(400, "Invalid event") }
    const result = await durableRuntime().submit(user, event)
    return response({ eventId: event.id, ...result } satisfies EventResponse)
  } catch (error) { return errorResponse(error) }
}
