import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { DurableStore } from "@/durable/store"
import { DurableService } from "@/durable/service"
import type { Recommendation } from "@/engine/types"
import { POST as observe } from "../../app/api/v1/observations/route"
import { GET as inspect } from "../../app/api/v1/inspect/route"

const alice = "a".repeat(40), bob = "b".repeat(40), alpha = "s".repeat(40), beta = "t".repeat(40), gamma = "u".repeat(40)
const time = (minute: number) => new Date(Date.UTC(2026, 11, 30, 4, minute)).toISOString()
const observation = (id = "one", minute = 0, type = "signal") => ({ id, timestamp: time(minute), type, data: { confidential: "private-data", id } })
const silence: Recommendation = { action: "SILENCE", reason: "private-reason", evidence: ["private-evidence"] }
const speak: Recommendation = { action: "SPEAK", message: "private-message", reason: "private-reason", evidence: [] }
const wait = (minute = 5): Recommendation => ({ action: "WAIT", reason: "private-reason", evidence: ["private-evidence"], reconsiderWhen: { type: "time", at: time(minute) }, expiresAt: time(20) })
let directory: string, filename: string, store: DurableStore, service: DurableService, now: string
let evaluate: ReturnType<typeof vi.fn<() => Promise<Recommendation>>>
function configure() {
  service = new DurableService(store, () => now, { evaluate })
  globalThis.__vortyxDurable = service
}
function request(url: string, token: string, body?: unknown) {
  return new Request("http://localhost" + url, {
    method: body === undefined ? "GET" : "POST",
    headers: { Authorization: "Bearer " + token, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}
const send = (token = alpha, input = observation()) => observe(request("/api/v1/observations", token, { observation: input }))
const fetchPage = (query = "", credential = alice) => inspect(request("/api/v1/inspect?collection=observations" + query, credential))
async function item(query = "&sourceId=alpha&observationId=one") {
  const response = await fetchPage(query)
  expect(response.status).toBe(200)
  return (await response.json()).page.items[0]
}
function reopen() {
  store.close()
  store = new DurableStore(filename)
  configure()
}
beforeEach(() => {
  vi.stubEnv("VORTYX_API_TOKENS", JSON.stringify({ alice, bob }))
  vi.stubEnv("VORTYX_EVENT_SOURCES", JSON.stringify({
    alpha: { userId: "alice", token: alpha, allowedTypes: ["signal", "system"] },
    beta: { userId: "alice", token: beta, allowedTypes: ["signal", "system"] },
    gamma: { userId: "bob", token: gamma, allowedTypes: ["signal"] },
  }))
  directory = mkdtempSync(path.join(tmpdir(), "vortyx-lifecycle-"))
  filename = path.join(directory, "db.sqlite")
  store = new DurableStore(filename)
  now = time(0)
  evaluate = vi.fn(async () => silence)
  configure()
})
afterEach(() => {
  store.close()
  rmSync(directory, { recursive: true, force: true })
  globalThis.__vortyxDurable = undefined
  vi.unstubAllEnvs()
})
describe("T-2 observation lifecycle inspection", () => {
  it("preserves original WAIT receipt, scheduler resolution, feedback and replay after reopening", async () => {
    evaluate.mockResolvedValueOnce(wait()).mockResolvedValueOnce(speak)
    const sent = await send()
    expect(sent.status).toBe(200)
    const ack = await sent.json()
    const initial = await item()
    expect(initial).toMatchObject({
      eventId: ack.eventId, provenance: { version: 1, sourceId: "alpha", observationId: "one" },
      initial: { action: "WAIT", lifecycle: "QUEUED", source: "llm", recordedAt: time(0) },
      currentLifecycle: "QUEUED", history: { complete: true, entries: [{ via: "initial", action: "WAIT", recordedAt: time(0) }] },
      pendingWait: { queuedAt: time(0), expiresAt: time(20), triggerType: "time", reconsiderAt: time(5), reconsiderations: 0 },
      interaction: null, feedback: null,
    })
    expect(JSON.stringify(initial)).not.toMatch(/private-|confidential/)
    reopen()
    now = time(5)
    expect(await service.tick()).toBe(1)
    const resolved = await item()
    expect(resolved).toMatchObject({ initial: initial.initial, currentLifecycle: "INITIATED",
      pendingWait: null, interaction: { initiatedAt: time(5) }, latestEvaluation: { via: "scheduler", action: "SPEAK", recordedAt: time(5) } })
    expect(resolved.history.entries).toHaveLength(2)
    await service.recordFeedback("alice", ack.eventId, "USER_RESPONDED", { secret: "private-feedback" })
    const revision = store.load("alice")!.revision
    expect(await (await send()).json()).toEqual({ ...ack, replayed: true })
    expect(store.load("alice")!.revision).toBe(revision)
    reopen()
    const final = await item()
    expect(final.feedback).toEqual({ outcome: "USER_RESPONDED", recordedAt: time(5) })
    expect(final.history).toEqual(resolved.history)
    expect(JSON.stringify(final)).not.toMatch(/private-|confidential/)
  })
  it("tracks another source's submission-triggered WAIT without attributing it to the new receipt", async () => {
    evaluate.mockResolvedValueOnce({ action: "WAIT", reason: "private", evidence: [], reconsiderWhen: { type: "event", eventType: "system" }, expiresAt: time(20) })
    expect((await send()).status).toBe(200)
    now = time(1)
    expect((await send(beta, observation("wake", 1, "system"))).status).toBe(200)
    const original = await item()
    expect(original).toMatchObject({ currentLifecycle: "SILENCED", pendingWait: null, latestEvaluation: { via: "submission", action: "SILENCE", recordedAt: time(1) } })
    const trigger = await item("&sourceId=beta&observationId=wake")
    expect(trigger.history.entries).toHaveLength(1)
    expect(trigger.latestEvaluation.via).toBe("initial")
  })
  it("tracks expiry and retry-limit outcomes, surviving retained log eviction", async () => {
    evaluate.mockResolvedValueOnce(wait()).mockResolvedValueOnce(wait(6)).mockResolvedValueOnce(wait(7)).mockResolvedValueOnce(wait(8))
    expect((await send()).status).toBe(200)
    for (const minute of [5, 6, 7]) { now = time(minute); expect(await service.tick()).toBe(1) }
    const resolved = await item()
    expect(resolved).toMatchObject({ history: { complete: true }, currentLifecycle: "SILENCED", latestEvaluation: { reasonCode: "WAIT_RETRY_LIMIT", action: "SILENCE" } })
    expect(resolved.history.entries).toHaveLength(4)
    // Model old decisions aging out of the bounded general decision log.
    const saved = store.load("alice")!
    saved.snapshot.decisions = []
    expect(store.commit("alice", saved.revision, saved.snapshot)).toBe(true)
    reopen()
    expect(await item()).toEqual(resolved)
    evaluate.mockResolvedValueOnce(wait(12))
    now = time(10)
    expect((await send(alpha, observation("expiry", 10))).status).toBe(200)
    now = time(20)
    expect(await service.tick()).toBe(1)
    expect(await item("&sourceId=alpha&observationId=expiry")).toMatchObject({ currentLifecycle: "SILENCED", latestEvaluation: { reasonCode: "WAIT_EXPIRED", via: "scheduler" } })
  })
  it("tracks opt-out and semantic duplicate as decisions rather than transport rejections", async () => {
    expect((await send()).status).toBe(200)
    expect((await send(alpha, { ...observation("another"), data: observation().data })).status).toBe(200)
    expect(await item("&sourceId=alpha&observationId=another")).toMatchObject({ currentLifecycle: "SILENCED", latestEvaluation: { reasonCode: "SEMANTIC_DUPLICATE" } })
    await service.preferences("alice", false)
    expect((await send(alpha, observation("off"))).status).toBe(200)
    expect(await item("&sourceId=alpha&observationId=off")).toMatchObject({ currentLifecycle: "SILENCED", latestEvaluation: { reasonCode: "OPTED_OUT" } })
  })
  it("isolates user and source filters, excludes manual receipts, and requires revision for subsequent pages", async () => {
    await send(); await send(beta); await send(gamma)
    await service.submit("alice", { ...observation("manual"), source: "manual" })
    const result = await (await fetchPage("&limit=1")).json()
    expect(result.summary.counts.observations).toBe(2)
    expect(result.page).toMatchObject({ total: 2, nextOffset: 1, items: [{ provenance: { sourceId: "beta" } }] })
    expect((await (await fetchPage("&sourceId=alpha")).json()).page.total).toBe(1)
    expect((await (await fetchPage("&sourceId=gamma")).json()).page.total).toBe(0)
    expect((await (await fetchPage("", bob)).json()).page.items.map((entry: { provenance: { sourceId: string } }) => entry.provenance.sourceId)).toEqual(["gamma"])
    expect((await fetchPage("", alpha)).status).toBe(401)
    expect((await fetchPage("&userId=bob")).status).toBe(403)
    expect((await fetchPage("&offset=1")).status).toBe(400)
    expect((await (await fetchPage("&offset=1&revision=" + result.page.revision)).json()).page.items[0].provenance.sourceId).toBe("alpha")
    await send(alpha, observation("new"))
    expect((await fetchPage("&offset=1&revision=" + result.page.revision)).status).toBe(409)
  })
  it.each(["&sourceId=", "&sourceId=UPPER", "&sourceId=a&sourceId=b", "&observationId=one", "&sourceId=alpha&observationId=bad%2Fid"])("rejects invalid source filter %s", async query => {
    expect((await fetchPage(query)).status).toBe(400)
    expect(store.load("alice")).toBeNull()
  })
  it("rejects source filters outside observation collection", async () => {
    expect((await inspect(request("/api/v1/inspect?collection=receipts&sourceId=alpha", alice))).status).toBe(400)
    expect((await inspect(request("/api/v1/inspect?sourceId=alpha", alice))).status).toBe(400)
  })
  it("keeps a pre-tracking legacy observation explicitly incomplete and does not invent a missing terminal outcome", async () => {
    evaluate.mockResolvedValueOnce(wait())
    await send()
    const earlier = store.load("alice")!
    delete earlier.snapshot.receipts[0].observationHistory
    earlier.snapshot.waits = []
    earlier.snapshot.decisions = []
    expect(store.commit("alice", earlier.revision, earlier.snapshot)).toBe(true)
    let result = await item()
    expect(result).toMatchObject({ currentLifecycle: "UNKNOWN", initial: { action: "WAIT", recordedAt: null }, history: { complete: false, entries: [] }, latestEvaluation: null })
    const recovered = store.load("alice")!
    recovered.snapshot.decisions.push({ eventId: result.eventId, action: "SILENCE", source: "deterministic", reason: "WAIT has expired", recordedAt: time(20) })
    expect(store.commit("alice", recovered.revision, recovered.snapshot)).toBe(true)
    result = await item()
    expect(result).toMatchObject({ currentLifecycle: "SILENCED", history: { complete: false, entries: [] }, latestEvaluation: { via: null, reasonCode: "WAIT_EXPIRED" } })
  })
  it("tracks subsequent resolution of pre-tracking WAIT without misrepresenting completeness", async () => {
    evaluate.mockResolvedValueOnce(wait()).mockResolvedValueOnce(silence)
    await send()
    const saved = store.load("alice")!
    delete saved.snapshot.receipts[0].observationHistory
    expect(store.commit("alice", saved.revision, saved.snapshot)).toBe(true)
    now = time(5)
    expect(await service.tick()).toBe(1)
    expect(await item()).toMatchObject({ currentLifecycle: "SILENCED", initial: { recordedAt: null }, history: { complete: false, entries: [{ via: "scheduler", action: "SILENCE" }] } })
  })
  it("does not publish rejected inputs or uncommitted lifecycle transitions", async () => {
    evaluate.mockResolvedValueOnce(wait()).mockResolvedValueOnce(speak)
    expect((await send(alpha, { ...observation(), timestamp: time(5) })).status).toBe(400)
    expect((await (await fetchPage()).json()).page.items).toEqual([])
    await send()
    const prior = store.load("alice")!
    now = time(5)
    vi.spyOn(store, "commit").mockImplementationOnce(() => { throw Error("disk failed") })
    await expect(service.tickUser("alice")).rejects.toThrow("disk failed")
    expect(store.load("alice")).toEqual(prior)
    expect(await item()).toMatchObject({ currentLifecycle: "QUEUED", history: { entries: [{ via: "initial", action: "WAIT" }] }, interaction: null })
  })
  it("does not publish a submission-triggered transition if its shared transaction fails", async () => {
    evaluate.mockResolvedValueOnce({ action: "WAIT", reason: "private", evidence: [], reconsiderWhen: { type: "event", eventType: "system" }, expiresAt: time(20) })
    await send()
    const original = store.load("alice")!
    now = time(1)
    vi.spyOn(store, "commit").mockImplementationOnce(() => { throw Error("disk failure") })
    const trigger = await send(beta, observation("wake", 1, "system"))
    expect(trigger.status).toBe(503)
    expect(store.load("alice")).toEqual(original)
    expect(await item()).toMatchObject({ currentLifecycle: "QUEUED", history: { entries: [{ via: "initial", action: "WAIT" }] } })
    expect((await send(beta, observation("wake", 1, "system"))).status).toBe(200)
    expect(await item()).toMatchObject({ currentLifecycle: "SILENCED", latestEvaluation: { via: "submission" } })
  })
  it("commits only one lifecycle resolution across concurrent SQLite handles", async () => {
    evaluate.mockResolvedValueOnce(wait())
    await send()
    now = time(5)
    const second = new DurableStore(filename)
    try {
      const provider = { evaluate: async () => { await new Promise(resolve => setTimeout(resolve, 15)); return speak } }
      const firstWorker = new DurableService(store, () => now, provider)
      const secondWorker = new DurableService(second, () => now, provider)
      expect((await Promise.all([firstWorker.tickUser("alice"), secondWorker.tickUser("alice")])).sort()).toEqual([0, 1])
      const record = await item()
      expect(record.history.entries).toHaveLength(2)
      expect(record.currentLifecycle).toBe("INITIATED")
      expect(store.load("alice")!.snapshot.interactions).toHaveLength(1)
    } finally { second.close() }
  })

})
