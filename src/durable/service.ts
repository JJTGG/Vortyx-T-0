import { isDeepStrictEqual } from "node:util"
import { DurableStore, emptySnapshot, MAX_RECEIPTS, assertAdmission, isStorageCapacityError, type Snapshot } from "@/durable/store"
import { COLLECTIONS, inspectPage, summary, type InspectionQuery } from "@/durable/inspection"
import { runSerial } from "@/application/serial"
import { ProactivityEngine } from "@/engine/engine"
import { processEvent } from "@/application/process-event"
import { processWaitQueue } from "@/application/process-wait-queue"
import { InMemoryWaitQueue } from "@/wait/in-memory"
import { InMemoryInteractionHistory } from "@/interaction/in-memory-history"
import { InMemoryInteractionDelivery } from "@/interaction/in-memory-delivery"
import { InMemoryFeedbackRecorder } from "@/feedback/in-memory"
import { InMemoryDecisionLog } from "@/decision-log/in-memory"
import { appendRecentEvent } from "@/state/evolve"
import { createDefaultUserState } from "@/state/default"
import { parseTimestamp } from "@/time/timestamp"
import { snapshotFeedback, snapshotJson } from "@/feedback/validate"
import { validateEvent } from "@/events/validate"
import { initialHistory, recordObservationEvaluations } from "@/observations/lifecycle"
import { OBSERVATION_ID_PATTERN, SOURCE_ID_PATTERN, normalizeObservation, reservedObservationNamespace } from "@/observations/normalize"
import type { ObservationProvenance, SourceIdentity } from "@/observations/types"
import type { Event } from "@/events/types"
import type { UserStateStore } from "@/state/store"
import type { IntelligenceProvider } from "@/intelligence/provider"
import type { FeedbackEntry } from "@/feedback/types"
import type { InteractionHistoryEntry } from "@/interaction/history"

// Next.js can bundle route modules separately while sharing the global runtime.
// Symbol.for preserves the error identity across those module instances.
const SERVICE_ERROR_BRAND = Symbol.for("vortyx.service-error.v1")
export class ServiceError extends Error {
  readonly [SERVICE_ERROR_BRAND] = true
  constructor(public readonly status: number, message: string) { super(message) }

  static is(value: unknown): value is ServiceError {
    return typeof value === "object" && value !== null &&
      (value as ServiceError)[SERVICE_ERROR_BRAND] === true &&
      typeof (value as ServiceError).message === "string" &&
      Number.isInteger((value as ServiceError).status)
  }
}

function checkUser(userId: string): void {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(userId)) throw new ServiceError(400, "Invalid user ID")
}

function working(snapshot: Snapshot, provider?: IntelligenceProvider) {
  const queue = new InMemoryWaitQueue()
  const history = new InMemoryInteractionHistory()
  const feedback = new InMemoryFeedbackRecorder()
  const delivery = new InMemoryInteractionDelivery()
  const log = new InMemoryDecisionLog()
  snapshot.waits.forEach(entry => queue.enqueue(entry))
  snapshot.interactions.forEach(entry => history.record(entry))
  snapshot.feedback.forEach(entry => feedback.record(entry))
  const engine = new ProactivityEngine(provider, feedback, history)
  return {
    queue, history, delivery, log, engine,
    save() {
      snapshot.waits = queue.getAll()
      snapshot.interactions = history.getRecent(snapshot.interactions.length + delivery.getDelivered().length).reverse()
      snapshot.decisions = [...snapshot.decisions, ...log.getEntries()].slice(-1000)
    },
  }
}

// Local, process-level admission and scheduler work bounds (not guaranteed SLAs).
export const MAX_PENDING_PER_USER = 4
export const MAX_PENDING_TOTAL = 16
export const SCHEDULER_BATCH = 8
export const SCHEDULER_SOFT_BUDGET_MS = 2000
export type SchedulerReport = {
  checked: number; processed: number; skippedBusy: number; failed: number; capacityFailures: number; deferred: number; durationMs: number
}

export class DurableService {
  private pending = new Map<string, number>()
  private pendingTotal = 0
  private schedulerCursor = ""
  private ticking = false
  private lastReport: SchedulerReport | null = null

  schedulerReport(): SchedulerReport | null { return this.lastReport ? { ...this.lastReport } : null }

  constructor(
    private readonly store: DurableStore,
    private readonly now: () => string = () => new Date().toISOString(),
    private readonly provider?: IntelligenceProvider,
    private readonly legacy?: UserStateStore,
  ) {}

  private clock(): string {
    const now = this.now()
    if (!Number.isFinite(parseTimestamp(now))) throw Error("Invalid runtime clock")
    return now
  }

  private async read(userId: string) {
    checkUser(userId)
    const existing = this.store.load(userId)
    if (existing) return existing
    const state = this.legacy ? await this.legacy.get(userId) : createDefaultUserState(userId)
    if (state.userId !== userId || typeof state.preferences.proactiveEnabled !== "boolean") throw Error("Invalid legacy state")
    return { revision: 0, snapshot: emptySnapshot(state) }
  }

