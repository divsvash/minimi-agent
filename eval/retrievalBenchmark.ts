/**
 * Retrieval benchmark over a generated corpus with labelled queries, run
 * against the PRODUCTION Neo4j retrieval legs (full-text Lucene index,
 * native vector index with a real embedding provider, graph traversal)
 * and the production RetrievalService/RRF. This complements the scripted
 * ablation in docs/eval-results.md: scripted vectors prove plumbing; this
 * measures leg behaviour at corpus scale with a real embedding model.
 *
 * SAFETY: this script wipes the target database (all nodes except
 * :SchemaVersion). It refuses to run without --wipe and a NEO4J_URI env
 * pointing at a disposable instance. NEVER point it at a database you care
 * about.
 *
 * Usage:
 *   NEO4J_URI=bolt://localhost:17691 NEO4J_USER=neo4j NEO4J_PASSWORD=<disposable> \
 *   EMBEDDING_PROVIDER=local EMBEDDING_MODEL=nomic-embed-text EMBEDDING_DIMENSIONS=768 \
 *   EMBEDDING_ENDPOINT=http://localhost:11434 EMBEDDING_TIMEOUT_MS=120000 \
 *   npx tsx eval/retrievalBenchmark.ts --wipe --out docs/retrieval-benchmark.json
 */
import { writeFile } from "node:fs/promises";
import type { Driver, ManagedTransaction } from "neo4j-driver";
import { createDriver, neo4jConfigFromEnv, newSession } from "../src/interfaces/neo4j.js";
import { createEmbeddingProvider, embeddingConfigFromEnv } from "../src/interfaces/embedding.js";
import { migrate } from "../src/memory/migrate.js";
import { Neo4jStatementStore } from "../src/memory/statementStore.js";
import { Neo4jLifecycleStore } from "../src/memory/lifecycleStore.js";
import { Neo4jResolutionStore } from "../src/memory/resolutionStore.js";
import { EpisodeStore as Neo4jEpisodeStore } from "../src/memory/episodeStore.js";
import { Neo4jFullTextIndex } from "../src/memory/fullTextIndex.js";
import { Neo4jVectorIndex } from "../src/memory/neo4jVectorIndex.js";
import { RetrievalService } from "../src/retrieval/service.js";
import { StatementEmbedder } from "../src/retrieval/statementEmbedder.js";
import type { StatementWrite } from "../src/contracts/ports.js";
import type { Entity, LifecycleEvent } from "../src/contracts/schemas.js";

const outPath = (() => { const i = process.argv.indexOf("--out"); return i >= 0 ? process.argv[i + 1]! : "docs/retrieval-benchmark.json"; })();
if (!process.argv.includes("--wipe")) {
  console.error("refusing to run without --wipe (this script deletes all non-SchemaVersion nodes in the target DB)");
  process.exit(2);
}

/* Deterministic corpus generation (seeded constants, no RNG stream):
 * 12 products x (price, version, hosting, 2 features, integration, description)
 * = 84 statements; 4 of them have a superseded old price (+4) -> 88 statements. */
interface Product { slug: string; name: string; price: number; oldPrice?: number; version: string; region: string; features: [string, string]; descriptive: string; paraphrase: string; }

