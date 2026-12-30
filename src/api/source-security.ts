import { timingSafeEqual } from "node:crypto"
import { bearerDigest, digest, userCredentials } from "@/api/security"
import { ServiceError } from "@/durable/service"
import { EVENT_TYPE_PATTERN, SOURCE_ID_PATTERN } from "@/observations/normalize"
import type { SourceIdentity } from "@/observations/types"

type ConfiguredSource = SourceIdentity & { token: string }

export function authenticateSource(request: Request, config = process.env.VORTYX_EVENT_SOURCES): SourceIdentity {
  let sources: ConfiguredSource[]
  try {
    const users = userCredentials()
    const userIds = new Set(users.map(([id]) => id))
    const usedTokens = new Set(users.map(([, token]) => token))
    const parsed: unknown = JSON.parse(config || "{}")
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw Error()
    const entries = Object.entries(parsed)
    if (!entries.length || entries.length > 1000) throw Error()
    sources = entries.map(([sourceId, value]) => {
      if (!SOURCE_ID_PATTERN.test(sourceId) || !value || typeof value !== "object" || Array.isArray(value) ||
          Object.keys(value).length !== 3 || !["userId", "token", "allowedTypes"].every(key => Object.hasOwn(value, key))) throw Error()
      const { userId, token, allowedTypes } = value as Record<string, unknown>
      if (typeof userId !== "string" || !userIds.has(userId) || typeof token !== "string" ||
          !/^[\x21-\x7e]{32,256}$/.test(token) || usedTokens.has(token) ||
          !Array.isArray(allowedTypes) || !allowedTypes.length || allowedTypes.length > 32 ||
          allowedTypes.some(type => typeof type !== "string" || !EVENT_TYPE_PATTERN.test(type)) ||
          new Set(allowedTypes).size !== allowedTypes.length) throw Error()
      usedTokens.add(token)
      return { sourceId, userId, token, allowedTypes }
    })
  } catch { throw new ServiceError(503, "Event source credentials not configured") }
  const supplied = bearerDigest(request)
  let identity: SourceIdentity | undefined
  for (const { token, ...source } of sources) {
    if (timingSafeEqual(supplied, digest(token))) identity = source
  }
  if (!identity) throw new ServiceError(401, "Invalid source credentials")
  return identity
}
