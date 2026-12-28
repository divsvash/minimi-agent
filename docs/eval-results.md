# Minimi Evaluation Results

> Generated from local eval runs. Evidence is limited to the classes recorded below. No real-provider or cold/warm production numbers are fabricated.

## Reproducibility

- Commit: `f695ac8294b0f4d8626b4706e904f55e8402bac5`
- Generated: 2026-12-28T19:04:59.441Z
- Dataset version: datasets-v1
- Dev dataset hash: `ee14cf993096cfaf573dd0b84b1b2fe10dfcec3077fd669358c8520be4acacae`
- Dev lock hash: `a0dc0595b791b7cd4c3e483a0956e4369bee769273bda46e86700504927db940`
- Holdout dataset hash: `c76ea2b5dc49c402b3eb6de6d4ff5781c4298be3a50bbb9643fecc2465658ed4`
- Holdout lock hash: `27867e0b41fa59160e6e6abbc4e39d55e0c4bbeb182601dfe6a44d3b16d8c6af`
- Qrels: ablation-and-holdout-v1 (`f82a1e15f145d6e36845df32f2641a3e1e84b26d560f8fb50cb459d5133a774a`)
- Runtime: node Windows 11 Home Single Language win32/x64
- Evidence classes: deterministic_tests, scripted_retrieval, offline_golden, holdout, real_embeddings, neo4j_integration, real_provider_research
- Methodology: coldVsWarm=not_measured_in_m1; providerNondeterminism=not_measured_in_m1

## Dev suite summary

- Cases: 139 total | executed 138 (pass 138, fail 0) | pending 1
- Run status: INCOMPLETE
- Challenge: COMPLETE (A/B/C executed 5/5)
- Provider cost: $0.008445 measured

## Key metrics (dev)

| Metric | Value |
|---|---:|
| temporal_correctness | 100.00% |
| correction_temporal_correctness | 100.00% |
| citation_validity (proxy) | 100.00% |
| verdict_accuracy | 100.00% |
| entity_grounding | 100.00% |
| retrieval_recall_at_k (gate) | 100.00% |
| IR recall@5 (qrels) | 70.00% |
| IR MRR | 62.50% |
| IR nDCG@5 | 52.40% |
| false_no_change safety violations | 0 |
| false_verified_unchanged violations | 0 |
| false_merge violations | 0 |
| latency p50 / p95 / max (ms) | 1.87 / 10.36 / 31.44 |

## Baseline matrix (A-E, scripted/offline ablation)

Evidence class: scripted_retrieval/offline_golden. Scripted vectors prove plumbing/accounting, not real semantic embedding quality.

| Config | Legs | Status | Recall@5 | MRR | nDCG@5 | Pass | Notes |
|---|---|---:|---:|---:|---:|---:|---|
| abl-a-fulltext-only | fulltext | pass | 0 | n/a | 0 | true |  |
| abl-b-graph-only | graph | pass | 1 | 0.5 | 0.6199062332840657 | true |  |
| abl-c-vector-only | vector | pass | 0.5 | 1 | 0.7601875334318685 | true |  |
| abl-d-graph-fulltext | graph+fulltext | pass | 1 | 0.5 | 0.6199062332840657 | true |  |
| abl-e-full-hybrid | graph+fulltext+vector | pass | 1 | 0.5 | 0.6199062332840657 | true |  |

- Hybrid advantage over best single-leg recall@5: 0
- Hybrid >= every single leg (recall@5): true

## Threshold checks (predeclared)

| Check | Status | Actual | Expected | Detail |
|---|---:|---:|---|---|
| citation_precision_proxy_citation_validity | pass | 1 | >= 0.95 | citationValidity pass-rate=1.0000 (deterministic structural proxy, not semantic entailment). |
| evidence_span_validity | not_measured | n/a | == 1 | No dedicated evidence-span-validity aggregate metric wired into EvalMetrics; fixture-level span checks exist but are not aggregated as this named metric. |
| false_verified_unchanged | pass | 0 | == 0 | 0 monitor false-verified-unchanged safety violation(s). |
| temporal_correctness | pass | 1 | >= 0.95 | temporal_correctness pass-rate=1.0000. |
| hybrid_recall_at5_advantage_dev | fail | 0 | >= 0.05 (dev) | hybrid recall@5 advantage over best single leg=0.0000. |
| holdout_recall_at5_regression | inconclusive | -0.30000000000000004 | dev-holdout delta <= 0.02 | dev mean recall@5=0.7000, holdout mean recall@5=1.0000, delta=-0.3000, holdout IR cases=3. INCONCLUSIVE: too few holdout IR cases for a reliable regression claim. |

Overall: FAIL

## Holdout

- Cases: 5 total | executed 5 (pass 5, fail 0) | pending 0
- IR recall@5: 1
- IR MRR: 1
- Temporal correctness: 1
- Citation validity: n/a
- Safety violations (false_no_change): 0

## Limits / not measured

- Real embedding model quality: not measured (scripted/fake vectors only for ablation).
- Real-provider extraction/research semantic quality: not measured.
- Neo4j integration/index behavior: not measured by this offline eval run.
- Cold/warm production latency: not measured.
- Evidence-span-validity aggregate named metric is not wired into EvalMetrics (fixture checks exist; aggregate reported as not measured).
