# Retrieval benchmark results (real corpus, production legs)

> Measured 2026-12-31 against a disposable Neo4j 5.26 instance with the production
> `RetrievalService` (Neo4j full-text index, native vector index, graph traversal, RRF
> fusion) and a real local embedding model (`nomic-embed-text`, 768d, via Ollama).
> Raw per-query data: `docs/retrieval-benchmark.json`. Reproduce with
> `eval/retrievalBenchmark.ts --wipe` (see its header; **destructive to the target DB** —
> point it only at a disposable instance). This complements, and does not replace, the
> scripted ablation in `docs/eval-results.md`: scripted vectors prove plumbing; this
> measures leg behaviour at corpus scale with real embeddings.

## Corpus and queries

- **Corpus:** 88 statements over 12 products (pricing, version, hosting, two features,
  one integration edge, one descriptive claim each; 4 products have a superseded old
  price), each with an episode and exact-span evidence, all embedded with the real model.
- **Queries:** 34 labelled queries in 5 categories, ground truth by construction:
  lexical exact-phrase (6), semantic paraphrase (8), entity-hop/shared-entity (6),
  temporal as-of (6 anchored + 2 deliberately unanchored probes), mixed
  entity-anchored paraphrase (6).
- **Protocol:** configurations A (full-text only), B (graph only), C (vector only),
  D (graph+full-text), E (full hybrid) under **equal budgets** (per-leg 20, limit 10,
  no total truncation); RRF k sensitivity at 10/60/120. recall@5 is from the fused
  top-5 of the limit-10 ranking.

## Results (mean over 34 queries)

| Config | R@1 | R@5 | R@10 | MRR | nDCG@5 | Median latency |
|---|---:|---:|---:|---:|---:|---:|
| A full-text only | 0.176 | 0.176 | 0.176 | 1.000* | 0.176 | 68ms |
| B graph only | 0.059 | 0.176 | 0.353 | 0.409 | 0.133 | 71ms |
| C vector only | 0.559 | 0.735 | 0.912 | 0.712 | 0.651 | 360ms |
| D graph+full-text | 0.235 | 0.353 | 0.529 | 0.606 | 0.310 | 147ms |
| **E hybrid (k=60, production)** | **0.853** | **0.941** | **0.971** | **0.929** | **0.909** | 404ms |

\* A's MRR averages over the 6 lexical queries it answers at rank 1; it retrieves
nothing relevant elsewhere (see per-category below). Treat single-leg MRR with care.

Hybrid advantage over the best single leg (vector): **+0.206 R@5, +0.294 R@1,
+0.217 MRR, +0.258 nDCG** — measurable improvement, driven by complementarity
(entity-hop and temporal-anchored categories), not by any one leg dominating.

Per-category recall@5:

| Category | A | B | C | D | E |
|---|---:|---:|---:|---:|---:|
| lexical | 1.00 | 0 | 1.00 | 1.00 | 1.00 |
| semantic | 0 | 0 | 1.00 | 0 | 1.00 |
| entity-hop (2-hop) | 0 | 0 | 0.67 | 0 | **1.00** |
| temporal (anchored) | 0 | 0 | 0.17 | 0 | **1.00** |
| temporal (unanchored probes) | 0 | 0 | 0 | 0 | 0 |
| mixed (entity+paraphrase) | 0 | 1.00 | 1.00 | 1.00 | 1.00 |

## Failure analysis (what the per-leg ranks show)

1. **Graph-only R@5 ≈ 0 on hop/temporal queries is structural, not a bug.** The graph
   leg ranks by hop distance (then id): all of an entity's own statements sit at rank 1,
   so at limit 5 the relevant statement (hop-2, or alphabetically late within hop-1)
   is displaced by same-hop noise even though it is retrieved (raw positions 12–18).
   The graph leg is a *candidate generator*; ordering within it is not relevance.
   Hybrid fusion rescues these cases via vector co-ranking (hop queries: relevant at
   graph pos 12–18 + vector pos 1–7 → fused pos 1–2).
2. **Temporal correctness holds under entity anchoring.** All 6 anchored temporal
   queries return the statement valid at as-of time in the hybrid top-5 (wrong-period
   statements from *other* products are the distractors surfaced, never the
   wrong-period statement of the queried product — the temporal gate excludes it in
   every configuration). The 2 unanchored probes fail in every configuration by design:
   neither the full-text indexed fields (`predicate`, `predicateQualifierJson`,
   `objectValue`) nor the embedding input (`predicate` + qualifiers + `objectValue`)
   contain the product name, so name-bearing queries cannot be scoped without
   entityIds. Production routing supplies entityIds; unanchored name queries are a
   known blind spot (see Limitations).
3. **Vector leg is name-blind for the same reason** (embedding input excludes subject
   identity, which lives on the Entity node as a hash id). It ranks by attribute
   semantics across products. Including subject names in embedding input would require
   an embedder change + input-version bump + rebuild; not done here — graph anchoring
   already covers the production path.
4. **RRF k is not a lever at this scale:** k=10/60/120 produce identical metrics
   (rank depths are small; co-ranked multi-leg hits dominate regardless). Production
   default k=60 (ADR-008) retained; no tuning change made.
5. **Latency:** vector-bearing configs pay the embedding call (~360ms median locally);
   hybrid median ~404ms vs 68–71ms for text/graph legs. On this hardware that is
   model-serving latency, not retrieval cost.

## Limitations

- 88 templated statements and 34 queries is larger than the scripted ablation by an
  order of magnitude, but still small and synthetic: product names/facts are invented,
  paraphrases are handwritten, and distractors are same-template siblings. It
  demonstrates leg complementarity and temporal/entity constraint behaviour; it does
  not establish production retrieval quality on real workloads.
- One embedding model (`nomic-embed-text`), one corpus seed. No hosted embedding
  provider has been measured.
- Ground truth is by construction; real user queries will include ambiguity and
  vocabulary the templates do not.
