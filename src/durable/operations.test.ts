import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ADMISSION_BYTES, DurableStore, emptySnapshot, MAX_SNAPSHOT_BYTES } from "@/durable/store"
import { DurableService, MAX_PENDING_PER_USER, MAX_PENDING_TOTAL, SCHEDULER_BATCH, SCHEDULER_SOFT_BUDGET_MS } from "@/durable/service"
import { createDefaultUserState } from "@/state/default"
import type { Recommendation } from "@/engine/types"
import type { Event } from "@/events/types"

const time = (minute: number) => new Date(Date.UTC(2026, 11, 30, 4, minute)).toISOString()
const event = (id: string): Event => ({ id, type: "signal", source: "test", timestamp: time(0), data: { id } })
const wait: Recommendation = { action: "WAIT", reason: "test", evidence: [], reconsiderWhen: { type: "time", at: time(5) }, expiresAt: time(20) }
const silence: Recommendation = { action: "SILENCE", reason: "test", evidence: [] }
let store: DurableStore
beforeEach(() => { store = new DurableStore(":memory:") })
afterEach(() => { store.close(); vi.restoreAllMocks() })

function seed(userId: string, count = 1) {
  const snapshot = emptySnapshot(createDefaultUserState(userId))
  snapshot.waits = Array.from({ length: count }, (_, i) => ({ event: event("wait-" + i), queuedAt: time(0), recommendation: wait }))
  expect(store.commit(userId, 0, snapshot)).toBe(true)
}

