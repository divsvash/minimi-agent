# Minimi

Minimi is a conversational agent built around persistent memory rather than disposable chat history. Its first implementation provides atomic episode ingestion, timezone-aware recall, full-text search and a fenced background job ledger. 
Start here: **[DESIGN.md](DESIGN.md)** (one page) · full reference: **[docs/architecture.md](docs/architecture.md)** · decisions: **[docs/decisions/](docs/decisions/)**

## Status: Slices 1–7 implemented and offline-verified (Neo4j integration runs pending approval); Slices 8–11 planned

Working & tested: Episode persistence (verbatim, atomic with outbox job), idempotent ingest (upstream `messageId` preferred; content-addressed fallback), per-session sequence guard with `(sessionId, seq)` uniqueness, day-scoped tz-aware verbatim recall with "interpreted as" echo, synchronous full-text search, the Neo4j job ledger — fenced claiming, fenced output commits, provisional outputs, sweeper, replay reconciler — and, offline, the Slice 3 extraction pipeline (episode → provider → schema-validated candidates → exact-span `Evidence` + `Statement` + mention-scoped `Entity`, committed only inside the job fence).

Slice 3 verification is **offline only**: `npx tsc --noEmit`, `npm run test:unit`, `npm run eval`. The eval's 22 extraction cases run against a **fake provider** and are labelled `provider basis MOCKED · semantic quality NOT MEASURED` — they prove span fidelity, guard behaviour, idempotency, transactional rollback and fencing, not that a real model extracts well. `test/integration/extraction.test.ts` is written and type-checked but **has not been run — pending explicit approval** (it boots and wipes Neo4j; `npm run test:integration`). Still open from the Slice 3 design: embedding worker, aligning the extraction prompt with the closed predicate vocabulary, UI failure banner, and any real-provider evaluation.

**Vector retrieval limitation (explicit):** the production vector leg is **not implemented**. The infrastructure exists (model-pinned `StatementEmbedder`, embedding persistence, a Neo4j native vector index behind `VectorIndex`), but no real embedding model is wired into the application and no index lifecycle is enabled by default. Retrieval reports `vector: production vector leg is not implemented ...` when it is skipped. Eval vector cases use scripted fake vectors and are labelled `vectorBasis: scripted_fake · productionVectorImplemented: false`; they prove plumbing only, not real semantic retrieval.

**Research extraction coverage (explicit):** deterministic structured extraction supports `pricing.amount`, `software.version`, `hosting.cost` and `feature.availability` from JSON-LD/meta markup with required fields (see `SUPPORTED_EXTRACTION_DOMAINS`). Unstructured pages fall back to an injected LLM only for scalar pricing/version values; hosting and feature availability require explicit markup. No price, date, currency or dimension is inferred from free text. Real discovery requires `BRAVE_SEARCH_API_KEY`; without it `/research` returns 503 rather than fabricated results.

Slices 4–7 (entity resolution, temporal corrections, hybrid retrieval/synthesis, external research) are implemented and offline-verified. Remaining (see architecture.md §11): reasoning flows (8) · change monitoring (9) · comprehensive evaluation (10) · ops hardening (11).

## Prerequisites
- Node ≥ 20 · Docker with compose (image pinned: `neo4j:5.26.0-community` + APOC)

## One-command dev
```bash
npm install
npm run db:up        # starts Neo4j, waits for healthcheck
npm run dev          # runs migrations, serves on :3000, starts the sweeper
```

## Endpoints (Slice 1)
- `POST /episodes` `{sessionId, text, role?, messageId?, tz?, occurredAt?}` → `{episodeId, created, jobId}`
  - Identity contract: `messageId` wins; otherwise content-addressed. Without `messageId`, byte-identical resends are idempotent re-deliveries of one turn; genuinely identical repeated turns need a `messageId`.
- `GET /recall?date=2026-11-03&tz=Europe/Lisbon` → verbatim turns + `interpretedAs` echo (UTC bounds; DST-aware)
- `GET /search?q=HubSpot`
- `GET /health` · `GET /jobs/dead` · `POST /jobs/:id/redrive`

## Tests
```bash
npm run test:unit          # offline (tz math, id hashing, extraction guards, job fencing)
npm run test:integration   # boots pinned Neo4j; suite is serialized cross-process (Community edition = one DB)
npm run eval              # offline eval harness: golden cases, drift check, exits non-zero on failure
npm run eval:bless         # re-lock eval/fixtures.lock.json after adding/changing golden cases
```
`npm run eval` runs the extraction cases on a fake provider; the report prints `provider basis MOCKED · semantic quality NOT MEASURED` and never presents those numbers as model quality.
The claim race is a hard gate: 8 racing workers × 24 jobs → exactly-once claim; stale-generation completion, stale output writes, and provisional promotion/reaping are all covered; concurrent-ingest `(sessionId, seq)` uniqueness is covered.

## Configuration
Copy `.env.example` → `.env`. Pinned `dbms.index.fulltext.eventually_consistent=false` (ADR-011) — do not enable eventual consistency. `JOB_LEASE_SECONDS`, `JOB_MAX_ATTEMPTS` tune the ledger. Migrations: `npm run db:migrate` (idempotent; safe to re-run).

## Layout
`src/core` contracts-ish primitives · `src/interfaces` neo4j driver factory · `src/memory` stores/migrations · `src/ingestion` ingest + outbox · `src/jobs` ledger + replay · `src/api` HTTP surface · `test/integration` (lock-serialized suites).
