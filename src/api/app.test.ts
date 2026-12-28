import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createApp } from "./app.js";
import type { ResearchRuntime } from "../research/runtime.js";
import type { ReasoningRuntime } from "../reasoning/runtime.js";
import type { JobLedger } from "../jobs/ledger.js";
import type { MonitoringRuntime } from "../monitoring/runtime.js";

const driver = {} as import("neo4j-driver").Driver;

const listen = async (
  research?: ResearchRuntime,
  reasoning?: ReasoningRuntime,
  ledger?: JobLedger,
  monitoring?: MonitoringRuntime<object>,
) => {
  const { app } = createApp({ driver, research, reasoning, ledger, monitoring: monitoring as never });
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
  assert.equal(bad.status, 400, "unknown attributes are refused â€” no unrestricted crawling");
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

test("the chat endpoint runs the flow and returns fenced answer persistence", async (t) => {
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
  t.after(() => server.close());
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
  assert.deepEqual(seen, [{ question: "What did I ask on 3 November?", tz: "UTC", consistency: "default" }]);

  const bad = await fetch(`${url}/chat`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ question: "" }),
  });
  assert.equal(bad.status, 400);
});

test("the chat endpoint forwards explicit consistency to reasoning", async (t) => {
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
        question: "Are we sure this is still current?",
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
  t.after(() => server.close());
  const res = await fetch(`${url}/chat`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ question: "Are we sure this is still current?", consistency: "strong" }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(seen, [{
    question: "Are we sure this is still current?",
    tz: "UTC",
    consistency: "strong",
  }]);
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

test("monitor endpoints expose lifecycle, history and scoped freshness", async () => {
  const state = {
    id: "mon-1", revision: 1, status: "active", nextDueAt: "2026-11-01T01:00:00.000Z",
    createdAt: "2026-11-01T00:00:00.000Z", facts: [],
  };
  const definition = {
    id: "mon-1", revision: 1, kind: "created", supersedes: null,
    subjects: [{ entityId: "ent:hubspot", canonicalName: "HubSpot", type: "product" }],
    attributes: ["pricing.amount"], dimensions: { plan: "team" },
    intent: "watch HubSpot pricing",
    schedule: { kind: "interval", intervalMs: 3600000, tz: "UTC", anchorAt: "2026-11-01T00:00:00.000Z" },
    policy: { version: "policy/1", freshnessWindowDays: { "pricing.amount": 30 }, authoritativeSourceIds: ["vendor.example"] },
    baselineRefs: {}, createdAt: "2026-11-01T00:00:00.000Z",
  };
  const monitoring = {
    monitors: { revision: async () => definition },
    handlers: [], enqueueDue: async () => 0,
    create: async () => ({ definition, state }),
    get: async () => state,
    list: async () => [state],
    revise: async () => ({ definition: { ...definition, revision: 2 }, state: { ...state, revision: 2 } }),
    transition: async () => ({ ...state, status: "paused" }),
    latest: async () => null,
    history: async () => [],
    changes: async () => [{ id: "run-1", classification: "confirmed_change" }],
    freshness: async (query: { subjectId: string }) => query.subjectId === "ent:hubspot"
      ? {
        monitorId: "mon-1", subjectId: "ent:hubspot", attribute: "pricing.amount",
        dimensions: { plan: "team" }, policyVersion: "policy/1",
        lastCheckedAt: "2026-11-01T01:30:00.000Z", classification: "verified_unchanged",
        certainty: "established", evidenceRefs: ["obs:1"], priorRefs: ["obs:base"], reasons: [],
      }
      : null,
    monitorEvidence: async () => ({ facts: [] }),
  } as unknown as MonitoringRuntime<object>;
  const { server, url } = await listen(undefined, undefined, undefined, monitoring);

  const created = await fetch(`${url}/monitors`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      subjects: definition.subjects, attributes: definition.attributes,
      dimensions: definition.dimensions, intent: definition.intent,
      schedule: definition.schedule, policy: definition.policy,
    }),
  });
  assert.equal(created.status, 201);
  assert.equal(((await created.json()) as { definition: { id: string } }).definition.id, "mon-1");

  assert.equal(((await (await fetch(`${url}/monitors`)).json()) as { monitors: unknown[] }).monitors.length, 1);
  assert.equal(((await (await fetch(`${url}/monitors/mon-1`)).json()) as { definition: { id: string } }).definition.id, "mon-1");
  assert.equal((await fetch(`${url}/monitors?status=bogus`)).status, 400);

  const paused = await fetch(`${url}/monitors/mon-1/pause`, { method: "POST" });
  assert.equal(paused.status, 200);
  assert.equal(((await paused.json()) as { state: { status: string } }).state.status, "paused");

  const changes = await (await fetch(`${url}/monitors/mon-1/changes`)).json() as { changes: unknown[] };
  assert.equal(changes.changes.length, 1);
  assert.equal((await fetch(`${url}/monitors/mon-1/latest`)).status, 404);

  const fresh = await fetch(
    `${url}/freshness?subjectId=ent%3Ahubspot&attribute=pricing.amount&dimensions=${encodeURIComponent(JSON.stringify({ plan: "team" }))}`,
  );
  assert.equal(fresh.status, 200);
  assert.equal(((await fresh.json()) as { classification: string }).classification, "verified_unchanged");
  assert.equal((await fetch(`${url}/freshness?subjectId=ent%3Aother&attribute=pricing.amount`)).status, 404);
  server.close();
});

test("health and dead-letter UI expose banner/count and redrive uses ledger", async () => {
  const prev = process.env.ADMIN_API_TOKEN;
  process.env.ADMIN_API_TOKEN = "test-admin-token";
  const redriven: string[] = [];
  const ledger = {
    deadJobs: async () => [{ id: "job-dead-1", kind: "extract", status: "dead", attempts: 3, lastError: "boom", payloadJson: "{}", claimGeneration: 2 }],
    redrive: async (id: string) => { redriven.push(id); },
    jobById: async () => null,
  } as unknown as JobLedger;
  const { server, url } = await listen(undefined, undefined, ledger);

  const health = await fetch(`${url}/health`).then((r) => r.json());
  assert.equal(health.ok, true);
  assert.equal(health.deadLetters, 1);
  assert.equal(health.banner, "dead_letters_present");

  const dead = await fetch(`${url}/jobs/dead`).then((r) => r.json());
  assert.equal(dead.deadLetterCount, 1);
  assert.equal(dead.jobs[0].id, "job-dead-1");

  const ui = await fetch(`${url}/jobs/dead/ui`).then(async (r) => ({ status: r.status, type: r.headers.get("content-type"), body: await r.text() }));
  assert.equal(ui.status, 200);
  assert.match(String(ui.type), /html/);
  assert.match(ui.body, /Dead-letter jobs/);
  assert.match(ui.body, /jobs\/dead/);
  assert.match(ui.body, /Redrive/);

  const redrive = await fetch(`${url}/jobs/job-dead-1/redrive`, { method: "POST", headers: { "x-admin-token": "test-admin-token" } });
  assert.equal(redrive.status, 200);
  assert.deepEqual(redriven, ["job-dead-1"]);

  server.close();
  if (prev === undefined) delete process.env.ADMIN_API_TOKEN; else process.env.ADMIN_API_TOKEN = prev;
});


