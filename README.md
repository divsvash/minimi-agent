# Minimi

Minimi is a conversational agent built around persistent memory rather than disposable chat history. It provides atomic episode ingestion, timezone-aware recall, full-text search, a fenced background job ledger, deterministic research/verification flows, and append-only answers that can be re-verified without rewriting history.
Start here: **[DESIGN.md](DESIGN.md)** (one page) · full reference: **[docs/architecture.md](docs/architecture.md)** · decisions: **[docs/decisions/](docs/decisions/)**

## Status: Slices 1–9 implemented and offline-verified (Neo4j integration runs pending approval); Slices 10–11 partially scoped / not shipped

Working & tested: Episode persistence (verbatim, atomic with outbox job), idempotent ingest (upstream `messageId` preferred; content-addressed fallback), per-session sequence guard with `(sessionId, seq)` uniqueness, day-scoped tz-aware verbatim recall with "interpreted as" echo, synchronous full-text search, the Neo4j job ledger — fenced claiming, fenced output commits, provisional outputs, sweeper, replay reconciler — and, offline, the Slice 3 extraction pipeline (episode → provider → schema-validated candidates → exact-span `Evidence` + `Statement` + mention-scoped `Entity`, committed only inside the job fence).

Slice 3 verification is **offline only**: `npx tsc --noEmit`, `npm run test:unit`, `npm run eval`. The eval's 22 extraction cases run against a **fake provider** and are labelled `provider basis MOCKED · semantic quality NOT MEASURED` — they prove span fidelity, guard behaviour, idempotency, transactional rollback and fencing, not that a real model extracts well. `test/integration/extraction.test.ts` is written and type-checked but **has not been run — pending explicit approval** (it boots and wipes Neo4j; `npm run test:integration`). Still open from the Slice 3 design: embedding worker, aligning the extraction prompt with the closed predicate vocabulary, UI failure banner, and any real-provider evaluation.

**Vector retrieval limitation (explicit):** the production vector leg is **not implemented**. The infrastructure exists (model-pinned `StatementEmbedder`, embedding persistence, a Neo4j native vector index behind `VectorIndex`), but no real embedding model is wired into the application and no index lifecycle is enabled by default. Retrieval reports `vector: production vector leg is not implemented ...` when it is skipped. Eval vector cases use scripted fake vectors and are labelled `vectorBasis: scripted_fake · productionVectorImplemented: false`; they prove plumbing only, not real semantic retrieval.

**Research extraction coverage (explicit):** deterministic structured extraction supports `pricing.amount`, `software.version`, `hosting.cost` and `feature.availability` from JSON-LD/meta markup with required fields (see `SUPPORTED_EXTRACTION_DOMAINS`). Unstructured pages fall back to an injected LLM only for scalar pricing/version values; hosting and feature availability require explicit markup. No price, date, currency or dimension is inferred from free text. Real discovery requires `BRAVE_SEARCH_API_KEY`; without it `/research` returns 503 rather than fabricated results.

Slices 4–7 (entity resolution, temporal corrections, hybrid retrieval/synthesis, external research) are implemented and offline-verified.

**Slice 8 (reasoning flows) is implemented and offline-verified.** It adds a deterministic router for Q1/Q4/Q6, a bounded validated DAG planner (≤8 steps, closed operation set, no replanning loop), one shared topological executor, thin `recall` / `verifyAnswer` / `changeDetection` / `entityRecall` / `semantic` flows over that executor, historical entity discovery from recalled shortlist statements, a bounded research budget that covers five entities × two attributes (10 checks) with explicit truncated-coverage reporting when a smaller limit is supplied, per-entity research fan-out with evidence attribution, and append-only `AnswerRecord` persistence through the fenced job ledger. `POST /chat` is the complete question → plan → execution → answer → durable record path; `GET /answers/:id` and `GET /answers?question=` read the original immutable record for verification. The LLM is confined to interpretation/planning; research, temporal checks, comparison, evidence validation and verdicts stay deterministic. `answer.status = answered` means every included claim is supported and every requested check was established; any rejected/unsupported claim, uncertain finding or truncated research coverage deliberately downgrades it to `partial`.

**Slice 9 (persistent change monitoring) is implemented and offline-verified.** It adds durable monitor definitions with typed immutable revisions (`created | schedule_policy | scope | baseline_lineage`), one baseline per subject × attribute × dimensions, per-monitor `monitor.schedule`/`monitor.run` jobs on the shared fenced ledger, overdue windows that record missed cadences without backfill, immutable `MonitorRun` outcomes with discrete certainty, scoped `/freshness` queries, and endpoint/API lifecycle (`create/revise/pause/resume/cancel`). Revalidation reuses `ResearchService` and the ADR-009 verdict ladder; failures are either ledger retries or inspectable `run_failed` history, never fabricated observations. External changes never rewrite historical statements, observations, answers or decisions.

Remaining (see `docs/architecture.md` §11): Slice 10 comprehensive evaluation is **partial** (134 golden cases including 15 monitoring cases, drift lock, metric report) with no holdout/baseline matrix or `docs/eval-results.md`; Slice 11 ops hardening is **partial** (fenced ledger, sweeper, replay, dead-letter endpoints exist; index rebuild, invariant checker, kill switch, deployment runbook do not). The eval still has one intentionally pending Slice 5 case, and the production vector leg remains explicitly not implemented.

