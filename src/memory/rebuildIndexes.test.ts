import { test } from "node:test";
import assert from "node:assert/strict";
import type { Driver } from "neo4j-driver";
import type { JobLedger } from "../jobs/ledger.js";
import type { StatementWrite } from "../contracts/ports.js";
import { InMemoryLifecycleStore } from "../fakes/memoryLifecycleStore.js";
import { InMemoryStatementStore } from "../fakes/memoryStatementStore.js";
import { rebuildVectorIndexes } from "./rebuildIndexes.js";

const statement = (id: string): StatementWrite => ({
  statement: {
    id, subjectId: "ent:acme", predicate: "supports", objectKind: "literal",
    objectValue: id, polarity: "positive", modality: "asserted", assertedBy: "user",
    epistemicStatus: "user_asserted", confidence: 0.9,
    validFrom: null, validTo: null, timePrecision: "unknown", validity: "open_ended",
    recordedAt: "2026-11-01T00:00:00.000Z",
  },
  evidence: [{
    id: `ev:${id}`, kind: "episode_span", episodeId: "ep", messageExternalId: "ext",
    spanStart: 0, spanEnd: 3, quote: "abc",
  }],
  entities: [{
    id: "ent:acme", type: "product", canonicalName: "Acme", aliases: [], status: "active",
    createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z",
  }],
});

test("rebuild re-enqueues only missing or incompatible embeddings", async () => {
  const statements = new InMemoryStatementStore(new InMemoryLifecycleStore());
  await statements.insert({}, statement("st-ok"));
  await statements.insert({}, statement("st-missing"));
  await statements.updateEmbedding({}, "st-ok", {
    status: "available", model: "model-a", dimensions: 2, embedding: [0.1, 0.2],
  });

  const driver = {
    session: () => ({
      run: async () => ({ records: [] }),
      close: async () => {},
    }),
  } as unknown as Driver;
  const calls: string[] = [];
  const ledger = {
    enqueue: async (kind: string, payload: unknown, key: string) => {
      calls.push(`${kind}:${key}:${JSON.stringify(payload)}`);
      return "job";
    },
  } as unknown as JobLedger;

  const result = await rebuildVectorIndexes({
    driver, statements, ledger, config: { model: "model-a", dimensions: 2 },
  });
  assert.equal(result.scanned, 2);
  assert.equal(result.enqueued, 1);
  assert.equal(calls.length, 1);
  assert.match(calls[0]!, /^embed:embed:/);
  assert.match(calls[0]!, /st-missing/);
});
