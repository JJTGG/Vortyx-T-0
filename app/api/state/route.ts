import { durableRuntime } from "@/durable/runtime"
import { authenticate, requireScope, readBody, response, errorResponse } from "@/api/security"
import { ServiceError } from "@/durable/service"

export const runtime = "nodejs"
export async function GET(request: Request): Promise<Response> {
  try {
    const user = authenticate(request)
    requireScope(user, new URL(request.url).searchParams.get("userId"))
    return response(await durableRuntime().view(user))
  } catch (error) { return errorResponse(error) }
}
export async function PATCH(request: Request): Promise<Response> {
  try {
    const user = authenticate(request)
    const body = await readBody(request)
    requireScope(user, body.userId)
    if (typeof body.proactiveEnabled !== "boolean") throw new ServiceError(400, "Invalid preference")
    return response({ state: await durableRuntime().preferences(user, body.proactiveEnabled) })
  } catch (error) { return errorResponse(error) }
}
