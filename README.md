# Minimi

Persistent agent memory as a temporal knowledge graph — not a chat log with a vector index.

Minimi is an experimental system for maintaining reliable long-term memory for conversational
agents. Storing conversation history is not the same as maintaining memory: a useful memory
system must preserve what was claimed, whom or what it concerns, when it was valid, where it
came from, how it changed, and why a later answer should be trusted. Minimi treats those
questions as a storage and correctness problem — transactional persistence, provenance,
identity resolution, temporal validity, and fenced background work — rather than as a
prompt-history or similarity-search problem.

**Status: experimental research/engineering prototype.** The core paths (ingestion,
extraction, resolution, retrieval, reasoning, monitoring, durable jobs) are implemented and
tested against unit tests and a real Neo4j integration suite. Evaluation thresholds are not
all met (see [Evaluation](#evaluation-and-current-results)), real local providers have been
exercised for embedding/extraction measurement with disappointing extraction results (see
[`docs/real-provider-results.md`](docs/real-provider-results.md)), no hosted provider has
been exercised, and no public deployment has been rehearsed. Do not read this as
production-ready software.

## The problem

Ordinary conversation history fails as memory in specific, structural ways:

- **History is not claims.** A transcript records that words were said; it does not say which
  extracted statements they support, or whether a later answer is actually grounded in them.
- **Similarity is not identity.** Embedding proximity suggests candidate entity matches. It
  cannot, by itself, establish that two mentions are the same entity.
- **Facts expire.** "The price is $49" was true in November and false in December. Retrieval
  without validity intervals and transaction-time bounds serves stale statements as current.
- **Corrections are not overwrites.** Rewriting a node destroys the audit trail of what was
  believed, when, and why it changed — exactly what later verification needs.
- **Retrieved is not verified.** Returning top-k similar chunks is not an answer. A verified
  answer cites evidence, surfaces conflicts, and downgrades itself when support is partial.

Minimi's model keeps these distinctions explicit in the data model:

| Distinction | Representation |
|---|---|
| Claim vs. evidence | `:Statement` nodes (polarity, modality, authority, confidence, bitemporal bounds) linked to exact-span `:Evidence` with episode provenance |
| Entity vs. match | `:Entity` identity changed only by explicit, authorized, auditable merge/split events — similarity only proposes candidates |
| Fact vs. validity | Valid-time and recorded-time intervals on statements; corrections supersede, retractions retract, nothing is overwritten |
| External fact vs. assertion | `:Observation` + `:Capture` records for fetched reality, kept immutable and separate from user-asserted statements |
| Retrieved vs. verified | Answers are append-only records built by deterministic flows; unsupported claims downgrade the answer to `partial` |

## System model and invariants

These are load-bearing design decisions, enforced in code rather than merely documented:

- **Neo4j is the only authoritative store.** Episodes, statements, evidence, entities,
  observations, jobs, and answers all live in one transactional graph. The architecture
  requires no Redis, message broker, or separate vector database: vectors are a versioned
  Neo4j native index, jobs are rows in a Neo4j ledger, scheduling state is durable in the
  store. Consequence: atomicity is achievable across memory writes and job enqueue, because
  they share one transaction — and there is exactly one place to back up, migrate, and check
  invariants.
- **Statements and observations are immutable; change is append-only.** Corrections append
  lifecycle events and supersession edges; the previous statement remains queryable as
  historical state. Consequence: as-of queries ("what did we believe on 3 November?") are
  reproducible, and current-state queries filter by validity at read time.
- **Evidence and provenance are mandatory.** A statement cannot exist without supporting
  evidence spans traced to originating episodes; external claims trace to captures of actual
  fetches. The invariant checker (`npm run memory:check`) enforces this mechanically.
- **Similarity never authorizes a merge.** Embedding and name similarity generate
  entity-resolution candidates for a resolution service; identity changes require explicit
  authorization (remembered human decisions, exact-alias rules) and are reversible via
  planned splits with reassignment. Consequence: a false merge is a governed, auditable,
  undoable event — not a side effect of a cosine threshold.
- **Background work is fenced.** The job ledger claims work under a monotonic
  `claimGeneration`; every durable output commits only in the transaction that re-validates
  ownership (status, generation, lease). Child jobs enqueue transactionally in the same
  commit. Idempotency keys supplement fencing; they do not replace it. Consequence: a stale
  or duplicated worker commits nothing, even after its lease is reclaimed by another worker.
- **Retrieval is multi-leg with centralized temporal filtering.** Vector, full-text, and
  graph legs run in parallel and fuse by Reciprocal Rank Fusion; the store layer injects the
  as-of temporal filter into every leg so callers cannot forget it. Consequence: no single
  similarity signal decides what the agent remembers, and stale or superseded statements are
  excluded by construction rather than by per-call-site discipline.
- **Unknown is reported as unknown.** Missing denominators in evaluation metrics are `null`,
  not zero; insufficient evidence yields `insufficient_evidence` verdicts, not fabricated
  observations; answers with unsupported claims are `partial`. Consequence: the system's
  outputs distinguish "verified", "failed", "inconclusive", and "not measured" — especially
  where a green-looking number would be misleading.

## Architecture

Minimi is a modular TypeScript monolith. One process serves the HTTP API, runs migrations on
startup, and hosts the fenced worker, sweeper, and monitor due-scan alongside it. All durable
state is in Neo4j.

```mermaid
flowchart TD
    client[Client / API consumer] --> api[HTTP API<br/>src/api]
    api --> ingest[Ingestion<br/>episode + outbox job, atomic]
    ingest --> neo4j[(Neo4j<br/>authoritative store)]
    ledger[Job ledger<br/>fenced claims, sweeper, replay] <--> neo4j
    worker[Worker handlers] --> ledger
    worker --> extract[Extraction<br/>provider → validated candidates]
    extract --> neo4j
    worker --> research[Research<br/>bounded fetch → observations/captures]
    research --> neo4j
    worker --> monitors[Monitoring<br/>schedules, runs, freshness]
    monitors --> ledger
    resolve[Entity resolution<br/>candidates → authorized merges/splits] --> neo4j
    api --> retrieve[Hybrid retrieval<br/>vector + full-text + graph, RRF]
    retrieve --> neo4j
    api --> reason[Reasoning flows<br/>router / bounded planner / executor]
    reason --> retrieve
    reason --> answers[Append-only answer records]
    answers --> neo4j
```

Main components:

- **API** (`src/api`) — Express surface for ingestion, recall, search, chat/answers, research
  enqueue, monitor lifecycle, freshness, job status/dead-letters, and admin operations.
- **Ingestion** (`src/ingestion`) — idempotent episode writes (upstream `messageId` wins;
  content-addressed fallback) committed atomically with the initial extraction job.
- **Job ledger** (`src/jobs`) — durable Neo4j-backed queue: fenced claiming and output
  commits, provisional outputs with promotion/reaping, sweeper for expired leases, replay
  reconciler for legacy/partial data. ADR-010 specifies the protocol.
- **Extraction** (`src/extraction`) — episode → provider → schema-validated candidates →
  exact-span evidence + statements + mention-scoped entities, committed only inside the job
  fence. The production path has no LLM adapter wired (see Limitations), so without one,
  extraction jobs dead-letter explicitly rather than being faked.
- **Resolution** (`src/resolution`) — blocking and candidate generation, review queue
  semantics, explicit merge/split plans as auditable events.
- **Retrieval & synthesis** (`src/retrieval`, `src/synthesis`) — three legs (Neo4j vector
  index, full-text, graph expansion) fused with RRF under centralized as-of filters;
  synthesis carries citations and certainty language.
- **Reasoning** (`src/reasoning`) — deterministic router first; an LLM planner, when
  configured, is bounded (≤8 steps, closed operation set, validated output, no replanning
  loop). Flows produce answers persisted as immutable records through the fenced ledger;
  `answer.status = answered` requires every claim supported, otherwise `partial`.
- **Research** (`src/research`) — bounded enqueue for remembered entities/attributes;
  deterministic structured extraction for `pricing.amount`, `software.version`,
  `hosting.cost`, `feature.availability`; four-verdict comparison (confirmed change,
  verified unchanged, no change found, insufficient evidence) grounded in observations.
- **Monitoring** (`src/monitoring`) — durable monitor definitions with immutable revisions,
  per-fact baselines, scheduled revalidation on the shared ledger, immutable run outcomes,
  scoped freshness queries.

The memory lifecycle end-to-end: ingest an episode (atomically with its outbox job) →
extract grounded statements → resolve entity mentions → embed asynchronously (derived,
rebuildable) → retrieve across legs under temporal bounds → answer with citations →
correct by supersession, or monitor by scheduled revalidation. Recovery is durable:
expired leases are swept and reclaimed under new generations, dead jobs are inspectable and
redrivable, indexes rebuild from statements, and invariants are checked mechanically.

## API authentication

Single-tenant, shared-secret bearer auth (no user accounts, RBAC, or OIDC):

- When `API_TOKEN` is set, every endpoint except `GET /`, `GET /live`, `GET /health`,
  `GET /ready`, and the data-free `GET /jobs/dead/ui` shell requires
  `Authorization: Bearer <API_TOKEN>` or `x-api-token: <API_TOKEN>`.
- Destructive admin endpoints (`POST /episodes/:id/tombstone`, `POST /jobs/:id/redrive`)
  additionally require `ADMIN_API_TOKEN` (Bearer or `x-admin-token`); unset disables them
  with 503. The admin token also authenticates general routes; `API_TOKEN` alone never
  authorizes admin actions.
- When `API_TOKEN` is unset the API is **unauthenticated — trusted local network only** —
  and the server prints a warning at startup. Never expose an instance configured that way
  beyond localhost/private networking. Probes: `/live` is liveness (process up);
  `/health` and `/ready` are readiness (503 with `deadLetters: null` when Neo4j is
  unreachable).

Key endpoints: `POST /episodes`, `GET /recall`, `GET /search`, `POST /chat`,
`POST /answers`, `GET /answers/:id`, `GET /answers?question=…`, `GET /research/status`,
`POST /research`, `POST /monitors` (+ `GET`, `/:id`, `/:id/revise|pause|resume|cancel`,
`/:id/runs|latest|changes`), `GET /freshness`, `GET /jobs/dead`, `GET /jobs/:id`.

## Implementation and technical stack

- **Language/runtime:** TypeScript (ESM, NodeNext), Node ≥20 (`engines`); Docker and CI pin
  Node 24. Build with `tsc`.
- **API:** Express 4, Zod 3 (request/schema validation; JSON bodies capped at 256kb).
- **Database:** Neo4j 5.26.0-community (pinned in `docker-compose.yml` and CI), APOC plugin
  required by the provisional-output promotion path, full-text indexes forced transactional
  (`dbms.index.fulltext.eventually_consistent=false`, ADR-011), native vector indexes.
- **Driver:** `neo4j-driver` 5.
- **Tests:** Node's built-in test runner via `tsx`; 388 unit tests + 70 Neo4j integration
  tests (serialized, disposable database). CI: GitHub Actions (`.github/workflows/ci.yml`).
- **Container:** multi-stage `node:24-alpine` Dockerfile; production stage installs
  production dependencies only and runs as the unprivileged `node` user.
- **Providers (adapters; local exercised, hosted not):** embedding adapters for hosted
  OpenAI-compatible `/v1/embeddings` and local Ollama `/api/embed`; an OpenAI-compatible LLM
  adapter (`LLM_*` env, also usable against local Ollama `/v1`) wired into extraction and
  reasoning behind the cost guard; Brave Search for research discovery. No provider is
  selected by default (see Limitations and [`docs/real-provider-results.md`](docs/real-provider-results.md)).

## Evaluation and current results

Full methodology and artifacts: [`docs/eval-results.md`](docs/eval-results.md)
(regenerated at commit `8fee061`) and [`docs/eval-plan.md`](docs/eval-plan.md).

Snapshot from that record — **overall: no threshold failures, but not fully passing** (citation precision unmeasured; holdout inconclusive):

| Metric | Result |
|---|---|
| Dev cases executed | 167/167 (0 pending, 0 failed) |
| Holdout cases executed | 5/5 |
| Temporal correctness | 100% |
| Evidence-span structural validity | 100% (exact-span match; not semantic entailment) |
| False verified-unchanged violations | 0 |
| IR recall@5 (qrels, dev mean incl. single-leg ablation variants) | 50% |
| **Hybrid recall@5 advantage** | **0.5 — PASS** (required ≥ 0.05; mean over four ablation corpus groups — the original saturated set, where the best leg already scored 1.0, plus three discriminative split-channel groups in which relevant statements are discoverable by different legs or displaced below single-leg cutoffs but fused into the hybrid top-5; scripted vectors throughout) |
| Holdout regression | **Inconclusive** (only 3 holdout IR cases; sample too small for a generalization claim) |
| Citation precision | **Not measured** (requires support judgments; existing citation-validity signals are structural) |

Successful execution of `npm run eval` does **not** mean thresholds passed: the plain command
reports case outcomes and exits 0, while the predeclared gate
(`--check-thresholds`) exits non-zero whenever a threshold fails. Ablation vectors are scripted fakes and
extraction/research providers in eval are mocked/scripted (`provider basis MOCKED`,
`semantic quality NOT MEASURED`): these results evidence plumbing, guard behaviour, and
accounting — not real-provider semantic quality. Thresholds are not tuned to manufacture a
hybrid advantage, and the holdout is never tuned against. Separately, a real-corpus
retrieval benchmark (88 generated statements, 34 labelled queries, production Neo4j legs,
real local embeddings — [`docs/retrieval-benchmark-results.md`](docs/retrieval-benchmark-results.md))
measures hybrid recall@5 0.941 vs 0.735 for the best single leg, with temporal/entity
constraints intact on entity-anchored queries; still small and templated, not production evidence.
An answer-correctness benchmark (production retrieval + synthesis with a real local LLM;
[`docs/answer-benchmark-results.md`](docs/answer-benchmark-results.md)) measures citation
validity/coverage, conflict abstention, and current-vs-historical distinction: temporal
answers distinguish periods 3/4, conflicts surface with abstention on disputed facts, and
abstention probes invent nothing — while paraphrase-sensitive claim validation still
rejects some correct claims (coverage 0.50) and judged citation precision is small-n/same-model-judge.

## Running locally

Prerequisites: Node ≥20 (24 recommended), Docker with Compose.

```bash
cp .env.example .env    # PowerShell: Copy-Item .env.example .env
npm ci
npm run db:up           # starts pinned Neo4j (+APOC), waits for healthcheck
npm run dev             # migrations, API on :3000, worker + sweeper
```

Then: `GET /` describes the service; `GET /health` / `GET /ready` are readiness probes;
`GET /live` is liveness.

Configuration notes:

- `docker-compose.yml` **requires** `NEO4J_PASSWORD` (env or `.env` file) — there is no
  default credential. The value in `.env.example` is a local-development placeholder also
  matched by the app's local defaults; for any deployed/shared instance, set a real secret,
  export it to the app process as well, and never reuse the placeholder.
- Full variable list (Neo4j, jobs, embeddings, research, tokens): [`.env.example`](.env.example).
- Set `API_TOKEN` before exposing the API beyond a trusted network; set
  `ADMIN_API_TOKEN` to enable tombstone/redrive.
- Without `BRAVE_SEARCH_API_KEY`, research enqueue returns 503 — no results are fabricated.
- Migrations run idempotently on startup (`npm run db:migrate` re-runs them); stop the stack
  with `npm run db:down`.

Tests and evaluation:

```bash
npm run test:unit        # offline unit tests (388)
npm run test:integration # DESTRUCTIVE to its target DB — disposable Neo4j only (69 tests)
npm run eval             # offline golden/holdout eval; drift-checked
npm run memory:check     # invariant checker against the running database
npm run rebuild:indexes  # rebuild derived indexes/embeddings (bounded, idempotent)
```

Container (verified locally: image builds, boots against disposable Neo4j, `/health` 200):

```bash
docker build -t minimi:local .
docker run --rm -p 3000:3000 \
  -e NEO4J_URI=bolt://host.docker.internal:7687 \
  -e NEO4J_USER=neo4j -e NEO4J_PASSWORD=<secret> -e API_TOKEN=<secret> \
  minimi:local
```
(`host.docker.internal` is the Windows/macOS spelling; on Linux use your host's reachable address.)

## Operational status and limitations

**Verified:** unit suite (388 pass, local); Neo4j integration suite (70/70 against disposable
pinned Neo4j, locally and in hosted CI runs `52979788895`/`52981749382` at `33ac971`, where
the unit step failed only on two fixture-drift tests — an EOL-lock issue since fixed via
`.gitattributes` `eol=lf` + re-blessed lock — and the eval step was skipped); a subsequent
hosted CI run on `bd45226` succeeded; container build and `/health` smoke test against
disposable Neo4j. These are local/hosted test outcomes, not deployment evidence.

**Not demonstrated:**

- **No public deployment rehearsal.** No Aura/production deploy has been executed. A
  clean-instance local rehearsal (migrations, auth, health/readiness, DB-outage recovery,
  offline backup/restore into a fresh instance, cold-start ~10–19s in-container) is recorded
  in the runbook — disposable-local evidence only. Production cold/warm latency is unmeasured.
- **Real embeddings work locally; production retrieval quality is still not established.**
  On the 88-statement benchmark corpus, hybrid recall@5 (0.941) beat the best single leg
  (vector, 0.735) with temporal/entity constraints intact — but the corpus is small,
  templated, and single-model; no hosted embedding provider has been measured (see
  [`docs/retrieval-benchmark-results.md`](docs/retrieval-benchmark-results.md)). With `qwen2.5-coder:3b` through the wired LLM adapter,
  extraction produced **0 accepted statements in 12 golden cases** (11 failed closed in
  validation, median 64s/call). After the candidate/2 contract, prompt, and bounded-repair
  changes, the same model accepts 12 statements across 12/25 expanded cases — yet
  gold-signature precision/recall remain 0 (framing divergence) and temporal cases still
  fail, so extraction *quality* remains undemonstrated; citation precision measured by a
  same-model judge is 5/12 (noisy, small-n). No hosted/explicit-key provider has
  been exercised; research discovery stays disabled without `BRAVE_SEARCH_API_KEY`. Details:
  [`docs/real-provider-results.md`](docs/real-provider-results.md).
- **Evaluation not fully passing:** hybrid advantage now passes on the multi-group ablation
  (0.5); holdout remains inconclusive and citation precision unmeasured.
- **Database-outage responsiveness.** During a Neo4j outage the process stays alive and readiness reports 503, but driver connection-pool acquisition can block ~60s per attempt (observed in rehearsal logs), so API responsiveness degrades until the database recovers — survival is not continued responsiveness.
- **Single-tenant security model.** Shared bearer tokens only — no RBAC, audit log, mTLS, or
  rate limiting; TLS termination is deployment infrastructure. Admin authorization is minimal
  by design scope.
- **Dependency audit:** `npm audit` currently reports one high-severity issue in `zod` 3.x
  (GHSA-mrhx-c7xc-m3w5); the only published fix is the breaking zod 4 line, so remediation is
  a deliberate major-version migration, not yet done. Request-body size is capped at 256kb
  meanwhile.
- **Privacy operations are mechanical, not certified:** tombstoning redacts episode text and
  retracts exclusively-evidenced statements append-only, but this is not a claim of full
  regulatory erasure compliance. APOC must be present in the Neo4j deployment for the
  provisional-output promotion path.

## Repository layout

```
src/api          HTTP surface and authentication boundary
src/ingestion    episode ingest + atomic outbox
src/jobs         fenced job ledger, worker, sweeper, replay
src/memory       Neo4j stores, migrations, tombstone, invariant checker
src/extraction   episode → statements/evidence extraction pipeline
src/resolution   entity candidates, authorized merges/splits
src/temporal     validity intervals, corrections, as-of projection
src/retrieval    vector/full-text/graph legs + RRF, synthesis
src/reasoning    router, bounded planner, executor, answer persistence
src/research     bounded discovery, observations/captures, verdicts
src/monitoring   durable monitors, scheduling, freshness
src/eval         golden/holdout harness, metrics, drift lock
test/integration real-Neo4j suites (disposable DB only)
```

## Further documentation

- [`DESIGN.md`](DESIGN.md) — one-page design summary
- [`docs/architecture.md`](docs/architecture.md) — authoritative architecture reference
  (source-of-truth hierarchy: architecture → ADRs → eval plan → code/tests)
- [`docs/decisions/`](docs/decisions/) — ADRs 001–013 (store, identity, fencing, evaluation)
- [`docs/eval-plan.md`](docs/eval-plan.md) — evaluation methodology and threshold definitions
- [`docs/eval-results.md`](docs/eval-results.md) — measured results, including failures
- [`docs/ops-runbook.md`](docs/ops-runbook.md) — local/container operation, backup/restore,
  dead letters, tombstone procedure