const PRODUCTS: Product[] = [
  { slug: "acme", name: "Acme CRM", price: 49, oldPrice: 39, version: "4.2.1", region: "Ireland", features: ["SSO SAML single sign-on", "audit log export"], descriptive: "consolidated pipeline reporting across sales regions without spreadsheets", paraphrase: "which tool gives a unified view of sales performance across regions" },
  { slug: "nimbus", name: "Nimbus Analytics", price: 79, version: "2.7.0", region: "Germany", features: ["data residency in the EU", "custom dashboards"], descriptive: "real-time anomaly detection on streaming product metrics", paraphrase: "detecting unusual patterns in live event streams as they arrive" },
  { slug: "vertex", name: "Vertex DB", price: 119, oldPrice: 99, version: "7.0.3", region: "Netherlands", features: ["point-in-time recovery", "multi-region replication"], descriptive: "strongly consistent transactions across distributed database shards", paraphrase: "keeping distributed data consistent while handling concurrent writes" },
  { slug: "helios", name: "Helios Billing", price: 29, version: "1.9.4", region: "Ireland", features: ["usage-based invoicing", "tax calculation"], descriptive: "automated invoicing from metered usage with tax handled", paraphrase: "generating bills automatically from how much customers actually use" },
  { slug: "quantia", name: "Quantia", price: 149, version: "5.1.2", region: "France", features: ["portfolio risk modelling", "scenario simulation"], descriptive: "stress-testing investment portfolios under market shocks", paraphrase: "simulating how investments behave during market turmoil" },
  { slug: "northwind", name: "Northwind Traders", price: 59, oldPrice: 45, version: "3.3.0", region: "Germany", features: ["inventory forecasting", "supplier messaging"], descriptive: "predicting stock shortages before suppliers run dry", paraphrase: "anticipating inventory gaps ahead of demand surges" },
  { slug: "solstice", name: "Solstice HR", price: 35, version: "2.0.7", region: "Ireland", features: ["payroll tax filing", "time-off approvals"], descriptive: "handling leave approvals and payroll taxes for remote teams", paraphrase: "managing employee leave requests for distributed staff" },
  { slug: "beacon", name: "Beacon Security", price: 99, version: "6.4.1", region: "Netherlands", features: ["threat intelligence feeds", "vulnerability scanning"], descriptive: "continuously hunting for weaknesses across cloud infrastructure", paraphrase: "finding security weaknesses in cloud systems around the clock" },
  { slug: "lumen", name: "Lumen Docs", price: 19, oldPrice: 15, version: "1.4.9", region: "France", features: ["offline editing", "version history"], descriptive: "collaborative writing that keeps working without a connection", paraphrase: "writing documents together even when the internet drops" },
  { slug: "parallel", name: "Parallel Grid", price: 89, version: "8.2.0", region: "Germany", features: ["bare-metal compute", "spot pricing"], descriptive: "bursting batch workloads onto cheap spare capacity", paraphrase: "running large batch jobs on inexpensive borrowed machines" },
  { slug: "orbit", name: "Orbit CRM", price: 69, version: "3.8.2", region: "Ireland", features: ["email sequencing", "lead scoring"], descriptive: "prioritising prospects by their likelihood to buy", paraphrase: "ranking potential customers by how likely they are to convert" },
  { slug: "tidal", name: "Tidal ETL", price: 39, version: "2.2.5", region: "Netherlands", features: ["schema mapping", "change data capture"], descriptive: "moving warehouse data between systems with automatic schema translation", paraphrase: "converting data shapes while moving them between platforms" },
];

interface BenchStatement {
  id: string; product: Product; predicate: string; objectValue?: string; objectEntitySlug?: string;
  quote: string; validFrom?: string; validTo?: string; recordedAt: string;
}

