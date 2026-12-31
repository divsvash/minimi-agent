# Minimi

Minimi is a conversational agent built around persistent memory rather than disposable chat history. It provides atomic episode ingestion, timezone-aware recall, full-text search, a fenced background job ledger, deterministic research/verification flows, and append-only answers that can be re-verified without rewriting history.
Start here: **[DESIGN.md](DESIGN.md)** (one page) Â· full reference: **[docs/architecture.md](docs/architecture.md)** Â· decisions: **[docs/decisions/](docs/decisions/)**

## Status: Slices 1-11 implemented (Slice 10 evaluation offline-complete with a FAILING hybrid-advantage threshold; Slice 11 ops hardening implemented locally). Verification snapshot at commit `33ac971` plus the uncommitted drift fix in this tree: 378 unit tests passing locally, 69/69 integration tests passing against disposable pinned Neo4j (also PASS in hosted CI runs 52979788895/52981749382, whose only failures were the two fixture-drift tests — root cause: lock hashes captured over Windows mixed-EOL bytes; fixed via `.gitattributes` eol=lf + re-blessed lock, hosted rerun pending push), eval 139 dev + 5 holdout cases executed (hybrid recall@5 advantage = 0 — threshold FAIL; holdout regression inconclusive; citation precision not measured — see `docs/eval-results.md`). No public deployment has been executed; CI is defined in `.github/workflows/ci.yml` and has two hosted runs (above); a rerun after the drift fix is pending push.

Working & tested: Episode persistence (verbatim, atomic with outbox job), idempotent ingest (upstream `messageId` preferred; content-addressed fallback), per-session sequence guard with `(sessionId, seq)` uniqueness, day-scoped tz-aware verbatim recall with "interpreted as" echo, synchronous full-text search, the Neo4j job ledger â€” fenced claiming, fenced output commits, provisional outputs, sweeper, replay reconciler â€” and, offline, the Slice 3 extraction pipeline (episode â†’ provider â†’ schema-validated candidates â†’ exact-span `Evidence` + `Statement` + mention-scoped `Entity`, committed only inside the job fence).

Slice 3 verification: `npx tsc --noEmit`, `npm run test:unit`, `npm run eval`, and the Neo4j integration suite. The eval's 22 extraction cases run against a **fake provider** and are labelled `provider basis MOCKED · semantic quality NOT MEASURED` — they prove span fidelity, guard behaviour, idempotency, transactional rollback and fencing, not that a real model extracts well. `test/integration/extraction.test.ts` has been run against disposable pinned Neo4j as part of the 69-test integration suite (`npm run test:integration`; destructive — disposable DB only). Still open from the Slice 3 design: real-provider semantic evaluation and aligning the extraction prompt with the closed predicate vocabulary. The embedding worker is implemented (async derived embeddings + `rebuild:indexes`).

**Vector retrieval status (explicit):** the production vector leg is **implemented but inactive until configured**. It uses a model/dimension-versioned Neo4j native vector index, compatible-model filtering, async derived embeddings and `consistency=strong` exclusion. Hosted and local adapter configurations exist; no provider or model is selected by default. Eval vector cases still use scripted fake vectors (`vectorBasis: scripted_fake`) and prove plumbing/accounting only, not semantic retrieval quality.

**Research extraction coverage (explicit):** deterministic structured extraction supports `pricing.amount`, `software.version`, `hosting.cost` and `feature.availability` from JSON-LD/meta markup with required fields (see `SUPPORTED_EXTRACTION_DOMAINS`). Unstructured pages fall back to an injected LLM only for scalar pricing/version values; hosting and feature availability require explicit markup. No price, date, currency or dimension is inferred from free text. Real discovery requires `BRAVE_SEARCH_API_KEY`; without it `/research` returns 503 rather than fabricated results.

Slices 4â€“7 (entity resolution, temporal corrections, hybrid retrieval/synthesis, external research) are implemented and offline-verified.

