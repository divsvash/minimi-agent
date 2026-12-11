import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createApp } from "./app.js";
import type { ResearchRuntime } from "../research/runtime.js";
import type { ReasoningRuntime } from "../reasoning/runtime.js";
import type { JobLedger } from "../jobs/ledger.js";

const driver = {} as import("neo4j-driver").Driver;

const listen = async (research?: ResearchRuntime, reasoning?: ReasoningRuntime, ledger?: JobLedger) => {
  const { app } = createApp({ driver, research, reasoning, ledger });
  const server = app.listen(0);
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return { server, url: `http://127.0.0.1:${port}` };
};

const runtime = (configured: boolean, calls: unknown[]): ResearchRuntime => ({
  configured,
  policyVersion: "policy/1",
  service: {} as ResearchRuntime["service"],
  worker: {} as ResearchRuntime["worker"],
  enqueue: async (input) => {
    calls.push(input);
    return { jobId: "job-1", idempotencyKey: "research:acme:pricing.amount" };
  },
});

test("research status is honest and enqueue is refused without a configured runtime", async () => {
  const { server, url } = await listen();
  const status = await fetch(`${url}/research/status`).then((r) => r.json());
  assert.equal(status.configured, false);
  const res = await fetch(`${url}/research`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ entity: { name: "Acme" }, attribute: "pricing.amount" }),
  });
  assert.equal(res.status, 503);
  server.close();
});

test("a configured runtime enqueues bounded research jobs", async () => {
  const calls: unknown[] = [];
  const { server, url } = await listen(runtime(true, calls));
  const res = await fetch(`${url}/research`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      entity: { name: "Acme CRM", type: "product" },
      attribute: "pricing.amount",
      dimensions: { plan: "team", billingPeriod: "monthly", currency: "USD" },
    }),
  });
  assert.equal(res.status, 202);
  assert.equal((await res.json()).jobId, "job-1");
  assert.equal(calls.length, 1);

  const bad = await fetch(`${url}/research`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ entity: { name: "Acme" }, attribute: "anything" }),
  });
  assert.equal(bad.status, 400, "unknown attributes are refused — no unrestricted crawling");
  server.close();
});

test("a runtime without a search key refuses enqueue explicitly", async () => {
  const { server, url } = await listen(runtime(false, []));
  const res = await fetch(`${url}/research`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ entity: { name: "Acme" }, attribute: "pricing.amount" }),
  });
  assert.equal(res.status, 503);
  assert.match(String((await res.json()).reason), /BRAVE_SEARCH_API_KEY/);
  server.close();
});

const answer = {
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
  evidenceRefs: ["ep-1", "ev:1"], planHash: "plan:hash", planSource: "router" as const,
};

test("the API enqueues fenced answer writes and reads the original record back", async () => {
  const persisted: unknown[] = [];
  const reasoning = {
    answers: {} as ReasoningRuntime["answers"],
    answerHandler: {} as ReasoningRuntime["answerHandler"],
    persist: async (record: unknown) => {
      persisted.push(record);
      return { jobId: "job-answer", idempotencyKey: "answer:ans-1" };
    },
    byId: async (id: string) => (id === answer.id ? answer : null),
    forVerification: async (question: string) =>
      question === answer.question ? answer : null,
    answerQuestion: async (input: unknown) => ({ input, persistence: null }),
  } as unknown as ReasoningRuntime;

  const { server, url } = await listen(undefined, reasoning);
  const post = await fetch(`${url}/answers`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify(answer),
  });
  assert.equal(post.status, 202);
  assert.equal((await post.json()).jobId, "job-answer");
  assert.equal(persisted.length, 1);

  const byId = await fetch(`${url}/answers/ans-1`);
  assert.equal(byId.status, 200);
  assert.deepEqual(await byId.json(), answer);

  const byQuestion = await fetch(`${url}/answers?question=${encodeURIComponent(answer.question)}`);
  assert.equal(byQuestion.status, 200);
  assert.deepEqual(await byQuestion.json(), answer);

  const missing = await fetch(`${url}/answers/ans-unknown`);
  assert.equal(missing.status, 404);
  server.close();
});

test("the chat endpoint runs the flow and returns fenced answer persistence", async () => {
  const seen: unknown[] = [];
  const reasoning = {
    answers: {} as ReasoningRuntime["answers"],
    answerHandler: {} as ReasoningRuntime["answerHandler"],
    persist: async () => ({ jobId: "job-answer", idempotencyKey: "answer:ans-1" }),
    byId: async () => answer,
    forVerification: async () => answer,
    answerQuestion: async (input: unknown) => {
      seen.push(input);
      return {
        question: "What did I ask on 3 November?",
        plan: { steps: [] },
        result: { answerRecord: answer },
        persistence: {
          jobId: "job-answer", idempotencyKey: "answer:ans-1", answerId: answer.id,
          status: "queued" as const, durable: false as const,
        },
        originalAnswerSource: "none" as const,
        plannerFallback: false, plannerAttempts: 0, llmConfigured: false,
      };
    },
  } as unknown as ReasoningRuntime;
  const { server, url } = await listen(undefined, reasoning);
  const res = await fetch(`${url}/chat`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ question: "What did I ask on 3 November?" }),
  });
  assert.equal(res.status, 200);
  const body = await res.json() as {
    persistence: { answerId: string; status: string; durable: boolean };
    originalAnswerSource: string;
  };
  assert.equal(body.persistence.answerId, answer.id);
  assert.equal(body.persistence.status, "queued");
  assert.equal(body.persistence.durable, false);
  assert.equal(body.originalAnswerSource, "none");
  assert.deepEqual(seen, [{ question: "What did I ask on 3 November?", tz: "UTC" }]);

  const bad = await fetch(`${url}/chat`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ question: "" }),
  });
  assert.equal(bad.status, 400);
  server.close();
});

test("a queued answer job is not readable until its fenced write commits", async () => {
  let durable = false;
  const reasoning = {
    answers: {} as ReasoningRuntime["answers"],
    answerHandler: {} as ReasoningRuntime["answerHandler"],
    persist: async () => ({ jobId: "job-answer", idempotencyKey: "answer:ans-1" }),
    byId: async () => durable ? answer : null,
    forVerification: async () => durable ? answer : null,
    answerQuestion: async () => ({ persistence: null }),
  } as unknown as ReasoningRuntime;
  const ledger = {
    jobById: async () => ({
      id: "job-answer", kind: "answer", status: durable ? "completed" : "pending",
      attempts: 0, payloadJson: JSON.stringify({ record: answer }),
    }),
    deadJobs: async () => [],
    redrive: async () => {},
  } as unknown as JobLedger;
  const { server, url } = await listen(undefined, reasoning, ledger);

  const pendingJob = await (await fetch(`${url}/jobs/job-answer`)).json() as {
    status: string; answerReadable: boolean;
  };
  assert.equal(pendingJob.status, "pending");
  assert.equal(pendingJob.answerReadable, false);
  assert.equal((await fetch(`${url}/answers/ans-1`)).status, 404);
  assert.equal(
    (await fetch(`${url}/answers?question=${encodeURIComponent(answer.question)}`)).status,
    404,
    "verification lookup must not expose a queued answer",
  );

  durable = true;
  const committedJob = await (await fetch(`${url}/jobs/job-answer`)).json() as {
    status: string; answerReadable: boolean;
  };
  assert.equal(committedJob.status, "completed");
  assert.equal(committedJob.answerReadable, true);
  assert.equal((await fetch(`${url}/answers/ans-1`)).status, 200);
  server.close();
});