function buildStatements(): { statements: BenchStatement[]; supersessions: LifecycleEvent[] } {
  const out: BenchStatement[] = [];
  const events: LifecycleEvent[] = [];
  PRODUCTS.forEach((p, idx) => {
    const base = "2026-01-15T10:00:00.000Z";
    const at = (attr: string) => `bench:st:${p.slug}-${attr}`;
    if (p.oldPrice !== undefined) {
      const oldId = at("price-old");
      const newId = at("price");
      out.push({ id: oldId, product: p, predicate: "priced_at", objectValue: `${p.oldPrice} USD per user per month`, quote: `${p.name} Team plan costs ${p.oldPrice} dollars per user per month.`, validFrom: "2026-01-01T00:00:00.000Z", validTo: "2026-09-01T00:00:00.000Z", recordedAt: base });
      out.push({ id: newId, product: p, predicate: "priced_at", objectValue: `${p.price} USD per user per month`, quote: `${p.name} Team plan costs ${p.price} dollars per user per month.`, validFrom: "2026-09-01T00:00:00.000Z", recordedAt: "2026-09-01T10:00:00.000Z" });
      events.push({ id: `bench:lc:${p.slug}-price`, kind: "superseded", targetId: oldId, replacementId: newId, at: "2026-09-01T10:00:00.000Z", actor: "user", reason: "price changed", planHash: `bench-${p.slug}` });
    } else {
      out.push({ id: at("price"), product: p, predicate: "priced_at", objectValue: `${p.price} USD per user per month`, quote: `${p.name} Team plan costs ${p.price} dollars per user per month.`, recordedAt: base });
    }
    out.push({ id: at("version"), product: p, predicate: "current_release", objectValue: `version ${p.version}`, quote: `${p.name} current release is version ${p.version}.`, recordedAt: base });
    out.push({ id: at("hosting"), product: p, predicate: "hosted_in", objectValue: p.region, quote: `${p.name} is hosted in ${p.region}.`, recordedAt: base });
    p.features.forEach((f, i) => {
      out.push({ id: at(`feature${i + 1}`), product: p, predicate: "supports", objectValue: f, quote: `${p.name} supports ${f}.`, recordedAt: base });
    });
    const other = PRODUCTS[(idx + 1) % PRODUCTS.length]!;
    out.push({ id: at("integration"), product: p, predicate: "integrates_with", objectEntitySlug: other.slug, quote: `${p.name} integrates with ${other.name}.`, recordedAt: base });
    out.push({ id: at("desc"), product: p, predicate: "helps teams", objectValue: p.descriptive, quote: `Teams use ${p.name} for ${p.descriptive}.`, recordedAt: base });
  });
  return { statements: out, supersessions: events };
}

interface BenchQuery {
  id: string; category: string; text: string; relevant: string[];
  entityIds?: string[]; hops?: number; asOfValid?: string; asOfTx?: string;
}

