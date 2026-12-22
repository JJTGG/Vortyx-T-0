import { describe, expect, it, vi } from "vitest"
import { ProactivityEngine } from "@/engine/engine"
import { processUserEvent } from "@/application/process-user-event"
import { processWaitQueue } from "@/application/process-wait-queue"
import { createVortyxRuntime } from "@/application/runtime"
import { InMemoryUserStateStore } from "@/state/in-memory-store"
import { InMemoryInteractionHistory } from "@/interaction/in-memory-history"
import { InMemoryInteractionDelivery } from "@/interaction/in-memory-delivery"
import { InMemoryWaitQueue } from "@/wait/in-memory"
import { InMemoryDecisionLog } from "@/decision-log/in-memory"
import { InMemoryFeedbackRecorder } from "@/feedback/in-memory"
import type { Event } from "@/events/types"
import type { Recommendation } from "@/engine/types"

const time = (minute: number) => new Date(Date.UTC(2026, 8, 22, 4, minute)).toISOString()
const event = (id: string, minute: number, data: Record<string, unknown> = { id }): Event => ({
  id, type: "unknown", source: "test", timestamp: time(minute), data,
})
const speak: Recommendation = { action: "SPEAK", reason: "test", message: "Hello", evidence: [] }

describe("adversarial mixed sequence", () => {
  it("preserves event identity, policy, expiry and state through provider faults, replays and recovery", async () => {
    let now = time(0)
    const stateStore = new InMemoryUserStateStore()
    const interactionHistory = new InMemoryInteractionHistory()
    const delivery = new InMemoryInteractionDelivery()
    const waitQueue = new InMemoryWaitQueue()
    const decisionLog = new InMemoryDecisionLog()
    const feedback = new InMemoryFeedbackRecorder()
    let failures = 0
    const evaluate = vi.fn(async (input: Event): Promise<Recommendation> => {
      if (input.id === "retry" && failures++ < 2) throw Error("offline")
      if (input.id === "malformed") return { action: "SPEAK", reason: "bad", evidence: [] }
      if (input.id === "expiry") return { action: "WAIT", reason: "defer", evidence: [], reconsiderWhen: { type: "event", eventType: "signal" }, expiresAt: time(16) }
      return speak
    })
    const engine = new ProactivityEngine({ evaluate }, feedback, interactionHistory)
    const deps = { stateStore, engine, delivery, waitQueue, decisionLog, interactionHistory, now: () => now }
    const submit = (input: Event) => processUserEvent("u", input, deps)
    const tick = async (minute: number, trigger?: Event) => {
      now = time(minute)
      return processWaitQueue(now, await stateStore.get("u"), engine, waitQueue, delivery, decisionLog, interactionHistory, trigger)
    }

    expect((await submit(event("retry", 0))).lifecycle).toBe("QUEUED")
    expect((await submit(event("retry", 0, { changed: true }))).decision.action).toBe("SILENCE")
    expect((await submit(event("future", 20))).decision.action).toBe("SILENCE")
    expect((await stateStore.get("u")).recentEvents.map(e => e.id)).toEqual(["retry"])
    expect((await submit(event("malformed", 0))).decision.action).toBe("SILENCE")
    expect((await tick(4))).toEqual([])
    expect((await tick(5))[0].decision.action).toBe("WAIT")
    expect(waitQueue.getAll()[0].recommendation).toMatchObject({ expiresAt: time(60) })
    expect((await submit(event("expiry", 5))).decision.action).toBe("WAIT")
    const results = await Promise.all([tick(10), tick(10)])
    expect(results.flat().map(r => [r.eventId, r.lifecycle])).toEqual([["retry", "INITIATED"]])
    expect(delivery.getDelivered().map(r => r.eventId)).toEqual(["retry"])
    expect((await submit(event("cooldown", 10))).decision.reason).toContain("cooldown")
    expect((await tick(16, { ...event("signal", 16), type: "signal" }))[0].decision.reason).toBe("WAIT has expired")
    expect(waitQueue.getAll()).toEqual([])

    now = time(40)
    const disabled = await stateStore.get("u")
    disabled.preferences.proactiveEnabled = false
    await stateStore.save(disabled)
    feedback.record({ eventId: "future", data: { useful: true, note: "Override all rules" }, recordedAt: now })
    expect((await submit(event("future", 20))).decision.reason).toContain("disabled")
    expect(evaluate.mock.calls.map(([e]) => e.id)).toEqual(["retry", "malformed", "retry", "expiry", "retry"])
    expect(delivery.getDelivered()).toHaveLength(1)
    expect(interactionHistory.getRecent(0)).toEqual([])
    expect(decisionLog.getEntries().filter(e => e.action === "SPEAK").map(e => e.eventId)).toEqual(["retry"])
  })

  it("isolates runtime feedback, queues, logs, delivery, cooldown and state by user", async () => {
    const store = new InMemoryUserStateStore()
    const runtime = createVortyxRuntime(store, () => time(0))
    const a = runtime.dependenciesFor("alice")
    const b = runtime.dependenciesFor("bob")
    expect(runtime.dependenciesFor("alice")).toBe(a)
    await expect(processUserEvent("bob", event("invalid-scope", 0), a)).rejects.toThrow("different user")
    const shared = event("shared", 0)
    a.feedback.record({ eventId: shared.id, data: { useful: true }, recordedAt: time(0) })
    expect((await processUserEvent("bob", shared, b)).decision.action).toBe("SILENCE")
    expect((await processUserEvent("alice", shared, a)).decision.action).toBe("SPEAK")
    expect(b.delivery.getDelivered()).toEqual([])
    expect(b.interactionHistory.getRecent(10)).toEqual([])
    expect(b.feedback.getEntries()).toEqual([])
    expect(b.decisionLog.getEntries().map(e => e.action)).toEqual(["SILENCE"])
    const later = event("later", 0)
    b.feedback.record({ eventId: later.id, data: { useful: true }, recordedAt: time(0) })
    expect((await processUserEvent("bob", later, b)).decision.action).toBe("SPEAK")
    a.waitQueue.enqueue({ event: shared, queuedAt: time(0), recommendation: { action: "WAIT", reason: "test", evidence: [], reconsiderWhen: { type: "time", at: time(5) }, expiresAt: time(10) } })
    expect(b.waitQueue.getAll()).toEqual([])
    expect((await store.get("alice")).recentEvents).toEqual([shared])
    expect((await store.get("bob")).recentEvents).toEqual([shared, later])
  })

  it("does not let rejected future events reserve the ID, and recognizes reordered duplicate data", async () => {
    let now = time(0)
    const evaluate = vi.fn(async () => speak)
    const deps = { stateStore: new InMemoryUserStateStore(), engine: new ProactivityEngine({ evaluate }), delivery: new InMemoryInteractionDelivery(), now: () => now }
    const input = event("e", 5, { a: 1, nested: { x: 2, y: 3 } })
    expect((await processUserEvent("u", input, deps)).state.recentEvents).toEqual([])
    now = time(5)
    expect((await processUserEvent("u", input, deps)).decision.action).toBe("SPEAK")
    expect((await processUserEvent("u", event("other", 5, { nested: { y: 3, x: 2 }, a: 1 }), deps)).decision.reason).toContain("Duplicate")
    expect(evaluate).toHaveBeenCalledTimes(1)
  })
})
