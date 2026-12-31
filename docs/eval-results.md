# Minimi Evaluation Results

> Generated from local eval runs. Evidence is limited to the classes recorded below. No real-provider or cold/warm production numbers are fabricated.

## Reproducibility

- Commit: `0fc6b25a5d8ce6b0bf5b72fae8f578ff253e4d47`
- Generated: 2026-12-31T15:38:00.511Z
- Dataset version: datasets-v1
- Dev dataset hash: `ee14cf993096cfaf573dd0b84b1b2fe10dfcec3077fd669358c8520be4acacae`
- Dev lock hash: `5b4b4fe4c0941b0bc14e1bb1e516bde60e6fb3cbaef672dc79c1d40eec66d038`
- Holdout dataset hash: `c76ea2b5dc49c402b3eb6de6d4ff5781c4298be3a50bbb9643fecc2465658ed4`
- Holdout lock hash: `27867e0b41fa59160e6e6abbc4e39d55e0c4bbeb182601dfe6a44d3b16d8c6af`
- Qrels: ablation-and-holdout-v1 (`481c09fecb1445c9671e4abf91a65e3ec15240215d5207ef17748537a04f04b7`)
- Runtime: node Windows 11 Home Single Language win32/x64
- Evidence classes: deterministic_tests, scripted_retrieval, offline_golden, holdout, real_embeddings, neo4j_integration, real_provider_research
- Methodology: coldVsWarm=not_measured_in_m1; providerNondeterminism=not_measured_in_m1

## Dev suite summary

- Cases: 154 total | executed 154 (pass 154, fail 0) | pending 0
- Run status: COMPLETE
- Challenge: COMPLETE (A/B/C executed 5/5)
- Provider cost: $0.008445 measured

## Key metrics (dev)

| Metric | Value |
|---|---:|
| temporal_correctness | 100.00% |
| correction_temporal_correctness | 100.00% |
| citation_validity (case pass-rate, structural tag; not citation precision) | 100.00% |
| evidence_span_validity (mean exact-span fraction) | 100.00% |
| verdict_accuracy | 100.00% |
| entity_grounding | 100.00% |
| retrieval_recall_at_k (gate) | 100.00% |
| IR recall@5 (qrels) | 50.00% |
| IR MRR | 73.81% |
| IR nDCG@5 | 42.52% |
| false_no_change safety violations | 0 |
| false_verified_unchanged violations | 0 |
| false_merge violations | 0 |
| latency p50 / p95 / max (ms) | 2.15 / 13.93 / 28.56 |

## Baseline matrix (A-E, scripted/offline ablation)

Evidence class: scripted_retrieval/offline_golden. Scripted vectors prove plumbing/accounting, not real semantic embedding quality.

| Config | Legs | Status | Recall@5 | MRR | nDCG@5 | Pass | Notes |
|---|---|---:|---:|---:|---:|---:|---|
| abl-a-fulltext-only | fulltext | pass | 0.125 | 0.25 | 0.09502344167898356 | true | mean over groups: abl, abl2, abl3, abl4 |
| abl-b-graph-only | graph | pass | 0.5 | 0.5 | 0.46492967496304927 | true | mean over groups: abl, abl2, abl3, abl4 |
| abl-c-vector-only | vector | pass | 0.375 | 0.75 | 0.38009376671593426 | true | mean over groups: abl, abl2, abl3, abl4 |
| abl-d-graph-fulltext | graph+fulltext | pass | 0.5 | 0.5 | 0.46492967496304927 | true | mean over groups: abl, abl2, abl3, abl4 |
| abl-e-full-hybrid | graph+fulltext+vector | pass | 1 | 0.5833333333333333 | 0.720783718724691 | true | mean over groups: abl, abl2, abl3, abl4 |

- Best individual leg recall@5 (A/B/C only): 0.5 (abl-b-graph-only)
- Best ablation recall@5 overall (A-E, includes combined D): 1
- Hybrid (E) advantage over best individual single leg: 0.5
- Hybrid >= every individual single leg (recall@5): true
- Note: D (graph+fulltext) is a combined ablation, not a single leg. The hybrid-vs-single-leg threshold compares E to A/B/C only; conclusion is unchanged.
- Ablation groups aggregated above (mean recall@5/MRR/nDCG@5 per config): abl, abl2, abl3, abl4.

### Ablation per-leg analysis (relevant statements)

Positions are 1-based in each leg's raw ranking (`-` = absent from that leg; graph raw order is hop-then-id). Fused position is in the final result (`-` = not in final top-limit). Disposition explains each miss.

