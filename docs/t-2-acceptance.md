# T-2 acceptance gate

T-2 is a local, standalone real-event boundary on the frozen T-1 Core/runtime, not a production release or a third-party integration. The defined first real source is a completed, independently produced JSON Lines file. Scope and results must be recorded against an exact tested commit; this checklist is not itself evidence of completion.

## Required verification

- Confirm ancestry from frozen/t-1; verify the remote candidate tree against the locally tested tree. Do not modify main or any frozen baseline.
- Source contracts: independent scoped user/source credentials, fail-closed role collision and configuration validation, strict observation normalization, explicit provenance, stable source-local identity and per-owner receipt isolation.
- Actual local file ingestion over the production HTTP application: accepted and replayed observations, malformed records isolated, wrong-role access denied, type allowlist, changed-content conflicts, bounded input and retries, file preservation and non-disclosing reports.
- Atomic durable event/receipt/WAIT/interaction semantics, source-aware lifecycle inspection, expiry, opt-out, feedback, scheduler and submission-triggered reconsideration, concurrent resolution and rollback. Historical unknowns remain explicitly unknown; the source acknowledgement is independent from user-facing decision or delivery.
- Run the complete test suite, strict TypeScript, zero-warning lint, production build, live SQLite backup/restore drill and actual runtime restart/restoration smoke. Verify the exact candidate's configured CI steps.
- Review the full T-1-to-candidate diff for blocking defects, secret exposure, data-boundary regressions and contract/documentation consistency. Document unverified browser/production aspects separately. Record closure in the private project roadmap once gates pass.

## Standalone boundary

No unattended source polling, independently supervised continuous worker, distributed uptime guarantee, live sensor/provider credential, public webhooks, external delivery, production hosting, release merge, security/load certification or approved performance SLA. These remain separate scope questions. T-3 continuous operation follows an accepted T-2 freeze, not an assumed production rollout.

See [source contract](event-sources-v1.md), [local adapter](local-jsonl-ingestion.md), [lifecycle inspection](observation-lifecycle-v1.md), [application API](application-api-v1.md) and [operations](operations.md).
