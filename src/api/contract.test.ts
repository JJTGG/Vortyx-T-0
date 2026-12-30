import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { API_V1, API_VERSION_HEADER, type EventResponse, type InspectionResponse } from "@/api/contract"
import { DurableStore } from "@/durable/store"
import { DurableService } from "@/durable/service"
import { POST as submit } from "../../app/api/v1/events/route"
import { GET as state, PATCH as preference } from "../../app/api/v1/state/route"
import { POST as feedback } from "../../app/api/v1/feedback/route"
import { GET as inspect } from "../../app/api/v1/inspect/route"
import { POST as legacySubmit } from "../../app/api/events/route"

const token = "a".repeat(40)
const other = "b".repeat(40)
const previous = process.env.VORTYX_API_TOKENS
const time = "2026-12-30T04:00:00Z"
let store: DurableStore
let evaluations: number

function request(path: string, method = "GET", body?: unknown, key: string | null = token, media = "application/json") {
  return new Request("http://localhost" + path, {
    method, headers: { ...(key === null ? {} : { Authorization: "Bearer " + key }), ...(body === undefined ? {} : { "Content-Type": media }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}
const event = (id: string) => ({ id, type: "signal", source: "contract", timestamp: time, data: { id } })

async function check(response: Response, status = 200, code?: string) {
  expect(response.status).toBe(status)
  expect(response.headers.get(API_VERSION_HEADER)).toBe("1")
  expect(response.headers.get("cache-control")).toBe("no-store")
  const body = await response.json()
  if (code) expect(body).toMatchObject({ code, error: expect.any(String) })
  return body
}

beforeEach(() => {
  process.env.VORTYX_API_TOKENS = JSON.stringify({ alice: token, bob: other })
  store = new DurableStore(":memory:")
  evaluations = 0
  globalThis.__vortyxDurable = new DurableService(store, () => time, {
    evaluate: async () => { evaluations++; return { action: "SPEAK", reason: "test", message: "Hello", evidence: [] } },
  })
})
afterEach(() => {
  store.close()
  globalThis.__vortyxDurable = undefined
  if (previous === undefined) delete process.env.VORTYX_API_TOKENS
  else process.env.VORTYX_API_TOKENS = previous
})

describe("v1 application contract", () => {
  it("runs event, receipt, inbox, feedback, opt-out and replay across a single committed runtime", async () => {
    const input = { event: event("one") }
    const sent: EventResponse = await check(await submit(request(API_V1.events, "POST", input)))
    expect(sent).toMatchObject({ eventId: "one", replayed: false, decision: { action: "SPEAK" }, interaction: { eventId: "one" }, lifecycle: "INITIATED" })
    const initial = store.load("alice")!.revision
    const replay: EventResponse = await check(await legacySubmit(request("/api/events", "POST", input)))
    expect(replay).toEqual({ ...sent, replayed: true })
    expect(store.load("alice")!.revision).toBe(initial)
    expect(evaluations).toBe(1)
    await check(await submit(request(API_V1.events, "POST", { event: { ...input.event, data: {} } })), 409, "CONFLICT")
    const own = await check(await state(request(API_V1.state)))
    expect(own.inbox).toHaveLength(1)
    const fb = { eventId: "one", outcome: "USER_RESPONDED", data: { useful: true } }
    const recorded = await check(await feedback(request(API_V1.feedback, "POST", fb)))
    const feedbackRevision = store.load("alice")!.revision
    expect(await check(await feedback(request(API_V1.feedback, "POST", fb)))).toEqual(recorded)
    expect(store.load("alice")!.revision).toBe(feedbackRevision)
    await check(await feedback(request(API_V1.feedback, "POST", { ...fb, outcome: "IGNORED" })), 409, "CONFLICT")
    const inspection: InspectionResponse = await check(await inspect(request(API_V1.inspect + "?collection=feedback")))
    expect(inspection.page?.items).toEqual([recorded.feedback])
    await check(await preference(request(API_V1.state, "PATCH", { proactiveEnabled: false })))
    const disabled = await check(await submit(request(API_V1.events, "POST", { event: event("two") })))
    expect(disabled).toMatchObject({ decision: { action: "SILENCE", reason: "Proactive interactions are disabled" }, interaction: null })
    expect(evaluations).toBe(1)
    const historical = await check(await submit(request(API_V1.events, "POST", input)))
    expect(historical).toMatchObject({ replayed: true, interaction: { eventId: "one" }, state: { preferences: { proactiveEnabled: false } } })
    const final = await check(await state(request(API_V1.state)))
    expect(final.inbox).toHaveLength(1)
    expect(final.state.preferences.proactiveEnabled).toBe(false)
    await check(await inspect(request(API_V1.inspect + "?collection=feedback&revision=" + feedbackRevision)), 409, "CONFLICT")
  })
  it("prevents pending WAIT from initiating while opted out and retains the historical receipt", async () => {
    let now = time
    const runtime = new DurableService(store, () => now, {
      evaluate: async () => {
        evaluations++
        return { action: "WAIT", reason: "later", evidence: [], reconsiderWhen: { type: "time", at: "2026-12-30T04:01:00Z" }, expiresAt: "2026-12-30T04:10:00Z" }
      },
    })
    globalThis.__vortyxDurable = runtime
    const input = { event: event("pending") }
    expect(await check(await submit(request(API_V1.events, "POST", input)))).toMatchObject({ lifecycle: "QUEUED", interaction: null })
    await check(await preference(request(API_V1.state, "PATCH", { proactiveEnabled: false })))
    now = "2026-12-30T04:01:00Z"
    expect(await runtime.tickUser("alice")).toBe(1)
    const waits: InspectionResponse = await check(await inspect(request(API_V1.inspect + "?collection=waits")))
    expect(waits.summary.counts).toMatchObject({ waits: 0, inbox: 0, receipts: 1 })
    const decisions: InspectionResponse = await check(await inspect(request(API_V1.inspect + "?collection=decisions&eventId=pending")))
    expect(decisions.page?.items[0]).toMatchObject({ action: "SILENCE", reason: "Proactive interactions are disabled" })
    expect(await check(await submit(request(API_V1.events, "POST", input)))).toMatchObject({ lifecycle: "QUEUED", replayed: true })
    expect(evaluations).toBe(1)
  })
  it("isolates credentials and validates ambiguous scope without mutation", async () => {
    await check(await state(request(API_V1.state, "GET", undefined, null)), 401, "UNAUTHENTICATED")
    await check(await submit(request(API_V1.events, "POST", { userId: "bob", event: event("one") })), 403, "FORBIDDEN")
    await check(await preference(request(API_V1.state, "PATCH", { userId: "bob", proactiveEnabled: false })), 403, "FORBIDDEN")
    await check(await state(request(API_V1.state + "?userId=alice&userId=bob")), 400, "INVALID_REQUEST")
    await check(await inspect(request(API_V1.inspect + "?userId=alice", "GET", undefined, other)), 403, "FORBIDDEN")
    await check(await feedback(request(API_V1.feedback, "POST", { eventId: "one", outcome: "IGNORED", data: {} }, other)), 404, "NOT_FOUND")
    expect(store.load("alice")).toBeNull()
    expect(store.load("bob")).toBeNull()
    expect(evaluations).toBe(0)
  })
  it("returns stable parse, payload and media error codes", async () => {
    await check(await submit(request(API_V1.events, "POST", [], token)), 400, "INVALID_REQUEST")
    await check(await submit(request(API_V1.events, "POST", { event: event("one") }, token, "application/json-invalid")), 415, "UNSUPPORTED_MEDIA_TYPE")
    await check(await submit(request(API_V1.events, "POST", { event: { ...event("one"), data: { oversized: "x".repeat(65536) } } })), 413, "PAYLOAD_TOO_LARGE")
    await check(await submit(request(API_V1.events, "POST", { event: { ...event("one"), timestamp: "2026-12-31T04:00:00Z" } })), 400, "INVALID_REQUEST")
    expect(store.load("alice")).toBeNull()
    await check(await submit(request(API_V1.events, "POST", { event: event("one") }, token, "application/json; charset=utf-8")))
  })
  it("reports unavailable credentials without exposing configuration", async () => {
    delete process.env.VORTYX_API_TOKENS
    await check(await state(request(API_V1.state)), 503, "UNAVAILABLE")
    expect(store.load("alice")).toBeNull()
  })
})