| Case | Relevant statement | Graph pos | Full-text pos | Vector pos | Fused pos | Disposition |
|---|---|---:|---:|---:|---:|---|
| abl-a-fulltext-only | st-abacus-ledger | - | - | - | - | neverRetrieved |
| abl-a-fulltext-only | st-abacus-spend | - | - | - | - | neverRetrieved |
| abl-b-graph-only | st-abacus-ledger | 2 | - | - | 2 | retrieved |
| abl-b-graph-only | st-abacus-spend | 3 | - | - | 3 | retrieved |
| abl-c-vector-only | st-abacus-ledger | - | - | - | - | neverRetrieved |
| abl-c-vector-only | st-abacus-spend | - | - | 1 | 1 | retrieved |
| abl-d-graph-fulltext | st-abacus-ledger | 2 | - | - | 2 | retrieved |
| abl-d-graph-fulltext | st-abacus-spend | 3 | - | - | 3 | retrieved |
| abl-e-full-hybrid | st-abacus-ledger | 2 | - | - | 3 | retrieved |
| abl-e-full-hybrid | st-abacus-spend | 3 | - | 1 | 2 | retrieved |
| abl2-a-fulltext-only | st-g2-graphdoc | - | - | - | - | neverRetrieved |
| abl2-a-fulltext-only | st-g2-vecdoc | - | - | - | - | neverRetrieved |
| abl2-b-graph-only | st-g2-graphdoc | 2 | - | - | 2 | retrieved |
| abl2-b-graph-only | st-g2-vecdoc | - | - | - | - | neverRetrieved |
| abl2-c-vector-only | st-g2-graphdoc | - | - | - | - | neverRetrieved |
| abl2-c-vector-only | st-g2-vecdoc | - | - | 1 | 1 | retrieved |
| abl2-d-graph-fulltext | st-g2-graphdoc | 2 | - | - | 2 | retrieved |
| abl2-d-graph-fulltext | st-g2-vecdoc | - | - | - | - | neverRetrieved |
| abl2-e-full-hybrid | st-g2-graphdoc | 2 | - | - | 3 | retrieved |
| abl2-e-full-hybrid | st-g2-vecdoc | - | - | 1 | 4 | retrieved |
| abl3-a-fulltext-only | st-g3-rmain | - | - | - | - | neverRetrieved |
| abl3-a-fulltext-only | st-g3-slex | - | 1 | - | 1 | retrieved |
| abl3-b-graph-only | st-g3-rmain | 6 | - | - | - | displacedOrReorderedByFusion |
| abl3-b-graph-only | st-g3-slex | - | - | - | - | neverRetrieved |
| abl3-c-vector-only | st-g3-rmain | - | - | 6 | - | displacedOrReorderedByFusion |
| abl3-c-vector-only | st-g3-slex | - | - | 7 | - | displacedOrReorderedByFusion |
| abl3-d-graph-fulltext | st-g3-rmain | 6 | - | - | - | displacedOrReorderedByFusion |
| abl3-d-graph-fulltext | st-g3-slex | - | 1 | - | - | displacedOrReorderedByFusion |
| abl3-e-full-hybrid | st-g3-rmain | 6 | - | 6 | 1 | retrieved |
| abl3-e-full-hybrid | st-g3-slex | - | 1 | 7 | 2 | retrieved |
| abl4-a-fulltext-only | st-g4-hist | - | - | - | - | neverRetrieved |
| abl4-a-fulltext-only | st-g4-vec | - | - | - | - | neverRetrieved |
| abl4-b-graph-only | st-g4-hist | 2 | - | - | 1 | retrieved |
| abl4-b-graph-only | st-g4-vec | - | - | - | - | neverRetrieved |
| abl4-c-vector-only | st-g4-hist | - | - | - | - | neverRetrieved |
| abl4-c-vector-only | st-g4-vec | - | - | 2 | 1 | retrieved |
| abl4-d-graph-fulltext | st-g4-hist | 2 | - | - | 1 | retrieved |
| abl4-d-graph-fulltext | st-g4-vec | - | - | - | - | neverRetrieved |
| abl4-e-full-hybrid | st-g4-hist | 2 | - | - | 2 | retrieved |
| abl4-e-full-hybrid | st-g4-vec | - | - | 2 | 3 | retrieved |

## Threshold checks (predeclared)

| Check | Status | Actual | Expected | Detail |
|---|---:|---:|---|---|
| citation_precision | not_measured | n/a | >= 0.95 | Not measured. citation_precision requires support judgments (cited evidence supports its claim). Existing citation_validity cases/scores measure exact-span/structural validity, not semantic support. |
| evidence_span_validity | pass | 1 | == 1 | Mean exact source-span match fraction=1.0000 (deterministic structural check; not semantic support). |
| false_verified_unchanged | pass | 0 | == 0 | 0 monitor false-verified-unchanged safety violation(s). |
| temporal_correctness | pass | 1 | >= 0.95 | temporal_correctness pass-rate=1.0000. |
| hybrid_recall_at5_advantage_dev | pass | 0.5 | >= 0.05 (dev) | hybrid (E) recall@5 advantage over best individual single leg (A/B/C)=0.5000. D is combined, not a single leg; threshold unchanged. |
| holdout_recall_at5_regression | inconclusive | -0.5 | dev-holdout delta <= 0.02 | dev mean recall@5=0.5000, holdout mean recall@5=1.0000, delta=-0.5000, holdout IR cases=3. INCONCLUSIVE: too few holdout IR cases for a reliable regression claim. |

Overall: INCONCLUSIVE/NOT_MEASURED (no failures, but not fully passing)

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
- Citation precision (support/entailment) is not measured; existing citation_validity signals are structural/exact-span, not semantic support.
