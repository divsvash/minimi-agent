import { test } from "node:test";
import assert from "node:assert/strict";
import type { AnswerRecord } from "../contracts/schemas.js";
import { InMemoryJobLedger } from "../fakes/memoryJobLedger.js";
import { InMemoryAnswerStore } from "../fakes/memoryAnswerStore.js";
import { JobWorker } from "../jobs/worker.js";
import { AnswerJobHandler } from "./answerJobHandler.js";

const record = (id: string, question: string): AnswerRecord => ({
  id, question, answeredAt: "2026-11-03T12:00:00.000Z",
  answer: {
    status: "answered", partial: false, question,
    claims: [{
      text: "asked about Postgres hosting", modality: "questioned",
      epistemicStatus: "user_asserted", evidenceIds: ["ev:1"], supported: true,
    }],
    uncitedClaims: [], conflicts: [], citations: ["ev:1"], insufficientEvidence: false,
  },
  evidenceRefs: ["ep-1", "ev:1"], planHash: `plan:${id}`, planSource: "router",
});

const runtime = () => {
  const answers = new InMemoryAnswerStore();
  const ledger = new InMemoryJobLedger();
  const worker = new JobWorker<object>(ledger, [new AnswerJobHandler(answers)], {
    workerId: "answer-worker", leaseRenewMs: 0, idleDelayMs: 0,
  });
  return { answers, ledger, worker };
};

test("an answer is persisted by a completed fenced job", async () => {
  const { answers, ledger, worker } = runtime();
  const r = record("ans-1", "What did I ask on 3 November?");
  await ledger.enqueue("answer", { record: r }, "answer:ans-1", { maxAttempts: 1 });
  assert.equal(await worker.runOnce(), "completed");
  assert.deepEqual(await answers.byId("ans-1"), r);
});

test("a stale answer commit exposes no durable record", async () => {
  const { answers, ledger, worker } = runtime();
  const r = record("ans-stale", "What did I ask on 3 November?");
  await ledger.enqueue("answer", { record: r }, "answer:ans-stale", { maxAttempts: 1 });
  ledger.failNextFence(1);
  assert.equal(await worker.runOnce(), "stale");
  assert.equal(await answers.byId("ans-stale"), null);
});

test("repeated requests keep one record; distinct answers are not collapsed", async () => {
  const { answers, ledger, worker } = runtime();
  const first = record("ans-1", "What did I ask on 3 November?");
  const second = record("ans-2", "Which CRM did we shortlist?");
  await ledger.enqueue("answer", { record: first }, "answer:ans-1", { maxAttempts: 1 });
  await ledger.enqueue("answer", { record: first }, "answer:ans-1", { maxAttempts: 1 });
  await ledger.enqueue("answer", { record: second }, "answer:ans-2", { maxAttempts: 1 });
  assert.equal(await worker.runOnce(), "completed", "first answer persisted");
  assert.equal(await worker.runOnce(), "completed", "the duplicate enqueue created no second job; this is the distinct answer");
  assert.equal(await worker.runOnce(), "idle");

  assert.deepEqual(await answers.byId("ans-1"), first);
  assert.deepEqual(await answers.byId("ans-2"), second);
  const found = await answers.byQuestion(first.question);
  assert.equal(found.length, 1, "the original answer stays retrievable for verification");
});