**Slice 8 (reasoning flows) is implemented and offline-verified.** It adds a deterministic router for Q1/Q4/Q6, a bounded validated DAG planner (â‰¤8 steps, closed operation set, no replanning loop), one shared topological executor, thin `recall` / `verifyAnswer` / `changeDetection` / `entityRecall` / `semantic` flows over that executor, historical entity discovery from recalled shortlist statements, a bounded research budget that covers five entities Ã— two attributes (10 checks) with explicit truncated-coverage reporting when a smaller limit is supplied, per-entity research fan-out with evidence attribution, and append-only `AnswerRecord` persistence through the fenced job ledger. `POST /chat` is the complete question â†’ plan â†’ execution â†’ answer â†’ durable record path; `GET /answers/:id` and `GET /answers?question=` read the original immutable record for verification. The LLM is confined to interpretation/planning; research, temporal checks, comparison, evidence validation and verdicts stay deterministic. `answer.status = answered` means every included claim is supported and every requested check was established; any rejected/unsupported claim, uncertain finding or truncated research coverage deliberately downgrades it to `partial`.

**Slice 9 (persistent change monitoring) is implemented and offline-verified.** It adds durable monitor definitions with typed immutable revisions (`created | schedule_policy | scope | baseline_lineage`), one baseline per subject Ã— attribute Ã— dimensions, per-monitor `monitor.schedule`/`monitor.run` jobs on the shared fenced ledger, overdue windows that record missed cadences without backfill, immutable `MonitorRun` outcomes with discrete certainty, scoped `/freshness` queries, and endpoint/API lifecycle (`create/revise/pause/resume/cancel`). Revalidation reuses `ResearchService` and the ADR-009 verdict ladder; failures are either ledger retries or inspectable `run_failed` history, never fabricated observations. External changes never rewrite historical statements, observations, answers or decisions.

Remaining (see `docs/architecture.md` §11): Slice 10 evaluation is **offline-complete with explicit limitations** (139 golden dev cases executed, 5 holdout executed, ablation A–E matrix + qrels/locks, `docs/eval-results.md`, threshold gate via `--check-thresholds` exits non-zero; overall eval status is **FAIL** because the hybrid recall@5 advantage threshold fails on scripted ablation [E ties B/D at recall@5=1.0, advantage 0], holdout regression is **inconclusive** on a small sample, and citation precision/support is **not measured**; evidence-span validity is measured as exact-span structural match). Slice 11 ops hardening is **implemented locally** (fenced ledger/sweeper/replay, dead-letter endpoints + UI, `rebuild:indexes` CLI, `memory:check` invariant checker, cost-guard/LLM kill-switch guard + tests, tombstone, `docs/ops-runbook.md`, Node 24 non-root Dockerfile with `API_TOKEN` authentication); **no public Aura/container deploy has been executed** and there is no real-provider/cold-warm evidence.

**Evidence boundary — read before citing any green number.** The counts reported in this repo (unit/eval test counts and eval case counts) are results **produced by the assistant in this workspace**, not results independently run by a reviewer, hosted CI results exist (runs 52979788895/52981749382) but predate the drift fix in this tree. Current snapshot at commit `33ac971` plus the uncommitted drift fix: 378 unit tests passing locally (hosted CI at `33ac971` reported 376 pass / 2 drift-test failures before the fix); 69/69 integration tests passing against disposable pinned Neo4j (run 2026-12-31; the suite is destructive — it wipes the target DB except `:SchemaVersion` — so disposable targets only); 139/139 golden dev eval cases executed (0 pending, 0 failed) and 5/5 holdout executed, with the hybrid-advantage threshold **FAIL** and holdout **inconclusive** (see `docs/eval-results.md`); do not cite the eval as passed overall. They are **offline/disposable-DB evidence only**. The eval/research providers are fakes or scripts (`provider basis MOCKED`, `semantic quality NOT MEASURED`, `scripted_fake` vectors); they prove plumbing, guard behaviour, transactional/fencing semantics and prompt-free routing, **not** real-provider accuracy. Real Brave search is unavailable without `BRAVE_SEARCH_API_KEY`, no production LLM adapter is configured, and no embedding provider/model is selected by default. To reproduce independently: `npm ci && npx tsc --noEmit && npm run build && npm run test:unit && npm run eval`; for real-store verification, first provision a disposable database and only then run `npm run test:integration`.

## Prerequisites
- Node â‰¥ 20 Â· Docker with compose (image pinned: `neo4j:5.26.0-community` + APOC)

## One-command dev
```bash
npm install
cp .env.example .env # required: compose has no default Neo4j password (local-dev placeholder value)
npm run db:up        # starts Neo4j, waits for healthcheck
npm run dev          # runs migrations, serves on :3000, starts the sweeper
```

