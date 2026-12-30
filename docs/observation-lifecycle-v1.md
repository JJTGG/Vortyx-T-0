# T-2 observation lifecycle inspection (v1)

The source acknowledgement contract is unchanged. Sources may submit observations but cannot inspect user data or decisions. An application/user bearer credential may inspect its own authenticated observations at:

```http
GET /api/v1/inspect?collection=observations
GET /api/v1/inspect?collection=observations&sourceId=local-sensor&observationId=reading-1
```

Optional exact filters: eventId (normalized internal ID), sourceId (configured identity, including historical sources), observationId (source-local ID; requires sourceId). Filters combine with AND and apply only within the authenticated user's committed revision. Source filters are invalid for other collections. The pre-existing pagination contract applies (limit 1–50, default 20; offset, revision for later pages; newest receipt first). A changed revision yields 409. Summary counts.observations counts retained authenticated observation receipts, independent of filters; the existing receipts count includes manual events. The Control Room inspector includes the new collection and filters.

## Observation record

* eventId, type, source, timestamp and provenance: immutable normalized event metadata and authenticated source identity. Manual events are excluded even if their source labels resemble a source identity.
* initial: action, lifecycle, decision source, and recordedAt (evaluation time, not a separately measured commit time). This reflects the original receipt, not the current decision. The initial recordedAt can be null for pre-tracking receipts.
* currentLifecycle: QUEUED if a durable WAIT remains, INITIATED if a committed local inbox interaction exists, SILENCED if a terminal silence is known, or UNKNOWN if evidence of a current disposition is unavailable. INITIATED is not external delivery or confirmation of a human response.
* latestEvaluation: latest recorded evaluation metadata, or null. Fields: via (initial, submission, scheduler, or null for older retained decisions with unknown execution path), action, source, recordedAt and reasonCode. The path identifies the transaction which processed the WAIT, not the precise trigger condition. Known deterministic outcomes have stable reason codes: WAIT_EXPIRED, WAIT_RETRY_LIMIT, WAIT_DEADLINE, INVALID_WAIT, OPTED_OUT, SEMANTIC_DUPLICATE, COOLDOWN; other outcomes have null.
* history: complete flag and up to four compact evaluation entries in commit order. New observations persist the initial evaluation and each later WAIT evaluation in the same revision as the receipt, WAIT and decision changes. The Core's maximum three reconsiderations bounds this history; defensive truncation marks it incomplete. Historical receipts without tracking remain explicitly incomplete, even when some current state can be inferred from retained logs or inbox. Subsequent evaluations are recorded without inventing missing earlier entries.
* pendingWait: null or queuedAt, reconsiderations, expiresAt, triggerType and reconsiderAt (null for non-time conditions). It reflects the committed queue, not an assertion that a scheduler is currently running.
* interaction: null or initiatedAt; feedback: null or recorded outcome (USER_RESPONDED or IGNORED) and recordedAt. Feedback is separate from the engine decision lifecycle. No interaction message, raw observation payload, provider reason/evidence, feedback payload or credential is included.

## Acceptance and retries

Acceptance is the existence of an atomically committed receipt, not an assertion of truth or a decision to speak. An exact normalized retry returns the original receipt identity with replayed=true, without changing its history, initial result, or revision. It does not imply a new observation or a repeat interaction. The inspection collection does not count retry attempts separately.

Requests rejected before commitment are not observations in this collection; the caller receives the stable v1 error status/code and the JSON Lines client reports line-level rejection or stop. Changed content under an existing identity conflicts and does not modify the existing receipt. A transport interruption can leave acceptance uncertain; replay identical input. No rejected-payload audit database, external delivery tracker, or unbounded historical decision log is added by this milestone.

For historical observations, missing details remain unknown rather than fabricating a complete timeline. The compact history is retained with the receipt independently of the bounded general decision log. All writes retain existing SQLite storage limits; no schema migration, public endpoint, new external credentials or deployment is introduced.
