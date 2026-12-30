import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { DurableStore } from "@/durable/store"
import { DurableService } from "@/durable/service"
import { GET as inspect } from "../../app/api/inspect/route"

const time = "2026-12-30T04:00:00.000Z"
const token = "a".repeat(40), other = "b".repeat(40)
const previous = process.env.VORTYX_API_TOKENS
let store: DurableStore
let service: DurableService
const event = (id: string) => ({ id, type: "signal", source: "test", timestamp: time, data: { confidential: "payload", id } })
const request = (query = "", credential: string | null = token) =>
  new Request("http://localhost/api/inspect" + query, { headers: credential ? { authorization: "Bearer " + credential } : {} })

beforeEach(() => {
  process.env.VORTYX_API_TOKENS = JSON.stringify({ alice: token, bob: other })
  store = new DurableStore(":memory:")
  service = new DurableService(store, () => time, { evaluate: async () => ({ action: "SPEAK", message: "Hello", reason: "test", evidence: [] }) })
  globalThis.__vortyxDurable = service
})
afterEach(() => {
  store.close()
  globalThis.__vortyxDurable = undefined
  if (previous === undefined) delete process.env.VORTYX_API_TOKENS
  else process.env.VORTYX_API_TOKENS = previous
})
describe("T-1 committed runtime inspection", () => {
  it("returns a read-only empty summary and rejects unauthenticated or cross-user access", async () => {
    expect((await inspect(request("", null))).status).toBe(401)
    expect((await inspect(request("?userId=bob"))).status).toBe(403)
    const res = await inspect(request())
    expect(res.headers.get("cache-control")).toBe("no-store")
    expect((await res.json()).summary).toMatchObject({ revision: 0, userId: "alice", counts: { receipts: 0, waits: 0, inbox: 0 }, nextDueAt: null })
    expect(store.load("alice")).toBeNull()
  })
  it("pages scoped receipts without raw event data; rejects stale revision", async () => {
    await service.submit("alice", event("one"))
    await service.submit("alice", event("two"))
    await service.submit("bob", event("private"))
    const first = await (await inspect(request("?collection=receipts&limit=1"))).json()
    expect(first.page).toMatchObject({ total: 2, nextOffset: 1, items: [{ eventId: "two" }] })
    expect(JSON.stringify(first)).not.toContain("confidential")
    const next = await (await inspect(request(`?collection=receipts&limit=1&offset=1&revision=${first.page.revision}`))).json()
    expect(next.page.items[0].eventId).toBe("one")
    expect(next.page.nextOffset).toBeNull()
    expect((await (await inspect(request("?collection=receipts", other))).json()).page.items.map((item: {eventId: string}) => item.eventId)).toEqual(["private"])
    await service.preferences("alice", false)
    expect((await inspect(request(`?collection=receipts&offset=1&revision=${first.page.revision}`))).status).toBe(409)
  })
  it("filters committed decisions, pending WAIT and feedback by event identity", async () => {
    await service.submit("alice", event("one"))
    await service.recordFeedback("alice", "one", "USER_RESPONDED", { useful: true })
    const waiting = new DurableService(store, () => time, { evaluate: async () => ({ action: "WAIT", reason: "later", evidence: [], reconsiderWhen: { type: "time", at: "2026-12-30T04:05:00Z" }, expiresAt: "2026-12-30T04:20:00Z" }) })
    await waiting.submit("bob", event("pending"))
    const waits = await (await inspect(request("?collection=waits", other))).json()
    expect(waits.summary.nextDueAt).toBe("2026-12-30T04:05:00.000Z")
    expect(waits.page.items[0]).toMatchObject({ eventId: "pending", reconsiderations: 0 })
    expect(waits.page.items[0].data).toBeUndefined()
    expect((await (await inspect(request("?collection=feedback&eventId=one"))).json()).page.items).toHaveLength(1)
    expect((await (await inspect(request("?collection=decisions&eventId=unknown"))).json()).page.items).toEqual([])
    expect((await (await inspect(request("?collection=inbox&eventId=one"))).json()).page.items).toHaveLength(1)
  })
  it("bounds large decision pages and continues without dropping records", async () => {
    const large = new DurableService(store, () => time, { evaluate: async () => ({ action: "SILENCE", reason: "large", evidence: Array(64).fill("x".repeat(2048)) }) })
    for (let i = 0; i < 6; i++) await large.submit("alice", event("large-" + i))
    const first = await (await inspect(request("?collection=decisions&limit=50"))).json()
    expect(first.page.total).toBe(6)
    expect(first.page.nextOffset).toBeGreaterThan(0)
    expect(Buffer.byteLength(JSON.stringify(first.page.items))).toBeLessThan(512 * 1024)
    const next = await (await inspect(request(`?collection=decisions&limit=50&offset=${first.page.nextOffset}&revision=${first.page.revision}`))).json()
    expect([...first.page.items, ...next.page.items].map((item: {eventId: string}) => item.eventId)).toEqual(["large-5", "large-4", "large-3", "large-2", "large-1", "large-0"])
  })
  it.each(["?collection=unknown", "?collection=receipts&limit=51", "?collection=receipts&limit=0", "?collection=receipts&offset=1",
    "?collection=receipts&revision=-1", "?collection=receipts&offset=1.5", "?collection=receipts&limit=1&limit=2", "?offset=0", "?unexpected=1"])("rejects invalid query: %s", async query => {
    expect((await inspect(request(query))).status).toBe(400)
  })
})
