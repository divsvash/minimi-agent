import { test } from "node:test";
import assert from "node:assert/strict";
import { ProviderTimeoutError } from "../core/errors.js";
import type { EvidenceBundle, LLMProvider } from "../contracts/ports.js";
import type { Episode, ResolvedEvidence, Statement } from "../contracts/schemas.js";
import { claimSupportedBySpan, quantifiers, quantifiersAgree, validateClaims } from "./validate.js";
import { StructuredSynthesizer } from "./synthesizer.js";

const AT = "2026-11-20T00:00:00.000Z";
const episode: Episode = {
  id: "ep-1", externalId: "ext-1", sessionId: "s", seq: 0, role: "user",
  text: "We shortlisted HubSpot for the CRM.", occurredAt: "2026-11-03T10:00:00.000Z",
  precision: "second", tz: "UTC", source: "chat", createdAt: "2026-11-03T10:00:00.000Z",
};
const statement: Statement = {
  id: "st-1", subjectId: "ent:hubspot", predicate: "shortlisted", objectKind: "literal",
  objectValue: "HubSpot", polarity: "positive", modality: "shortlisted", assertedBy: "user",
  epistemicStatus: "user_asserted", confidence: 0.9, validFrom: "2026-11-03T00:00:00.000Z",
  validTo: null, timePrecision: "day", validity: "open_ended", validTimeZone: "UTC",
  recordedAt: "2026-11-03T10:00:00.000Z", status: "active",
};
const evidence: ResolvedEvidence[] = [{
  statementId: "st-1", episode, exact: true, quote: episode.text,
  evidence: {
    id: "ev:1", kind: "episode_span", episodeId: episode.id, messageExternalId: episode.externalId,
    spanStart: 0, spanEnd: episode.text.length, quote: episode.text,
  },
}];
const bundle: EvidenceBundle = {
  statements: [statement], episodes: [episode], entities: [],
  scores: [{ id: "st-1", vector: null, fulltext: 1, graph: null, rrf: 1 / 61, paths: ["fulltext"], ranks: { fulltext: 1 }, temporal: "active" }],
  planHash: "plan:x",
};

const provider = (text: string): LLMProvider => ({
  complete: async () => ({ text, model: "fake-synth-1", usage: { inputTokens: 10, outputTokens: 10 }, finishReason: "stop" }),
});

test("claim validation rejects uncited and unsupported claims at claim level", () => {
  const result = validateClaims([
    { text: "shortlisted HubSpot", evidenceIds: ["ev:1"] },
    { text: "renewed the contract", evidenceIds: ["ev:1"] },
    { text: "pricing is $50", evidenceIds: ["ev:missing"] },
  ], evidence, bundle);
  assert.equal(result.claims.length, 1);
  assert.deepEqual(result.uncitedClaims, ["renewed the contract", "pricing is $50"]);
  assert.deepEqual(result.citations, ["ev:1"]);
  assert.equal(claimSupportedBySpan("shortlisted HubSpot", episode.text), true);
  assert.equal(claimSupportedBySpan("renewed contract", episode.text), false);
});

test("synthesis preserves modality and rejects an unsupported claim", async () => {
  const out = await new StructuredSynthesizer({ provider: provider(JSON.stringify({
    claims: [
      { text: "shortlisted HubSpot", evidenceIds: ["ev:1"] },
      { text: "signed a contract", evidenceIds: ["ev:1"] },
    ],
  })) }).synthesize({ question: "What happened?", bundle, evidence });
  assert.equal(out.status, "partial", "rejected claims make the answer explicitly incomplete");
  assert.equal(out.partial, true);
  assert.equal(out.claims[0]!.modality, "shortlisted", "generated modality cannot override the statement");
  assert.deepEqual(out.uncitedClaims, ["signed a contract"]);
});

