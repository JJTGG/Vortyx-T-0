# Vortyx-T-0

**A standalone, event-driven foundation for autonomous proactivity.**

Vortyx-T-0 explores how a system can decide whether an event merits an interaction, a bounded wait or silence. It is one standalone project within the broader Vortyx direction, not the complete ecosystem.

## Current implementation

- Event validation and user-state evolution.
- Deterministic preference, duplicate-event, cooldown and intelligence-need gates.
- Rule-based default intelligence provider; no external model required for the core decision path.
- Recommendation validation, bounded waits, reconsideration and expiry.
- Interaction preparation, delivery interfaces, decision logging and feedback.
- Next.js event/state API routes and a local application surface.

```mermaid
flowchart LR
    E[Incoming event] --> V[Validate and evaluate]
    V --> G[Preferences and policy gates]
    G --> R[Rule-based or optional provider]
    R --> D[Validated decision]
    D --> I[Interaction path]
    D --> W[Bounded wait]
    D --> S[Silence]
    W --> V
```

The hardening branch now implements a durable local runtime; the main branch remains the prior baseline until reviewed and merged.

## Local runtime

Node.js 24 (built-in SQLite), npm ci, and a persistent local filesystem are required. No external database, LLM, or delivery service is required for the default runtime. The API denies access until configured.

```sh
npm ci
# Generate a strong random token; keep it private.
TOKEN="$(node -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))')"
export VORTYX_API_TOKENS="{\"local-user\":\"$TOKEN\"}"
npm run build
npm start
```

Paste the token into the Control Room password field; it is not saved in browser storage. For more than one user, configure distinct independently generated tokens in the JSON object. Use HTTPS outside localhost. Never commit credentials. No defaults or development bypass are provided. Restart the process to change credentials; removing a token revokes access but does not delete durable state.

The runtime stores user snapshots in `.vortyx/runtime.sqlite` (override via `VORTYX_DB_PATH`); it lazily imports the prior versioned file state on first mutation without deleting it. Back up the SQLite database using a consistent SQLite backup or while all writers are stopped; do not copy only the main database file while WAL writers are active.

## Authenticated API v1

The canonical application boundary is /api/v1; existing unversioned routes remain compatibility aliases. See [Application API v1](docs/application-api-v1.md) for the wire contract, errors, retry rules and integration guidance.

All routes require `Authorization: Bearer <token>`. The credential determines the user. Optional userId claims must match.

- `POST /api/v1/events`: JSON `{event:{id,type,timestamp,source,data}}`. Use the same ID and payload when retrying. A successful replay returns the original decision and current state with `replayed:true`; changed payload with the same ID returns 409. Do not treat the replayed historical interaction as newly delivered. Future events and oversized/invalid data are rejected.
- `GET /api/v1/state`: current state and durable interaction inbox. The inbox is the local delivery destination; read-only, no external notification is sent.
- `PATCH /api/v1/state`: JSON `{proactiveEnabled:false}` (or true). Durable opt-out governs future evaluation.
- `POST /api/v1/feedback`: JSON `{eventId,outcome,data}` where outcome is USER_RESPONDED or IGNORED and data is a JSON object. Only existing interactions for the credential owner qualify; identical retries return the recorded feedback and conflicting outcomes return 409.

The Node runtime runs a non-overlapping scheduler tick on startup and five seconds after each completed batch, with rotating bounded batches and local mutation admission limits. Default web scheduling remains compatible; T-3 adds explicit independent worker mode using the same local SQLite file. See [local operations and recovery](docs/operations.md) for the operator runbook. Due times and expiry are persisted; fresh observations may trigger event/state/evidence WAITs. Atomic revision compare-and-swap commits state, WAITs, local inbox, feedback, logs and event receipts together. Multiple processes sharing one local SQLite file may evaluate the same input, but only one revision commits; provider execution must be side-effect-free. Restart recovers committed work. No claim of exactly-once external delivery, multi-host SQLite support, or uninterrupted scheduler execution while the process is stopped.

Provisional capacity limits: 64 KiB HTTP body; bounded JSON depth/nodes/string content; 32 pending WAITs per user, three reconsiderations, 24-hour initial WAIT horizon; 10,000 event receipts per user (no silent eviction), 24 MiB new receipt/feedback admission threshold and 32 MiB hard snapshot cap, latest 1,000 decision log entries. These are local engineering limits; backup/restore commands are implemented; retention/compaction policy, deployment sizing and external delivery adapters require separate specification.

## Runtime inspection (T-1 foundation, extended in T-2)

`GET /api/v1/inspect` returns the authenticated user's committed revision, preferences, counts and next due time. Add `collection=decisions|waits|receipts|inbox|feedback|observations`, `limit=1..50`, optional exact `eventId`, and offset for pagination. Subsequent pages must include the returned revision; if the user snapshot changed, the API returns 409 and the client restarts at offset zero. The item payload is capped at 512 KiB per page; raw event data and provider context are not included in listings. Counts are retained committed records, not lifetime metrics. The Control Room provides manual read-only inspection.

## T-2 authenticated event sources (development branch)

The optional source-only `POST /api/v1/observations` boundary normalizes source-local identities, commits provenance and acknowledges ingestion without exposing user state. See [event source contract](docs/event-sources-v1.md). The [local JSON Lines ingestion adapter](docs/local-jsonl-ingestion.md) lets operators submit completed observation files through this same scoped API. The [observation lifecycle inspector](docs/observation-lifecycle-v1.md) traces committed observations through WAIT, decision resolution, interaction and feedback without exposing their raw payload. No live third-party integration is installed.

The [T-2 acceptance gate](docs/t-2-acceptance.md) defines the evidence required to freeze the standalone event boundary.

## Verification


- [Main CI](https://github.com/JJTGG/Vortyx-T-0/actions/runs/38415082191) passed the configured tests at commit `5a9a2c3`.
- [Hardening branch CI](https://github.com/JJTGG/Vortyx-T-0/actions/runs/51060529675) passed tests, type checking and production build at `a212ae8` on `hardening/t-0.1`. That branch is not treated as released on main.

Closure verification commands (Node.js 24):

```sh
npm test
npx --no-install tsc --noEmit --incremental false
npm run lint
npm run build
node scripts/test-storage-recovery.mjs
node scripts/smoke-runtime.mjs
```

## Direction

The broader Vortyx direction distinguishes Conversational, Awareness and Action families. The T-0 core remains an independent proactivity foundation. External models, user-facing integrations, durable infrastructure and wider automation are separate development questions, not current release promises.

See [LICENSE](./LICENSE) for repository licensing.
