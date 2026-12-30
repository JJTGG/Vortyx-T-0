import { createHash } from "node:crypto"
import { constants } from "node:fs"
import { open } from "node:fs/promises"
import { pathToFileURL } from "node:url"
import { setTimeout as sleep } from "node:timers/promises"

const MAX_FILE = 4 * 1024 * 1024
const MAX_LINES = 1000
const MAX_BODY = 65_536
const MAX_ACK = 4096
const BATCH_MS = 120_000
const REQUEST_MS = 10_000
const RETRY_DELAYS = [200, 800]
const LOCAL_REJECTIONS = new Set([400, 403, 409, 413])
const TRANSIENT = new Set([429, 500, 502, 503, 504])
const ERROR_CODES = { 400: "INVALID_REQUEST", 403: "FORBIDDEN", 409: "CONFLICT", 413: "PAYLOAD_TOO_LARGE" }

class InputError extends Error {}

function endpoint(origin) {
  let url
  try { url = new URL(origin) } catch { throw new InputError("Invalid API origin") }
  if (!["http:", "https:"].includes(url.protocol) || !["127.0.0.1", "[::1]"].includes(url.hostname) ||
      url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new InputError("API origin must be a loopback HTTP(S) origin without credentials, path, query or fragment")
  }
  return new URL("/api/v1/observations", url)
}

async function readBatch(filename) {
  // Never block opening a pipe or device; only an ordinary local file qualifies.
  const file = await open(filename, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    const before = await file.stat()
    if (!before.isFile()) throw new InputError("Input must be a regular file")
    if (before.size > MAX_FILE) throw new InputError("File exceeds 4 MiB limit")
    const buffer = Buffer.alloc(MAX_FILE + 1)
    let used = 0
    while (used < buffer.length) {
      const { bytesRead } = await file.read(buffer, used, buffer.length - used, used)
      if (!bytesRead) break
      used += bytesRead
    }
    const after = await file.stat()
    if (used > MAX_FILE) throw new InputError("File exceeds 4 MiB limit")
    if (before.size !== used || after.size !== used || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
      throw new InputError("Input changed while reading; use a completed file")
    }
    const lines = []
    let start = 0
    for (let i = 0; i < used; i++) {
      if (buffer[i] === 10) {
        lines.push(buffer.subarray(start, i))
        start = i + 1
        if (lines.length > MAX_LINES) throw new InputError("File exceeds 1,000 physical lines")
      }
    }
    if (start < used) lines.push(buffer.subarray(start, used))
    if (lines.length > MAX_LINES) throw new InputError("File exceeds 1,000 physical lines")
    return lines
  } finally { await file.close() }
}

async function boundedJson(response) {
  if (!response.body || response.headers.get("x-vortyx-api-version") !== "1" ||
      response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    await response.body?.cancel()
    throw Error("Unexpected API response")
  }
  const reader = response.body.getReader()
  const chunks = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > MAX_ACK) { await reader.cancel(); throw Error("Oversized API response") }
      chunks.push(value)
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)))
  } finally { reader.releaseLock() }
}

function acknowledgement(value, id) {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 4 ||
      !["eventId", "sourceId", "observationId", "replayed"].every(key => Object.hasOwn(value, key)) ||
      typeof value.sourceId !== "string" || !/^[a-z][a-z0-9_-]{0,63}$/.test(value.sourceId) ||
      typeof value.replayed !== "boolean" || typeof id !== "string" || value.observationId !== id) return false
  const hash = createHash("sha256").update(id, "utf8").digest("hex")
  return value.eventId === "obs:v1:" + value.sourceId + ":" + hash
}