  private assertDeliveryWindow(snapshot: Snapshot, delivered: ReturnType<InMemoryInteractionDelivery["getDelivered"]>, started: string): void {
    const completed = parseTimestamp(this.clock())
    if (completed < parseTimestamp(started)) throw new ServiceError(503, "Runtime clock moved backwards; retry")
    for (const request of delivered) {
      const prior = snapshot.waits.find(entry => entry.event.id === request.eventId)
      if (prior?.recommendation.action === "WAIT" && completed >= parseTimestamp(prior.recommendation.expiresAt)) {
        throw new ServiceError(503, "WAIT expired during evaluation; retry")
      }
    }
  }

  /** Optimistic revision CAS across processes; only committed local inbox records are visible. */
  private async mutate<T>(userId: string, fn: (snapshot: Snapshot) => Promise<{ result: T; changed: boolean }>, attempts = 5): Promise<T> {
    checkUser(userId)
    const pending = this.pending.get(userId) ?? 0
    if (pending >= MAX_PENDING_PER_USER || this.pendingTotal >= MAX_PENDING_TOTAL) {
      throw new ServiceError(503, "Runtime busy; retry the same input")
    }
    this.pending.set(userId, pending + 1)
    this.pendingTotal++
    try {
      return await runSerial(this.store, userId, async () => {
        for (let attempt = 0; attempt < attempts; attempt++) {
          const { revision, snapshot } = await this.read(userId)
          const { result, changed } = await fn(snapshot)
          if (!changed || this.store.commit(userId, revision, snapshot)) return result
        }
        throw new ServiceError(503, "Concurrent update; retry the same event ID")
      })
    } catch (error) {
      if (isStorageCapacityError(error)) throw new ServiceError(507, "Durable storage capacity reached")
      throw error
    } finally {
      const count = this.pending.get(userId)!
      if (count === 1) this.pending.delete(userId)
      else this.pending.set(userId, count - 1)
      this.pendingTotal--
    }
  }

  async view(userId: string) {
    const { snapshot } = await this.read(userId)
    return { state: snapshot.state, inbox: snapshot.interactions }
  }
  async inspect(userId: string, query?: InspectionQuery) {
    const revision = await this.read(userId)
    if (!query) return { summary: summary(revision) }
    if (!COLLECTIONS.includes(query.collection) || !Number.isSafeInteger(query.limit) ||
        query.limit < 1 || query.limit > 50 || !Number.isSafeInteger(query.offset) ||
        query.offset < 0 || query.offset > MAX_RECEIPTS ||
        (query.revision !== undefined && (!Number.isSafeInteger(query.revision) || query.revision < 0)) ||
        (query.offset > 0 && query.revision === undefined) ||
        (query.eventId !== undefined && (!query.eventId || query.eventId.length > 256)) ||
        (query.sourceId !== undefined && (query.collection !== "observations" || !SOURCE_ID_PATTERN.test(query.sourceId))) ||
        (query.observationId !== undefined && (query.collection !== "observations" || query.sourceId === undefined || !OBSERVATION_ID_PATTERN.test(query.observationId)))) {
      throw new ServiceError(400, "Invalid inspection query")
    }
    if (query.revision !== undefined && query.revision !== revision.revision) {
      throw new ServiceError(409, "Inspection changed; restart from the first page")
    }
    const page = inspectPage(revision, query)
    if (!page.items.length && query.offset < page.total) throw new ServiceError(507, "Inspection record exceeds page capacity")
    return { summary: summary(revision), page }
  }

  async state(userId: string) { return (await this.view(userId)).state }
  async inbox(userId: string): Promise<InteractionHistoryEntry[]> { return (await this.read(userId)).snapshot.interactions }

  async submit(userId: string, input: Event) {
    return this.accept(userId, input)
  }

  async submitObservation(source: SourceIdentity, input: unknown) {
    let normalized: ReturnType<typeof normalizeObservation>
    try { normalized = normalizeObservation(source, input) }
    catch { throw new ServiceError(400, "Invalid observation") }
    if (!source.allowedTypes.includes(normalized.event.type)) throw new ServiceError(403, "Observation type not permitted")
    const result = await this.accept(source.userId, normalized.event, normalized.provenance)
    // Source credentials acknowledge ingestion only, never read private user state or decision context.
    return { eventId: normalized.event.id, sourceId: source.sourceId, observationId: normalized.provenance.observationId, replayed: result.replayed }
  }

