import { authenticateSource } from "@/api/source-security"
import { readBody, response, errorResponse } from "@/api/security"
import { durableRuntime } from "@/durable/runtime"
import { ServiceError } from "@/durable/service"
import type { ObservationResponse } from "@/api/contract"

export async function POST(request: Request): Promise<Response> {
  try {
    const source = authenticateSource(request)
    const body = await readBody(request)
    if (Object.keys(body).length !== 1 || !Object.hasOwn(body, "observation")) throw new ServiceError(400, "Invalid observation envelope")
    return response(await durableRuntime().submitObservation(source, body.observation) satisfies ObservationResponse)
  } catch (error) { return errorResponse(error) }
}
