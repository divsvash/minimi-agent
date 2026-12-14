import { test } from "node:test";
import assert from "node:assert/strict";
import type { AnswerRecord } from "../contracts/schemas.js";
import type { ResearchOutcome, StatementWrite } from "../contracts/ports.js";
import { fixedClock } from "../core/clock.js";
import { InMemoryEpisodeStore } from "../fakes/memoryEpisodeStore.js";
import { InMemoryEvidenceResolver } from "../fakes/memoryEvidenceResolver.js";
import { InMemoryJobLedger } from "../fakes/memoryJobLedger.js";
import { InMemoryLifecycleStore } from "../fakes/memoryLifecycleStore.js";
import { InMemoryAnswerStore } from "../fakes/memoryAnswerStore.js";
import { InMemoryStatementStore } from "../fakes/memoryStatementStore.js";
import { FakeLLMProvider } from "../fakes/providers.js";
import { JobWorker } from "../jobs/worker.js";
import { StructuredSynthesizer } from "../synthesis/synthesizer.js";
import { AnswerJobHandler } from "./answerJobHandler.js";
import { buildReasoningRuntime } from "./runtime.js";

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

test("a question runs the full flow and persists the produced answer record", async () => {
  const question = "Which CRMs did we shortlist?";
  const now = new Date("2026-11-20T12:00:00.000Z");
  const answers = new InMemoryAnswerStore();
  const ledger = new InMemoryJobLedger();
  const worker = new JobWorker<object>(ledger, [new AnswerJobHandler(answers)], {
    workerId: "answer-worker", leaseRenewMs: 0, idleDelayMs: 0,
  });

  const episodes = new InMemoryEpisodeStore();
  episodes.seed([{
    id: "ep-1", externalId: "ext-1", sessionId: "s", seq: 0, role: "user",
    text: "We shortlisted HubSpot on 3 November.", occurredAt: "2026-11-03T10:00:00.000Z",
    precision: "second", tz: "UTC", source: "chat", createdAt: "2026-11-03T10:00:00.000Z",
  }]);
  const write: StatementWrite = {
    statement: {
      id: "stmt-1", subjectId: "ent:we", predicate: "shortlisted", objectKind: "literal",
      objectValue: "HubSpot", polarity: "positive", modality: "shortlisted", assertedBy: "user",
      epistemicStatus: "user_asserted", confidence: 0.9, validFrom: null, validTo: null,
      timePrecision: "unknown", validity: "open_ended", recordedAt: "2026-11-03T10:00:00.000Z",
    },
    evidence: [{
      id: "ev:stmt-1", kind: "episode_span", episodeId: "ep-1", messageExternalId: "ext-1",
      spanStart: 0, spanEnd: 28, quote: "We shortlisted HubSpot on 3 November.",
    }],
    entities: [{
      id: "ent:we", type: "concept", canonicalName: "We", aliases: [], status: "active",
      createdAt: "2026-11-03T10:00:00.000Z", updatedAt: "2026-11-03T10:00:00.000Z",
    }],
  };
  const statements = new InMemoryStatementStore(new InMemoryLifecycleStore());
  await statements.insert({}, write);
  const llm = new FakeLLMProvider(() => ({
    text: JSON.stringify({ claims: [{ text: "shortlisted HubSpot", evidenceIds: ["ev:stmt-1"] }] }),
    model: "fake-synthesis", usage: { inputTokens: 10, outputTokens: 10 }, finishReason: "stop",
  }));
  const flowDeps = {
    episodes,
    statements,
    retrieval: {} as never,
    resolution: {} as never,
    research: {} as never,
    synthesizer: new StructuredSynthesizer({ provider: llm }),
    evidenceResolver: new InMemoryEvidenceResolver(statements, episodes),
    clock: fixedClock(now),
  } as never;
  const reasoning = buildReasoningRuntime(
    {} as never,
    ledger as never,
    {} as never,
    { answers: answers as never, answerHandler: new AnswerJobHandler(answers) as never },
    { clock: fixedClock(now), flowDeps },
  );

  const outcome = await reasoning.answerQuestion({ question });
  assert.equal(outcome.plan.class, "Q4");
  assert.ok(outcome.persistence, "the produced answer was enqueued for persistence");
  assert.equal(await worker.runOnce(), "completed");
  const stored = await answers.byId(outcome.persistence.answerId);
  assert.ok(stored, "the answer is durable after the fenced worker commits");
  assert.deepEqual(stored!.answer, outcome.result.answerRecord!.answer);
  assert.equal(stored!.question, question);
});

test("a verification request cannot use an answer job that is still pending", async () => {
  const question = "Is the shortlist still correct?";
  const now = new Date("2026-11-20T12:00:00.000Z");
  const answers = new InMemoryAnswerStore();
  const ledger = new InMemoryJobLedger();
  const worker = new JobWorker<object>(ledger, [new AnswerJobHandler(answers)], {
    workerId: "answer-worker", leaseRenewMs: 0, idleDelayMs: 0,
  });
  const outcome = (): ResearchOutcome => ({
    verdict: "no_change_found", reason: "no_successful_attempt",
    run: {
      id: "run-stub", entity: "unknown", attribute: "pricing.amount", dimensions: {},
      queries: [], startedAt: now.toISOString(), completedAt: now.toISOString(), attempts: [],
    },
    persisted: false,
  });
  const flowDeps = {
    episodes: { byOccurredRange: async () => [], search: async () => [] } as never,
    statements: { activeAt: async () => [] } as never,
    retrieval: {} as never,
    resolution: { resolve: async () => ({ outcome: "new_entity" }) } as never,
    research: { observeUncommitted: async () => outcome() } as never,
    synthesizer: {
      synthesize: async ({ question: q }: { question: string }) => ({
        status: "insufficient_evidence", partial: false, question: q,
        claims: [], uncitedClaims: [], conflicts: [], citations: [], insufficientEvidence: true,
      }),
    } as never,
    clock: fixedClock(now),
  } as never;
  const reasoning = buildReasoningRuntime(
    {} as never,
    ledger as never,
    {} as never,
    { answers: answers as never, answerHandler: new AnswerJobHandler(answers) as never },
    {
      clock: fixedClock(now),
      flowDeps,
      llm: new FakeLLMProvider(() => ({
        text: JSON.stringify({ class: "Q2", needsVerification: true }),
        model: "fake-planner", usage: { inputTokens: 10, outputTokens: 10 }, finishReason: "stop",
      })),
    },
  );

  const first = await reasoning.answerQuestion({ question });
  assert.equal(first.plan.class, "Q2");
  assert.equal(first.originalAnswerSource, "none");
  assert.equal(first.result.originalAnswer, null);
  assert.equal(first.persistence?.status, "queued");
  assert.equal(first.persistence?.durable, false);
  assert.equal(await answers.byId(first.persistence!.answerId), null, "not readable before the worker commits");
  assert.equal(await worker.runOnce(), "completed");
  assert.ok(await answers.byId(first.persistence!.answerId));

  const followUp = await reasoning.answerQuestion({ question });
  assert.equal(followUp.originalAnswerSource, "answer_store");
  assert.equal(followUp.result.originalAnswer?.id, first.persistence!.answerId);
});
