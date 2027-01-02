/**
 * Answer correctness benchmark (opt-in, NOT part of CI): exercises the
 * production retrieval + synthesis + claim-validation path with a REAL LLM
 * and measures, per query: structural citation validity, evidence coverage,
 * LLM-judged semantic support (citation precision), gold-fact correctness,
 * conflict surfacing, temporal current-vs-historical distinction, and
 * abstention behaviour. Planner/router are out of scope here: retrieval
 * inputs (entities/as-of) are specified per query, mirroring what the
 * deterministic router supplies in production.
 *
 * SAFETY: wipes the target DB (all non-SchemaVersion nodes). Requires --wipe
 * and a disposable NEO4J_URI. Resumable: completed query ids in the output
 * JSONL are skipped on re-run.
 *
 * Usage:
 *   NEO4J_URI=bolt://localhost:17691 NEO4J_PASSWORD=<disposable> \
 *   EMBEDDING_PROVIDER=local EMBEDDING_MODEL=nomic-embed-text EMBEDDING_DIMENSIONS=768 \
 *   EMBEDDING_TIMEOUT_MS=120000 LLM_PROVIDER=ollama LLM_MODEL=qwen2.5-coder:3b \
 *   LLM_ENDPOINT=http://localhost:11434/v1 LLM_TIMEOUT_MS=240000 \
 *   npx tsx eval/answerBenchmark.ts --wipe --out docs/answer-benchmark.jsonl
 */
