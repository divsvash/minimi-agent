import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import type { ManagedTransaction } from "neo4j-driver";
import { freshDatabase, closeDatabase, wipeData, type TestContext } from "./helpers.js";
import { newSession } from "../../src/interfaces/neo4j.js";
import { Neo4jObservationStore } from "../../src/memory/observationStore.js";
import type { Capture, Observation } from "../../src/contracts/schemas.js";

/** Slice 7 real-Neo4j research persistence checks. NOT run without approval. */

let ctx: TestContext;
before(async () => { ctx = await freshDatabase(); });
beforeEach(async () => { await wipeData(ctx); });
after(async () => { await closeDatabase(ctx); });

const observation = (id: string, obsKey: string, value: number): Observation => ({
  id, obsKey, sourceId: "vendor.example", attribute: "pricing.amount",
  dimensions: { plan: "team", billingPeriod: "monthly", currency: "USD" }, value,
  sourceEffectiveAt: "2026-11-15T00:00:00.000Z", sourcePublishedAt: null,
  recordedAt: "2026-11-19T00:00:00.000Z",
  source: {
    url: "https://vendor.example/pricing", title: "Pricing", publisher: "Vendor",
    accessedAt: "2026-11-19T00:00:00.000Z",
  },
  extractionMethod: "selector", extractionConfidence: 0.9, obsNormVersion: 1,
});

const capture = (id: string, outcome: Capture["outcome"]): Capture => ({
  id, fetchedAt: "2026-11-19T00:00:00.000Z", sourceId: "vendor.example",
  sourceUrl: "https://vendor.example/pricing", outcome,
  ...(outcome === "ok" ? { bodyHash: "hash" } : { errorKind: "timeout" }),
  jobId: "job-1",
});

async function count(cypher: string): Promise<number> {
  const s = newSession(ctx.driver, "READ");
  try {
    const { records } = await s.run(cypher);
    return Number(records[0]?.get("n") ?? 0);
  } finally {
    await s.close();
  }
}

test("concurrent identical inserts resolve to one observation", async () => {
  const seed = newSession(ctx.driver, "WRITE");
  try {
    await seed.run(
      "MERGE (e:Entity {id:'ent:acme'}) ON CREATE SET e.type='org', e.canonicalName='Acme', e.aliases=[], e.status='active', e.createdAt=datetime(), e.updatedAt=datetime()",
    );
  } finally {
    await seed.close();
  }
  const store = new Neo4jObservationStore(ctx.driver);
  const run = (id: string): Promise<Observation> => {
    const session = newSession(ctx.driver, "WRITE");
    return session.executeWrite((tx) => store.insertObservation(tx as ManagedTransaction, observation(id, "key-concurrent", 4900), "ent:acme"))
      .finally(() => session.close());
  };
  const [a, b] = await Promise.all([run("obs-a"), run("obs-b")]);
  assert.equal(a.id, b.id);
  assert.equal(await count("MATCH (o:Observation {obsKey:'key-concurrent'}) RETURN count(o) AS n"), 1);
});

test("Neo4j persists immutable observations and one capture per fetch attempt", async () => {
  const seed = newSession(ctx.driver, "WRITE");
  try {
    await seed.run(
      "MERGE (e:Entity {id:'ent:acme'}) ON CREATE SET e.type='org', e.canonicalName='Acme', e.aliases=[], e.status='active', e.createdAt=datetime(), e.updatedAt=datetime()",
    );
  } finally {
    await seed.close();
  }

  const store = new Neo4jObservationStore(ctx.driver);
  const session = newSession(ctx.driver, "WRITE");
  try {
    await session.executeWrite(async (tx) => {
      await store.insertObservation(tx as ManagedTransaction, observation("obs-1", "key-1", 4900), "ent:acme", { captureId: "cap-1" });
      await store.recordCapture(tx as ManagedTransaction, capture("cap-1", "ok"), "obs-1");
      await store.recordCapture(tx as ManagedTransaction, capture("cap-fail", "timeout"));
      const repeated = await store.insertObservation(tx as ManagedTransaction, observation("obs-1", "key-1", 4900), "ent:acme");
      assert.equal(repeated.id, "obs-1");
    });
  } finally {
    await session.close();
  }

  assert.equal(await count("MATCH (o:Observation) RETURN count(o) AS n"), 1);
  assert.equal(await count("MATCH (c:Capture) RETURN count(c) AS n"), 2);
  assert.equal(await count("MATCH (:Capture)-[:OBSERVED]->(:Observation) RETURN count(*) AS n"), 1);
  assert.equal((await store.byObsKey("key-1"))!.value, 4900);
});

