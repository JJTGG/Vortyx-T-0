import { afterEach, describe, expect, it, vi } from "vitest"
import { ProactivityEngine } from "@/engine/engine"
import type { Recommendation } from "@/engine/types"
import type { Event } from "@/events/types"
import type { UserState } from "@/state/types"
import type { IntelligenceProvider } from "@/intelligence/provider"

const event: Event = {
  id: "provider-stress", type: "user_signal",
  timestamp: "2026-01-01T10:00:00.000Z", source: "test",
  data: { signal: { value: 1 } },
}
const state: UserState = {
  userId: "user-1", preferences: { proactiveEnabled: true },
  recentEvents: [],
}
const speak: Recommendation = {
  action: "SPEAK", reason: "Relevant signal",
  evidence: ["Signal"], message: "Check in.",
}
const wait: Extract<Recommendation, { action: "WAIT" }> = {
  action: "WAIT", reason: "Need context", evidence: ["Signal"],
  reconsiderWhen: { type: "time", at: "2026-01-01T10:05:00.000Z" },
  expiresAt: "2026-01-01T11:00:00.000Z",
}

function engineFor(value: unknown) {
  return new ProactivityEngine({
    async evaluate() { return value as Recommendation },
  })
}

describe("provider resilience", () => {
  afterEach(() => vi.useRealTimers())

  it.each([
    null, undefined, "SPEAK", 42, [],
    { ...speak, evidence: ["valid", 42] },
    { ...speak, evidence: new Array(2) },
    { ...wait, reconsiderWhen: { type: "execute", command: "run" } },
    { ...wait, expiresAt: wait.reconsiderWhen.type === "time" ? wait.reconsiderWhen.at : "" },
    Object.assign([], speak),
    { ...speak, get message() { throw new Error("Unreadable output") } },
  ].map(value => ({ value })))("rejects malformed output without throwing (%#)", async ({ value }) => {
    await expect(engineFor(value).evaluate(event, state)).resolves.toEqual({
      action: "SILENCE", reason: "Intelligence provider returned an invalid recommendation",
      eventId: event.id, source: "deterministic",
    })
  })

  it("isolates the accepted recommendation from subsequent provider mutations", async () => {
    const supplied = structuredClone(wait)
    const decision = await engineFor(supplied).evaluate(event, state)
    supplied.evidence.push("later mutation")
    supplied.expiresAt = "invalid"
    if (supplied.reconsiderWhen.type === "time") supplied.reconsiderWhen.at = "invalid"
    expect(decision.recommendation).toEqual(wait)
  })

  it("isolates provider input mutations from the caller and failure fallback", async () => {
    const ownEvent = structuredClone(event)
    const ownState = structuredClone(state)
    const engine = new ProactivityEngine({
      async evaluate(receivedEvent, receivedState) {
        receivedEvent.timestamp = "invalid"
        receivedEvent.data.signal = "changed"
        receivedState.preferences.proactiveEnabled = false
        throw new Error("provider failed")
      },
    })
    const decision = await engine.evaluate(ownEvent, ownState)
    expect(ownEvent).toEqual(event)
    expect(ownState).toEqual(state)
    expect(decision).toMatchObject({
      action: "WAIT", source: "deterministic", eventId: event.id,
      recommendation: { expiresAt: "2026-01-01T11:00:00.000Z" },
    })
  })

  it("bounds a stalled provider and disregards its late success", async () => {
    vi.useFakeTimers()
    let resolve!: (result: Recommendation) => void
    let signal: AbortSignal | undefined
    const provider: IntelligenceProvider = {
      evaluate(_event, _state, _context, receivedSignal) {
        signal = receivedSignal
        return new Promise((done) => { resolve = done })
      },
    }
    const engine = new ProactivityEngine(provider, undefined, undefined, { providerTimeoutMs: 50 })
    const pending = engine.evaluate(event, state)
    await vi.advanceTimersByTimeAsync(50)
    const decision = await pending
    expect(decision).toMatchObject({
      action: "WAIT", source: "deterministic",
      reason: "Intelligence provider timed out",
      recommendation: { action: "WAIT", expiresAt: "2026-01-01T11:00:00.000Z" },
    })
    expect(signal?.aborted).toBe(true)
    resolve(speak)
    await Promise.resolve()
    expect(decision.action).toBe("WAIT")
    expect(vi.getTimerCount()).toBe(0)
  })

  it("clears the deadline after a normal response", async () => {
    vi.useFakeTimers()
    const engine = new ProactivityEngine({ async evaluate() { return speak } },
      undefined, undefined, { providerTimeoutMs: 50 })
    expect(await engine.evaluate(event, state)).toMatchObject({ action: "SPEAK" })
    expect(vi.getTimerCount()).toBe(0)
  })

  it("does not invoke providers when deterministic constraints resolve an event", async () => {
    const evaluate = vi.fn(async () => speak)
    const engine = new ProactivityEngine({ evaluate })
    expect(await engine.evaluate(event, { ...state, preferences: { proactiveEnabled: false } })).toMatchObject({ action: "SILENCE" })
    expect(await engine.evaluate({ ...event, type: "system" }, state)).toMatchObject({ action: "SILENCE" })
    expect(evaluate).not.toHaveBeenCalled()
  })

  it("strips unsupported cyclic metadata from accepted output", async () => {
    const extra: Record<string, unknown> = {}
    extra.self = extra
    const decision = await engineFor({ ...speak, extra }).evaluate(event, state)
    expect(decision.recommendation).toEqual(speak)
    expect(() => JSON.stringify(decision)).not.toThrow()
  })

  it("isolates concurrent success from a stalled request and absorbs a late failure", async () => {
    vi.useFakeTimers()
    let reject!: (reason: unknown) => void
    const engine = new ProactivityEngine({
      evaluate(received) {
        if (received.id === "healthy") return Promise.resolve(speak)
        return new Promise((_resolve, fail) => { reject = fail })
      },
    }, undefined, undefined, { providerTimeoutMs: 50 })
    const stalled = engine.evaluate(event, state)
    const healthy = engine.evaluate({ ...event, id: "healthy" }, state)

    expect(await healthy).toMatchObject({ action: "SPEAK", eventId: "healthy" })
    await vi.advanceTimersByTimeAsync(50)
    expect(await stalled).toMatchObject({ action: "WAIT", eventId: event.id })
    reject(new Error("Late provider failure"))
    await vi.advanceTimersByTimeAsync(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([0, -1, NaN, Infinity, 0.5, 2_147_483_648])(
    "rejects an invalid provider timeout (%s)", (providerTimeoutMs) => {
      expect(() => new ProactivityEngine(undefined, undefined, undefined, { providerTimeoutMs }))
        .toThrow(RangeError)
    },
  )

})