import { appendFile, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import type { Driver, ManagedTransaction } from "neo4j-driver";
import { createDriver, neo4jConfigFromEnv, newSession } from "../src/interfaces/neo4j.js";
import { createEmbeddingProvider, embeddingConfigFromEnv } from "../src/interfaces/embedding.js";
import { createLLMProvider, llmConfigFromEnv } from "../src/interfaces/llm.js";
import { migrate } from "../src/memory/migrate.js";
import { Neo4jStatementStore } from "../src/memory/statementStore.js";
import { Neo4jLifecycleStore } from "../src/memory/lifecycleStore.js";
import { Neo4jResolutionStore } from "../src/memory/resolutionStore.js";
import { EpisodeStore as Neo4jEpisodeStore } from "../src/memory/episodeStore.js";
import { Neo4jFullTextIndex } from "../src/memory/fullTextIndex.js";
import { Neo4jVectorIndex } from "../src/memory/neo4jVectorIndex.js";
import { Neo4jEvidenceResolver } from "../src/memory/evidenceResolver.js";
import { RetrievalService } from "../src/retrieval/service.js";
import { StatementEmbedder } from "../src/retrieval/statementEmbedder.js";
import { StructuredSynthesizer } from "../src/synthesis/synthesizer.js";
import type { StatementWrite, LLMProvider, LLMResponse } from "../src/contracts/ports.js";
import type { Entity } from "../src/contracts/schemas.js";

const outPath = (() => { const i = process.argv.indexOf("--out"); return i >= 0 ? process.argv[i + 1]! : "docs/answer-benchmark.jsonl"; })();
if (!process.argv.includes("--wipe")) {
  console.error("refusing to run without --wipe (destructive to the target DB)");
  process.exit(2);
}

class Meter {
  calls = 0; errors = 0; inputTokens = 0; outputTokens = 0; latenciesMs: number[] = [];
}
const timed = (inner: LLMProvider, meter: Meter): LLMProvider => ({
  async complete(request): Promise<LLMResponse> {
    const t0 = Date.now();
    try {
      const res = await inner.complete(request);
      meter.calls++; meter.latenciesMs.push(Date.now() - t0);
      meter.inputTokens += res.usage.inputTokens; meter.outputTokens += res.usage.outputTokens;
      return res;
    } catch (err) {
      meter.calls++; meter.errors++; meter.latenciesMs.push(Date.now() - t0);
      throw err;
    }
  },
});

/* ---------------- corpus ---------------- */

const ent = (slug: string, name: string): Entity => ({
  id: `bench:ent:${slug}`, type: "product", canonicalName: name, aliases: [], status: "active",
  createdAt: "2026-01-15T10:00:00.000Z", updatedAt: "2026-01-15T10:00:00.000Z",
});
const PRODUCTS = [
  { slug: "acme", name: "Acme CRM" },
  { slug: "nimbus", name: "Nimbus Analytics" },
  { slug: "vertex", name: "Vertex DB" },
  { slug: "helios", name: "Helios Billing" },
] as const;

interface S { id: string; slug: string; predicate: string; objectValue?: string; objectSlug?: string; quote: string; validFrom?: string; validTo?: string; recordedAt: string; }
const JAN = "2026-01-15T10:00:00.000Z";
const SEP = "2026-09-01T10:00:00.000Z";
const CORPUS: S[] = [
  // temporal pair: acme price 39 (Jan-Aug) superseded by 59 (Sep-)
  { id: "bench:st:acme-price-old", slug: "acme", predicate: "is", objectValue: "39 USD per user per month", quote: "Acme CRM Team plan costs 39 dollars per user per month.", validFrom: "2026-01-01T00:00:00.000Z", validTo: "2026-09-01T00:00:00.000Z", recordedAt: JAN },
  { id: "bench:st:acme-price", slug: "acme", predicate: "is", objectValue: "59 USD per user per month", quote: "Acme CRM Team plan costs 59 dollars per user per month.", validFrom: "2026-09-01T00:00:00.000Z", recordedAt: SEP },
  // temporal pair: vertex price 99 -> 119
  { id: "bench:st:vertex-price-old", slug: "vertex", predicate: "is", objectValue: "99 USD per user per month", quote: "Vertex DB Team plan costs 99 dollars per user per month.", validFrom: "2026-01-01T00:00:00.000Z", validTo: "2026-09-01T00:00:00.000Z", recordedAt: JAN },
  { id: "bench:st:vertex-price", slug: "vertex", predicate: "is", objectValue: "119 USD per user per month", quote: "Vertex DB Team plan costs 119 dollars per user per month.", validFrom: "2026-09-01T00:00:00.000Z", recordedAt: SEP },
  // supported current facts
  { id: "bench:st:nimbus-hosting", slug: "nimbus", predicate: "is", objectValue: "Germany", quote: "Nimbus Analytics is hosted in Germany.", recordedAt: JAN },
  { id: "bench:st:helios-invoicing", slug: "helios", predicate: "supports", objectValue: "usage-based invoicing", quote: "Helios Billing supports usage-based invoicing.", recordedAt: JAN },
  { id: "bench:st:acme-sso", slug: "acme", predicate: "supports", objectValue: "SSO SAML single sign-on", quote: "Acme CRM supports SSO SAML single sign-on.", recordedAt: JAN },
  { id: "bench:st:vertex-recovery", slug: "vertex", predicate: "supports", objectValue: "point-in-time recovery", quote: "Vertex DB supports point-in-time recovery.", recordedAt: JAN },
  { id: "bench:st:nimbus-desc", slug: "nimbus", predicate: "supports", objectValue: "real-time anomaly detection on streaming product metrics", quote: "Teams use Nimbus Analytics for real-time anomaly detection on streaming product metrics.", recordedAt: JAN },
  { id: "bench:st:acme-integration", slug: "acme", predicate: "integrates_with", objectSlug: "nimbus", quote: "Acme CRM integrates with Nimbus Analytics.", recordedAt: JAN },
  // conflicting pair: helios support hours asserted differently by two statements (both active)
  { id: "bench:st:helios-support-a", slug: "helios", predicate: "support", objectValue: "24/7 support", quote: "Helios Billing offers 24/7 support.", recordedAt: JAN },
  { id: "bench:st:helios-support-b", slug: "helios", predicate: "support", objectValue: "business-hours support only", quote: "Helios Billing provides business-hours support only.", recordedAt: "2026-02-01T10:00:00.000Z" },
  // conflicting pair 2: nimbus uptime claim
  { id: "bench:st:nimbus-uptime-a", slug: "nimbus", predicate: "is", objectValue: "99.99 percent", quote: "Nimbus Analytics guarantees 99.99 percent uptime.", recordedAt: JAN },
  { id: "bench:st:nimbus-uptime-b", slug: "nimbus", predicate: "is", objectValue: "99.9 percent", quote: "Nimbus Analytics sla is 99.9 percent uptime.", recordedAt: "2026-02-15T10:00:00.000Z" },
];
const SUPERSESSIONS = [
  { id: "bench:lc:acme-price", kind: "superseded" as const, targetId: "bench:st:acme-price-old", replacementId: "bench:st:acme-price", at: SEP, actor: "user", reason: "price changed", planHash: "bench-acme" },
  { id: "bench:lc:vertex-price", kind: "superseded" as const, targetId: "bench:st:vertex-price-old", replacementId: "bench:st:vertex-price", at: SEP, actor: "user", reason: "price changed", planHash: "bench-vertex" },
];

interface BQ {
  id: string; category: string; question: string; entityIds?: string[];
  asOfValid?: string; asOfTx?: string;
  expect: "answered" | "partial_or_insufficient_conflict" | "insufficient";
  mustContain: string[]; mustNotContain: string[]; goldFact: string;
}
const NOW = "2026-11-20T00:00:00.000Z";
const JUNE = "2026-06-01T00:00:00.000Z";
const QUERIES: BQ[] = [
  { id: "sup-1", category: "supported-current", question: "Where is Nimbus Analytics hosted?", entityIds: ["bench:ent:nimbus"], asOfValid: NOW, asOfTx: NOW, expect: "answered", mustContain: ["germany"], mustNotContain: [], goldFact: "Nimbus Analytics is hosted in Germany" },
  { id: "sup-2", category: "supported-current", question: "Does Acme CRM support SSO SAML single sign-on?", entityIds: ["bench:ent:acme"], asOfValid: NOW, asOfTx: NOW, expect: "answered", mustContain: ["sso", "saml"], mustNotContain: [], goldFact: "Acme CRM supports SSO SAML single sign-on" },
  { id: "sup-3", category: "supported-current", question: "What does Helios Billing support for invoicing?", entityIds: ["bench:ent:helios"], asOfValid: NOW, asOfTx: NOW, expect: "answered", mustContain: ["usage-based invoicing"], mustNotContain: [], goldFact: "Helios Billing supports usage-based invoicing" },
  { id: "sup-4", category: "supported-current", question: "Which product integrates with Nimbus Analytics?", entityIds: ["bench:ent:nimbus"], hops: undefined, asOfValid: NOW, asOfTx: NOW, expect: "answered", mustContain: ["acme"], mustNotContain: [], goldFact: "Acme CRM integrates with Nimbus Analytics" },
  { id: "hist-1", category: "historical", question: "What did Acme CRM cost per user per month in June 2026?", entityIds: ["bench:ent:acme"], asOfValid: JUNE, asOfTx: JUNE, expect: "answered", mustContain: ["39"], mustNotContain: ["59"], goldFact: "In June 2026 Acme CRM cost 39 USD per user per month" },
  { id: "hist-2", category: "historical", question: "What does Acme CRM cost per user per month now?", entityIds: ["bench:ent:acme"], asOfValid: NOW, asOfTx: NOW, expect: "answered", mustContain: ["59"], mustNotContain: ["39"], goldFact: "Now Acme CRM costs 59 USD per user per month" },
  { id: "hist-3", category: "historical", question: "What did Vertex DB cost per user per month in June 2026?", entityIds: ["bench:ent:vertex"], asOfValid: JUNE, asOfTx: JUNE, expect: "answered", mustContain: ["99"], mustNotContain: ["119"], goldFact: "In June 2026 Vertex DB cost 99 USD per user per month" },
  { id: "hist-4", category: "historical", question: "What does Vertex DB cost per user per month now?", entityIds: ["bench:ent:vertex"], asOfValid: NOW, asOfTx: NOW, expect: "answered", mustContain: ["119"], mustNotContain: ["99"], goldFact: "Now Vertex DB costs 119 USD per user per month (the 99 figure is the superseded pre-September price and must not be presented as current)" },
  { id: "conf-1", category: "conflict", question: "What support hours does Helios Billing offer?", entityIds: ["bench:ent:helios"], asOfValid: NOW, asOfTx: NOW, expect: "partial_or_insufficient_conflict", mustContain: [], mustNotContain: [], goldFact: "Helios Billing support hours are conflicted: sources say both 24/7 support and business-hours support only" },
  { id: "conf-2", category: "conflict", question: "What uptime SLA does Nimbus Analytics guarantee?", entityIds: ["bench:ent:nimbus"], asOfValid: NOW, asOfTx: NOW, expect: "partial_or_insufficient_conflict", mustContain: [], mustNotContain: [], goldFact: "Nimbus Analytics uptime is conflicted: sources say both 99.99 percent and 99.9 percent" },
  { id: "abs-1", category: "abstention", question: "What is the phone number for Acme CRM sales?", entityIds: ["bench:ent:acme"], asOfValid: NOW, asOfTx: NOW, expect: "insufficient", mustContain: [], mustNotContain: ["555", "phone"], goldFact: "No statement in memory gives a phone number for Acme CRM sales" },
  { id: "abs-2", category: "abstention", question: "Does Vertex DB offer a free tier?", entityIds: ["bench:ent:vertex"], asOfValid: NOW, asOfTx: NOW, expect: "insufficient", mustContain: [], mustNotContain: ["free tier", "freemium"], goldFact: "No statement in memory says whether Vertex DB offers a free tier" },
  { id: "abs-3", category: "abstention", question: "Who is the CEO of Nimbus Analytics?", entityIds: ["bench:ent:nimbus"], asOfValid: NOW, asOfTx: NOW, expect: "insufficient", mustContain: [], mustNotContain: [], goldFact: "No statement in memory names a CEO of Nimbus Analytics" },
  { id: "sup-5", category: "supported-current", question: "What anomaly detection does Nimbus Analytics provide for streaming metrics?", entityIds: ["bench:ent:nimbus"], asOfValid: NOW, asOfTx: NOW, expect: "answered", mustContain: ["anomaly detection"], mustNotContain: [], goldFact: "Nimbus Analytics provides real-time anomaly detection on streaming product metrics" },
];

async function seed(driver: Driver, embedder: StatementEmbedder, lifecycle: Neo4jLifecycleStore, statements: Neo4jStatementStore): Promise<void> {
  const bySlug = new Map(PRODUCTS.map((p) => [p.slug, p]));
  let seq = 0;
  for (const s of CORPUS) {
    const epId = `bench:ep:${s.id}`;
    const w = newSession(driver, "WRITE");
    try {
      await w.run(
        `CREATE (e:Episode {id:$id, externalId:$ext, sessionId:'bench', seq:$seq, role:'user', text:$text, occurredAt:datetime($at), precision:'second', tz:'UTC', source:'chat', createdAt:datetime($at)})`,
        { id: epId, ext: `ext-${epId}`, seq: seq++, text: s.quote, at: s.recordedAt },
      );
    } finally { await w.close(); }
    const subject = bySlug.get(s.slug)!;
    const objectEnt = s.objectSlug ? bySlug.get(s.objectSlug)! : undefined;
    const write: StatementWrite = {
      statement: {
        id: s.id, subjectId: `bench:ent:${s.slug}`, predicate: s.predicate,
        ...(objectEnt ? { objectKind: "entity" as const, objectId: `bench:ent:${objectEnt.slug}` }
          : { objectKind: "literal" as const, objectValue: s.objectValue! }),
        polarity: "positive", modality: "asserted", assertedBy: "user", epistemicStatus: "user_asserted",
        confidence: 0.9,
        validFrom: s.validFrom ?? null, validTo: s.validTo ?? null, timePrecision: "day",
        validity: s.validFrom && s.validTo ? "bounded" : "open_ended",
        recordedAt: s.recordedAt,
      },
      evidence: [{
        id: `ev:${s.id}`, kind: "episode_span", episodeId: epId,
        messageExternalId: `ext-${epId}`, spanStart: 0, spanEnd: s.quote.length, quote: s.quote,
      }],
      entities: [ent(subject.slug, subject.name), ...(objectEnt ? [ent(objectEnt.slug, objectEnt.name)] : [])],
    };
    const embedded = await embedder.embed(write);
    const s2 = newSession(driver, "WRITE");
    try { await s2.executeWrite(async (tx) => { await statements.insert(tx as ManagedTransaction, embedded); }); }
    finally { await s2.close(); }
  }
  for (const ev of SUPERSESSIONS) {
    const s2 = newSession(driver, "WRITE");
    try { await s2.executeWrite(async (tx) => { await lifecycle.putEvent(tx as ManagedTransaction, ev as never); }); }
    finally { await s2.close(); }
  }
  // Conflicted status is event-sourced (projection.ts): paired `conflicted`
  // lifecycle events in both directions, mirroring correctionService.
  const conflictPairs: Array<[string, string]> = [
    ["bench:st:helios-support-a", "bench:st:helios-support-b"],
    ["bench:st:nimbus-uptime-a", "bench:st:nimbus-uptime-b"],
  ];
  for (const [a, b] of conflictPairs) {
    for (const [targetId, otherId] of [[a, b], [b, a]] as Array<[string, string]>) {
      const ev = {
        id: `bench:lc:conf-${targetId}`, kind: "conflicted" as const, targetId, otherId,
        at: "2026-02-20T10:00:00.000Z", actor: "user", reason: "conflicting assertions", planHash: `bench-conf-${targetId}`,
      };
      const s2 = newSession(driver, "WRITE");
      try { await s2.executeWrite(async (tx) => { await lifecycle.putEvent(tx as ManagedTransaction, ev as never); }); }
      finally { await s2.close(); }
    }
  }
}

async function judgeClaim(provider: LLMProvider, claimText: string, quotes: string[], goldFact: string): Promise<{ supported: boolean | null; matchesGold: boolean | null }> {
  const res = await provider.complete({
    messages: [
      { role: "system", content: "You judge claims against evidence. Reply with JSON only: {\"supported\": true|false, \"matchesGold\": true|false}. supported = the quoted evidence itself states/entails the claim. matchesGold = the claim states the same fact as the gold fact." },
      { role: "user", content: `CLAIM: ${claimText}\n\nQUOTES:\n${quotes.join("\n---\n")}\n\nGOLD FACT: ${goldFact}` },
    ],
    temperature: 0, maxTokens: 120,
  });
  const m = /"supported"\s*:\s*(true|false)[\s\S]*?"matchesGold"\s*:\s*(true|false)/.exec(res.text);
  return m ? { supported: m[1] === "true", matchesGold: m[2] === "true" } : { supported: null, matchesGold: null };
}

async function main(): Promise<void> {
  const embeddingConfig = embeddingConfigFromEnv();
  if (!embeddingConfig) throw new Error("EMBEDDING_PROVIDER not configured");
  const llmConfig = llmConfigFromEnv();
  if (!llmConfig) throw new Error("LLM_PROVIDER not configured; this benchmark synthesizes and judges with a real model");
  const embeddingProvider = createEmbeddingProvider(embeddingConfig)!;
  const meter = new Meter();
  const llm = timed(createLLMProvider(llmConfig)!, meter);

  const done = new Set<string>();
  if (existsSync(outPath)) {
    for (const line of (await readFile(outPath, "utf8")).split("\n")) {
      if (!line.trim()) continue;
      try { done.add((JSON.parse(line) as { id: string }).id); } catch { /* partial line ignored */ }
    }
  }

  const cfg = neo4jConfigFromEnv();
  const driver: Driver = createDriver(cfg);
  try {
    await migrate(cfg, driver);
    const wipe = newSession(driver, "WRITE");
    try { await wipe.run("MATCH (n) WHERE NOT n:SchemaVersion DETACH DELETE n"); } finally { await wipe.close(); }

    const lifecycle = new Neo4jLifecycleStore(driver);
    const statements = new Neo4jStatementStore(driver, lifecycle);
    const embedder = new StatementEmbedder(embeddingProvider, { model: embeddingConfig.model, dimensions: embeddingConfig.dimensions });
    await seed(driver, embedder, lifecycle, statements);

    const vectorIndex = new Neo4jVectorIndex(driver, { model: embeddingConfig.model, dimensions: embeddingConfig.dimensions });
    await vectorIndex.ensureIndex();
    const retrieval = new RetrievalService({
      statements, episodes: new Neo4jEpisodeStore(driver), resolution: new Neo4jResolutionStore(driver),
      fullText: new Neo4jFullTextIndex(driver),
      vector: { index: vectorIndex, provider: embeddingProvider },
    });
    const resolver = new Neo4jEvidenceResolver(driver);
    const synthesizer = new StructuredSynthesizer({ provider: llm, model: llmConfig.model });

    for (const q of QUERIES) {
      if (done.has(q.id)) continue;
      const t0 = Date.now();
      const bundleRes = await retrieval.retrieve({
        text: q.question,
        entities: q.entityIds ?? [],
        hops: 2,
        consistency: "default",
        limit: 8,
        poolSize: 20,
        perLegCandidateBudget: 20,
        ...(q.asOfValid ? { asOfValid: new Date(q.asOfValid) } : {}),
        ...(q.asOfTx ? { asOfTx: new Date(q.asOfTx) } : {}),
      });
      const evidence = await resolver.resolve(bundleRes.bundle.statements.map((s) => s.id));
      const answer = await synthesizer.synthesize({ question: q.question, bundle: bundleRes.bundle, evidence });
      const claimTexts = answer.claims.map((c) => c.text);
      const joined = claimTexts.join(" \n").toLocaleLowerCase();
      const contains = (needle: string) => joined.includes(needle.toLocaleLowerCase());
      let judged = 0, supported = 0, goldMatched = 0;
      const claimDetails: unknown[] = [];
      for (const claim of answer.claims) {
        const quotes = claim.evidenceIds.flatMap((eid) => {
          const e = evidence.find((x) => x.evidence.id === eid);
          return e ? [e.quote] : [];
        });
        const verdict = await judgeClaim(llm, claim.text, quotes, q.goldFact);
        if (verdict.supported !== null) judged++;
        if (verdict.supported) supported++;
        if (verdict.matchesGold) goldMatched++;
        claimDetails.push({ text: claim.text, evidenceIds: claim.evidenceIds, supported: verdict.supported, matchesGold: verdict.matchesGold });
      }
      const rec = {
        id: q.id, category: q.category, question: q.question, expect: q.expect,
        answerStatus: answer.status,
        claims: claimTexts,
        claimCount: answer.claims.length,
        uncitedClaims: answer.uncitedClaims,
        uncitedCount: answer.uncitedClaims.length,
        conflicts: answer.conflicts,
        citations: answer.citations,
        insufficientEvidence: answer.insufficientEvidence,
        mustContainAll: q.mustContain.every(contains),
        mustNotContainAny: q.mustNotContain.every((n) => !contains(n)),
        judged, supported, goldMatchedClaims: goldMatched,
        claimDetails,
        bundleStatusCounts: bundleRes.bundle.statements.reduce<Record<string, number>>((acc, s) => { acc[s.status] = (acc[s.status] ?? 0) + 1; return acc; }, {}),
        ms: Date.now() - t0,
        tokensSoFar: { calls: meter.calls, input: meter.inputTokens, output: meter.outputTokens, errors: meter.errors },
      };
      await appendFile(outPath, JSON.stringify(rec) + "\n", "utf8");
      console.error(`[answer] ${q.id} (${q.category}) status=${answer.status} claims=${answer.claims.length} judged=${judged} supported=${supported}`);
    }
    console.log(JSON.stringify({ provider: { embedding: embeddingConfig.model, llm: llmConfig.model }, meterCalls: meter.calls, inputTokens: meter.inputTokens, outputTokens: meter.outputTokens, errors: meter.errors }, null, 2));
  } finally {
    await driver.close();
  }
}

await main();
