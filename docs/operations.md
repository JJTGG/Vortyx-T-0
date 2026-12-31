# Local runtime operations and recovery (T-1, extended by T-3)

Scope: a standalone local Node.js 24 runtime and persistent SQLite filesystem. This is not a multi-host service, uptime commitment, automated backup policy or production deployment.

## Scheduler

The scheduler runs immediately at startup, then waits five seconds after each completed batch. No overlap is allowed within a runtime instance. A tick selects at most eight due users in rotating user-ID order and processes at most one due WAIT per user, with a single optimistic commit attempt. A busy user is skipped rather than queued behind an HTTP mutation; failed work remains durable for later retry. The cursor advances after an attempted or skipped user, including failures, so persistent failure does not block the next batch. Cursor and reports are process-local and reset on restart; durable WAIT records and due times do not.

The tick stops starting additional user work after a two-second soft budget (checked between user transactions). This is **not** a hard two-second deadline: one started evaluation may take up to its existing provider timeout, and SQLite contention and synchronous work can extend elapsed time. A fresh clock is read for each user. No event-only trigger is discarded to meet a scheduler budget; event submission still evaluates all matching queued WAITs within the existing 32-entry bound. Provider evaluation must remain side-effect-free.

The runtime emits aggregate structured scheduler batch logs when work is selected: checked, processed, skippedBusy, failed, capacityFailures, deferred (unattempted entries in the selected batch, not the entire backlog), durationMs. No user IDs, event content or credential details. Repeated failure/capacity counts warrant operator attention. Reports are not persisted, and no public health/metrics endpoint or automated alerting is claimed.

### Independent worker (T-3)

Default mode remains `web`: the application starts its own scheduler. For separate scheduling, stop the existing writers and start the web process and worker from the repository root with the **same** environment:

```sh
export VORTYX_SCHEDULER_MODE=worker
export VORTYX_DB_PATH=/absolute/private/runtime.sqlite
npm run start    # web process, scheduler disabled
npm run worker   # separate supervised process
```

The web and worker commands run in separate terminals/processes. The worker can start without HTTP or API credentials. Both modes use the same durable service and database; an unknown scheduler mode or a missing/non-absolute database path in worker mode is rejected. Node 24's native TypeScript transform and source-alias resolver run the existing service without a separate bundle. Use an operator process supervisor to restart a failed worker; no supervisor or service manager is installed by this repository.

Run exactly one worker in this local configuration. There is no distributed lease or automatic fallback to web scheduling if the worker stops. The existing SQLite optimistic revision checks still prevent conflicting committed revisions, not duplicate evaluations. Use the same absolute database path and working directory for both processes and all recovery commands. Do not create separate SQLite copies for web and worker.

SIGINT/SIGTERM stops admission of new scheduler batches and waits for the current batch before closing the worker's SQLite connection. A 30-second shutdown timer exits nonzero if draining does not finish (synchronous blocking can delay that timer); a supervisor should enforce an external hard deadline. Committed work is preserved and uncommitted work remains due for retry. Startup and shutdown emit generic status messages; the existing aggregate batch reports remain unchanged. This is still a local worker, not a production deployment or an external delivery adapter.

## Capacity and admission

At most four admitted mutations per user and sixteen total per runtime instance (including active and queued operations). Further mutations return HTTP 503 UNAVAILABLE. Retrying the same event ID and envelope or identical feedback is safe; use bounded exponential backoff. Read-only inspection is not part of the mutation queue. These are application bounds, not network rate limits or a guarantee against all memory exhaustion.

New event receipts and feedback cannot grow a user snapshot beyond 24 MiB. The hard commit ceiling is 32 MiB; the difference provides headroom for existing WAIT processing and opt-out, not a guarantee that these operations can always commit on a full disk. Existing receipt/feedback replays do not grow storage. 10,000 receipts and 32 pending WAITs remain the per-user limits. A hard-cap violation or recognized SQLite FULL error returns HTTP 507 CAPACITY_EXCEEDED without a partial commit. The runtime does not silently delete receipts or feedback. Stop new admission, check free disk/permissions/WAL growth, preserve a verified backup, and investigate. Do not manually remove records to reclaim space; retention/compaction policy is still unspecified.

## Backup and restore

Use the operator-only CLI from the repository root (Node.js 24):

```sh
node scripts/storage-recovery.mjs verify .vortyx/runtime.sqlite
node scripts/storage-recovery.mjs backup .vortyx/runtime.sqlite /secure/backups/vortyx-2026-12-30.sqlite
node scripts/storage-recovery.mjs restore /secure/backups/vortyx-2026-12-30.sqlite /secure/recovery/runtime.sqlite
node scripts/storage-recovery.mjs verify /secure/recovery/runtime.sqlite
```

Use the configured VORTYX_DB_PATH if different. Parent directories must already exist and be private. The backup uses SQLite's online backup API, not a filesystem copy of the main file while WAL is active. It writes into a private staging directory, validates SQLite quick_check, snapshot envelope, revision and due-index consistency, and publishes a standalone file with mode 0600 on POSIX systems. Existing destination files or SQLite sidecars are refused; a new destination is mandatory. Restore makes another verified independent copy; it never overwrites the active database. Verify is structural, not a complete semantic audit of every historical entry.

The file contains private user state, interactions and feedback and is not encrypted by the tool. Keep it out of Git, restrict access, and store backups on suitable secure storage. The tool does not include credentials, the legacy file-state directory, configuration, or external data. Protect those separately where applicable. No retention schedule or offsite replication is configured.

For cutover: stop all writers, retain the original database and sidecars, restore into a **different path**, verify the new file, set VORTYX_DB_PATH to that restored file and restart with the same authorized credential configuration. Confirm state, receipt replays and scheduler behavior before resuming clients. Do not overlay a backup on an existing WAL database. Restore loses transactions committed after the backup; coordinate client replay carefully. The tool does not promise power-loss-safe publication of the destination directory entry; verify after copying to long-term storage.

## Evidence and acceptance

```sh
npm test
npx --no-install tsc --noEmit --incremental false
npm run lint
npm run build
node scripts/test-storage-recovery.mjs
node scripts/smoke-runtime.mjs
node scripts/test-worker.mjs
```

The operational suite tests rotating batches, poisoned users, busy admission, non-overlap, capacity rejection and durable retries. The standalone storage drill backs up while a writer holds a WAL database open, verifies full snapshot equality after restore, rejects destination collisions and invalid/corrupt sources. The production HTTP smoke starts, restarts, and boots a restored database, checking committed state, inbox, feedback, opt-out, replay and startup WAIT recovery.

Closure still requires the exact remote revision's successful CI and final release review. No production deployment or external delivery is included.