## Endpoints
- `POST /episodes` `{sessionId, text, role?, messageId?, tz?, occurredAt?}` â†’ `{episodeId, created, jobId}`
  - Identity contract: `messageId` wins; otherwise content-addressed. Without `messageId`, byte-identical resends are idempotent re-deliveries of one turn; genuinely identical repeated turns need a `messageId`.
- `GET /recall?date=2026-11-03&tz=Europe/Lisbon` â†’ verbatim turns + `interpretedAs` echo (UTC bounds; DST-aware)
- `GET /search?q=HubSpot`
- `POST /chat` `{question, tz?, entityNames?, limits?}` â†’ plan, flow result and persistence receipt; the produced answer is enqueued as a fenced immutable record.
- `POST /answers` â€” manual/imported record enqueue only; not the agent answer path.
- `GET /answers/:id` Â· `GET /answers?question=â€¦` â†’ original immutable answer for verification.
- `GET /research/status` Â· `POST /research` `{entity, attribute, dimensions?}` â†’ fenced research enqueue (requires `BRAVE_SEARCH_API_KEY`).
- `POST /monitors` Â· `GET /monitors` Â· `GET /monitors/:id` Â· `POST /monitors/:id/revise|pause|resume|cancel` â€” durable monitor lifecycle.
- `GET /monitors/:id/runs|latest|changes` Â· `GET /freshness?subjectId=&attribute=&dimensions=&monitorId?=` â€” scoped history and evidence-backed freshness.
- `GET /live` (liveness) · `GET /health` / `GET /ready` (readiness: 503 with `deadLetters: null` when Neo4j is unavailable) · `GET /jobs/dead` · `GET /jobs/:id` (job status and whether its answer is actually readable) · `POST /jobs/:id/redrive`
- `/chat` returns a **queued** receipt (`durable: false`); `GET /answers/:id` only succeeds after the fenced worker commits. A follow-up verification request uses only a committed answer from the answer store, never a pending job.

## Tests
```bash
npm run test:unit          # offline (tz math, id hashing, extraction guards, job fencing)
npm run test:integration   # boots pinned Neo4j; suite is serialized cross-process (Community edition = one DB)
npm run eval              # offline eval harness: golden cases, drift check, exits non-zero on failure
npm run eval:bless         # re-lock eval/fixtures.lock.json after adding/changing golden cases
```
`npm run eval` runs the extraction cases on a fake provider; the report prints `provider basis MOCKED Â· semantic quality NOT MEASURED` and never presents those numbers as model quality. Reasoning/research cases use scripted providers through the real flow logic; scripted vectors are labelled `scripted_fake` and do not prove production semantic retrieval.
The claim race is a hard gate: 8 racing workers Ã— 24 jobs â†’ exactly-once claim; stale-generation completion, stale output writes, and provisional promotion/reaping are all covered; concurrent-ingest `(sessionId, seq)` uniqueness is covered.

**CI runs hosted on GitHub Actions.** Runs 52979788895 and 52981749382 at `33ac971`: `npm ci`, `tsc`, build PASS; unit tests FAIL (376 pass / 2 fail — both eval-drift tests, caused by fixture-lock hashes over Windows mixed-EOL bytes; fixed in this tree via `.gitattributes` `eol=lf` + re-blessed lock, hosted rerun pending push); integration against disposable pinned Neo4j PASS; eval step skipped after the unit failure. Local snapshots above are from this workspace, distinct from hosted results. The `--check-thresholds` gate is intentionally excluded from CI while it is FAIL (see `docs/eval-results.md`).

## Configuration
Copy `.env.example` â†’ `.env`. Pinned `dbms.index.fulltext.eventually_consistent=false` (ADR-011) â€” do not enable eventual consistency. `JOB_LEASE_SECONDS`, `JOB_MAX_ATTEMPTS` tune the ledger. Migrations: `npm run db:migrate` (idempotent; safe to re-run).

## Layout
`src/core` contracts-ish primitives Â· `src/interfaces` neo4j driver factory Â· `src/memory` stores/migrations Â· `src/ingestion` ingest + outbox Â· `src/jobs` ledger + replay Â· `src/api` HTTP surface Â· `test/integration` (lock-serialized suites).


