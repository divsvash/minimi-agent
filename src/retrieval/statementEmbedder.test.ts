import { test } from "node:test";
import assert from "node:assert/strict";
import { ValidationError } from "../core/errors.js";
import { fixedClock } from "../core/clock.js";
import type { StatementWrite } from "../contracts/ports.js";
import { ExtractionService } from "../extraction/extractEpisode.js";
import { ExtractionJobHandler } from "../extraction/extractionJobHandler.js";
import { InMemoryJobLedger } from "../fakes/memoryJobLedger.js";
import { InMemoryLifecycleStore } from "../fakes/memoryLifecycleStore.js";
import { InMemoryStatementStore } from "../fakes/memoryStatementStore.js";
import { FakeLLMProvider } from "../fakes/providers.js";
import { ScriptedEmbeddingProvider } from "../fakes/scriptedEmbeddingProvider.js";
import { JobWorker } from "../jobs/worker.js";
import { statementContentHash } from "../memory/statementContent.js";
import { VECTOR_PRODUCTION_STATUS } from "./availability.js";
import { StatementEmbedder } from "./statementEmbedder.js";

const TEXT = "We should use Postgres for the new service.";
const config = { model: "fixture-embed-v1", dimensions: 2 };

const write: StatementWrite = {
  statement: {
    id: "st-1", subjectId: "ent:sub", predicate: "should use", objectKind: "literal",
    objectValue: "Postgres", polarity: "positive", modality: "proposed", assertedBy: "user",
    epistemicStatus: "user_asserted", confidence: 0.8, validFrom: null, validTo: null,
    timePrecision: "unknown", validity: "open_ended", recordedAt: "2026-11-03T10:00:00.000Z",
  },
  evidence: [{
    id: "ev:1", kind: "episode_span", episodeId: "ep-1", messageExternalId: "ext-1",
    spanStart: 0, spanEnd: TEXT.length, quote: TEXT,
  }],
  entities: [{
    id: "ent:sub", type: "concept", canonicalName: "We", aliases: [],
    status: "active", createdAt: "2026-11-03T10:00:00.000Z", updatedAt: "2026-11-03T10:00:00.000Z",
  }],
};

test("embedding writes are model-pinned and excluded from immutable content", async () => {
  const provider = { model: config.model, embed: async (): Promise<number[][]> => [[1, 0]] };
  const embedder = new StatementEmbedder(provider, config);
  const before = statementContentHash(write.statement);
  const embedded = await embedder.embed(write);
  assert.equal(embedded.statement.embeddingModel, config.model);
  assert.equal(embedded.statement.embeddingDimensions, config.dimensions);
  assert.deepEqual(embedded.statement.embedding, [1, 0]);
  assert.equal(statementContentHash(embedded.statement), before, "embedding is derived, never immutable content");
});

test("incompatible provider model/dimensions are rejected", async () => {
  const wrongModel = new StatementEmbedder(
    new ScriptedEmbeddingProvider({ "should use Postgres": [1, 0] }, "other-model"), config,
  );
  await assert.rejects(() => wrongModel.embed(write), ValidationError);
  const wrongDim = new StatementEmbedder(
    new ScriptedEmbeddingProvider({ "should use Postgres": [1, 0, 0] }, config.model), config,
  );
  await assert.rejects(() => wrongDim.embed(write), ValidationError);
});

test("extraction writes embeddings only when an embedder is injected", async () => {
  const clock = fixedClock(new Date("2026-11-20T00:00:00.000Z"));
  const statements = new InMemoryStatementStore(new InMemoryLifecycleStore());
  const provider = new FakeLLMProvider(() => ({
    text: JSON.stringify({ candidates: [{
      subject: { name: "We" }, predicate: "should use",
      object: { kind: "literal", value: "Postgres" },
      polarity: "positive", modality: "proposed", decisionStatus: "proposed", confidence: 0.8,
      evidence: { quote: TEXT, spanStart: 0, spanEnd: TEXT.length },
    }] }),
    model: "fake-llm-1", usage: { inputTokens: 1, outputTokens: 1 }, finishReason: "stop",
  }));
  const episode = {
    id: "ep-1", externalId: "ext-1", sessionId: "s", seq: 0, role: "user" as const,
    text: TEXT, occurredAt: "2026-11-03T10:00:00.000Z", precision: "second" as const,
    tz: "UTC", source: "chat" as const, createdAt: "2026-11-03T10:00:00.000Z",
  };
  const embedder = new StatementEmbedder(
    { model: config.model, embed: async (): Promise<number[][]> => [[1, 0]] }, config,
  );
  const handler = new ExtractionJobHandler<object>({
    episodes: { byId: async () => episode },
    extractor: new ExtractionService({ provider, clock, timeoutMs: 0 }),
    statements, embedder, clock,
  });
  const ledger = new InMemoryJobLedger();
  const worker = new JobWorker<object>(ledger, [handler], { workerId: "w", leaseRenewMs: 0, idleDelayMs: 0 });
  ledger.enqueue("extract", { episodeId: episode.id }, "extract:embed", { maxAttempts: 1 });
  assert.equal(await worker.runOnce(), "completed");
  assert.equal((await statements.byId(statements.allStatements()[0]!.id))!.embeddingModel, config.model);
});

test("production vector leg is explicitly marked implemented but configuration-gated", () => {
  assert.equal(VECTOR_PRODUCTION_STATUS.implemented, true);
  assert.match(VECTOR_PRODUCTION_STATUS.reason, /only active when EMBEDDING_PROVIDER is configured/);
});
