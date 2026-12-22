import { describe, expect, it, vi } from "vitest"
import { ProactivityEngine } from "@/engine/engine"
import { InMemoryUserStateStore } from "@/state/in-memory-store"
import { InMemoryInteractionDelivery } from "@/interaction/in-memory-delivery"
import { InMemoryWaitQueue } from "@/wait/in-memory"
import { processUserEvent } from "@/application/process-user-event"
import { processWaitQueue } from "@/application/process-wait-queue"
import { transitionFromDecision, transitionFromInitiated } from "@/lifecycle/transition"
import type { DecisionAction, Recommendation } from "@/engine/types"
import type { Event } from "@/events/types"

const event: Event = { id: "e", type: "user_signal", timestamp: "2026-09-22T04:00:00Z", source: "test", data: { x: 1 } }
const state = { userId: "u", preferences: { proactiveEnabled: true }, recentEvents: [] }
const speak: Recommendation = { action: "SPEAK", reason: "test", message: "hello", evidence: [] }
const wait: Recommendation = { action: "WAIT", reason: "test", evidence: [], reconsiderWhen: { type: "time", at: "2026-09-22T04:05:00Z" }, expiresAt: "2026-09-22T05:00:00Z" }

describe("lifecycle abuse", () => {
  it("serializes same-user concurrent event ID replays even with changed data", async () => {
    const evaluate = vi.fn(async () => speak)
    const dependencies = { stateStore: new InMemoryUserStateStore(), engine: new ProactivityEngine({ evaluate }), delivery: new InMemoryInteractionDelivery() }
    const results = await Promise.all([
      processUserEvent("u", event, dependencies),
      processUserEvent("u", { ...event, data: { x: 2 } }, dependencies),
    ])
    expect(results.map(r => r.decision.action)).toEqual(["SPEAK", "SILENCE"])
    expect(evaluate).toHaveBeenCalledTimes(1)
    expect(dependencies.delivery.getDelivered()).toHaveLength(1)
    expect((await dependencies.stateStore.get("u")).recentEvents).toEqual([event])
  })

  it("does not lose distinct concurrent events in state", async () => {
    const dependencies = { stateStore: new InMemoryUserStateStore(), engine: new ProactivityEngine({ evaluate: async () => speak }), delivery: new InMemoryInteractionDelivery() }
    const second = { ...event, id: "second", data: { x: 2 } }
    await Promise.all([processUserEvent("u", event, dependencies), processUserEvent("u", second, dependencies)])
    expect((await dependencies.stateStore.get("u")).recentEvents).toEqual([event, second])
  })

  it("does not deliver a queued entry twice under concurrent processing", async () => {
    const queue = new InMemoryWaitQueue()
    const entry = { event, recommendation: wait, queuedAt: event.timestamp }
    queue.enqueue(entry)
    queue.enqueue(entry)
    const evaluate = vi.fn(async () => speak)
    const engine = new ProactivityEngine({ evaluate })
    const delivery = new InMemoryInteractionDelivery()
    const run = () => processWaitQueue("2026-09-22T04:05:00Z", state, engine, queue, delivery)
    const result = await Promise.all([run(), run()])
    expect(result.map(r => r.length)).toEqual([1, 0])
    expect(evaluate).toHaveBeenCalledTimes(1)
    expect(delivery.getDelivered()).toHaveLength(1)
  })

  it("retains original expiry and terminates after three reconsiderations", async () => {
    const queue = new InMemoryWaitQueue()
    queue.enqueue({ event, recommendation: wait, queuedAt: event.timestamp })
    const engine = new ProactivityEngine({ evaluate: async () => { throw Error("offline") } })
    const delivery = new InMemoryInteractionDelivery()
    for (const time of ["04:05", "04:10"]) {
      const [result] = await processWaitQueue(`2026-09-22T${time}:00Z`, state, engine, queue, delivery)
      expect(result.decision.action).toBe("WAIT")
      expect(queue.getAll()[0].recommendation).toMatchObject({ expiresAt: "2026-09-22T05:00:00Z" })
    }
    const [result] = await processWaitQueue("2026-09-22T04:15:00Z", state, engine, queue, delivery)
    expect(result.decision).toMatchObject({ action: "SILENCE", reason: "WAIT retry limit reached" })
    expect(queue.getAll()).toEqual([])
    expect(delivery.getDelivered()).toEqual([])
  })

  it("silences retries whose next trigger would exceed the original deadline", async () => {
    const engine = new ProactivityEngine({ evaluate: async () => { throw Error("offline") } })
    const result = await engine.evaluateReconsideredWait(wait, event, state, "2026-09-22T04:59:00Z")
    expect(result).toMatchObject({ action: "SILENCE", reason: "WAIT retry would exceed its deadline" })
  })

  it("detaches queue snapshots from caller mutations", () => {
    const queue = new InMemoryWaitQueue()
    const entry = { event: structuredClone(event), recommendation: wait, queuedAt: event.timestamp }
    queue.enqueue(entry)
    entry.event.data.x = 2
    queue.getAll()[0].event.data.x = 3
    expect(queue.getAll()[0].event.data.x).toBe(1)
  })

  it("rejects unsupported runtime lifecycle transitions", () => {
    expect(() => transitionFromDecision("EVALUATING", "UNKNOWN" as DecisionAction)).toThrow()
    expect(() => transitionFromInitiated("INITIATED", "UNKNOWN" as "IGNORED")).toThrow()
    expect(() => transitionFromDecision("SILENCED", "SPEAK")).toThrow()
  })
})