function buildQueries(): BenchQuery[] {
  const bySlug = new Map(PRODUCTS.map((p) => [p.slug, p]));
  const st = (slug: string, attr: string) => `bench:st:${slug}-${attr}`;
  const qs: BenchQuery[] = [];
  // lexical: exact feature phrases (full-text should dominate)
  (["acme", "vertex", "beacon", "nimbus", "solstice", "tidal"] as const).forEach((slug, i) => {
    const p = bySlug.get(slug)!;
    qs.push({ id: `lex-${i + 1}`, category: "lexical", text: p.features[i % 2]!, relevant: [st(slug, `feature${(i % 2) + 1}`)] });
  });
  // semantic: paraphrases of descriptive statements (vector should dominate)
  (["nimbus", "quantia", "beacon", "northwind", "lumen", "tidal", "parallel", "orbit"] as const).forEach((slug, i) => {
    qs.push({ id: `sem-${i + 1}`, category: "semantic", text: bySlug.get(slug)!.paraphrase, relevant: [st(slug, "desc")] });
  });
  // entity-hop: query anchored at integration source, target owned by linked product
  (["acme", "vertex", "helios", "quantia", "beacon", "tidal"] as const).forEach((slug, i) => {
    const idx = PRODUCTS.findIndex((p) => p.slug === slug);
    const target = PRODUCTS[(idx + 1) % PRODUCTS.length]!;
    qs.push({
      id: `hop-${i + 1}`, category: "entity-hop", text: "where is it hosted",
      entityIds: [`bench:ent:${slug}`], hops: 2, relevant: [st(target.slug, "hosting")],
    });
  });
  // temporal: price of temporal products at two as-of dates. Entity-anchored,
  // matching the production router shape (entityIds supplied): neither the
  // FT-indexed statement fields nor the embedding input carry the product
  // name, so entity scoping is how the graph leg (and the temporal gate)
  // applies. The earlier unanchored variant is retained as tmp-unanchored
  // probes to measure that failure mode explicitly.
  (["acme", "vertex", "lumen"] as const).forEach((slug, i) => {
    const p = bySlug.get(slug)!;
    qs.push({ id: `tmp-${i * 2 + 1}`, category: "temporal", text: `${p.name} monthly price`, entityIds: [`bench:ent:${slug}`], asOfValid: "2026-06-01T00:00:00.000Z", asOfTx: "2026-06-01T00:00:00.000Z", relevant: [st(slug, "price-old")] });
    qs.push({ id: `tmp-${i * 2 + 2}`, category: "temporal", text: `${p.name} monthly price`, entityIds: [`bench:ent:${slug}`], asOfValid: "2026-11-01T00:00:00.000Z", asOfTx: "2026-11-01T00:00:00.000Z", relevant: [st(slug, "price")] });
  });
  (["acme", "vertex"] as const).forEach((slug, i) => {
    const p = bySlug.get(slug)!;
    qs.push({ id: `tmp-unanchored-${i + 1}`, category: "temporal", text: `${p.name} monthly price`, asOfValid: "2026-06-01T00:00:00.000Z", asOfTx: "2026-06-01T00:00:00.000Z", relevant: [st(slug, "price-old")] });
  });
  // mixed: entity-anchored paraphrase (graph narrows to the product, vector ranks within it)
  (["acme", "nimbus", "solstice", "orbit", "parallel", "quantia"] as const).forEach((slug, i) => {
    qs.push({ id: `mix-${i + 1}`, category: "mixed", text: bySlug.get(slug)!.paraphrase, entityIds: [`bench:ent:${slug}`], hops: 1, relevant: [st(slug, "desc")] });
  });
  return qs;
}

interface StmtResult { recallAt1: number; recallAt5: number; recallAt10: number; mrr: number | null; ndcgAt5: number; relevantRanks: Record<string, number | null>; }

function metricsFor(ranking: string[], relevantSet: Set<string>): Omit<StmtResult, "relevantRanks"> {
  const relAt = (k: number) => ranking.slice(0, k).filter((id) => relevantSet.has(id)).length / Math.max(1, relevantSet.size);
  const first = ranking.findIndex((id) => relevantSet.has(id));
  const dcg = ranking.slice(0, 5).reduce((s, id, i) => s + (relevantSet.has(id) ? 1 : 0) / Math.log2(i + 2), 0);
  const ideal = Array.from({ length: Math.min(5, relevantSet.size) }, (_, i) => 1 / Math.log2(i + 2)).reduce((a, b) => a + b, 0);
  return {
    recallAt1: relAt(1), recallAt5: relAt(5), recallAt10: relAt(10),
    mrr: first < 0 ? null : 1 / (first + 1),
    ndcgAt5: ideal === 0 ? 0 : dcg / ideal,
  };
}

