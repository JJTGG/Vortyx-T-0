# T-2 event source contract

Development contract, not a public service. The independent Core remains the decision authority; authenticated observations are inputs, not commands to speak or act.

## Configure identity

Set the optional server-side environment variable VORTYX_EVENT_SOURCES to a JSON mapping:

```json
{"local-sensor":{"userId":"alice","token":"REPLACE_WITH_UNIQUE_RANDOM_SOURCE_SECRET","allowedTypes":["signal","system"]}}
```

The owner must exist in VORTYX_API_TOKENS. Generate a unique random secret for every source (for example 32 random bytes encoded in hex). Tokens must be 32–256 printable non-space ASCII characters and distinct from every other source and user token. The mapping allows up to 1,000 sources; source IDs are lowercase ASCII letters followed by up to 63 lowercase letters, digits, underscores or hyphens. Each allowlist contains 1–32 distinct exact event types. Missing or invalid source configuration disables source authentication; existing user routes remain available except when a caller's token overlaps a source credential, which fails closed. Never commit real secrets. Rotate a token without changing its source ID to preserve replay identity. Remove a source and restart/reload runtime configuration to revoke access; this does not delete receipts. Do not reassign source IDs to unrelated producers.

## Submit an observation

POST /api/v1/observations with a source bearer token, application/json, and exactly this envelope (replace the timestamp with actual observation time):

```json
{"observation":{"id":"reading-1","type":"signal","timestamp":"2026-12-30T04:00:00Z","data":{"value":15}}}
```

The observation contains exactly id, type, timestamp and data. ID is 1–128 ASCII characters starting with a letter or digit and continuing with letters, digits, dot, underscore, colon or hyphen. Type uses the same character set with maximum length 64. Timestamp must be a real timezone-qualified date, not in the future, and is canonicalized to UTC milliseconds. Data is a bounded JSON object; existing Core validation, HTTP body limits and durable capacity limits apply. The server determines the owner and source, never the payload.

The normalized event source is observation:<sourceId> and ID is obs:v1:<sourceId>:<SHA-256 of local ID>. The per-user ledger stores the event and provenance {version:1,sourceId,observationId} atomically. Same source and local ID with identical normalized content replays without another committed evaluation. Changed normalized content conflicts. Separate source IDs cannot collide merely by using the same local ID. Core semantic duplicate suppression remains independent of receipt identity.

A 200 returns only eventId, sourceId, observationId and replayed. It confirms local commitment, not an interaction or external side effect. Source credentials cannot read state, inspection, feedback or use manual submission endpoints. User credentials cannot submit authenticated observations. The owner may inspect stored receipt provenance via the existing authenticated receipt collection or trace [the observation lifecycle](observation-lifecycle-v1.md); raw event data is not included in inspection. User opt-out still governs decisions.

Manual submissions cannot newly claim IDs starting obs: or source values starting observation:. Existing legacy receipts remain readable and exactly replayable without being relabeled as authenticated. A collision with a historical receipt cannot overwrite it or grant provenance.

## Failure and retry

Use the stable v1 error codes. 400: invalid envelope/observation or reserved namespace; 401: missing, unknown or wrong-role credential; 403: disallowed event type; 409: conflicting receipt; 413/415: transport errors; 503: configuration/runtime unavailable; 507: capacity. Retry transient failures with exactly the same observation and bounded backoff; stop on permanent validation, authorization or identity conflicts. An interrupted request may already have committed.

This authenticates an operator-configured source identity, not the truth of its physical-world claims. The [local JSON Lines adapter](local-jsonl-ingestion.md) implements the first bounded operator-driven source. No external source credentials, network polling, source health monitoring or production deployment are included.
