import type { StateResponse, PreferenceResponse } from "@/api/contract"
import { durableRuntime } from "@/durable/runtime"
import { authenticate, requireScope, readBody, response, errorResponse } from "@/api/security"
import { ServiceError } from "@/durable/service"

export async function GET(request: Request): Promise<Response> {
  try {
    const user = authenticate(request)
    const params = new URL(request.url).searchParams
    for (const key of params.keys()) {
      if (key !== "userId" || params.getAll(key).length !== 1) throw new ServiceError(400, "Invalid state parameter")
    }
    requireScope(user, params.get("userId"))
    return response(await durableRuntime().view(user) satisfies StateResponse)
  } catch (error) { return errorResponse(error) }
}
export async function PATCH(request: Request): Promise<Response> {
  try {
    const user = authenticate(request)
    const body = await readBody(request)
    requireScope(user, body.userId)
    if (typeof body.proactiveEnabled !== "boolean") throw new ServiceError(400, "Invalid preference")
    return response({ state: await durableRuntime().preferences(user, body.proactiveEnabled) } satisfies PreferenceResponse)
  } catch (error) { return errorResponse(error) }
}
