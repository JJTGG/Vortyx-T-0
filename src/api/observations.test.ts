import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { DurableStore } from "@/durable/store"
import { DurableService } from "@/durable/service"
import { POST as observe } from "../../app/api/v1/observations/route"
import { POST as submit } from "../../app/api/v1/events/route"
import { GET as inspect } from "../../app/api/v1/inspect/route"
import { GET as state } from "../../app/api/v1/state/route"
import { POST as feedback } from "../../app/api/v1/feedback/route"

const time = "2026-12-30T04:00:00.000Z"
const alice = "a".repeat(40), bob = "b".repeat(40)
const alpha = "s".repeat(40), beta = "t".repeat(40), gamma = "u".repeat(40)
const sources = {
  alpha: { userId: "alice", token: alpha, allowedTypes: ["signal", "system"] },
  beta: { userId: "alice", token: beta, allowedTypes: ["signal"] },
  gamma: { userId: "bob", token: gamma, allowedTypes: ["signal"] },
}
let store: DurableStore
let service: DurableService
const input = { id: "local-1", type: "signal", timestamp: time, data: { privateValue: "payload" } }
function request(url: string, token: string, body?: unknown) {
  return new Request("http://localhost" + url, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: "Bearer " + token, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}
const send = (token = alpha, observation: unknown = input) => observe(request("/api/v1/observations", token, { observation }))
beforeEach(() => {
  vi.stubEnv("VORTYX_API_TOKENS", JSON.stringify({ alice, bob }))
  vi.stubEnv("VORTYX_EVENT_SOURCES", JSON.stringify(sources))
  store = new DurableStore(":memory:")
  service = new DurableService(store, () => time, { evaluate: async () => ({ action: "SPEAK", message: "Private message", reason: "test", evidence: [] }) })
  globalThis.__vortyxDurable = service
})
afterEach(() => {
  store.close()
  globalThis.__vortyxDurable = undefined
  vi.unstubAllEnvs()
})
describe("T-2 authenticated observations", () => {
  it("creates a scoped durable receipt, canonicalizes equivalent timestamps and discloses only acknowledgement", async () => {
    const first = await send()
    expect(first.status).toBe(200)
    expect(first.headers.get("cache-control")).toBe("no-store")
    const ack = await first.json()
    expect(ack).toEqual({ eventId: expect.stringMatching(/^obs:v1:alpha:[0-9a-f]{64}$/), sourceId: "alpha", observationId: input.id, replayed: false })
    const revision = store.load("alice")!.revision
    expect(await (await send(alpha, { ...input, timestamp: "2026-12-30T05:00:00+01:00" })).json()).toEqual({ ...ack, replayed: true })
    expect(store.load("alice")!.revision).toBe(revision)
    expect(store.load("alice")!.snapshot.receipts[0]).toMatchObject({
      event: { id: ack.eventId, source: "observation:alpha", timestamp: time, data: input.data },
      provenance: { version: 1, sourceId: "alpha", observationId: input.id },
    })
    const result = await (await inspect(request("/api/v1/inspect?collection=receipts", alice))).json()
    expect(result.page.items[0].provenance).toEqual({ version: 1, sourceId: "alpha", observationId: input.id })
    expect(JSON.stringify(result)).not.toContain("privateValue")
    expect(store.load("bob")).toBeNull()
  })
  it("isolates source namespaces and owners and rejects changed replays", async () => {
    const [first, second] = await Promise.all([send(), send()])
    const a = await first.json(), b = await second.json()
    expect(a.eventId).toBe(b.eventId)
    expect([a.replayed, b.replayed].sort()).toEqual([false, true])
    const c = await (await send(beta)).json(), d = await (await send(gamma)).json()
    expect(new Set([a.eventId, c.eventId, d.eventId]).size).toBe(3)
    expect(store.load("alice")!.snapshot.receipts).toHaveLength(2)
    expect(store.load("bob")!.snapshot.receipts).toHaveLength(1)
    expect((await send(alpha, { ...input, data: { changed: true } })).status).toBe(409)
    expect((await send(alpha, { ...input, type: "system" })).status).toBe(409)
    expect((await send(alpha, { ...input, timestamp: "2026-12-30T03:59:00Z" })).status).toBe(409)
  })
  it("enforces roles, type allowlists, strict input and user opt-out", async () => {
    expect((await send(alice)).status).toBe(401)
    expect((await state(request("/api/v1/state", alpha))).status).toBe(401)
    expect((await inspect(request("/api/v1/inspect", alpha))).status).toBe(401)
    expect((await submit(request("/api/v1/events", alpha, { event: input }))).status).toBe(401)
    expect((await feedback(request("/api/v1/feedback", alpha, { eventId: "e" }))).status).toBe(401)
    expect((await send(beta, { ...input, type: "system" })).status).toBe(403)
    expect((await observe(request("/api/v1/observations", alpha, { observation: input, userId: "bob" }))).status).toBe(400)
    for (const bad of [{ ...input, source: "fake" }, { ...input, id: "a/b" }, { ...input, timestamp: "2026-12-30T05:00:00Z" }, { ...input, data: [] }, { ...input, data: JSON.parse('{"__proto__":{}}') }]) {
      expect((await send(alpha, bad)).status).toBe(400)
    }
    expect(store.load("alice")).toBeNull()
    await service.preferences("alice", false)
    expect((await send()).status).toBe(200)
    expect(store.load("alice")!.snapshot.receipts[0].result.decision.action).toBe("SILENCE")
  })
  it.each(["", "{", "{}", JSON.stringify({ alpha: { ...sources.alpha, userId: "unknown" } }), JSON.stringify({ alpha: sources.alpha, beta: sources.alpha }), JSON.stringify({ alpha: { ...sources.alpha, token: alice } }), JSON.stringify({alpha: { ...sources.alpha, allowedTypes: [] }})])("fails closed for invalid source configuration %s", async config => {
    vi.stubEnv("VORTYX_EVENT_SOURCES", config)
    expect((await send()).status).toBe(503)
    expect(store.load("alice")).toBeNull()
  })
  it("rejects overlapping credentials and revoked source access", async () => {
    vi.stubEnv("VORTYX_EVENT_SOURCES", JSON.stringify({ alpha: { ...sources.alpha, token: alice } }))
    expect((await state(request("/api/v1/state", alice))).status).toBe(503)
    vi.stubEnv("VORTYX_EVENT_SOURCES", JSON.stringify({ beta: sources.beta }))
    expect((await send()).status).toBe(401)
    expect((await state(request("/api/v1/state", alice))).status).toBe(200)
  })
  it("prevents manual source impersonation without changing ordinary legacy events", async () => {
    const event = { ...input, source: "manual" }
    expect((await submit(request("/api/v1/events", alice, { event: { ...event, id: "obs:forged" } }))).status).toBe(400)
    expect((await submit(request("/api/v1/events", alice, { event: { ...event, source: "observation:alpha" } }))).status).toBe(400)
    expect((await submit(request("/api/v1/events", alice, { event }))).status).toBe(200)
    expect(store.load("alice")!.snapshot.receipts[0].provenance).toBeUndefined()
    const ack = await (await send()).json()
    const normalized = store.load("alice")!.snapshot.receipts.find(r => r.event.id === ack.eventId)!.event
    expect((await submit(request("/api/v1/events", alice, { event: normalized }))).status).toBe(409)
  })
})
