# Interface Fault Attribution System

> An interface-integration engineer at a hospital information department drops a batch of gateway failure logs into the workbench and gets back an **Interface Fault Impact List** in which every affected business order is anchored to `file:line` of the original log — which orders were hit, and which ones have to be re-sent.

## 1. What It Is and Who It Is For

When a department reports "the settlement list upload failed", "the kiosk printer errored", or "the lab result never came back", today's manual loop is: export the logs, grep for the error, ask around in a chat group, hand-write a ticket — 30–60 minutes per round, with a human remembering which log line belongs to which order. This product takes that loop over: it reads the gateway log drop directory, recognises the failed events, matches them to business orders, computes the impact surface, and turns the result into a dispatchable ticket. It is built for hospital information-department integration posts, on-call engineers during night shifts and handovers, and vendor-facing engineers who need the evidence trail already assembled.

## 2. Core Capabilities

- **Log in, attributed conclusion out.** The drop directory is parsed for interface code, serial number and error code; each result is written to the local ledger with a `file:line` evidence anchor.
- **One command answers "is this wired up and reachable?"** `npm run cli -- doctor` checks the 8 credential slots and the 3 ingestion sources independently, each with a bounded timeout — exit code **2 = you are missing configuration**, **3 = somebody else's system is down**.
- **The command line and the desktop window call the same code.** Both run one attribution function and produce byte-identical records, so the two can never disagree about whether an order may be dispatched.
- **One incident stays one event.** A fingerprint of interface + serial number + normalised error code + time bucket folds retries and duplicate deliveries into a single event, so no order is dispatched twice.
- **Dirty logs are never guessed.** 21 dirty-line shapes (mixed encodings, stack-trace continuations, truncated half lines, blank lines, missing columns) are detected and counted; a blank serial-number field is never back-filled from the message body, so a failure can never be hung on somebody else's order.
- **The drop directory is watched continuously.** New files and appended writes are picked up automatically; only newly written complete lines are processed, and a half-written line is held until it is finished.
- **Order numbers the gateway log dropped can be recovered.** A time window is opened over the HIS read-only view; only a unique hit counts as matched — multiple hits or clock skew are handed to a human.
- **The read-only guard runs before the query leaves.** Single `SELECT` only; DML/DDL, multi-statement, lock constructs and missing row caps are refused by name, and a refused statement never reaches the database.
- **Three ingestion shapes, one internal structure.** Gateway log drop directory, HIS read-only view and in-house ITSM ticket history yield field-identical records; a fact the source does not have stays empty instead of being invented.
- **"Which step failed" is answered, not just "which order".** Each failure is localised to connect / auth / payload assembly / send / response parse / persist with a rule ID and the evidence line — the answer decides whether the DBA or your own code gets paged.
- **Re-sending is gated three times.** Idempotency key, absence of "already delivered" evidence, and no event-version drift; if any gate fails, no re-send action is produced — only who to contact, and by when.
- **Night batches collapse into one ticket.** Same-cause failures cluster by interface + normalised error code + time window, and every record inside the cluster keeps its own log line number.
- **Model output is gated too.** Every conclusion must carry an evidence anchor that was really sent, hard rules R1–R4 must pass, and one invalid item is rejected on its own without discarding the rest; when the gateway is unreachable the system degrades to field-level reconciliation, marks the result for human reading, and writes nothing back.
- **A human gate stands before dispatch.** Per-item confirmation plus a named confirmer, then an idempotent `POST /api/v1/tickets`; the same fault always returns the same ticket ID, and a submission that did not get through is parked in a pending-retry queue instead of being silently retried.
- **Patient detail is masked before it lands locally, and again before it leaves.** Masking leaves the `file:line` anchor and the order number intact; the audit trail records only category and count, never the original value.
- **Everything is on the record.** Attribution, review, confirmation, submission, receipt, recomputation and degradation are logged with who / when / before-value → after-value.
- **"How much better" is a recomputable number.** 135 hand-labelled cases are scored on two arms, and the end-to-end benchmark puts the recorded 30–60 minute manual baseline next to the measured run in one table.

## 3. Quick Start

Requires Node.js ≥ 22.6 (the main path uses Node's built-in TypeScript type erasure and `node:sqlite` — zero runtime dependencies); the database is a local SQLite file shipped with the app. Credentials are read from environment variables only — never hard-coded. The desktop shell runs a strict check at startup: if any of these 8 slots is missing, it aborts and names the variable.

```bash
npm install
cp .env.example .env     # fill in your in-hospital addresses

export CF_GW_LOG_DIR=/data/his/gateway-drop
export CF_ITSM_BASE_URL=https://itsm.hospital.example
export CF_ITSM_TOKEN=xxxxxxxx
export CF_HIS_DSN='readonly://his_reader:***@10.0.0.12:1521/HIS'
export CF_MODEL_BASE_URL=https://model-gateway.hospital.example/v1
export CF_MODEL_API_KEY=xxxxxxxx
export CF_MODEL_NAME=inhouse-attribution
export CF_MODEL_TIMEOUT_MS=30000

# launch the desktop workbench (main entry point — tray-resident; the window can be
# closed while the process keeps watching the drop directory)
npm run dev
```

```bash
# verify the main path
npm test                  # 1086 unit + integration cases across 43 test files
npm run slice             # end-to-end: drop directory -> attribution -> ledger -> out/attribution.jsonl
npm run cli -- doctor     # health check: credential slots + the 3 ingestion sources
npm run bench             # manual baseline vs measured run -> reports/bench-attribution.md
npm run build             # package the desktop shell for in-hospital Windows workstations
npm run verify            # install check -> tests -> slice -> bench -> export, in one command
```

The command line is the operations channel; the desktop window is the business entry point. Full command reference, configuration tables, error and degradation behaviour, and worked scenarios are in the Chinese README.

## 4. Repository at a Glance

```
interface-fault-attribution/
├── src/            # product code: core logic, ingestion adapters, outbound client, ledger, desktop shell, UI
├── tests/          # 1086 cases across 43 files; tests/gold holds the hand-labelled set, tests/stress the generated one
├── scripts/        # dev, corpus-generation and real-screenshot capture scripts
├── data/           # shipped error-code dictionary + runtime ledger and corpus (generated)
├── config/         # site-editable interface registry
├── docs/           # design notes, visual target card, real screenshots
├── design-system/  # design tokens (tokens.css plus a machine-readable copy)
├── reports/        # gold-standard confusion matrix + end-to-end benchmark
├── bench/          # end-to-end benchmark script
└── assets/         # icon set and tray icon
```

Full documentation: see README.md (Chinese).

---

## Follow Us

Scan the QR code to follow our official account for updates and community access:

![Follow Us](qrcode.jpg)