  private async accept(userId: string, input: Event, provenance?: ObservationProvenance) {
    let event: Event
    try {
      event = validateEvent(snapshotJson(input))
      if ([event.id, event.type, event.source].some(value => value.length > 256)) throw Error()
    } catch { throw new ServiceError(400, "Invalid or oversized event") }
    return this.mutate(userId, async snapshot => {
      const prior = snapshot.receipts.find(r => r.event.id === event.id)
      if (prior) {
        if (!isDeepStrictEqual(prior.event, event) || !isDeepStrictEqual(prior.provenance, provenance)) throw new ServiceError(409, "Event ID already used")
        return { changed: false, result: { ...prior.result, state: snapshot.state, replayed: true } }
      }
      if (!provenance && reservedObservationNamespace(event)) throw new ServiceError(400, "Reserved observation namespace")
      const now = this.clock()
      if (parseTimestamp(event.timestamp) > parseTimestamp(now)) throw new ServiceError(400, "Future event timestamp")
      if (snapshot.receipts.length >= MAX_RECEIPTS) throw new ServiceError(507, "Event ledger capacity reached")
      assertAdmission(snapshot)
      const work = working(snapshot, this.provider)
      const result = await processEvent(event, snapshot.state, work.engine, work.delivery, work.log, work.history, work.queue, now)
      if (!snapshot.state.recentEvents.some(e => e.id === event.id)) snapshot.state = appendRecentEvent(snapshot.state, event)
      if (result.decision.reason !== "Duplicate event detected") {
        // Only previously queued WAITs can match this observation; queue enforces strict trigger time.
        const reconsidered = await processWaitQueue(now, snapshot.state, work.engine, work.queue, work.delivery, work.log, work.history, event)
        recordObservationEvaluations(snapshot, reconsidered, now, "submission")
      }
      this.assertDeliveryWindow(snapshot, work.delivery.getDelivered(), now)
      work.save()
      if (snapshot.waits.length > 32) throw new ServiceError(507, "WAIT queue capacity reached")
      snapshot.receipts.push({ event, result, ...(provenance ? { provenance, observationHistory: initialHistory(result.decision, now) } : {}) })
      assertAdmission(snapshot)
      return { changed: true, result: { ...result, state: snapshot.state, replayed: false } }
    })
  }

  async tickUser(userId: string, now = this.clock(), attempts = 5): Promise<number> {
    return this.mutate(userId, async snapshot => {
      const work = working(snapshot, this.provider)
      const results = await processWaitQueue(now, snapshot.state, work.engine, work.queue, work.delivery, work.log, work.history, undefined, 1)
      recordObservationEvaluations(snapshot, results, now, "scheduler")
      this.assertDeliveryWindow(snapshot, work.delivery.getDelivered(), now)
      work.save()
      return { changed: results.length > 0, result: results.length }
    }, attempts)
  }

  async tick(): Promise<number> {
    if (this.ticking) return 0
    this.ticking = true
    const start = performance.now()
    const report: SchedulerReport = { checked: 0, processed: 0, skippedBusy: 0, failed: 0, capacityFailures: 0, deferred: 0, durationMs: 0 }
    try {
      const batch = this.store.rotatingDueUsers(this.clock(), this.schedulerCursor, SCHEDULER_BATCH)
      for (const userId of batch) {
        if (report.checked > 0 && performance.now() - start >= SCHEDULER_SOFT_BUDGET_MS) break
        // Advance even if the user fails, so a poison row cannot starve subsequent users.
        this.schedulerCursor = userId
        report.checked++
        if (this.pending.has(userId) || this.pendingTotal >= MAX_PENDING_TOTAL) { report.skippedBusy++; continue }
        try { report.processed += await this.tickUser(userId, this.clock(), 1) }
        catch (error) {
          report.failed++
          if (ServiceError.is(error) && error.status === 507) report.capacityFailures++
        }
      }
      report.deferred = batch.length - report.checked
      return report.processed
    } finally {
      this.ticking = false
      report.durationMs = Math.round(performance.now() - start)
      this.lastReport = report
    }
  }

  async preferences(userId: string, proactiveEnabled: boolean) {
    if (typeof proactiveEnabled !== "boolean") throw new ServiceError(400, "Invalid preference")
    return this.mutate(userId, async snapshot => {
      snapshot.state.preferences.proactiveEnabled = proactiveEnabled
      return { changed: true, result: snapshot.state }
    })
  }

  async recordFeedback(userId: string, eventId: string, outcome: "USER_RESPONDED" | "IGNORED", data: Record<string, unknown>): Promise<FeedbackEntry> {
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new ServiceError(400, "Invalid feedback data")
    if (outcome !== "USER_RESPONDED" && outcome !== "IGNORED") throw new ServiceError(400, "Invalid interaction outcome")
    return this.mutate(userId, async snapshot => {
      if (!snapshot.interactions.some(i => i.eventId === eventId)) throw new ServiceError(404, "Interaction not found")
      const prior = snapshot.feedback.find(f => f.eventId === eventId)
      let entry: FeedbackEntry
      try { entry = snapshotFeedback({ eventId, data: { ...(snapshotJson(data) as Record<string, unknown>), outcome }, recordedAt: this.clock() }) }
      catch { throw new ServiceError(400, "Invalid feedback") }
      if (prior) {
        if (!isDeepStrictEqual(prior.data, entry.data)) throw new ServiceError(409, "Feedback already recorded")
        return { changed: false, result: prior }
      }
      snapshot.feedback.push(entry)
      assertAdmission(snapshot)
      return { changed: true, result: entry }
    })
  }
}