test("synthesis includes current research findings, unresolved entities and coverage", async () => {
  const out = await new StructuredSynthesizer({ provider: provider(JSON.stringify({ claims: [] })) })
    .synthesize({
      question: "Did pricing change?",
      bundle,
      evidence,
      research: {
        perEntity: [{
          entityId: "ent:hubspot",
          entityName: "HubSpot",
          attribute: "pricing.amount",
          verdict: "changed",
          baselineValue: 4900,
          currentValue: { amountMinor: 5900, currency: "USD", billingPeriod: "monthly", plan: "team" },
          comparisonVerdict: "comparable",
          evidenceIds: ["obs:1", "cap:1"],
          sources: ["https://vendor.example/pricing"],
        }],
        unresolved: ["Acme"],
        coverage: {
          strategy: "cover_shortlist", requiredCalls: 2, executedCalls: 1,
          truncated: true, skipped: [{ entityId: "Attio", attribute: "pricing.amount" }],
        },
      },
    });
  assert.equal(out.status, "partial");
  assert.ok(out.claims.some((c) => c.text.includes("HubSpot pricing.amount changed")));
  assert.ok(out.claims.some((c) => c.text.includes("current 5900 USD")));
  assert.ok(out.claims.some((c) => c.epistemicStatus === "externally_verified"));
  assert.ok(out.citations.includes("obs:1"));
  assert.ok(out.uncitedClaims.some((t) => t.includes("Unresolved entity mention Acme")));
  assert.ok(out.uncitedClaims.some((t) => t.includes("Research coverage incomplete")));
});

test("an unestablished comparison is an uncertain claim, not a verified finding", async () => {
  const out = await new StructuredSynthesizer({ provider: provider(JSON.stringify({ claims: [] })) })
    .synthesize({
      question: "Did the release change?",
      bundle,
      evidence,
      research: {
        perEntity: [{
          entityId: "ent:pipedrive",
          entityName: "Pipedrive",
          attribute: "software.version",
          verdict: "no_change_found",
          baselineValue: { kind: "software.version", version: "1.9.0", releasedAt: "2026-09-20T00:00:00.000Z", features: [] },
          currentValue: null,
          comparisonVerdict: null,
          evidenceIds: ["st-4"],
          sources: ["https://vendor.example/pipedrive/releases"],
        }],
        unresolved: [],
        coverage: null,
      },
    });
  const claim = out.claims[0]!;
  assert.match(claim.text, /Pipedrive software.version: could not establish a change \(no_change_found\)/);
  assert.equal(claim.modality, "uncertain");
  assert.equal(claim.epistemicStatus, "model_inferred");
  assert.equal(claim.supported, false);
  assert.deepEqual(claim.evidenceIds, ["st-4"]);
});

test("monitor evidence produces scoped claims and uncertainty", async () => {
  const out = await new StructuredSynthesizer({ provider: provider(JSON.stringify({ claims: [] })) })
    .synthesize({
      question: "Is HubSpot pricing still supported?",
      bundle,
      evidence,
      monitor: {
        facts: [
          {
            monitorId: "mon-1", subjectId: "ent:hubspot", attribute: "pricing.amount",
            dimensions: { plan: "team" }, classification: "verified_unchanged",
            verdict: "verified_unchanged", reason: null, certainty: "established",
            uncertaintyReasons: [], evidenceRefs: ["obs:1"], priorRefs: ["obs:base"],
            policyVersion: "policy/1", checkedAt: "2026-11-20T00:00:00.000Z",
          },
          {
            monitorId: "mon-2", subjectId: "ent:attio", attribute: "software.version",
            dimensions: {}, classification: "no_change_found",
            verdict: "no_change_found", reason: "stale_source", certainty: "uncertain",
            uncertaintyReasons: ["stale_source"], evidenceRefs: ["obs:2"], priorRefs: [],
            policyVersion: "policy/1", checkedAt: "2026-11-19T00:00:00.000Z",
          },
        ],
      },
    });
  assert.equal(out.status, "partial");
  assert.ok(out.claims.some((c) => c.text.includes("ent:hubspot pricing.amount: verified_unchanged")
    && c.epistemicStatus === "externally_verified" && c.supported));
  assert.ok(out.claims.some((c) => c.text.includes("stale_source")
    && c.modality === "uncertain" && !c.supported));
  assert.ok(out.citations.includes("obs:1"));
});

test("missing evidence yields an honest insufficient-evidence answer", async () => {
  const out = await new StructuredSynthesizer({ provider: provider("{}") })
    .synthesize({ question: "What happened?", bundle, evidence: [] });
  assert.equal(out.status, "insufficient_evidence");
  assert.equal(out.insufficientEvidence, true);
  assert.deepEqual(out.citations, []);
});

const makeCase = (id: string, predicate: string, quote: string, over: Partial<Statement> = {}) => {
  const statement: Statement = {
    ...statementBase(id, predicate, over),
  };
  const resolved: ResolvedEvidence = {
    statementId: id, episode: { ...episode, text: quote }, exact: true, quote,
    evidence: {
      id: `ev:${id}`, kind: "episode_span", episodeId: episode.id,
      messageExternalId: episode.externalId, spanStart: 0, spanEnd: quote.length, quote,
    },
  };
  return { statement, resolved };
};

