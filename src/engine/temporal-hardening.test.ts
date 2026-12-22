import { describe, expect, it, vi } from "vitest"
import { parseTimestamp } from "@/time/timestamp"
import { validateEvent } from "@/events/validate"
import { ProactivityEngine } from "@/engine/engine"
import { InMemoryInteractionHistory } from "@/interaction/in-memory-history"
import { InMemoryWaitQueue } from "@/wait/in-memory"
import type { Event } from "@/events/types"
import type { Recommendation } from "@/engine/types"

const event: Event = { id: "e", type: "user_signal", timestamp: "2026-09-22T04:00:00Z", source: "test", data: { x: 1 } }
const state = { userId: "u", preferences: { proactiveEnabled: true }, recentEvents: [] }
const now = "2026-09-22T05:00:00Z"
const speak: Recommendation = { action: "SPEAK", reason: "test", message: "hello", evidence: [] }
const wait: Recommendation = { action: "WAIT", reason: "test", evidence: [], reconsiderWhen: { type: "time", at: now }, expiresAt: "2026-09-22T06:00:00Z" }

describe("temporal abuse", () => {
  it.each(["2026-02-30T00:00:00Z", "2026-09-22", "2026-09-22T04:00:00", "2026-09-22T24:00:00Z", "2026-09-22T04:00:00+24:00", "0"])("rejects ambiguous or impossible timestamp %s", timestamp => {
    expect(parseTimestamp(timestamp)).toBeNaN()
    expect(() => validateEvent({ ...event, timestamp })).toThrow()
  })

  it("accepts leap days and explicit offsets", () => {
    expect(parseTimestamp("2024-02-29T05:00:00+01:00")).toBe(Date.parse("2024-02-29T04:00:00Z"))
  })

  it("does not call a provider for future events", async () => {
    const evaluate = vi.fn(async () => speak)
    const engine = new ProactivityEngine({ evaluate })
    expect((await engine.evaluate({ ...event, timestamp: now }, state, event.timestamp)).action).toBe("SILENCE")
    expect(evaluate).not.toHaveBeenCalled()
  })

  it("uses evaluation time for cooldown and fails closed during clock rollback", async () => {
    const history = new InMemoryInteractionHistory()
    history.record({ eventId: "prior", message: "hello", reason: "test", initiatedAt: now })
    const engine = new ProactivityEngine({ evaluate: async () => speak }, undefined, history)
    for (const evaluationTime of ["2026-09-22T05:01:00Z", "2026-09-22T04:59:00Z"]) {
      expect((await engine.evaluate(event, state, evaluationTime)).reason).toContain("cooldown")
    }
  })

  it("creates retry boundaries from current reconsideration time", async () => {
    const engine = new ProactivityEngine({ evaluate: async () => { throw Error("offline") } })
    const result = await engine.evaluateReconsideredWait(wait, event, state, now)
    expect(result.recommendation).toMatchObject({ action: "WAIT", reconsiderWhen: { at: "2026-09-22T05:05:00.000Z" }, expiresAt: "2026-09-22T06:00:00.000Z" })
  })

  it("rejects provider WAIT already due at evaluation time", async () => {
    const engine = new ProactivityEngine({ evaluate: async () => wait })
    expect((await engine.evaluate(event, state, now)).action).toBe("SILENCE")
  })

  it("rejects stale and future triggers and preserves expiry precedence", () => {
    const queue = new InMemoryWaitQueue()
    queue.enqueue({ event, queuedAt: now, recommendation: { ...wait, reconsiderWhen: { type: "event", eventType: event.type } } })
    expect(queue.getDue({ now, event })).toEqual([])
    expect(queue.getDue({ now, event: { ...event, timestamp: "2026-09-22T05:01:00Z" } })).toEqual([])
    expect(queue.getDue({ now: "2026-09-22T05:01:00Z", event: { ...event, timestamp: "2026-09-22T05:01:00Z" } })).toHaveLength(1)
    expect(queue.getDue({ now: "2026-09-22T06:00:00Z" })).toHaveLength(1)
  })
})
