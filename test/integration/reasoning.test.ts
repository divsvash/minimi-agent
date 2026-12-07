import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type { ManagedTransaction } from "neo4j-driver";
import { freshDatabase, closeDatabase, type TestContext } from "./helpers.js";
import { newSession } from "../../src/interfaces/neo4j.js";
import { Neo4jAnswerStore } from "../../src/memory/answerStore.js";
import type { AnswerRecord } from "../../src/contracts/schemas.js";

/** Slice 8 answer-record persistence against real Neo4j. NOT run without approval. */

let ctx: TestContext;
before(async () => { ctx = await freshDatabase(); });
after(async () => { await closeDatabase(ctx); });

const record = (id: string): AnswerRecord => ({
  id, question: "What did I ask on 3 November?",
  answeredAt: "2026-11-03T12:00:00.000Z",
  answer: {
    status: "answered", partial: false, question: "What did I ask on 3 November?",
    claims: [{
      text: "asked about Postgres hosting", modality: "questioned",
      epistemicStatus: "user_asserted", evidenceIds: ["ev:1"], supported: true,
    }],
    uncitedClaims: [], conflicts: [], citations: ["ev:1"], insufficientEvidence: false,
  },
  evidenceRefs: ["ep-1", "ev:1"], planHash: "plan:hash", planSource: "router",
});

test("answer records are immutable and deduplicated in Neo4j", async () => {
  const store = new Neo4jAnswerStore(ctx.driver);
  const session = newSession(ctx.driver, "WRITE");
  try {
    await session.executeWrite(async (tx) => {
      const first = await store.insert(tx as ManagedTransaction, record("ans-1"));
      const replay = await store.insert(tx as ManagedTransaction, record("ans-1"));
      assert.equal(first.id, replay.id);
    });
  } finally {
    await session.close();
  }
  const found = await store.byQuestion("what did I ask on 3 november?");
  assert.equal(found.length, 1);
  assert.equal(found[0]!.answer.claims[0]!.modality, "questioned");
});
