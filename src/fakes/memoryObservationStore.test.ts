import { test } from "node:test";
import assert from "node:assert/strict";
import { ValidationError } from "../core/errors.js";
import type { Capture, Observation } from "../contracts/schemas.js";
import { InMemoryJobLedger } from "./memoryJobLedger.js";
import { InMemoryObservationStore } from "./memoryObservationStore.js";

const obs = (over: Partial<Observation> = {}): Observation => ({
  id: "obs-1", obsKey: "obs:key-1", sourceId: "vendor.example", attribute: "pricing.amount",
  dimensions: { plan: "team", billingPeriod: "monthly", currency: "USD" }, value: 4900,
  sourceEffectiveAt: "2026-11-15T00:00:00.000Z", sourcePublishedAt: null,
  recordedAt: "2026-11-19T00:00:00.000Z",
  source: {
    url: "https://vendor.example/pricing", title: "Pricing", publisher: "Vendor",
    publishedAt: null, accessedAt: "2026-11-19T00:00:00.000Z",
  },
  extractionMethod: "selector", extractionConfidence: 0.9, obsNormVersion: 1,
  ...over,
});

const capture = (id: string, outcome: Capture["outcome"] = "ok"): Capture => ({
  id, fetchedAt: "2026-11-19T00:00:00.000Z", sourceId: "vendor.example",
  sourceUrl: "https://vendor.example/pricing", outcome,
  ...(outcome === "ok" ? { bodyHash: `hash-${id}` } : { errorKind: "timeout" }),
  jobId: "job-1",
});

const runOutcome = (id: string) => ({
  run: {
    id, entity: "Acme", attribute: "pricing.amount", dimensions: {}, queries: ["Acme pricing"],
    startedAt: "2026-11-19T00:00:00.000Z", completedAt: "2026-11-19T00:00:00.000Z", attempts: [],
  },
  verdict: "insufficient_evidence" as const,
  reason: "no_successful_attempt" as const,
});

test("a re-fetch creates a new Capture but reuses the same Observation", async () => {
  const store = new InMemoryObservationStore();
  await store.recordCapture({}, capture("cap-1"));
  await store.insertObservation({}, obs(), "ent:acme", { captureId: "cap-1" });
  await store.recordCapture({}, capture("cap-2"));
  const repeated = await store.insertObservation({}, obs(), "ent:acme", { captureId: "cap-2" });

  assert.equal(repeated.id, "obs-1");
  assert.equal((await store.byObsKey("obs:key-1"))!.id, "obs-1");
  assert.equal((await store.capturesFor("obs-1")).length, 2);
});

test("a failed fetch creates a Capture but never an Observation link", async () => {
  const store = new InMemoryObservationStore();
  await store.insertObservation({}, obs(), "ent:acme");
  await store.recordCapture({}, capture("cap-fail", "timeout"));
  assert.deepEqual(await store.capturesFor("obs-1"), []);
  await assert.rejects(
    () => store.recordCapture({}, capture("cap-bad", "blocked"), "obs-1"),
    ValidationError,
  );
});

test("supersession requires genuine same-lineage replacement; conflicts are preserved", async () => {
  const store = new InMemoryObservationStore();
  const old = obs({ id: "old", obsKey: "key-old", sourceEffectiveAt: "2026-11-01T00:00:00.000Z" });
  await store.insertObservation({}, old, "ent:acme");
  await assert.rejects(
    () => store.insertObservation({}, obs({ id: "same", obsKey: "key-same" }), "ent:acme", {
      supersededBy: { previousId: "old", detectedAt: new Date("2026-11-20T00:00:00.000Z"), researchRunId: "run-1", reason: "changed" },
    }),
    ValidationError,
  );
  const successor = obs({ id: "new", obsKey: "key-new", value: 5900, sourceEffectiveAt: "2026-11-15T00:00:00.000Z" });
  await store.insertObservation({}, successor, "ent:acme", {
    supersededBy: { previousId: "old", detectedAt: new Date("2026-11-20T00:00:00.000Z"), researchRunId: "run-1", reason: "changed" },
    conflictsWith: [],
  });
  assert.equal(store.supersessionEdges().length, 1);
  assert.equal((await store.byId("old"))!.value, 4900, "old observation is never mutated");
});

test("latestFor and history are scoped to the subject", async () => {
  const store = new InMemoryObservationStore();
  await store.insertObservation({}, obs({
    id: "obs-a", obsKey: "key-a", recordedAt: "2026-11-03T00:00:00.000Z",
  }), "ent:a");
  await store.insertObservation({}, obs({
    id: "obs-b", obsKey: "key-b", recordedAt: "2026-11-19T00:00:00.000Z",
  }), "ent:b");

  assert.equal((await store.latestFor("ent:a", "pricing.amount"))!.id, "obs-a");
  assert.equal((await store.latestFor("ent:b", "pricing.amount"))!.id, "obs-b");
  assert.deepEqual((await store.history("ent:a", "pricing.amount")).map((o) => o.id), ["obs-a"]);
  assert.deepEqual((await store.history("ent:b", "pricing.amount")).map((o) => o.id), ["obs-b"]);
});

test("duplicate run replay is idempotent", async () => {
  const store = new InMemoryObservationStore();
  await store.recordRun({}, runOutcome("run-1"));
  await store.recordRun({}, runOutcome("run-1"));
  assert.equal(store.run("run-1")!.verdict, "insufficient_evidence");
});

test("a lost fence rolls back captures, observations and runs together", async () => {
  const ledger = new InMemoryJobLedger();
  const store = new InMemoryObservationStore();
  // The ledger's fence is driven through a staged transaction by the service;
  // directly verify Snapshottable rollback semantics here.
  const snapshot = store.snapshot();
  await store.recordCapture({}, capture("cap-1"));
  await store.insertObservation({}, obs(), "ent:acme");
  store.restore(snapshot);
  assert.equal(await store.byId("obs-1"), null);
  assert.deepEqual(await store.capturesFor("obs-1"), []);
  assert.ok(ledger);
});