function statementBase(id: string, predicate: string, over: Partial<Statement> = {}): Statement {
  return {
    ...statement,
    id, predicate,
    objectValue: "HubSpot",
    status: "active",
    ...over,
  };
}

const bundleFor = (statements: Statement[]): EvidenceBundle => ({
  ...bundle,
  statements,
  scores: [],
});

test("negation reversal is rejected even when every claim word appears in the quote", () => {
  const negativeQuote = "I did not shortlist HubSpot.";
  const { statement: negative, resolved } = makeCase("st-neg", "shortlist", negativeQuote, { polarity: "negative" });
  assert.equal(claimSupportedBySpan("I shortlist HubSpot", negativeQuote), true, "lexical check alone would pass");

  const result = validateClaims(
    [{ text: "I shortlist HubSpot", evidenceIds: ["ev:st-neg"] }],
    [resolved],
    bundleFor([negative]),
  );
  assert.equal(result.claims.length, 0);
  assert.deepEqual(result.uncitedClaims, ["I shortlist HubSpot"]);

  const aligned = validateClaims(
    [{ text: "I did not shortlist HubSpot", evidenceIds: ["ev:st-neg"] }],
    [resolved],
    bundleFor([negative]),
  );
  assert.equal(aligned.claims.length, 1);
  assert.equal(aligned.claims[0]!.polarity, "negative");
});

test("scope/quantifier reversal is rejected", () => {
  const quote = "Not all shortlisted tools were suitable.";
  assert.deepEqual(quantifiers(quote), ["not_all"]);
  assert.deepEqual(quantifiers("All shortlisted tools were suitable."), ["all"]);
  assert.equal(quantifiersAgree("All shortlisted tools were suitable.", quote), false);
  assert.equal(claimSupportedBySpan("All shortlisted tools were suitable.", quote), true, "lexical overlap alone would pass");

  const { statement, resolved } = makeCase("st-scope", "shortlisted", quote, { modality: "asserted" });
  const reversed = validateClaims(
    [{ text: "All shortlisted tools were suitable.", evidenceIds: ["ev:st-scope"] }],
    [resolved],
    bundleFor([statement]),
  );
  assert.equal(reversed.claims.length, 0);
  assert.deepEqual(reversed.uncitedClaims, ["All shortlisted tools were suitable."]);
});

test("conflicting statements cannot authorise an established fact", () => {
  const quote = "Acme pricing is contested.";
  const a = makeCase("st-a", "priced", quote, { status: "conflicted" });
  const b = makeCase("st-b", "priced", quote, { status: "conflicted" });
  const result = validateClaims(
    [{ text: "priced Acme", evidenceIds: ["ev:st-a", "ev:st-b"] }],
    [a.resolved, b.resolved],
    bundleFor([a.statement, b.statement]),
  );
  assert.equal(result.claims.length, 0, "a disputed assertion is not an established fact");
  assert.deepEqual(result.uncitedClaims, ["priced Acme"]);
});

test("a claim combining facts from unrelated statements is rejected", () => {
  const quote = "We priced and selected Attio.";
  const a = makeCase("st-a", "priced", quote);
  const b = makeCase("st-b", "selected", quote);
  const result = validateClaims(
    [{ text: "priced and selected Attio", evidenceIds: ["ev:st-a", "ev:st-b"] }],
    [a.resolved, b.resolved],
    bundleFor([a.statement, b.statement]),
  );
  assert.equal(result.claims.length, 0);
  assert.deepEqual(result.uncitedClaims, ["priced and selected Attio"]);
});

test("malformed synthesis JSON degrades to insufficient evidence, not a crash", async () => {
  for (const text of ["not json at all", "{\"claims\": \"nope\"}", "{\"unexpected\": true}"]) {
    const out = await new StructuredSynthesizer({ provider: provider(text) })
      .synthesize({ question: "What happened?", bundle, evidence });
    assert.equal(out.status, "insufficient_evidence", `malformed output abstains: ${text}`);
    assert.equal(out.claims.length, 0);
    assert.equal(out.insufficientEvidence, true);
  }
});

test("provider timeout degrades to insufficient evidence, not a fabricated answer", async () => {
  const timingOut: LLMProvider = {
    complete: async () => { throw new ProviderTimeoutError("timed out"); },
  };
  const out = await new StructuredSynthesizer({ provider: timingOut })
    .synthesize({ question: "What happened?", bundle, evidence });
  assert.equal(out.status, "insufficient_evidence");
});
