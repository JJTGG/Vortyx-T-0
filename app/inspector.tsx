"use client"

import { useState } from "react"
import { API_V1 } from "@/api/contract"
import type { Collection } from "@/durable/inspection"

type Summary = {
  revision: number
  userId: string
  preferences: { proactiveEnabled: boolean }
  counts: Record<string, number>
  nextDueAt: string | null
}
type Page = {
  revision: number
  collection: Collection
  offset: number
  total: number
  nextOffset: number | null
  items: Array<Record<string, unknown>>
}
const labels: Record<Collection, string> = {
  decisions: "Decisions", waits: "Pending WAITs", receipts: "Event receipts", inbox: "Interaction history", feedback: "Feedback", observations: "Observation lifecycle",
}

export function Inspector({ token }: { token: string }) {
  const [collection, setCollection] = useState<Collection>("decisions")
  const [eventId, setEventId] = useState("")
  const [sourceId, setSourceId] = useState("")
  const [observationId, setObservationId] = useState("")
  const [summary, setSummary] = useState<Summary | null>(null)
  const [page, setPage] = useState<Page | null>(null)
  const [previous, setPrevious] = useState<number[]>([])
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)

  function resetPage() {
    setPage(null)
    setSummary(null)
    setPrevious([])
    setError("")
  }

  async function load(offset = 0, revision?: number, offsets: number[] = []) {
    setBusy(true)
    setError("")
    const query = new URLSearchParams({ collection, limit: "10", offset: String(offset) })
    if (eventId !== "") query.set("eventId", eventId)
    if (collection === "observations") {
      if (sourceId !== "") query.set("sourceId", sourceId)
      if (observationId !== "") query.set("observationId", observationId)
    }
    if (revision !== undefined) query.set("revision", String(revision))
    try {
      const response = await fetch(API_V1.inspect + "?" + query, { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" })
      const data = await response.json()
      if (!response.ok) throw Error(response.status === 409 ? "Runtime state changed. Load the first page to refresh." : data.error || "Inspection failed")
      setSummary(data.summary)
      setPage(data.page)
      setPrevious(offsets)
    } catch (cause) {
      resetPage()
      setError(cause instanceof Error ? cause.message : "Inspection failed")
    } finally {
      setBusy(false)
    }
  }

  return <section className="panel statePanel inspector">
    <div className="panelHeader"><div><h2>Runtime inspector</h2><p className="inspectorHint">Inspect committed records for your credential.</p></div></div>
    <form className={collection === "observations" ? "inspectorControls observationControls" : "inspectorControls"} onSubmit={event => { event.preventDefault(); void load() }}>
      <label>Collection<select value={collection} disabled={busy} onChange={event => { setCollection(event.target.value as Collection); setSourceId(""); setObservationId(""); resetPage() }}>
        {Object.entries(labels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select></label>
      <label>Event ID (optional)<input maxLength={256} value={eventId} disabled={busy} onChange={event => { setEventId(event.target.value); resetPage() }} placeholder="Filter by exact event ID" /></label>
      {collection === "observations" && <>
        <label>Source ID (optional)<input maxLength={64} value={sourceId} required={observationId !== ""} disabled={busy} onChange={event => { setSourceId(event.target.value); resetPage() }} placeholder="Filter by source" /></label>
        <label>Observation ID (requires source ID)<input maxLength={128} value={observationId} disabled={busy} onChange={event => { setObservationId(event.target.value); resetPage() }} placeholder="Filter by source-local ID" /></label>
      </>}
      <button type="submit" className="secondaryButton" disabled={!token.trim() || busy}>{busy ? "Loading…" : "Load / refresh"}</button>
    </form>
    {error && <p className="error" role="alert">{error}</p>}
    {summary && <div className="stateSummary">
      <div><span>Revision</span><strong>{summary.revision}</strong></div>
      <div><span>Pending WAITs</span><strong>{summary.counts.waits}</strong></div>
      <div><span>Next due</span><strong title={summary.nextDueAt ?? ""}>{summary.nextDueAt ? new Date(summary.nextDueAt).toLocaleString() : "None"}</strong></div>
      <div><span>Event receipts</span><strong>{summary.counts.receipts}</strong></div>
      <div><span>Retained decisions</span><strong>{summary.counts.decisions}</strong></div>
      <div><span>Feedback</span><strong>{summary.counts.feedback}</strong></div>
      <div><span>Observations</span><strong>{summary.counts.observations ?? "—"}</strong></div>
    </div>}
    {!page && !error && <div className="empty">Load a collection to inspect the current committed revision.</div>}
    {page && <div className="inspectorRecords">
      <div className="inspectorPagination">
        <span aria-live="polite">{page.items.length ? page.offset + 1 : 0}–{page.offset + page.items.length} of {page.total} records</span>
        <div>
          <button className="secondaryButton" disabled={busy || previous.length === 0}
            onClick={() => void load(previous.at(-1), page.revision, previous.slice(0, -1))}>Previous</button>
          <button className="secondaryButton" disabled={busy || page.nextOffset === null}
            onClick={() => { if (page.nextOffset !== null) void load(page.nextOffset, page.revision, [...previous, page.offset]) }}>Next</button>
        </div>
      </div>
      {page.items.length === 0 ? <p className="inspectorHint">No matching records.</p> : page.items.map((record, index) =>
        <details key={page.revision + ":" + (page.offset + index)} className="inspectorRecord">
          <summary><strong>{String(record.eventId)}</strong><span>{String(record.currentLifecycle ?? record.action ?? record.lifecycle ?? record.recordedAt ?? record.initiatedAt ?? record.queuedAt ?? "")}</span></summary>
          <pre>{JSON.stringify(record, null, 2)}</pre>
        </details>
      )}
    </div>}
  </section>
}
