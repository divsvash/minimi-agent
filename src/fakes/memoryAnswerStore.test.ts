import { test } from "node:test";
import assert from "node:assert/strict";
import { ConflictError } from "../core/errors.js";
import type { AnswerRecord } from "../contracts/schemas.js";
import { InMemoryAnswerStore } from "./memoryAnswerStore.js";

const record = (over: Partial<AnswerRecord> = {}): AnswerRecord => ({
  id: "ans-1",
  question: "What did I ask on 3 November?",
  answeredAt: "2026-11-03T12:00:00.000Z",
  answer: {
    status: "answered", partial: false, question: "What did I ask on 3 November?",
    claims: [{
      text: "asked about Postgres hosting", modality: "questioned",
      epistemicStatus: "user_asserted", evidenceIds: ["ev:1"], supported: true,
    }],
    uncitedClaims: [], conflicts: [], citations: ["ev:1"], insufficientEvidence: false,
  },
  evidenceRefs: ["ep-1", "ev:1", "stmt:1"],
  planHash: "plan:hash", planSource: "router",
  ...over,
});

test("an answer record is immutable and idempotent on replay", async () => {
  const store = new InMemoryAnswerStore();
  const stored = await store.insert({}, record());
  assert.equal(stored.id, "ans-1");
  const replay = await store.insert({}, record());
  assert.deepEqual(replay, stored);

  await assert.rejects(
    () => store.insert({}, record({ answer: { ...record().answer, status: "partial", partial: true } })),
    ConflictError,
  );
  assert.equal((await store.byId("ans-1"))!.answer.status, "answered");
});

test("answers are queryable by normalized question and newest first", async () => {
  const store = new InMemoryAnswerStore();
  await store.insert({}, record());
  await store.insert({}, record({
    id: "ans-2", answeredAt: "2026-11-19T12:00:00.000Z",
    question: "  what did I ask on 3 november?  ",
  }));
  const found = await store.byQuestion("What did I ask on 3 November?");
  assert.deepEqual(found.map((r) => r.id), ["ans-2", "ans-1"]);
});