describe("T-1 operational reliability", () => {
  it("limits each scheduler tick to one pending WAIT per user without dropping work", async () => {
    seed("a", 3)
    const runtime = new DurableService(store, () => time(20))
    for (let i = 2; i >= 0; i--) {
      expect(await runtime.tick()).toBe(1)
      expect(store.load("a")!.snapshot.waits).toHaveLength(i)
      expect(runtime.schedulerReport()).toMatchObject({ checked: 1, processed: 1, failed: 0 })
    }
    expect(await runtime.tick()).toBe(0)
    expect(store.load("a")!.snapshot.decisions).toHaveLength(3)
  })

  it("rotates across batches despite consistently failing first users", async () => {
    for (let i = 0; i < SCHEDULER_BATCH + 2; i++) seed("u" + String(i).padStart(2, "0"))
    const load = store.load.bind(store)
    vi.spyOn(store, "load").mockImplementation(user => {
      if (Number(user.slice(1)) < SCHEDULER_BATCH) throw Error("simulated unreadable row")
      return load(user)
    })
    const runtime = new DurableService(store, () => time(20))
    expect(await runtime.tick()).toBe(0)
    expect(runtime.schedulerReport()).toMatchObject({ checked: SCHEDULER_BATCH, failed: SCHEDULER_BATCH, processed: 0 })
    expect(await runtime.tick()).toBe(2)
    expect(load("u08")!.snapshot.waits).toHaveLength(0)
    expect(load("u09")!.snapshot.waits).toHaveLength(0)
    expect(load("u00")!.snapshot.waits).toHaveLength(1)
  })

  it("stops starting users after the soft budget and resumes deferred work next tick", async () => {
    seed("a"); seed("b"); seed("c")
    const runtime = new DurableService(store, () => time(20))
    let elapsed = 0
    const clock = vi.spyOn(performance, "now").mockImplementation(() => elapsed)
    const original = runtime.tickUser.bind(runtime)
    vi.spyOn(runtime, "tickUser").mockImplementationOnce(async (...args) => {
      const result = await original(...args)
      elapsed = SCHEDULER_SOFT_BUDGET_MS + 1
      return result
    })
    try {
      expect(await runtime.tick()).toBe(1)
      expect(runtime.schedulerReport()).toMatchObject({ checked: 1, deferred: 2, processed: 1 })
      expect(store.load("b")!.snapshot.waits).toHaveLength(1)
      expect(await runtime.tick()).toBe(2)
      expect(runtime.schedulerReport()).toMatchObject({ checked: 2, deferred: 0, processed: 2 })
    } finally { clock.mockRestore() }
  })

  it("rejects excess per-user mutations and releases slots when work completes", async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const runtime = new DurableService(store, () => time(0), { evaluate: async () => { await gate; return silence } })
    const pending = Array.from({ length: MAX_PENDING_PER_USER }, (_, index) => runtime.submit("a", event("e" + index)))
    try {
      await expect(runtime.submit("a", event("excess"))).rejects.toMatchObject({ status: 503 })
    } finally { release(); await Promise.all(pending) }
    expect((await runtime.submit("a", event("excess"))).replayed).toBe(false)
    expect(store.load("a")!.snapshot.receipts).toHaveLength(MAX_PENDING_PER_USER + 1)
  })

  it("enforces total admission and skips busy due users instead of queueing scheduler work", async () => {
    seed("u0"); seed("unbusy")
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const runtime = new DurableService(store, () => time(5), { evaluate: async () => { await gate; return silence } })
    const pending = Array.from({ length: MAX_PENDING_TOTAL }, (_, i) => runtime.submit("u" + i, event("new" + i)))
    try {
      await expect(runtime.submit("extra", event("rejected"))).rejects.toMatchObject({ status: 503 })
      expect(await runtime.tick()).toBe(0)
      expect(runtime.schedulerReport()).toMatchObject({ checked: 2, skippedBusy: 2, processed: 0 })
      expect(store.load("unbusy")!.snapshot.waits).toHaveLength(1)
    } finally { release(); await Promise.all(pending) }
    expect(await runtime.tick()).toBe(1)
    expect(store.load("unbusy")!.snapshot.waits).toHaveLength(0)
  })

  it("prevents overlapping scheduler ticks and reports capacity failures without exposing identifiers", async () => {
    seed("a")
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const runtime = new DurableService(store, () => time(5), { evaluate: async () => { await gate; return silence } })
    const first = runtime.tick()
    try { expect(await runtime.tick()).toBe(0) }
    finally { release(); expect(await first).toBe(1) }
    seed("b")
    vi.spyOn(store, "commit").mockImplementationOnce(() => { throw Object.assign(Error("disk full /private/path"), { errcode: 13 }) })
    expect(await runtime.tick()).toBe(0)
    expect(runtime.schedulerReport()).toMatchObject({ checked: 1, failed: 1, capacityFailures: 1 })
    expect(JSON.stringify(runtime.schedulerReport())).not.toContain("/private/path")
    expect(await runtime.tick()).toBe(1)
  })

  it("rejects growth above admission threshold while preserving existing receipts and allowing opt-out", async () => {
    const snapshot = emptySnapshot(createDefaultUserState("a"))
    // Synthetic near-capacity legacy snapshot; no public API permits a payload of this size.
    snapshot.feedback = [{ eventId: "large", data: { padding: "x".repeat(ADMISSION_BYTES) }, recordedAt: time(0) }]
    snapshot.interactions = [{ eventId: "old", message: "test", reason: "test", initiatedAt: time(0) }]
    snapshot.receipts = [{ event: event("old"), result: { decision: { action: "SILENCE", reason: "test", eventId: "old", source: "deterministic" }, lifecycle: "SILENCED", interaction: null } }]
    expect(store.commit("a", 0, snapshot)).toBe(true)
    const runtime = new DurableService(store, () => time(0))
    await expect(runtime.submit("a", event("new"))).rejects.toMatchObject({ status: 507 })
    await expect(runtime.recordFeedback("a", "old", "IGNORED", {})).rejects.toMatchObject({ status: 507 })
    expect(store.load("a")!.revision).toBe(1)
    expect((await runtime.submit("a", event("old"))).replayed).toBe(true)
    expect((await runtime.preferences("a", false)).preferences.proactiveEnabled).toBe(false)
  })

  it("rejects hard-cap snapshots and translates SQLite FULL without committing partial state", async () => {
    const snapshot = emptySnapshot(createDefaultUserState("a"))
    snapshot.feedback = [{ eventId: "large", data: { padding: "x".repeat(MAX_SNAPSHOT_BYTES) }, recordedAt: time(0) }]
    expect(() => store.commit("a", 0, snapshot)).toThrow("capacity")
    expect(store.load("a")).toBeNull()
    const runtime = new DurableService(store, () => time(0))
    vi.spyOn(store, "commit").mockImplementationOnce(() => { throw Object.assign(Error("full"), { errcode: 13 }) })
    await expect(runtime.submit("a", event("retry"))).rejects.toMatchObject({ status: 507 })
    expect(store.load("a")).toBeNull()
    expect((await runtime.submit("a", event("retry"))).replayed).toBe(false)
  })
})
