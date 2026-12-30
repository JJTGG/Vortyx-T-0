import type { FeedbackResponse } from "@/api/contract"
import { durableRuntime } from "@/durable/runtime"
import { authenticate, requireScope, readBody, response, errorResponse } from "@/api/security"
import { ServiceError } from "@/durable/service"

export async function POST(request: Request): Promise<Response> {
  try {
    const user = authenticate(request)
    const body = await readBody(request)
    requireScope(user, body.userId)
    if (typeof body.eventId !== "string" || !body.eventId ||
        (body.outcome !== "USER_RESPONDED" && body.outcome !== "IGNORED") ||
        !body.data || typeof body.data !== "object" || Array.isArray(body.data)) {
      throw new ServiceError(400, "Invalid feedback")
    }
    return response({ feedback: await durableRuntime().recordFeedback(user, body.eventId, body.outcome, body.data as Record<string, unknown>) } satisfies FeedbackResponse)
  } catch (error) { return errorResponse(error) }
}
