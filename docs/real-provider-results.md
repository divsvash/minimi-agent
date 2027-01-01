# Real-provider measurement results

> Generated from local real-provider runs on 2026-12-31. These are **local-model**
> measurements (Ollama on this workstation), not hosted-provider evidence and not
> production semantic-quality claims. Scripted/fake-provider benchmarks remain in
> `docs/eval-results.md` and are not superseded by this file.

## Environment

- Host: Windows workstation, Ollama server 0.34.3 (`http://localhost:11434`)
- Embedding model: `nomic-embed-text` (768 dimensions, via the existing local adapter in `src/interfaces/embedding.ts`)
- Chat/extraction model: `qwen2.5-coder:3b` (Q4_K_M, via the new OpenAI-compatible adapter in `src/interfaces/llm.ts`, env `LLM_PROVIDER=ollama|openai-compatible`, `LLM_MODEL`, `LLM_ENDPOINT`, `LLM_TIMEOUT_MS`; default remains unconfigured)
- No hosted API keys were present in the environment (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `BRAVE_SEARCH_API_KEY` all unset — checked by name only). Hosted providers were **not** exercised.
- A `qwen2.5:7b-instruct` pull was attempted and did not complete within 30 minutes; a `qwen2.5:3b-instruct` pull was interrupted by a host restart. Neither result is reported here.

Reproduce:

```bash
EMBEDDING_PROVIDER=local EMBEDDING_MODEL=nomic-embed-text EMBEDDING_DIMENSIONS=768 \
EMBEDDING_ENDPOINT=http://localhost:11434 EMBEDDING_TIMEOUT_MS=120000 \
LLM_PROVIDER=ollama LLM_MODEL=qwen2.5-coder:3b LLM_ENDPOINT=http://localhost:11434/v1 \
LLM_TIMEOUT_MS=240000 npx tsx eval/realProvider.ts embeddings
LLM_PROVIDER=ollama LLM_MODEL=qwen2.5-coder:3b LLM_ENDPOINT=http://localhost:11434/v1 \
LLM_TIMEOUT_MS=240000 npx tsx eval/realProvider.ts extraction --out docs/real-provider-extraction.jsonl
npx tsx eval/realProvider.ts summary --out docs/real-provider-extraction.jsonl
```

(PowerShell: set the variables with `$env:NAME='value'` instead.)

## Embeddings: real vectors vs scripted vectors

Vector-only recall@5 over the four ablation corpora (tiny corpora, 3–12 statements each;
queries share vocabulary with relevant statements, so treat perfect scores accordingly),
plus full-hybrid recall@5 with the real vector leg substituted:

| Corpus | Real vector recall@5 | Scripted vector recall@5 | Real hybrid recall@5 |
|---|---:|---:|---:|
| abl (original) | 1.0 | 0.5 | 1.0 |
| abl2 (split-channel) | 1.0 | 0.5 | 1.0 |
| abl3 (displacement) | 1.0 | 0.0 | 1.0 |
| abl4 (temporal) | 1.0 | 0.5 | 1.0 |

Statement embedding wall time (sequential per-statement calls, warm model):
abl 1131ms/3, abl2 703ms/4, abl3 1404ms/12, abl4 435ms/4. First-ever embed call including
model load: ~5.2s. Interpretation: with a real embedding model the vector leg retrieves the
relevant statements in these small corpora; the scripted 3-dim vectors were deliberately
orthogonal, so the comparison shows the scripted ablation was measuring plumbing, while the
real leg carries semantic signal. These corpora are too small and too lexical to rank models
or to claim production retrieval quality.

## Extraction: real LLM through the production pipeline

12 golden extraction cases (`eval/golden/extr-*.json`) run through the production
`ExtractionService` (prompt, schema validation, exact-span/temporal/coherence validators,
all-or-nothing per episode) with the real local model. Per-case records:
`docs/real-provider-extraction.jsonl`. The script uses one provider attempt per case
(`maxProviderAttempts: 1`) to bound wall time; production wiring uses the service default
of 2 attempts, so production would retry retryable provider errors once more than this
measurement did — rejected candidates are not retryable and would fail identically.

| Outcome | Count |
|---|---:|
| Cases attempted | 12 |
| Succeeded (all candidates accepted) | 1 (the empty-extraction case → 0 statements) |
| Failed closed (nothing persisted) | 11 |
| Accepted statements total | **0** |

Failure classification (first matching validator category per case): evidence quote does not
exactly match the source span — 7 cases; response schema validation (missing `evidence`,
invalid polarity/object kind) — 4 cases. Validator rejections also cited temporal-bound
incoherence and decision-status/modality incoherence. This is the all-or-nothing design
working as intended — malformed extractions persist nothing — and it is also a clear
capability result: **this 3B coder model does not follow the extraction contract well enough
to produce a single accepted statement on these cases.**

Scored against gold labels: micro-precision **null** (0 accepted → denominator zero),
micro-recall **0/12 = 0**, matched 0.

