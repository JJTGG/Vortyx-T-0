import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createHash } from "node:crypto"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { ingestFile } from "./ingest-observations.mjs"

const token = "s".repeat(40)
const origin = "http://127.0.0.1:3210"
const record = { id: "private-id", type: "signal", timestamp: "2026-12-30T04:00:00Z", data: { secret: "private-content" } }
const headers = { "content-type": "application/json", "x-vortyx-api-version": "1" }
const reply = (value, status = 200) => new Response(JSON.stringify(value), { status, headers })
function ack(id = record.id, replayed = false) {
  return { eventId: "obs:v1:alpha:" + createHash("sha256").update(id).digest("hex"), sourceId: "alpha", observationId: id, replayed }
}
let directory, filename, fetcher, reports
beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "vortyx-ingest-test-"))
  filename = path.join(directory, "batch.jsonl")
  reports = []
  fetcher = vi.fn(async () => reply(ack()))
  vi.stubGlobal("fetch", fetcher)
})
afterEach(async () => {
  vi.unstubAllGlobals()
  await rm(directory, { recursive: true, force: true })
})
async function run(contents, options = {}) {
  await writeFile(filename, contents)
  return ingestFile({ filename, origin, token, report: entry => reports.push(entry), ...options })
}
describe("bounded local JSON Lines ingestion", () => {
  it("isolates malformed records, handles CRLF/blank/final line, does not expose or change input", async () => {
    const raw = JSON.stringify(record)
    const raw2 = JSON.stringify({ ...record, id: "second" })
    const bytes = Buffer.concat([Buffer.from(raw + "\r\n{bad\n\n"), Buffer.from([0xff, 10]), Buffer.from(raw + "\n" + raw2)])
    fetcher.mockImplementationOnce(async () => reply(ack())).mockImplementationOnce(async () => reply(ack(record.id, true))).mockImplementationOnce(async () => reply(ack("second")))
    expect(await run(bytes)).toEqual({ lines: 6, accepted: 2, replayed: 1, rejected: 2, skipped: 1, stopped: 0, unprocessed: 0 })
    expect(fetcher).toHaveBeenCalledTimes(3)
    expect(fetcher.mock.calls[0][0].href).toBe(origin + "/api/v1/observations")
    expect(fetcher.mock.calls[0][1]).toMatchObject({ method: "POST", redirect: "manual", headers: { authorization: "Bearer " + token }, body: '{"observation":' + raw + '\r}' })
    expect(JSON.stringify(reports)).not.toMatch(/private-id|private-content|alpha|ssss/)
    expect(await readFile(filename)).toEqual(bytes)
  })
  it("retries temporary failures with byte-identical request and stops on exhausted retries", async () => {
    fetcher.mockImplementationOnce(async () => { throw Error("private error") }).mockImplementationOnce(async () => reply({}, 503)).mockImplementationOnce(async () => reply(ack(record.id, true)))
    expect((await run(JSON.stringify(record))).replayed).toBe(1)
    expect(fetcher).toHaveBeenCalledTimes(3)
    expect(new Set(fetcher.mock.calls.map(call => call[1].body)).size).toBe(1)
    fetcher.mockClear().mockImplementation(async () => reply({}, 503))
    expect(await run(JSON.stringify(record) + "\n" + JSON.stringify(record))).toMatchObject({ stopped: 1, unprocessed: 1, accepted: 0 })
    expect(fetcher).toHaveBeenCalledTimes(3)
  })
  it.each([[400, "INVALID_REQUEST"], [403, "FORBIDDEN"], [409, "CONFLICT"], [413, "PAYLOAD_TOO_LARGE"]])("isolates HTTP %i record errors and keeps processing", async (status, code) => {
    fetcher.mockImplementationOnce(async () => reply({ code, error: "private payload" }, status))
    expect(await run(JSON.stringify(record) + "\n" + JSON.stringify(record))).toMatchObject({ rejected: 1, accepted: 1, stopped: 0 })
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(reports[0]).toEqual({ line: 1, outcome: "rejected", reason: "record_rejected", status })
  })
  it.each([401, 404, 415, 507, 302])("stops batch without retries on HTTP %i", async status => {
    fetcher.mockImplementation(async () => new Response("private", { status, headers: { location: "https://example.com" } }))
    expect(await run(JSON.stringify(record) + "\n" + JSON.stringify(record))).toMatchObject({ stopped: 1, unprocessed: 1, accepted: 0 })
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(fetcher.mock.calls[0][1].redirect).toBe("manual")
  })
  it.each([
    () => reply({ ...ack(), eventId: "forged" }),
    () => reply({ ...ack(), state: "private" }),
    () => reply(ack("other")),
    () => new Response(JSON.stringify(ack()), { headers: { "content-type": "application/json" } }),
    () => new Response("x".repeat(4097), { headers }),
    () => reply({ code: "WRONG", error: "fake" }, 400),
  ])("stops on unverified API response", async response => {
    fetcher.mockImplementation(async () => response())
    expect(await run(JSON.stringify(record) + "\n" + JSON.stringify(record))).toMatchObject({ stopped: 1, unprocessed: 1, accepted: 0, rejected: 0 })
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
  it("rejects an oversized record locally and continues", async () => {
    expect(await run(JSON.stringify({ ...record, data: { large: "x".repeat(65536) } }) + "\n" + JSON.stringify(record))).toMatchObject({ rejected: 1, accepted: 1 })
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
  it("preflights physical-line and file-size limits before sending anything", async () => {
    await expect(run(JSON.stringify(record) + "\n".repeat(1001))).rejects.toThrow("1,000 physical lines")
    await expect(run(Buffer.alloc(4 * 1024 * 1024 + 1))).rejects.toThrow("4 MiB")
    expect(fetcher).not.toHaveBeenCalled()
  })
  it.each(["http://example.com", "http://127.0.0.1@evil.example", "http://127.0.0.1/path", "http://127.0.0.1?x=1", "file:///tmp/local", "http://localhost:3210"])("rejects unsafe or nonliteral API origins", async origin => {
    await expect(run(JSON.stringify(record), { origin })).rejects.toThrow("loopback")
    expect(fetcher).not.toHaveBeenCalled()
  })
  it("rejects invalid token and nonregular files without sending", async () => {
    await expect(run(JSON.stringify(record), { token: "bad" })).rejects.toThrow("VORTYX_SOURCE_TOKEN")
    await expect(ingestFile({ filename: directory, origin, token })).rejects.toThrow("regular file")
    expect(fetcher).not.toHaveBeenCalled()
  })
  it("handles empty file without requests", async () => {
    expect(await run("")).toEqual({ lines: 0, accepted: 0, replayed: 0, rejected: 0, skipped: 0, stopped: 0, unprocessed: 0 })
    expect(fetcher).not.toHaveBeenCalled()
  })
})
