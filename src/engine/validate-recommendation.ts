import { parseTimestamp } from "@/time/timestamp"
import type {
  Recommendation,
  ReconsiderCondition,
} from "@/engine/types"

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 8192
}

function isStringArray(value: unknown): value is string[] {
  if (!Array.isArray(value) || value.length > 64) return false
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(value, index) ||
        typeof value[index] !== "string" || value[index].length > 2048) return false
  }
  return true
}

function isValidReconsiderCondition(
  value: unknown,
): value is ReconsiderCondition {
  if (!isRecord(value) || typeof value.type !== "string") {
    return false
  }

  switch (value.type) {
    case "time":
      return (
        isNonEmptyString(value.at) &&
        !Number.isNaN(parseTimestamp(value.at))
      )

    case "event":
      return isNonEmptyString(value.eventType)

    case "state_change":
      return isNonEmptyString(value.field)

    case "new_evidence":
      return isNonEmptyString(value.description)

    default:
      return false
  }
}

export function validateRecommendation(
  value: unknown,
): value is Recommendation {
  if (!isRecord(value)) {
    return false
  }

  if (
    value.action !== "SPEAK" &&
    value.action !== "WAIT" &&
    value.action !== "SILENCE"
  ) {
    return false
  }

  if (!isNonEmptyString(value.reason)) {
    return false
  }

  if (!isStringArray(value.evidence)) {
    return false
  }

  if (value.action === "SPEAK") {
    if (!isNonEmptyString(value.message)) {
      return false
    }
  }

  if (value.action === "WAIT") {
    if (!isValidReconsiderCondition(value.reconsiderWhen)) {
      return false
    }

    if (
      typeof value.expiresAt !== "string" ||
      Number.isNaN(parseTimestamp(value.expiresAt))
    ) {
      return false
    }

    if (value.reconsiderWhen.type === "time") {
      const reconsiderationTime = parseTimestamp(
        value.reconsiderWhen.at,
      )
      const expiryTime = parseTimestamp(value.expiresAt)

      if (expiryTime <= reconsiderationTime) {
        return false
      }
    }
  }

  return true
}

/** Detach provider-owned output and retain only the supported data contract. */
export function snapshotRecommendation(value: unknown): Recommendation | null {
  try {
    const snapshot: unknown = structuredClone(value)
    if (!validateRecommendation(snapshot)) return null
    const base = { reason: snapshot.reason, evidence: [...snapshot.evidence] }
    switch (snapshot.action) {
      case "SPEAK":
        return { ...base, action: "SPEAK", message: snapshot.message }
      case "SILENCE":
        return { ...base, action: "SILENCE" }
      case "WAIT": {
        const condition = snapshot.reconsiderWhen
        let reconsiderWhen: ReconsiderCondition
        switch (condition.type) {
          case "time":
            reconsiderWhen = { type: "time", at: condition.at }
            break
          case "event":
            reconsiderWhen = { type: "event", eventType: condition.eventType }
            break
          case "state_change":
            reconsiderWhen = { type: "state_change", field: condition.field }
            break
          case "new_evidence":
            reconsiderWhen = { type: "new_evidence", description: condition.description }
            break
        }
        return { ...base, action: "WAIT", reconsiderWhen, expiresAt: snapshot.expiresAt }
      }
    }
  } catch {
    return null
  }
}