Provider usage: 12 calls, 0 provider errors, 10,946 input tokens, 2,781 output tokens,
latency p50 64.2s / p95 140.2s / max 140.2s per call (local CPU inference), cost $0 metered
(local model; electricity/host time not counted).

## Citation precision (semantic support)

**Not measured in this run: null, not zero.** The measurement script LLM-judges every
accepted statement (supported/not by its cited quote), but zero statements were accepted, so
zero were judged. Citation precision remains unmeasured until a model produces accepted
statements to judge. (Exact-span structural validity is separately enforced by the validator
and remains 100% on accepted output by construction — that is not semantic support.)

## Deployed-container observation

In the deployment rehearsal the same model was driven through the containerized worker:
extraction attempts recurred at >60s each against a 120s job lease, producing lease-expiry
reclaim cycles (attempts counter reached 11 without dead-lettering in the observation
window). Deployments using slow providers must set `JOB_LEASE_SECONDS` above worst-case
provider latency (or provide lease renewal) — see the ops runbook rehearsal section.

## Extraction v2/v3: expanded dataset, prompt/contract/repair changes (2026-12-31)

The golden extraction dataset was expanded from 12 to 25 cases (`extr2-*`):
multi-statement episodes, relative/unresolved temporals, corrections, multi-negation,
ambiguous-reference abstention, span-derived vs span-ambiguous evidence, malformed
JSON/schema responses, and a repair round-trip case. The same cases run offline
(scripted responses, in the standard eval) and here with the real model.

Changes made after the v1 measurement, all preserving the validator/all-or-nothing rules:

- **Prompt `extract-prompt/2`**: closed predicate vocabulary listed explicitly;
  conservative temporal defaults (null bounds + `unknown` unless resolvable);
  explicit `object.kind` requirement.
- **Contract `candidate/2`**: evidence spans became optional. When the quote occurs
  exactly once its span is derived deterministically (supplied offsets are advisory);
  ambiguous quotes still require supplied spans that slice exactly to the quote.
  Persisted spans therefore always slice exactly to the quote — the guarantee is
  unchanged, only offset-counting (the dominant model failure) is removed.
- **Bounded repair**: one repair round feeds validation errors back to the model;
  the corrected output must pass the identical parser + validator. Unit-tested.

Measured with `qwen2.5-coder:3b` on all 25 cases (JSONL:
`docs/real-provider-extraction-v2.jsonl` = prompt/repair before span derivation;
`docs/real-provider-extraction-v3.jsonl` = final contract; v3 summarized here):

| Metric (v3) | Value |
|---|---:|
| Cases succeeded (all candidates accepted) | 12/25 |
| Accepted statements persisted | 12 |
| Gold-label matches (exact signature) | **0 / 27** |
| Micro-precision vs gold | 0 (12 accepted, 0 matched) |
| Micro-recall vs gold | 0 (0/27) |
| Citation precision (LLM-judged support) | 5/12 = 0.42 (same-model judge — unreliable, see below) |
| Failure classes | validator_rejection 11, schema_error 2, parse/provider 0 |

Interpretation matters more than the headline: post-change, the pipeline accepts
well-formed extractions with exact spans (including span-derived and repair-corrected
cases), but the model frames facts differently from the gold labels (e.g. subject
"Postgres" / predicate "use" / object "the new service" instead of gold subject "We" /
predicate "should use" / object "Postgres"), so exact-signature precision is 0 despite
13 of the accepted statements being recognizably about the right facts. The same-model
judge also disagrees with obvious support (e.g. "We decided to go with Attio" judged
unsupported), so judge precision here measures judge noise as much as extraction quality.
Temporal cases (relative weekday, unresolved) still failed validation with this model.
Extraction *quality* with a capable instruct/hosted model remains undemonstrated; what
improved measurably is **acceptance under the unchanged validator** (1/25 → 12/25 cases)
after removing offset-counting from the model's obligations.

A `qwen2.5:3b-instruct` pull was attempted for a second-model comparison and failed
(network EOF at ~18%, twice); hosted providers remain unexercised (no API keys in env).
The benchmark harness (`eval/realProvider.ts extraction`) is model-agnostic via
`LLM_*` env and resumable per case, so either can be dropped in unchanged.

## Bottom line

- Real embeddings: **work** with a local model; measured above with stated caveats.
- Real extraction: **wired** (adapter + cost guard + env configuration, unit-tested with
  mocked HTTP). With the available 3B coder model it went from 0 accepted statements
  (v1) to 12 accepted statements across 12/25 cases (v3, after prompt/contract/repair
  changes) — but gold-signature precision/recall are still 0 due to framing divergence,
  and temporal cases still fail. Semantic extraction quality with a capable
  instruct/hosted model remains undemonstrated.
- Citation precision: **measured at 5/12 (0.42) by a same-model LLM judge** in v3 —
  with only 12 judged statements and a judge that contradicts obviously-supported
  quotes, treat this as a noisy lower bound on judge+extractor quality combined,
  not as a reliable precision estimate. It was null in v1 (0 judged).
