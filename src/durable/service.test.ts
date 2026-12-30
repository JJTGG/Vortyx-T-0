import { afterEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { DurableStore } from "@/durable/store"
import { DurableService } from "@/durable/service"
import type { Recommendation } from "@/engine/types"
import type { Event } from "@/events/types"
import { InMemoryUserStateStore } from "@/state/in-memory-store"

const dirs: string[] = []
const stores: DurableStore[] = []
const makePath = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "vortyx-durable-"))
  dirs.push(dir)
  return path.join(dir, "data.sqlite")
}
function open(file: string) { const store = new DurableStore(file); stores.push(store); return store }
afterEach(() => { for (const store of stores.splice(0)) { try { store.close() } catch { /* already closed */ } } for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
const time = (minute: number) => new Date(Date.UTC(2026, 11, 30, 4, minute)).toISOString()
const event = (id: string, minute = 0, type = "signal"): Event => ({ id, type, timestamp: time(minute), source: "test", data: { id } })
const speak: Recommendation = { action: "SPEAK", reason: "test", evidence: [], message: "Hello" }
const wait: Recommendation = { action: "WAIT", reason: "test", evidence: [], reconsiderWhen: { type: "time", at: time(5) }, expiresAt: time(20) }

describe("durable runtime closure", () => {
  it("recovers queued WAIT after closing and reopening the database, then delivers once", async () => {
    const file = makePath()
    let now = time(0)
    const first = open(file)
    const initial = new DurableService(first, () => now, { evaluate: async () => wait })
    expect((await initial.submit("a", event("e"))).lifecycle).toBe("QUEUED")
    first.close()
    const second = open(file)
    const recovered = new DurableService(second, () => now, { evaluate: async () => speak })
    now = time(4)
    expect(await recovered.tick()).toBe(0)
    now = time(5)
    expect(await recovered.tick()).toBe(1)
    expect(await recovered.tick()).toBe(0)
    expect((await recovered.inbox("a")).map(e => e.eventId)).toEqual(["e"])
    expect(second.load("a")?.snapshot.waits).toEqual([])
    second.close()
    const third = open(file)
    expect((await new DurableService(third, () => now).inbox("a"))).toHaveLength(1)
  })

  it("atomically deduplicates a concurrent event across distinct database handles", async () => {
    const file = makePath()
    const a = open(file), b = open(file)
    const provider = { evaluate: async () => { await new Promise(resolve => setTimeout(resolve, 15)); return speak } }
    const x = new DurableService(a, () => time(0), provider)
    const y = new DurableService(b, () => time(0), provider)
    const results = await Promise.all([x.submit("u", event("e")), y.submit("u", event("e"))])
    expect(results.map(r => r.replayed).sort()).toEqual([false, true])
    expect(await y.inbox("u")).toHaveLength(1)
    expect(a.load("u")?.snapshot.receipts).toHaveLength(1)
    await expect(y.submit("u", { ...event("e"), data: { changed: true } })).rejects.toMatchObject({ status: 409 })
    expect(await x.inbox("u")).toHaveLength(1)
  })

  it("prevents duplicate scheduler delivery across two workers", async () => {
    const file = makePath()
    let now = time(0)
    const a = open(file), b = open(file)
    await new DurableService(a, () => now, { evaluate: async () => wait }).submit("u", event("e"))
    now = time(5)
    const provider = { evaluate: async () => { await new Promise(resolve => setTimeout(resolve, 15)); return speak } }
    const x = new DurableService(a, () => now, provider), y = new DurableService(b, () => now, provider)
    expect((await Promise.all([x.tick(), y.tick()])).sort()).toEqual([0, 1])
    expect(await x.inbox("u")).toHaveLength(1)
  })

  it("does not publish state, receipt or inbox when commit fails", async () => {
    const store = open(makePath())
    const service = new DurableService(store, () => time(0), { evaluate: async () => speak })
    vi.spyOn(store, "commit").mockImplementationOnce(() => { throw Error("simulated disk failure") })
    await expect(service.submit("u", event("e"))).rejects.toThrow("disk failure")
    expect(store.load("u")).toBeNull()
    expect(await service.inbox("u")).toEqual([])
    expect((await service.submit("u", event("e"))).replayed).toBe(false)
    expect(await service.inbox("u")).toHaveLength(1)
  })

  it("keeps lifetime event receipts beyond recent-event eviction", async () => {
    const store = open(makePath())
    const service = new DurableService(store, () => time(0))
    for (let i = 0; i < 101; i++) await service.submit("u", event(String(i), 0, "system"))
    expect((await service.state("u")).recentEvents).toHaveLength(100)
    expect((await service.submit("u", event("0", 0, "system"))).replayed).toBe(true)
    expect(store.load("u")?.snapshot.receipts).toHaveLength(101)
  })

  it("recovers opt-out and expires queued work without interaction", async () => {
    const file = makePath()
    const a = open(file)
    const x = new DurableService(a, () => time(0), { evaluate: async () => wait })
    await x.submit("u", event("e"))
    await x.preferences("u", false)
    a.close()
    const b = open(file)
    const evaluate = vi.fn(async () => speak)
    const y = new DurableService(b, () => time(5), { evaluate })
    expect(await y.tick()).toBe(1)
    expect(await y.inbox("u")).toEqual([])
    expect(evaluate).not.toHaveBeenCalled()
    expect((await y.state("u")).preferences.proactiveEnabled).toBe(false)
  })

  it("reconsiders event-triggered WAITs atomically and only for the owning user", async () => {
    const store = open(makePath())
    let now = time(0)
    const provider = { evaluate: async (e: Event): Promise<Recommendation> => e.id === "waiting" ?
      { ...wait, reconsiderWhen: { type: "event", eventType: "signal" } } as Recommendation : speak }
    const service = new DurableService(store, () => now, provider)
    await service.submit("a", event("waiting"))
    now = time(1)
    await service.submit("b", event("trigger", 1, "system"))
    expect(store.load("a")?.snapshot.waits).toHaveLength(1)
    await service.submit("a", event("trigger", 1, "signal"))
    // Immediate SPEAK activates cooldown; matching WAIT terminates without a second delivery.
    expect(store.load("a")?.snapshot.waits).toEqual([])
    expect(await service.inbox("a")).toHaveLength(1)
    expect(await service.inbox("b")).toEqual([])
  })

  it("validates provenance and idempotency for durable feedback", async () => {
    const file = makePath()
    const a = open(file)
    const service = new DurableService(a, () => time(0), { evaluate: async () => speak })
    await service.submit("u", event("e"))
    await expect(service.recordFeedback("other", "e", "USER_RESPONDED", { useful: true })).rejects.toMatchObject({ status: 404 })
    const first = await service.recordFeedback("u", "e", "USER_RESPONDED", { useful: true })
    a.close()
    const b = open(file)
    const recovered = new DurableService(b, () => time(5))
    expect(await recovered.recordFeedback("u", "e", "USER_RESPONDED", { useful: true })).toEqual(first)
    await expect(recovered.recordFeedback("u", "e", "IGNORED", { useful: false })).rejects.toMatchObject({ status: 409 })
    expect(b.load("u")?.snapshot.feedback).toHaveLength(1)
  })

  it("does not commit a WAIT delivery when evaluation crosses expiry", async () => {
    let now = time(0)
    const store = open(makePath())
    await new DurableService(store, () => now, { evaluate: async () => wait }).submit("u", event("e"))
    now = time(5)
    const service = new DurableService(store, () => now, { evaluate: async () => { now = time(20); return speak } })
    await expect(service.tickUser("u")).rejects.toMatchObject({ status: 503 })
    expect(await service.inbox("u")).toEqual([])
    expect(await service.tickUser("u")).toBe(1)
    expect(store.load("u")?.snapshot.waits).toEqual([])
    expect(await service.inbox("u")).toEqual([])
  })

  it("rejects provider WAITs beyond the absolute horizon", async () => {
    const store = open(makePath())
    const service = new DurableService(store, () => time(0), { evaluate: async () => ({ ...wait, expiresAt: time(1441) } as Recommendation) })
    expect((await service.submit("u", event("e"))).decision.action).toBe("SILENCE")
    expect(store.load("u")?.snapshot.waits).toEqual([])
  })

  it("preserves legacy opt-out and rejects future, oversized or non-JSON events without receipts", async () => {
    const store = open(makePath())
    const legacy = new InMemoryUserStateStore()
    await legacy.save({ userId: "u", recentEvents: [], preferences: { proactiveEnabled: false } })
    const service = new DurableService(store, () => time(0), { evaluate: async () => speak }, legacy)
    expect((await service.submit("u", event("e"))).decision.action).toBe("SILENCE")
    for (const bad of [event("future", 1), { ...event("huge"), data: { note: "x".repeat(17000) } }, { ...event("infinite"), data: { n: Infinity } }]) {
      await expect(service.submit("u", bad)).rejects.toMatchObject({ status: 400 })
    }
    expect(store.load("u")?.snapshot.receipts).toHaveLength(1)
  })
})