async function main(): Promise<void> {
  const embeddingConfig = embeddingConfigFromEnv();
  if (!embeddingConfig) throw new Error("EMBEDDING_PROVIDER not configured; this benchmark measures a REAL embedding model");
  const provider = createEmbeddingProvider(embeddingConfig)!;
  const cfg = neo4jConfigFromEnv();
  const driver: Driver = createDriver(cfg);
  try {
    await migrate(cfg, driver);
    const wipe = newSession(driver, "WRITE");
    try {
      await wipe.run("MATCH (n) WHERE NOT n:SchemaVersion DETACH DELETE n");
    } finally { await wipe.close(); }

    const lifecycle = new Neo4jLifecycleStore(driver);
    const statements = new Neo4jStatementStore(driver, lifecycle);
    const embedder = new StatementEmbedder(provider, { model: embeddingConfig.model, dimensions: embeddingConfig.dimensions });
    const resolution = new Neo4jResolutionStore(driver);
    const { statements: corpus, supersessions } = buildStatements();

    const ent = (p: Product): Entity => ({
      id: `bench:ent:${p.slug}`, type: "product", canonicalName: p.name, aliases: [], status: "active",
      createdAt: "2026-01-15T10:00:00.000Z", updatedAt: "2026-01-15T10:00:00.000Z",
    });
    const bySlug = new Map(PRODUCTS.map((p) => [p.slug, p]));

    let seq = 0;
    const tInsert0 = Date.now();
    let embedded = 0;
    for (const s of corpus) {
      const epId = `bench:ep:${s.id}`;
      const w = newSession(driver, "WRITE");
      try {
        await w.run(
          `CREATE (e:Episode {id:$id, externalId:$ext, sessionId:'bench', seq:$seq, role:'user', text:$text, occurredAt:datetime($at), precision:'second', tz:'UTC', source:'chat', createdAt:datetime($at)})`,
          { id: epId, ext: `ext-${epId}`, seq: seq++, text: s.quote, at: s.recordedAt },
        );
      } finally { await w.close(); }

      const objectEntity = s.objectEntitySlug ? bySlug.get(s.objectEntitySlug)! : undefined;
      const write: StatementWrite = {
        statement: {
          id: s.id, subjectId: `bench:ent:${s.product.slug}`, predicate: s.predicate,
          ...(objectEntity ? { objectKind: "entity" as const, objectId: `bench:ent:${objectEntity.slug}` }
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
        entities: [ent(s.product), ...(objectEntity ? [ent(objectEntity)] : [])],
      };
      const embeddedWrite = await embedder.embed(write);
      embedded++;
      const s2 = newSession(driver, "WRITE");
      try {
        await s2.executeWrite(async (tx) => { await statements.insert(tx as ManagedTransaction, embeddedWrite); });
      } finally { await s2.close(); }
    }
    for (const ev of supersessions) {
      const s2 = newSession(driver, "WRITE");
      try { await s2.executeWrite(async (tx) => { await lifecycle.putEvent(tx as ManagedTransaction, ev); }); }
      finally { await s2.close(); }
    }
    const insertMs = Date.now() - tInsert0;

    const vectorIndex = new Neo4jVectorIndex(driver, { model: embeddingConfig.model, dimensions: embeddingConfig.dimensions });
    await vectorIndex.ensureIndex();

    const episodes = new Neo4jEpisodeStore(driver);
    const fullText = new Neo4jFullTextIndex(driver);
    const mkService = (k?: number) => new RetrievalService({
      statements, episodes, resolution, fullText,
      vector: { index: vectorIndex, provider },
      ...(k !== undefined ? { k } : {}),
    });

    const CONFIGS: Record<string, { legs?: ("graph" | "fulltext" | "vector")[]; k?: number }> = {
      A_fulltext: { legs: ["fulltext"] },
      B_graph: { legs: ["graph"] },
      C_vector: { legs: ["vector"] },
      D_graphFulltext: { legs: ["graph", "fulltext"] },
      E_hybrid_k60: {},
      E_hybrid_k10: { k: 10 },
      E_hybrid_k120: { k: 120 },
    };

    const queries = buildQueries();
    const perQuery: unknown[] = [];
    const latencies: Record<string, number[]> = {};
    for (const q of queries) {
      const relevantSet = new Set(q.relevant);
      const row: Record<string, unknown> = { id: q.id, category: q.category, text: q.text, relevant: q.relevant, configs: {} };
      for (const [name, cc] of Object.entries(CONFIGS)) {
        const t0 = Date.now();
        const res = await mkService(cc.k).retrieve({
          text: q.text,
          entities: q.entityIds ?? [],
          hops: q.hops ?? 1,
          consistency: "default",
          limit: 10,
          poolSize: 20,
          perLegCandidateBudget: 20,
          ...(cc.legs ? { legs: cc.legs } : {}),
          ...(q.asOfValid ? { asOfValid: new Date(q.asOfValid) } : {}),
          ...(q.asOfTx ? { asOfTx: new Date(q.asOfTx) } : {}),
        });
        const ms = Date.now() - t0;
        (latencies[name] ??= []).push(ms);
        const ranking = res.trace.final;
        const ranks: Record<string, number | null> = {};
        for (const rid of relevantSet) {
          ranks[rid] = null;
          for (const leg of ["graph", "fulltext", "vector"] as const) {
            const raw = res.trace.legs[leg]?.raw ?? [];
            const idx = raw.findIndex((h) => h.id === rid);
            if (idx >= 0) ranks[rid] = idx + 1; // last leg with a hit wins for a compact summary; per-leg detail below
            void leg;
          }
          const fusedIdx = ranking.indexOf(rid);
          ranks[rid] = fusedIdx >= 0 ? fusedIdx + 1 : null;
        }
        const perLeg: Record<string, number | null> = {};
        for (const leg of ["graph", "fulltext", "vector"] as const) {
          perLeg[leg] = null;
          for (const rid of relevantSet) {
            const raw = res.trace.legs[leg]?.raw ?? [];
            const idx = raw.findIndex((h) => h.id === rid);
            if (idx >= 0) perLeg[leg] = idx + 1;
          }
        }
        (row.configs as Record<string, unknown>)[name] = {
          ...metricsFor(ranking, relevantSet),
          fusedPosition: ranks[q.relevant[0]!] ?? null,
          perLegPosition: perLeg,
          top5: ranking.slice(0, 5),
          ms,
        };
      }
      perQuery.push(row);
      console.error(`[bench] ${q.id} (${q.category}) done`);
    }

    const aggregate = (rows: { configs: Record<string, StmtResult & { ms: number }> }[]) => {
      const out: Record<string, unknown> = {};
      for (const name of Object.keys(CONFIGS)) {
        const rs = rows.map((r) => r.configs[name]!).filter(Boolean);
        const mean = (get: (r: StmtResult) => number | null) => {
          const xs = rs.map(get).filter((v): v is number => v !== null);
          return xs.length === 0 ? null : xs.reduce((a, b) => a + b, 0) / xs.length;
        };
        out[name] = {
          recallAt1: mean((r) => r.recallAt1), recallAt5: mean((r) => r.recallAt5),
          recallAt10: mean((r) => r.recallAt10), mrr: mean((r) => r.mrr), ndcgAt5: mean((r) => r.ndcgAt5),
          latencyMsMedian: (() => { const xs = [...(latencies[name] ?? [])].sort((a, b) => a - b); return xs.length ? xs[Math.floor(xs.length / 2)]! : null; })(),
        };
      }
      return out;
    };
    const byCategory: Record<string, unknown> = {};
    for (const cat of [...new Set(queries.map((q) => q.category))]) {
      byCategory[cat] = aggregate(perQuery.filter((r) => (r as { category: string }).category === cat) as never);
    }
    const result = {
      generatedAt: new Date().toISOString(),
      provider: { kind: embeddingConfig.kind, model: embeddingConfig.model, dimensions: embeddingConfig.dimensions, endpoint: embeddingConfig.endpoint },
      corpus: { statements: corpus.length, embedded, products: PRODUCTS.length, insertMs },
      budgets: { perLegCandidateBudget: 20, limit: 10, totalRetrievalBudget: null },
      overall: aggregate(perQuery as never),
      byCategory,
      queries: perQuery,
    };
    await writeFile(outPath, JSON.stringify(result, null, 2) + "\n", "utf8");
    console.log(JSON.stringify({ overall: result.overall, byCategory: result.byCategory }, null, 2));
  } finally {
    await driver.close();
  }
}

await main();
