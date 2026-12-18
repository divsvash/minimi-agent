# Slice 10 evaluation plan — M1 foundation

This document declares dataset, metric and reproducibility rules before retrieval experiments are run. It contains no benchmark results.

## Evidence classes

| Class | Establishes | Does not establish |
|---|---|---|
| Deterministic tests | Contract and invariant correctness | Semantic quality |
| Scripted retrieval | Retrieval plumbing and candidate accounting | Real vector quality |
| Offline golden evaluation | Performance on authored fixtures | Generalization |
| Holdout evaluation | Generalization to unseen fixtures, subject to sample size | Universal performance |
| Real embeddings | Actual embedding-model behavior | Answer correctness by itself |
| Neo4j integration | Actual database/index behavior | Retrieval superiority |
| Real-provider research | External research behavior | Ground truth by itself |

Every report must label its evidence class.

## Dataset versions

- Dev: `eval/golden`, lock `eval/fixtures.lock.json`.
- Holdout: `eval/holdout`, independent lock `eval/holdout.lock.json`.
- Judgments: `eval/qrels.json`, version `holdout-v1`.
- Manifest: `eval/datasets.json`.

Existing dev fixture bytes and identities are preserved. The loader may interpret missing dataset fields backward-compatibly without rewriting them.

## Qrels

Retrieval relevance is judged at **Statement** level. Citation relevance is judged at **Evidence** level. These units are never mixed.

Each qrel entry records:
- relevant ids and gains (2 primary, 1 supporting, 0 non-relevant),
- query category,
- temporal difficulty,
- entity-resolution difficulty.

No qrels means the metric is `null`, not zero.

## Retrieval budgets

- **Per-leg candidate budget**: maximum candidates each leg may return.
- **Total retrieval budget**: maximum candidates inspected/admitted across the whole configuration.

M2 must record actual counts for both. A multi-leg configuration must not silently inspect more candidates than a single-leg configuration.

Failure modes are reported separately:
- relevant candidate never retrieved,
- retrieved below cutoff,
- displaced/reordered by fusion,
- excluded by temporal constraints.

## Retrieval ablation accounting

A–E use one corpus, one candidate budget and one temporal gate. Two budgets are explicit:
- per-leg candidate budget: maximum candidates each leg may return,
- total retrieval budget: maximum unique candidates inspected/admitted across the configuration.

M2 records configured and actual counts for both. It records raw per-leg rankings, fused rankings and final rankings separately.

Failure modes are classified separately:
- relevant candidate never retrieved,
- retrieved below final cutoff,
- displaced/reordered by fusion,
- excluded by temporal constraints.

Scripted vectors are labelled `scripted_fake`; they prove accounting, not semantic retrieval quality. D and E use the same RRF policy so differences are attributable to legs, not fusion rules.

## Metric definitions

Authoritative definitions live in `src/eval/metricDefinitions.ts`.

Key distinctions:
- citation resolution rate ≠ citation precision,
- citation precision ≠ claim support,
- evidence-span validity is exact source-span matching,
- deterministic validation is structural/lexical, not semantic entailment.

## Predeclared thresholds

Set before holdout evaluation:
- citation precision ≥ 0.95,
- evidence-span validity = 1.0 on designated fixtures,
- false `verified_unchanged` = 0,
- temporal correctness ≥ 0.95,
- hybrid recall@5 advantage ≥ 0.05 on dev,
- holdout regression limit 0.02, qualified by paired per-query differences and bootstrap confidence intervals where sample size permits.

If the holdout has too few relevant queries, the result is **inconclusive**, not a pass.

## Reproducibility

Each report records commit SHA, dataset versions and hashes, qrels hash, lock hashes, runtime context, evidence classes, provider/model metadata, and methodology. Real-provider and cold/warm data are not fabricated; if unavailable, they are labelled not measured.