async function submit(url, token, body, id, deadline) {
  for (let attempt = 0; attempt <= RETRY_DELAYS.length; attempt++) {
    const remaining = Math.floor(deadline - performance.now())
    if (remaining <= 0) return { outcome: "stopped", reason: "batch_deadline" }
    let response
    try {
      response = await fetch(url, {
        method: "POST", redirect: "manual", signal: AbortSignal.timeout(Math.min(REQUEST_MS, remaining)),
        headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body,
      })
      if (response.status === 200) {
        const value = await boundedJson(response)
        if (!acknowledgement(value, id)) return { outcome: "stopped", reason: "invalid_acknowledgement", status: 200 }
        return { outcome: value.replayed ? "replayed" : "accepted" }
      }
      if (LOCAL_REJECTIONS.has(response.status)) {
        const value = await boundedJson(response)
        if (!value || value.code !== ERROR_CODES[response.status] || typeof value.error !== "string") {
          return { outcome: "stopped", reason: "unexpected_response", status: response.status }
        }
        return { outcome: "rejected", reason: "record_rejected", status: response.status }
      }
      await response.body?.cancel()
      if (!TRANSIENT.has(response.status)) return { outcome: "stopped", reason: "server_rejected", status: response.status }
    } catch {
      // An HTTP response may fail after commitment. Same bytes and source-local ID on every retry.
      // A malformed success acknowledgement is ambiguous; don't move on to the next row.
      if (response && !TRANSIENT.has(response.status)) return { outcome: "stopped", reason: "unverified_response", status: response.status }
    }
    if (attempt === RETRY_DELAYS.length) return { outcome: "stopped", reason: "retry_exhausted", ...(response ? { status: response.status } : {}) }
    const delay = RETRY_DELAYS[attempt]
    if (performance.now() + delay >= deadline) return { outcome: "stopped", reason: "batch_deadline" }
    await sleep(delay)
  }
  throw Error("Unreachable retry state")
}

/** Reports line numbers and outcome categories only; credentials, IDs and source payloads are never printed. */
export async function ingestFile({ filename, origin, token, report = () => {} }) {
  if (typeof token !== "string" || !/^[\x21-\x7e]{32,256}$/.test(token)) throw new InputError("Missing or invalid VORTYX_SOURCE_TOKEN")
  const url = endpoint(origin)
  const lines = await readBatch(filename)
  const deadline = performance.now() + BATCH_MS
  const counts = { lines: lines.length, accepted: 0, replayed: 0, rejected: 0, skipped: 0, stopped: 0, unprocessed: 0 }
  const outcome = (line, result) => {
    counts[result.outcome]++
    report({ line, ...result })
  }
  for (let i = 0; i < lines.length; i++) {
    const line = i + 1
    if (performance.now() >= deadline) {
      outcome(line, { outcome: "stopped", reason: "batch_deadline" })
      counts.unprocessed = lines.length - line
      break
    }
    let observation, body
    try {
      const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(lines[i])
      if (/^[ \t\r]*$/.test(raw)) { outcome(line, { outcome: "skipped" }); continue }
      body = '{"observation":' + raw + '}'
      if (Buffer.byteLength(body) > MAX_BODY) { outcome(line, { outcome: "rejected", reason: "record_too_large" }); continue }
      observation = JSON.parse(raw)
      if (!observation || typeof observation !== "object" || Array.isArray(observation)) throw Error()
    } catch {
      outcome(line, { outcome: "rejected", reason: "invalid_json_record" })
      continue
    }
    const result = await submit(url, token, body, observation.id, deadline)
    outcome(line, result)
    if (result.outcome === "stopped") {
      counts.unprocessed = lines.length - line
      break
    }
  }
  return counts
}

async function main() {
  if (process.argv.length !== 3) {
    process.stderr.write("Usage: node scripts/ingest-observations.mjs FILE\n")
    process.exitCode = 1
    return
  }
  try {
    const counts = await ingestFile({
      filename: process.argv[2],
      origin: process.env.VORTYX_API_ORIGIN ?? "http://127.0.0.1:3000",
      token: process.env.VORTYX_SOURCE_TOKEN,
      report: entry => console.log(JSON.stringify(entry)),
    })
    console.log(JSON.stringify({ summary: counts }))
    process.exitCode = counts.stopped ? 3 : counts.rejected ? 2 : 0
  } catch (error) {
    // Filesystem errors can contain sensitive paths; never echo arbitrary exception details.
    console.error(error instanceof InputError ? error.message : "Unable to read input or execute ingestion")
    process.exitCode = 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main()
