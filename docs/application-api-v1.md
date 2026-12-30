# Vortyx application API v1

Status: T-2 development contract. This is a local application boundary, not a published internet service or external delivery API.

## Transport and compatibility

Use /api/v1 as the base path. Existing /api/events, /api/state, /api/feedback and /api/inspect remain compatibility aliases to the same handlers and storage. Successful and application-error responses carry X-Vortyx-API-Version: 1 and Cache-Control: no-store. Existing success envelopes and the error message field are preserved; errors add a stable code. Framework-generated responses (e.g. unsupported routes or methods) are outside these application envelopes.

All operations require Authorization: Bearer TOKEN. Except the dedicated observation route, credentials authenticate the user; optional userId claims must match. Credentials are configured locally, not issued by this API. Use application/json for mutation requests (parameters such as charset are accepted). Body limit: 64 KiB. Do not send credentials in URLs. Use HTTPS outside localhost.

An incompatible change to the v1 wire contract requires a new major path. Additive response fields may be introduced; clients must ignore unfamiliar fields. Business decisions and human-readable messages are not fixed strings unless specifically defined as enum values. No legacy removal date is set.

## Operations

| Method and path | Input | Successful response (200) |
| --- | --- | --- |
| POST /api/v1/observations | Source credential; JSON observation envelope | eventId, sourceId, observationId, replayed |
| POST /api/v1/events | JSON event envelope | eventId, decision, interaction, lifecycle, state, replayed |
| GET /api/v1/state | Optional userId query | state, inbox |
| PATCH /api/v1/state | JSON proactiveEnabled boolean, optional userId | state |
| POST /api/v1/feedback | JSON eventId, outcome, data object, optional userId | feedback |
| GET /api/v1/inspect | Optional userId; optional collection, limit, offset, revision, eventId; sourceId and observationId for observations | summary, optional page |

For the source-only endpoint and reserved event namespaces, see [event source contract](event-sources-v1.md).

Event envelope example:

```json
{"event":{"id":"client-generated-unique-id","type":"signal","source":"your-app","timestamp":"2026-12-30T05:00:00Z","data":{"signal":"example"}}}
```

Use the actual event timestamp (valid timezone-qualified date, not in the future). Event ID, type and source are nonblank, at most 256 characters; data must be a bounded JSON object. ID is unique per credential owner. A decision contains action (SPEAK, WAIT, SILENCE), source (deterministic or llm, the latter denotes the intelligence-provider path even if rule-based), reason, eventId and optional recommendation. An interaction is null or contains eventId, message and reason. Lifecycle is the initial evaluation result (INITIATED, QUEUED or SILENCED), not a live delivery tracker.

State contains userId, preferences.proactiveEnabled, and recentEvents. Inbox entries contain eventId, message, reason and initiatedAt; the local inbox is authoritative, not an external notification. The state endpoint includes retained raw recent event data and inbox history; prefer bounded inspection for browsing large histories.

### Retries and opt-out

Retry an event with the identical original envelope and event ID. On replay, replayed is true; initial decision, interaction and lifecycle are historical, while state is current. Do not redeliver the historical interaction. Reusing the ID for different normalized event content is a conflict. WAITs can later be reconsidered; inspect the committed collections for current information rather than replaying the initial response. A successful response means committed locally, not sent to a third party.

PATCH state with {"proactiveEnabled":false} disables new proactive interactions while disabled, including reconsideration evaluations; it does not delete inbox records or retroactively alter receipts. Pending WAITs remain subject to queue triggers and expiry. Re-enable with true.

Feedback outcome is USER_RESPONDED or IGNORED; only committed local interactions owned by the caller qualify. One entry per event; matching retries return the original recordedAt and data; conflicts return 409. The outcome is stored in feedback.data.outcome and overrides any supplied data.outcome. Feedback does not itself guarantee a later SPEAK.

### Inspection

Summary fields: revision, userId, preferences, counts (recentEvents, waits, receipts, decisions, inbox, feedback, observations), nextDueAt (timestamp or null). Revision zero means no durable snapshot yet. Collections: decisions, waits, receipts, inbox, feedback, observations. The observations collection supports exact sourceId and observationId filters (the latter requires sourceId); see [observation lifecycle](observation-lifecycle-v1.md). Use exact eventId filter if desired, limit 1–50 (default 20), offset (default 0), with the returned revision for every later page. Page fields: revision, collection, offset, total, items, nextOffset (number or null). Records are newest-first by retained insertion order. On 409 restart pagination. Items array has a 512 KiB budget; an oversized single record returns 507. Inspection listings exclude raw event payloads and provider evaluation context; the credential owner can see recommendation and feedback content.

## Application errors

| HTTP | code | Handling |
| --- | --- | --- |
| 400 | INVALID_REQUEST | Correct request; inspect message |
| 401 | UNAUTHENTICATED | Supply valid credential |
| 403 | FORBIDDEN | Remove conflicting user claim |
| 404 | NOT_FOUND | Referenced interaction absent for caller |
| 409 | CONFLICT | Do not blindly retry changed event or feedback; refresh inspection on stale revision |
| 413 | PAYLOAD_TOO_LARGE | Reduce request body |
| 415 | UNSUPPORTED_MEDIA_TYPE | Send JSON |
| 503 | UNAVAILABLE | Check credential configuration or runtime; retry safe identical inputs with bounded backoff |
| 507 | CAPACITY_EXCEEDED | Stop admission and resolve local capacity |

Example error: {"error":"Event ID already used","code":"CONFLICT"}. Use status/code for handling rather than parsing message text. 503 does not establish whether a prior request succeeded; retries must respect the receipt contract. No external exactly-once delivery, public authentication, production SLA or SDK packaging is promised.

The TypeScript contract is in src/api/contract.ts; the Control Room uses the v1 paths. Contract tests exercise real in-memory SQLite transactions; the production runtime smoke exercises both paths and persistent state across a server restart.
