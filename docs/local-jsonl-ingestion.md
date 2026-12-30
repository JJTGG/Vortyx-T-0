# Local JSON Lines observation adapter (T-2 milestone 2)

Operator-invoked adapter for observations produced independently of the Core. It submits one record at a time through the existing [authenticated observation API](event-sources-v1.md); it does not write SQLite directly, choose decisions or initiate external effects.

## Input and execution

1. Configure a dedicated source identity and token on the Vortyx runtime as described in the [source contract](event-sources-v1.md). Start a local runtime bound to a loopback address. Do not use a user API token as a source token.
2. Have the producer write a completed, UTF-8 regular file with one observation **object** per line, without the outer observation envelope. For example (use the real observation time and a stable producer-generated ID):

```jsonl
{"id":"reading-1","type":"signal","timestamp":"2026-12-30T04:00:00Z","data":{"value":15}}
{"id":"reading-2","type":"signal","timestamp":"2026-12-30T04:01:00Z","data":{"value":16}}
```

3. Supply VORTYX_SOURCE_TOKEN via a protected local environment or secret manager (not a command-line argument or a committed file). The optional VORTYX_API_ORIGIN defaults to http://127.0.0.1:3000. Literal loopback IPv4 or IPv6 HTTP(S) origins are permitted; remote hosts, paths, queries, URL credentials and redirects are not. With the correct environment already loaded, run:

```sh
node scripts/ingest-observations.mjs /path/to/completed-observations.jsonl
```

Keep the source ID and owner binding stable across retries; the producer must reuse the same local ID for the same observation. Configuration and actual credentials remain operator responsibilities.

## Limits and outcomes

* Maximum file size 4 MiB and 1,000 physical lines, including blank lines. The adapter reads a bounded snapshot and rejects over-limit files, nonregular files or detected concurrent modification before submission. Use completed files, not actively appended logs. It does not rewrite, delete, move or truncate the input.
* LF and CRLF are supported, as are a final non-newline-terminated record and blank lines. UTF-8 only; BOM is not accepted. Invalid JSON, invalid UTF-8, nonobject records and requests larger than the 64 KiB API envelope limit are isolated per line; the server owns detailed validation.
* One in-flight request, 10-second request timeout, 120-second submission budget after file preflight. Network failures and HTTP 429/500/502/503/504 retry at most twice (200 ms and 800 ms delays), using exactly the same request bytes. If exhausted, stop the batch. Bounds are provisional local engineering choices, not latency SLAs.
* Verified API 400/403/409/413 errors reject the affected line and continue; authentication failure, capacity, unexpected responses, redirects or an invalid success acknowledgement stop the batch. The adapter validates v1 response metadata, error codes and success receipt identity; response JSON is bounded to 4 KiB. A stopped line may have committed before transport failure; never assume it did not.
* Output is newline-delimited JSON: physical line number, outcome, optional small reason category and HTTP status; then one summary with counts. No IDs, source payloads, token, server error message, private state or decision content are printed.

Example summary:

```json
{"summary":{"lines":4,"accepted":1,"replayed":1,"rejected":1,"skipped":1,"stopped":0,"unprocessed":0}}
```

| Exit code | Meaning |
| --- | --- |
| 0 | Finished, no rejected or stopped lines (empty/blank file is valid) |
| 1 | Invalid configuration, unreadable/over-limit input, or CLI failure |
| 2 | Finished with one or more rejected records |
| 3 | Stopped at a line; following physical lines were not processed |

A successful line means an accepted or replayed durable receipt, not an interaction. Batches are intentionally not atomic: earlier committed records survive a rejection, interruption or stopped batch. Fix the source's problem without changing already-committed observations, then rerun the original completed file with the same credential identity. Existing receipts replay, changed content under an existing ID conflicts, and unprocessed valid records can commit. Do not blindly rewrite the producer's IDs to bypass conflicts. No automatic checkpoint file or retry scheduling; the original file is the replay input. Keep it protected according to its content sensitivity.

## Verification and boundaries

Regression tests cover malformed and oversized data, limits, retry byte identity, role/error handling, response verification, output privacy and file preservation. The production runtime smoke spawns the actual CLI with a separate producer file and verifies accepted/replayed/rejected results, wrong-role isolation, opt-out and restart/backup/restored replay. These are synthetic test observations, not a live sensor integration. No unattended polling, remote source transport, external credential provisioning, or production deployment is included.
