# Vortyx T-0.1

Deterministic-first autonomous proactivity core, with optional intelligence providers.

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

## Authenticated API

All routes require `Authorization: Bearer <token>`. The credential determines the user. Optional userId claims must match.

- `POST /api/events`: JSON `{event:{id,type,timestamp,source,data}}`. Use the same ID and payload when retrying. A successful replay returns the original decision and current state with `replayed:true`; changed payload with the same ID returns 409. Do not treat the replayed historical interaction as newly delivered. Future events and oversized/invalid data are rejected.
- `GET /api/state`: current state and durable interaction inbox. The inbox is the local delivery destination; read-only, no external notification is sent.
- `PATCH /api/state`: JSON `{proactiveEnabled:false}` (or true). Durable opt-out governs future evaluation.
- `POST /api/feedback`: JSON `{eventId,outcome,data}` where outcome is USER_RESPONDED or IGNORED and data is a JSON object. Only existing interactions for the credential owner qualify; identical retries return the recorded feedback and conflicting outcomes return 409.

The Node runtime runs a non-overlapping scheduler tick every five seconds and on startup. Due times and expiry are persisted; fresh observations may trigger event/state/evidence WAITs. Atomic revision compare-and-swap commits state, WAITs, local inbox, feedback, logs and event receipts together. Multiple processes sharing one local SQLite file may evaluate the same input, but only one revision commits; provider execution must be side-effect-free. Restart recovers committed work. No claim of exactly-once external delivery, multi-host SQLite support, or uninterrupted scheduler execution while the process is stopped.

Provisional capacity limits: 64 KiB HTTP body; bounded JSON depth/nodes/string content; 32 pending WAITs per user, three reconsiderations, 24-hour initial WAIT horizon; 10,000 event receipts per user (no silent eviction), 24 MiB submission admission threshold and 32 MiB hard snapshot cap, latest 1,000 decision log entries. These are local engineering limits; storage/retention operations, deployment sizing and external delivery adapters require separate specification.

## Verification

```sh
npm test
npx --no-install tsc --noEmit --incremental false
npm run lint
npm run build
node scripts/smoke-runtime.mjs
```
