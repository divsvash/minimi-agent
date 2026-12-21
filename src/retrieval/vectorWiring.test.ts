import { test } from "node:test";
import assert from "node:assert/strict";
import { fixedClock } from "../core/clock.js";
import type { StatementWrite } from "../contracts/ports.js";
import { InMemoryEpisodeStore } from "../fakes/memoryEpisodeStore.js";
import { InMemoryFullTextIndex } from "../fakes/memoryFullTextIndex.js";
import { InMemoryLifecycleStore } from "../fakes/memoryLifecycleStore.js";
import { InMemoryResolutionStore } from "../fakes/memoryResolutionStore.js";
import { InMemoryStatementStore } from "../fakes/memoryStatementStore.js";
import { InMemoryVectorIndex } from "../fakes/memoryVectorIndex.js";
import { ScriptedEmbeddingProvider } from "../fakes/scriptedEmbeddingProvider.js";
import { RetrievalService } from "./service.js";

const write: StatementWrite = {
  statement: {
    id: "st-v", subjectId: "ent:acme", predicate: "supports", objectKind: "literal",
    objectValue: "semantic target", polarity: "positive", modality: "asserted",
    assertedBy: "user", epistemicStatus: "user_asserted", confidence: 0.9,
    validFrom: null, validTo: null, timePrecision: "unknown", validity: "open_ended",
    recordedAt: "2026-11-01T00:00:00.000Z",
  },
  evidence: [{
    id: "ev:v", kind: "episode_span", episodeId: "ep-v", messageExternalId: "ext",
    spanStart: 0, spanEnd: 10, quote: "semantic target",
  }],
  entities: [{
    id: "ent:acme", type: "product", canonicalName: "Acme", aliases: [], status: "active",
    createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z",
  }],
};

async function service() {
  const statements = new InMemoryStatementStore(new InMemoryLifecycleStore());
  await statements.insert({}, write);
  const episodes = new InMemoryEpisodeStore();
  const resolution = new InMemoryResolutionStore(statements, fixedClock(new Date("2026-11-01T00:00:00.000Z")));
  const config = { model: "scripted-embed-1", dimensions: 2 };
  return new RetrievalService({
    statements, episodes, resolution,
    fullText: new InMemoryFullTextIndex(statements),
    vector: {
      index: new InMemoryVectorIndex(config, { "st-v": [1, 0] }),
      provider: new ScriptedEmbeddingProvider({ "find semantic target": [1, 0] }, config.model),
    },
  });
}

test("strong consistency skips a configured vector leg", async () => {
  const result = await (await service()).retrieve({
    text: "find semantic target", consistency: "strong", limit: 5,
  });
  assert.ok(result.unavailable.some((line) => line.includes("consistency=strong")));
  assert.equal(result.fusedPaths.includes("vector"), false);
  assert.equal(result.trace.legs.vector!.enabled, true);
});

test("leg selection can run vector alone", async () => {
  const result = await (await service()).retrieve({
    text: "find semantic target", legs: ["vector"], limit: 5,
  });
  assert.equal(result.bundle.statements[0]?.id, "st-v");
  assert.deepEqual(result.fusedPaths, ["vector"]);
  assert.equal(result.trace.legs.graph!.enabled, false);
  assert.equal(result.trace.legs.fulltext!.enabled, false);
});
