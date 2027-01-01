/**
 * Real-provider measurement (opt-in, NOT part of CI or the scripted eval).
 *
 * Exercises actually-configured providers end-to-end:
 *  - embeddings: real provider vectors over the ablation corpora, vector-only
 *    and full-hybrid recall@5 vs qrels, compared with the scripted baseline;
 *  - extraction: real LLM through the production ExtractionService over the
 *    golden extraction cases, scored against gold labels, plus LLM-judged
 *    semantic support (citation precision) per accepted statement.
 *
 * Usage (env via embeddingConfigFromEnv / llmConfigFromEnv, see .env.example):
 *   EMBEDDING_PROVIDER=local EMBEDDING_MODEL=nomic-embed-text \
 *   EMBEDDING_DIMENSIONS=768 EMBEDDING_TIMEOUT_MS=120000 \
 *   LLM_PROVIDER=ollama LLM_MODEL=qwen2.5-coder:3b \
 *   npx tsx eval/realProvider.ts embeddings|extraction|summary [--out results.jsonl]
 *
 * Extraction results append as JSONL and are resumable (completed case ids
 * are skipped). Local models report 0 USD; token counts and wall latency are
 * recorded per call regardless of provider.
 */
import { appendFile, readFile, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { z } from "zod";
import { fixedClock } from "../src/core/clock.js";
import {
  EntitySchema, EpisodeSchema, EpisodePrecisionSchema, LifecycleEventSchema,
  ModalitySchema, PolaritySchema, ValiditySchema,
  type CandidateStatement, type Episode,
} from "../src/contracts/schemas.js";
import type { StatementWrite, LLMProvider, LLMResponse } from "../src/contracts/ports.js";
import { createEmbeddingProvider, embeddingConfigFromEnv } from "../src/interfaces/embedding.js";
import { createLLMProvider, llmConfigFromEnv } from "../src/interfaces/llm.js";
import { ExtractionService } from "../src/extraction/extractEpisode.js";
import { ProviderError, ProviderTimeoutError, ValidationError } from "../src/core/errors.js";
import { normalizeMention, normalizePredicate } from "../src/extraction/validate.js";
import { InMemoryEpisodeStore } from "../src/fakes/memoryEpisodeStore.js";
import { InMemoryFullTextIndex } from "../src/fakes/memoryFullTextIndex.js";
import { InMemoryLifecycleStore } from "../src/fakes/memoryLifecycleStore.js";
import { InMemoryResolutionStore } from "../src/fakes/memoryResolutionStore.js";
import { InMemoryStatementStore } from "../src/fakes/memoryStatementStore.js";
import { InMemoryVectorIndex } from "../src/fakes/memoryVectorIndex.js";
import { RetrievalService } from "../src/retrieval/service.js";
import { statementEmbeddingInput } from "../src/retrieval/embeddingInput.js";
import { cosineSimilarity } from "../src/retrieval/vectorConfig.js";

const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const mode = process.argv[2] ?? "all";
const outPath = arg("--out") ?? "real-provider-results.jsonl";
const onlyCase = arg("--case");

class Meter {
  calls = 0;
  errors = 0;
  inputTokens = 0;
  outputTokens = 0;
  latenciesMs: number[] = [];
}

function timedLlm(inner: LLMProvider, meter: Meter): LLMProvider {
  return {
    async complete(request): Promise<LLMResponse> {
      const t0 = Date.now();
      try {
        const res = await inner.complete(request);
        meter.calls += 1;
        meter.latenciesMs.push(Date.now() - t0);
        meter.inputTokens += res.usage.inputTokens;
        meter.outputTokens += res.usage.outputTokens;
        return res;
      } catch (err) {
        meter.calls += 1;
        meter.errors += 1;
        meter.latenciesMs.push(Date.now() - t0);
        throw err;
      }
    },
  };
}

const stats = (xs: number[]): { count: number; p50: number | null; p95: number | null; max: number | null } => {
  if (xs.length === 0) return { count: 0, p50: null, p95: null, max: null };
  const s = [...xs].sort((a, b) => a - b);
  const at = (q: number) => s[Math.min(s.length - 1, Math.floor(q * s.length))]!;
  return { count: s.length, p50: at(0.5), p95: at(0.95), max: s[s.length - 1]! };
};

/* ---------------- embeddings ---------------- */

const SimpleStatementSchema = z.object({
  id: z.string().min(1), subjectId: z.string().min(1), predicate: z.string().min(1),
  objectValue: z.string().default("value"), objectId: z.string().optional(),
  modality: ModalitySchema.default("asserted"), polarity: PolaritySchema.default("positive"),
  recordedAt: z.string(), validFrom: z.string().nullable().default(null),
  validTo: z.string().nullable().default(null), timePrecision: EpisodePrecisionSchema.default("day"),
  validity: ValiditySchema.default("open_ended"), validTimeZone: z.string().optional(),
  episodeId: z.string().min(1), quote: z.string().min(1),
});
type Simple = z.infer<typeof SimpleStatementSchema>;

function toWrite(s: Simple): StatementWrite {
  return {
    statement: {
      id: s.id, subjectId: s.subjectId, predicate: s.predicate,
      ...(s.objectId ? { objectKind: "entity" as const, objectId: s.objectId }
        : { objectKind: "literal" as const, objectValue: s.objectValue }),
      polarity: s.polarity, modality: s.modality, assertedBy: "user",
      epistemicStatus: "user_asserted", confidence: 0.9,
      validFrom: s.validFrom, validTo: s.validTo, timePrecision: s.timePrecision, validity: s.validity,
      ...(s.validTimeZone ? { validTimeZone: s.validTimeZone } : {}),
      recordedAt: s.recordedAt,
    },
    evidence: [{
      id: `ev:${s.id}`, kind: "episode_span", episodeId: s.episodeId,
      messageExternalId: `ext-${s.episodeId}`, spanStart: 0, spanEnd: s.quote.length, quote: s.quote,
    }],
    entities: [
      { id: s.subjectId, type: "product", canonicalName: "Entity", aliases: [], status: "active", createdAt: s.recordedAt, updatedAt: s.recordedAt },
      ...(s.objectId ? [{ id: s.objectId, type: "product" as const, canonicalName: "Entity", aliases: [], status: "active" as const, createdAt: s.recordedAt, updatedAt: s.recordedAt }] : []),
    ],
  };
}

async function runEmbeddings(): Promise<void> {
  const config = embeddingConfigFromEnv();
  if (!config) throw new Error("EMBEDDING_PROVIDER is not configured (see .env.example); refusing to fake vectors");
  const provider = createEmbeddingProvider(config)!;
  const qrels = JSON.parse(await readFile("eval/qrels.json", "utf8")) as {
    entries: Record<string, { retrieval: { relevant: { id: string }[] } }>;
  };
  const groups = ["abl-e-full-hybrid", "abl2-e-full-hybrid", "abl3-e-full-hybrid", "abl4-e-full-hybrid"];
  const embedMeter = new Meter();
  const rows: unknown[] = [];
  for (const gid of groups) {
    const fixture = JSON.parse(await readFile(`eval/golden/${gid}.json`, "utf8")) as {
      input: {
        question: string; perLegCandidateBudget?: number; totalRetrievalBudget?: number;
        episodes: unknown[]; statements: unknown[]; entities: unknown[]; events?: unknown[];
        vectors: Record<string, number[]>; queryVectors?: Record<string, number[]>;
        query: { entityIds?: string[]; asOfValid?: string; asOfTx?: string; hops?: number };
      };
    };
    const inp = fixture.input;
    const clock = fixedClock(new Date("2026-11-20T00:00:00.000Z"));
    const lifecycle = new InMemoryLifecycleStore();
    const statements = new InMemoryStatementStore(lifecycle);
    const episodes = new InMemoryEpisodeStore();
    episodes.seed(inp.episodes as never);
    const resolution = new InMemoryResolutionStore(statements, clock);
    for (const e of inp.entities as never[]) await resolution.putEntity({}, e as never);
    const writes = (inp.statements as Simple[]).map((s) => SimpleStatementSchema.parse(s)).map(toWrite);
    for (const w of writes) await statements.insert({}, w);
    for (const ev of (inp.events ?? []) as never[]) await lifecycle.putEvent({}, ev as never);

    const t0 = Date.now();
    const realVectors: Record<string, number[]> = {};
    for (const w of writes) {
      const [v] = await provider.embed([statementEmbeddingInput(w.statement)]);
      realVectors[w.statement.id] = v!;
    }
    const embedMs = Date.now() - t0;
    embedMeter.calls += writes.length;
    embedMeter.latenciesMs.push(embedMs);

    const relevant = new Set((qrels.entries[gid]?.retrieval.relevant ?? []).map((r) => r.id));
    const query = {
      text: inp.question,
      entities: inp.query.entityIds ?? [],
      hops: inp.query.hops ?? 1,
      consistency: "default" as const,
      limit: 5,
      poolSize: 20,
      perLegCandidateBudget: inp.perLegCandidateBudget,
      totalRetrievalBudget: inp.totalRetrievalBudget,
      ...(inp.query.asOfValid ? { asOfValid: new Date(inp.query.asOfValid) } : {}),
      ...(inp.query.asOfTx ? { asOfTx: new Date(inp.query.asOfTx) } : {}),
    };
    const svc = (vectors: Record<string, number[]>) => new RetrievalService({
      statements, episodes, resolution,
      fullText: new InMemoryFullTextIndex(statements),
      vector: { index: new InMemoryVectorIndex({ model: config.model, dimensions: config.dimensions }, vectors), provider },
    });
    const recallOf = (ids: string[]) => relevant.size === 0 ? null : ids.slice(0, 5).filter((id) => relevant.has(id)).length / relevant.size;

    const vecOnly = await svc(realVectors).retrieve({ ...query, legs: ["vector"] });
    const hybrid = await svc(realVectors).retrieve({ ...query });

    // Scripted baseline, replicating the fixture's flat vectors exactly:
    // cosine desc (tie id), per-leg slice, score>0 filter, limit 5.
    const qv = inp.queryVectors?.[inp.question] ?? [];
    const scriptedTop = Object.entries(inp.vectors)
      .map(([id, v]) => ({ id, score: cosineSimilarity(qv, v) }))
      .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
      .slice(0, inp.perLegCandidateBudget ?? 20)
      .filter((h) => h.score > 0)
      .slice(0, 5)
      .map((h) => h.id);

    rows.push({
      group: gid,
      relevant: [...relevant],
      realVectorRecallAt5: recallOf(vecOnly.trace.final),
      realVectorTop5: vecOnly.trace.final,
      realHybridRecallAt5: recallOf(hybrid.trace.final),
      realHybridTop5: hybrid.trace.final,
      scriptedVectorRecallAt5: recallOf(scriptedTop),
      statementEmbedMsTotal: embedMs,
      statementsEmbedded: writes.length,
    });
    console.error(`[embeddings] ${gid} real-vector=${rows[rows.length - 1] ? (rows[rows.length - 1] as { realVectorRecallAt5: number | null }).realVectorRecallAt5 : "?"} scripted=${recallOf(scriptedTop)} hybrid=${recallOf(hybrid.trace.final)}`);
  }
  console.log(JSON.stringify({
    provider: { kind: config.kind, model: config.model, dimensions: config.dimensions, endpoint: config.endpoint },
    embedLatency: stats(embedMeter.latenciesMs),
    groups: rows,
  }, null, 2));
}

/* ---------------- extraction + judged support ---------------- */

function signature(x: { subject: string; predicate: string; object: string; polarity: string; modality: string; decisionStatus?: string | null }): string {
  return [
    normalizeMention(x.subject).toLocaleLowerCase(),
    normalizePredicate(x.predicate),
    normalizeMention(x.object).toLocaleLowerCase(),
    x.polarity, x.modality, x.decisionStatus ?? "",
  ].join("|");
}
const fromCandidate = (c: CandidateStatement) => signature({
  subject: c.subject.name, predicate: c.predicate,
  object: c.object.kind === "entity" ? c.object.name : String(c.object.value),
  polarity: c.polarity, modality: c.modality, decisionStatus: c.decisionStatus ?? null,
});

async function judgeSupport(provider: LLMProvider, quote: string, statement: string): Promise<boolean | null> {
  const res = await provider.complete({
    messages: [
      { role: "system", content: "You judge whether a quoted text supports an extracted statement. Reply with JSON only: {\"supported\": true|false}. Supported means the quote itself states or directly entails the statement's subject, predicate, object, polarity and modality." },
      { role: "user", content: `QUOTE:\n${quote}\n\nSTATEMENT:\n${statement}` },
    ],
    temperature: 0, maxTokens: 200,
  });
  const m = /"supported"\s*:\s*(true|false)/.exec(res.text);
  return m ? m[1] === "true" : null;
}

async function runExtraction(): Promise<void> {
  const config = llmConfigFromEnv();
  if (!config) throw new Error("LLM_PROVIDER is not configured (see .env.example); refusing to fake extraction");
  const meter = new Meter();
  const provider = timedLlm(createLLMProvider(config)!, meter);
  const done = new Set<string>();
  if (existsSync(outPath)) {
    for (const line of (await readFile(outPath, "utf8")).split("\n")) {
      if (!line.trim()) continue;
      try { done.add((JSON.parse(line) as { caseId: string }).caseId); } catch { /* ignore partial line */ }
    }
  }
  const files = (await readdir("eval/golden")).filter((f) => f.startsWith("extr")).sort();
  const service = new ExtractionService({ provider, model: config.model, timeoutMs: config.timeoutMs, maxProviderAttempts: 1 });
  for (const f of files) {
    const fixture = JSON.parse(await readFile(`eval/golden/${f}`, "utf8")) as {
      id: string;
      input: { episode: Episode; labels?: { subject: string; predicate: string; object: string; polarity: string; modality: string; decisionStatus?: string | null }[] };
    };
    if (done.has(fixture.id)) continue;
    if (onlyCase && !fixture.id.includes(onlyCase)) continue;
    const episode = EpisodeSchema.parse(fixture.input.episode);
    const labels = fixture.input.labels ?? [];
    const lat0 = meter.latenciesMs.length;
    const rec: Record<string, unknown> = { caseId: fixture.id, labelsTotal: labels.length, ok: false };
    try {
      const result = await service.extractEpisode(episode);
      const candSigs = result.acceptedCandidates.map(fromCandidate);
      const labelSigs = labels.map(signature);
      const matched = candSigs.filter((s) => labelSigs.includes(s)).length;
      rec.ok = true;
      rec.accepted = result.acceptedCandidates.length;
      rec.matchedLabels = matched;
      rec.providerCalls = result.providerCalls;
      rec.extractionModel = result.extractionModel;
      rec.candidates = result.acceptedCandidates.map((c) => ({
        subject: c.subject.name, predicate: c.predicate,
        object: c.object.kind === "entity" ? c.object.name : String(c.object.value),
        modality: c.modality, quote: c.evidence.quote,
      }));
      let judged = 0, supported = 0;
      for (const c of result.acceptedCandidates) {
        const stmtText = `${c.subject.name} | ${c.predicate} | ${c.object.kind === "entity" ? c.object.name : String(c.object.value)} | ${c.polarity} | ${c.modality}`;
        const verdict = await judgeSupport(provider, c.evidence.quote ?? "", stmtText);
        rec[`judge:${judged}`] = verdict;
        if (verdict !== null) { judged += 1; if (verdict) supported += 1; }
      }
      rec.judged = judged;
      rec.supported = supported;
    } catch (err) {
      rec.error = err instanceof Error ? err.message.slice(0, 300) : String(err);
      // Failure taxonomy: model-output (parse/schema), validator, provider.
      rec.failureClass =
        err instanceof ValidationError
          ? err.message.startsWith("extraction response is not valid JSON") ? "parse_error"
            : err.message.startsWith("extraction response failed schema validation") ? "schema_error"
            : err.message.startsWith("extraction rejected") ? "validator_rejection"
            : "validation_error"
          : err instanceof ProviderTimeoutError ? "provider_timeout"
          : err instanceof ProviderError ? "provider_error"
          : "unknown_error";
    }
    rec.latencyMs = meter.latenciesMs.slice(lat0).reduce((a, b) => a + b, 0);
    rec.tokensSoFar = { input: meter.inputTokens, output: meter.outputTokens, calls: meter.calls, errors: meter.errors };
    await appendFile(outPath, JSON.stringify(rec) + "\n", "utf8");
    console.error(`[extraction] ${fixture.id} ok=${rec.ok} accepted=${rec.accepted ?? 0} judged=${rec.judged ?? 0} supported=${rec.supported ?? 0}`);
  }
  console.log(JSON.stringify({ provider: { kind: config.kind, model: config.model, endpoint: config.endpoint }, meter: { calls: meter.calls, errors: meter.errors, inputTokens: meter.inputTokens, outputTokens: meter.outputTokens, latency: stats(meter.latenciesMs) } }, null, 2));
}

/* ---------------- summary over JSONL ---------------- */

async function runSummary(): Promise<void> {
  const rows = (await readFile(outPath, "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
  const okRows = rows.filter((r) => r.ok === true);
  const accepted = okRows.reduce((a, r) => a + (r.accepted as number), 0);
  const matched = okRows.reduce((a, r) => a + (r.matchedLabels as number), 0);
  // Recall denominator covers every attempted case: a failed extraction
  // matches none of its gold labels.
  const labels = rows.reduce((a, r) => a + (r.labelsTotal as number), 0);
  const judged = okRows.reduce((a, r) => a + (r.judged as number), 0);
  const supported = okRows.reduce((a, r) => a + (r.supported as number), 0);
  const failureClasses: Record<string, number> = {};
  for (const r of rows) {
    const c = (r.failureClass as string | undefined) ?? (r.ok ? "none" : "unclassified");
    failureClasses[c] = (failureClasses[c] ?? 0) + 1;
  }
  console.log(JSON.stringify({
    cases: rows.length,
    extractionSucceeded: okRows.length,
    extractionFailed: rows.length - okRows.length,
    microPrecisionVsGold: accepted === 0 ? null : matched / accepted,
    microRecallVsGold: labels === 0 ? null : matched / labels,
    acceptedStatements: accepted,
    goldLabels: labels,
    matched: matched,
    citationPrecisionLlmJudged: judged === 0 ? null : supported / judged,
    judgedStatements: judged,
    failureClasses,
    rows,
  }, null, 2));
}

if (mode === "embeddings" || mode === "all") await runEmbeddings();
if (mode === "extraction" || mode === "all") await runExtraction();
if (mode === "summary") await runSummary();
if (!["embeddings", "extraction", "summary", "all"].includes(mode)) {
  console.error(`unknown mode: ${mode} (expected embeddings|extraction|summary|all)`);
  process.exit(2);
}
