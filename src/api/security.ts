import { createHash, timingSafeEqual } from "node:crypto"
import { NextResponse } from "next/server"
import { API_VERSION, API_VERSION_HEADER, ERROR_CODES, type ApiError } from "@/api/contract"
import { ServiceError } from "@/durable/service"

export const digest = (value: string) => createHash("sha256").update(value).digest()

/** Explicit per-user bearer credentials; absent or invalid config fails closed. */
export function userCredentials(config = process.env.VORTYX_API_TOKENS): [string, string][] {
  let entries: [string, string][]
  try {
    const parsed: unknown = JSON.parse(config || "{}")
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw Error()
    entries = Object.entries(parsed)
    if (!entries.length || entries.length > 1000 || entries.some(([id, token]) =>
      !/^[a-zA-Z0-9_-]{1,64}$/.test(id) || typeof token !== "string" || !/^[\x21-\x7e]{32,256}$/.test(token)) ||
      new Set(entries.map(([, token]) => token)).size !== entries.length) throw Error()
  } catch { throw new ServiceError(503, "API credentials not configured") }
  return entries
}

export function bearerDigest(request: Request): Buffer {
  const match = /^Bearer ([\x21-\x7e]{32,256})$/.exec(request.headers.get("authorization") || "")
  if (!match) throw new ServiceError(401, "Authentication required")
  return digest(match[1])
}

export function authenticate(request: Request, config = process.env.VORTYX_API_TOKENS): string {
  const entries = userCredentials(config)
  const supplied = bearerDigest(request)
  let user: string | undefined
  for (const [id, token] of entries) {
    if (timingSafeEqual(supplied, digest(token))) user = id
  }
  if (!user) throw new ServiceError(401, "Invalid credentials")
  // Fail closed for a credential accidentally assigned both application and source roles.
  let sources: unknown
  try { sources = JSON.parse(process.env.VORTYX_EVENT_SOURCES || "{}") } catch { /* invalid source configuration is unavailable at its own boundary */ }
  if (sources && typeof sources === "object" && !Array.isArray(sources)) {
    for (const entry of Object.values(sources)) {
      if (entry && typeof entry === "object" && typeof (entry as { token?: unknown }).token === "string" &&
          timingSafeEqual(supplied, digest((entry as { token: string }).token))) throw new ServiceError(503, "Credential role conflict")
    }
  }
  return user
}

export function requireScope(user: string, claimed: unknown): void {
  if (claimed !== undefined && claimed !== null && claimed !== user) throw new ServiceError(403, "User scope mismatch")
}

const MAX_BODY = 65_536
export async function readBody(request: Request): Promise<Record<string, unknown>> {
  const length = request.headers.get("content-length")
  if (length && Number(length) > MAX_BODY) throw new ServiceError(413, "Request too large")
  if (request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") throw new ServiceError(415, "JSON required")
  if (!request.body) throw new ServiceError(400, "Body required")
  const reader = request.body.getReader()
  let total = 0
  const chunks: Uint8Array[] = []
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > MAX_BODY) { await reader.cancel(); throw new ServiceError(413, "Request too large") }
      chunks.push(value)
    }
  } finally { reader.releaseLock() }
  try {
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"))
    if (!body || typeof body !== "object" || Array.isArray(body)) throw Error()
    return body as Record<string, unknown>
  } catch { throw new ServiceError(400, "Invalid JSON object") }
}

export function response(value: unknown, status = 200): NextResponse {
  return NextResponse.json(value, { status, headers: { "Cache-Control": "no-store", [API_VERSION_HEADER]: API_VERSION } })
}

export function errorResponse(error: unknown): NextResponse {
  if (ServiceError.is(error) && Object.hasOwn(ERROR_CODES, error.status)) {
    const code = ERROR_CODES[error.status as keyof typeof ERROR_CODES]
    return response({ error: error.message, code } satisfies ApiError, error.status)
  }
  console.error("Vortyx API transaction failed")
  return response({ error: "Runtime unavailable", code: ERROR_CODES[503] } satisfies ApiError, 503)
}
