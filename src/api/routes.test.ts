import { afterEach, describe, expect, it } from "vitest"
import { DurableStore } from "@/durable/store"
import { DurableService } from "@/durable/service"
import { POST as submit } from "../../app/api/events/route"
import { GET as state, PATCH as preferences } from "../../app/api/state/route"
import { POST as feedback } from "../../app/api/feedback/route"

const token = "a".repeat(40)
const other = "b".repeat(40)
const time = "2026-12-30T04:00:00.000Z"
const previous = process.env.VORTYX_API_TOKENS
let store: DurableStore | undefined
afterEach(() => {
  store?.close()
  globalThis.__vortyxDurable = undefined
  if (previous === undefined) delete process.env.VORTYX_API_TOKENS
  else process.env.VORTYX_API_TOKENS = previous
})
function request(url: string, method: string, key: string | undefined, body?: unknown) {
  return new Request("http://localhost" + url, {
    method, headers: { ...(key ? { authorization: "Bearer " + key } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}
describe("authenticated HTTP routes", () => {
  it("authorizes state, event and feedback operations only for credential owner", async () => {
    process.env.VORTYX_API_TOKENS = JSON.stringify({ alice: token, bob: other })
    store = new DurableStore(":memory:")
    globalThis.__vortyxDurable = new DurableService(store, () => time, { evaluate: async () => ({ action: "SPEAK", message: "Hello", reason: "test", evidence: [] }) })
    const event = { id: "e", timestamp: time, type: "signal", source: "test", data: {} }
    expect((await submit(request("/api/events", "POST", undefined, { event }))).status).toBe(401)
    expect((await submit(request("/api/events", "POST", token, { userId: "bob", event }))).status).toBe(403)
    expect(store.load("bob")).toBeNull()
    const sent = await submit(request("/api/events", "POST", token, { event }))
    expect(sent.status).toBe(200)
    expect((await sent.json()).replayed).toBe(false)
    expect((await (await submit(request("/api/events", "POST", token, { event }))).json()).replayed).toBe(true)
    expect((await state(request("/api/state?userId=alice", "GET", other))).status).toBe(403)
    const own = await state(request("/api/state", "GET", token))
    expect(own.headers.get("cache-control")).toBe("no-store")
    expect((await own.json()).inbox).toHaveLength(1)
    expect((await (await state(request("/api/state", "GET", other))).json()).inbox).toEqual([])
    expect((await feedback(request("/api/feedback", "POST", other, { eventId: "e", outcome: "USER_RESPONDED", data: { useful: true } }))).status).toBe(404)
    expect((await feedback(request("/api/feedback", "POST", token, { eventId: "e", outcome: "USER_RESPONDED", data: { useful: true } }))).status).toBe(200)
    expect((await preferences(request("/api/state", "PATCH", token, { proactiveEnabled: false }))).status).toBe(200)
    expect(store.load("alice")?.snapshot.state.preferences.proactiveEnabled).toBe(false)
  })
})
