# Answer correctness benchmark results

> Measured 2026-12-31: production `RetrievalService` (Neo4j legs) +
> `StructuredSynthesizer` with a real local LLM (`qwen2.5-coder:3b`, Ollama),
> over a seeded disposable Neo4j corpus (14 statements: temporal price pairs with
> supersession events, supported facts, two conflicting pairs made conflicted via
> lifecycle events). 14 queries across supported-current, historical, conflict, and
> abstention categories. Raw records: `docs/answer-benchmark.jsonl` (v1),
> `docs/answer-benchmark-v2.jsonl` (v2), `docs/answer-benchmark-v3.jsonl` (v3, current).
> Reproduce: `npx tsx eval/answerBenchmark.ts --wipe` (destructive — disposable DB only;
> see script header). Planner/router are out of scope: retrieval inputs (entities/as-of)
> are specified per query as the deterministic router would supply them.

## Headline metrics (v3, current prompt + candidate/2 corpus predicates)

| Metric | v1 | v2 | v3 |
|---|---:|---:|---:|
| Supported-current answered correctly | 3/5 | 3/5 (+1 partial) | 3/5 (+1 partial) |
| Historical distinction (correct period value, wrong value absent) | 0/4 | 0/4 | **3/4** |
| Conflict: conflicts surfaced, no supported claim from disputed evidence | no (not seeded as conflicted) | yes | yes |
| Abstention correct (insufficient, nothing invented) | 3/3 | 2/3 (abs-1 falsely answered off-topic) | **3/3** |
| Claims accepted / generated (evidence coverage) | 5/16 | 5/13 | 8/16 = 0.50 |
| Structural citation validity (accepted claims) | 1.00 | 1.00 | 1.00 |
| LLM-judged citation precision | 5/5 (small-n) | 5/5 | 8/8 |
| Gold-fact matches (judged) | 4/5 | 4/5 | 4/8 (judge false-negatives on temporal phrasing) |

Structural validity is 1.00 by construction — `validateClaims` only accepts claims
whose citations resolve to exact spans with agreeing predicate/polarity/modality —
so the interesting measurements are coverage (what fraction of generated claims
survive validation), gold correctness (deterministic value-presence checks), and
judged support.

## What the failures taught us (v1 → v3 changes)

1. **Malformed synthesis crashed instead of abstaining.** Non-JSON synthesis output
   threw SyntaxError out of `synthesize()`. Fixed: parse/schema failure now degrades
   to `insufficient_evidence` (unit-tested).
2. **Conflict surfacing is event-sourced, not automatic.** Overlapping conflicting
   statements are *not* auto-detected; status `conflicted` requires explicit paired
   `conflicted` lifecycle events (as `correctionService` writes). Seeded correctly in
   v2+, conflict queries return `insufficient_evidence` with both statement ids in
   `conflicts[]` and the one-sided claim in `uncitedClaims` — honest abstention on
   the disputed fact, by design.
3. **Predicate-token brittleness dominates claim rejection.** `validateClaims`
   requires the statement's predicate tokens to appear in the claim text. Correct
   paraphrases ("costs" for `priced_at`, "provides" for `supports`, trailing "now"
   absent from the quote) are rejected → safe abstention at the cost of coverage
   (0.50). Aligning benchmark predicates to the production extraction vocabulary and
   instructing predicate-echo phrasing in the synthesis prompt recovered the
   historical category (3/4) without relaxing the validator. Remaining rejections
   (sup-5 "provides", hist-2 trailing "now") are documented paraphrase-sensitivity,
   not temporal-logic failures: the retrieved/cited statements were the correct
   period's in every historical case.
4. **Off-topic supported claims can produce false answers.** In v2, abs-1 answered a
   phone-number question with a supported SSO claim (support ≠ relevance; no
   relevance check exists between claim and question). The synthesis prompt now
   instructs answering only what was asked; v3 abstains correctly on all three
   abstention probes. A deterministic relevance guard was *not* added — token-overlap
   heuristics would false-reject legitimate paraphrases; this remains a known gap.
5. **The same-model judge is noisy.** It false-negatives correct temporal claims
   ("costs 39 dollars" vs gold "In June 2026 … cost 39 USD") and in v1 judged
   obviously-supported claims inconsistently. Judged precision (8/8 in v3) is
   reported with that caveat, alongside deterministic value-presence checks which
   are the more trustworthy signal at this scale.

## Limitations

- 14 queries, 14 statements, one local 3B coder model for both synthesis and judging.
  Coverage/precision numbers are small-n and model-specific.
- Planner/router, research claims, and monitor claims are not exercised here;
  synthesis is tested over retrieved bundles directly.
- Gold correctness for temporal queries is checked by value presence/absence in
  claim text, not by entailed period reasoning in prose.