**Evidence boundary — read before citing any green number.** The counts reported in this repo (302 unit tests, 133/133 executed eval cases, one pending) are results **produced by the assistant in this workspace**, not results independently run by a reviewer. They are **offline evidence only**. The eval/research providers are fakes or scripts (`provider basis MOCKED`, `semantic quality NOT MEASURED`, `scripted_fake` vectors); they prove plumbing, guard behaviour, transactional/fencing semantics and prompt-free routing, **not** real-provider accuracy. `npm run test:integration` has **not been run**: it is destructive (it wipes the Neo4j database except `:SchemaVersion`) and requires explicit approval plus a disposable target. `test/integration/monitoring.test.ts` is written and type-checked but not executed; it covers the real Neo4j pause/commit race. Real Brave search is unavailable without `BRAVE_SEARCH_API_KEY`, no production LLM adapter is configured, and no real embedding model is wired in. To reproduce independently: `npm ci && npx tsc --noEmit && npm run build && npm run test:unit && npm run eval`; for real-store verification, first provision a disposable database and only then run `npm run test:integration`.

## Prerequisites
- Node ≥ 20 · Docker with compose (image pinned: `neo4j:5.26.0-community` + APOC)

## One-command dev
```bash
npm install
npm run db:up        # starts Neo4j, waits for healthcheck
npm run dev          # runs migrations, serves on :3000, starts the sweeper
```

## Endpoints
- `POST /episodes` `{sessionId, text, role?, messageId?, tz?, occurredAt?}` → `{episodeId, created, jobId}`
  - Identity contract: `messageId` wins; otherwise content-addressed. Without `messageId`, byte-identical resends are idempotent re-deliveries of one turn; genuinely identical repeated turns need a `messageId`.
- `GET /recall?date=2026-11-03&tz=Europe/Lisbon` → verbatim turns + `interpretedAs` echo (UTC bounds; DST-aware)
- `GET /search?q=HubSpot`
- `POST /chat` `{question, tz?, entityNames?, limits?}` → plan, flow result and persistence receipt; the produced answer is enqueued as a fenced immutable record.
- `POST /answers` — manual/imported record enqueue only; not the agent answer path.
- `GET /answers/:id` · `GET /answers?question=…` → original immutable answer for verification.
- `GET /research/status` · `POST /research` `{entity, attribute, dimensions?}` → fenced research enqueue (requires `BRAVE_SEARCH_API_KEY`).
- `POST /monitors` · `GET /monitors` · `GET /monitors/:id` · `POST /monitors/:id/revise|pause|resume|cancel` — durable monitor lifecycle.
- `GET /monitors/:id/runs|latest|changes` · `GET /freshness?subjectId=&attribute=&dimensions=&monitorId?=` — scoped history and evidence-backed freshness.
- `GET /health` · `GET /jobs/dead` · `GET /jobs/:id` (job status and whether its answer is actually readable) · `POST /jobs/:id/redrive`
- `/chat` returns a **queued** receipt (`durable: false`); `GET /answers/:id` only succeeds after the fenced worker commits. A follow-up verification request uses only a committed answer from the answer store, never a pending job.

## Tests
```bash
npm run test:unit          # offline (tz math, id hashing, extraction guards, job fencing)
npm run test:integration   # boots pinned Neo4j; suite is serialized cross-process (Community edition = one DB)
npm run eval              # offline eval harness: golden cases, drift check, exits non-zero on failure
npm run eval:bless         # re-lock eval/fixtures.lock.json after adding/changing golden cases
```
`npm run eval` runs the extraction cases on a fake provider; the report prints `provider basis MOCKED · semantic quality NOT MEASURED` and never presents those numbers as model quality. Reasoning/research cases use scripted providers through the real flow logic; scripted vectors are labelled `scripted_fake` and do not prove production semantic retrieval.
The claim race is a hard gate: 8 racing workers × 24 jobs → exactly-once claim; stale-generation completion, stale output writes, and provisional promotion/reaping are all covered; concurrent-ingest `(sessionId, seq)` uniqueness is covered.

**No CI checks are reported.** There is no `.github/workflows` configuration in this repo, so no push/PR has an independently executed build/unit/eval check attached to it. The counts above come only from assistant-run commands in the implementation workspace; treat them as local evidence, not CI verification.

## Configuration
Copy `.env.example` → `.env`. Pinned `dbms.index.fulltext.eventually_consistent=false` (ADR-011) — do not enable eventual consistency. `JOB_LEASE_SECONDS`, `JOB_MAX_ATTEMPTS` tune the ledger. Migrations: `npm run db:migrate` (idempotent; safe to re-run).

## Layout
`src/core` contracts-ish primitives · `src/interfaces` neo4j driver factory · `src/memory` stores/migrations · `src/ingestion` ingest + outbox · `src/jobs` ledger + replay · `src/api` HTTP surface · `test/integration` (lock-serialized suites).
