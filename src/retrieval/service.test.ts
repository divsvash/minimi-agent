import { test } from "node:test";
import assert from "node:assert/strict";
import { fixedClock } from "../core/clock.js";
import type { StatementWrite } from "../contracts/ports.js";
import type { Episode, Statement } from "../contracts/schemas.js";
import { InMemoryEpisodeStore } from "../fakes/memoryEpisodeStore.js";
import { InMemoryFullTextIndex } from "../fakes/memoryFullTextIndex.js";
import { InMemoryLifecycleStore } from "../fakes/memoryLifecycleStore.js";
import { InMemoryResolutionStore } from "../fakes/memoryResolutionStore.js";
import { InMemoryStatementStore } from "../fakes/memoryStatementStore.js";
import { InMemoryVectorIndex } from "../fakes/memoryVectorIndex.js";
import { RetrievalService } from "./service.js";

const AT = "2026-11-20T00:00:00.000Z";
const TEXT = "We shortlisted HubSpot for the CRM.";

const episode: Episode = {
  id: "ep-1", externalId: "ext-1", sessionId: "sess", seq: 0, role: "user",
  text: TEXT, occurredAt: "2026-11-03T10:00:00.000Z", precision: "second",
  tz: "UTC", source: "chat", createdAt: "2026-11-03T10:00:00.000Z",
};

const write = (id: string, predicate: string, over: Partial<Omit<Statement, "status">> = {}): StatementWrite => ({
  statement: {
    id, subjectId: "ent:hubspot", predicate, objectKind: "literal", objectValue: "CRM",
    polarity: "positive", modality: "shortlisted", assertedBy: "user",
    epistemicStatus: "user_asserted", confidence: 0.8,
    validFrom: "2026-11-03T00:00:00.000Z", validTo: null, timePrecision: "day", validity: "open_ended",
    recordedAt: "2026-11-03T10:00:00.000Z", ...over,
  },
  evidence: [{
    id: `ev:${id}`, kind: "episode_span", episodeId: episode.id,
    messageExternalId: episode.externalId, spanStart: 0, spanEnd: TEXT.length, quote: TEXT,
  }],
  entities: [{
    id: "ent:hubspot", type: "product", canonicalName: "HubSpot", aliases: [],
    status: "active", createdAt: "2026-11-03T10:00:00.000Z", updatedAt: "2026-11-03T10:00:00.000Z",
  }],
});

const setup = (vectors: Record<string, number[]> = {}) => {
  const clock = fixedClock(new Date(AT));
  const lifecycle = new InMemoryLifecycleStore();
  const statements = new InMemoryStatementStore(lifecycle);
  const episodes = new InMemoryEpisodeStore();
  episodes.seed([episode]);
  const resolution = new InMemoryResolutionStore(statements, clock);
  const config = { model: "test-embed", dimensions: 2 };
  return {
    lifecycle, statements, episodes, resolution, config,
    service: new RetrievalService({
      statements, episodes, resolution,
      fullText: new InMemoryFullTextIndex(statements),
      vector: { index: new InMemoryVectorIndex(config, vectors), provider: { model: "test-embed", embed: async () => [[1, 0]] } },
    }),
  };
};

test("graph leg finds statements by resolved SUBJECT edge immediately after insert", async () => {
  const { statements, service } = setup();
  await statements.insert({}, write("st-1", "shortlisted"));
  const result = await service.retrieve({ text: "HubSpot", entities: ["ent:hubspot"] });
  assert.deepEqual(result.bundle.statements.map((s) => s.id), ["st-1"]);
  assert.ok(result.bundle.scores.some((s) => s.paths.includes("graph")));
});

test("full-text leg ignores empty and malformed queries", async () => {
  const { statements, service } = setup();
  await statements.insert({}, write("st-1", "shortlisted"));
  assert.deepEqual((await service.retrieve({ text: "***" })).bundle.statements, []);
  assert.deepEqual((await service.retrieve({ text: "   " })).bundle.statements, []);
});

test("vector leg is explicitly unavailable without vectors or under strong consistency", async () => {
  const { statements, service } = setup();
  await statements.insert({}, write("st-1", "shortlisted"));
  const without = await service.retrieve({ text: "CRM" });
  assert.ok(without.unavailable.some((r) => r.includes("production vector leg is not implemented")));
  const strong = await service.retrieve({ text: "CRM", consistency: "strong" });
  assert.ok(strong.unavailable.some((r) => r.includes("consistency=strong")));
});

test("temporal gate runs after the legs and records exclusions with original ranks", async () => {
  const { statements, lifecycle, service } = setup();
  await statements.insert({}, write("st-old", "shortlisted"));
  await statements.insert({}, write("st-current", "chosen"));
  await lifecycle.putEvent({}, {
    id: "lc:1", kind: "superseded", targetId: "st-old", replacementId: "st-current",
    at: AT, actor: "user", reason: "changed", planHash: "h",
  });

  const result = await service.retrieve({ text: "shortlisted chosen", entities: ["ent:hubspot"] });
  assert.deepEqual(result.bundle.statements.map((s) => s.id), ["st-current"]);
  assert.ok(result.excluded.includes("st-old"));
  const excluded = result.bundle.scores.find((s) => s.id === "st-old")!;
  assert.equal(excluded.temporal, "excluded");
  assert.equal(excluded.rrf, 0);
  assert.ok(excluded.paths.includes("graph"), "original contributing paths survive the gate");
  const admitted = result.bundle.scores.find((s) => s.id === "st-current")!;
  assert.equal(admitted.graph, 1, "original leg rank is preserved");
});

test("predicate filter uses the same admitted rows and records exclusions", async () => {
  const { statements, service } = setup();
  await statements.insert({}, write("st-a", "shortlisted"));
  await statements.insert({}, write("st-b", "shortlisted_alt"));
  const result = await service.retrieve({ text: "shortlisted", predicates: ["shortlisted"] });
  assert.deepEqual(result.bundle.statements.map((s) => s.id), ["st-a"]);
  assert.ok(result.excluded.includes("st-b"));
});

test("hop expansion follows SUBJECT/OBJECT edges with hop-distance ranks", async () => {
  const { statements, service } = setup();
  const linked = (id: string, predicate: string, subjectId: string, objectId: string): StatementWrite => ({
    statement: {
      id, subjectId, predicate, objectKind: "entity", objectId,
      polarity: "positive", modality: "asserted", assertedBy: "user",
      epistemicStatus: "user_asserted", confidence: 0.8,
      validFrom: "2026-11-03T00:00:00.000Z", validTo: null, timePrecision: "day", validity: "open_ended",
      recordedAt: "2026-11-03T10:00:00.000Z",
    },
    evidence: [{
      id: `ev:${id}`, kind: "episode_span", episodeId: episode.id,
      messageExternalId: episode.externalId, spanStart: 0, spanEnd: TEXT.length, quote: TEXT,
    }],
    entities: [
      {
        id: subjectId, type: "product", canonicalName: "Entity", aliases: [],
        status: "active", createdAt: "2026-11-03T10:00:00.000Z", updatedAt: "2026-11-03T10:00:00.000Z",
      },
      {
        id: objectId, type: "product", canonicalName: "Entity", aliases: [],
        status: "active", createdAt: "2026-11-03T10:00:00.000Z", updatedAt: "2026-11-03T10:00:00.000Z",
      },
    ],
  });
  await statements.insert({}, linked("st-1", "shortlisted", "ent:hubspot", "ent:attio"));
  await statements.insert({}, linked("st-2", "selected", "ent:attio", "ent:other"));

  const oneHop = await service.retrieve({ text: "anything", entities: ["ent:hubspot"], hops: 1 });
  assert.deepEqual(oneHop.bundle.statements.map((s) => s.id), ["st-1"]);
  const twoHops = await service.retrieve({ text: "anything", entities: ["ent:hubspot"], hops: 2 });
  assert.deepEqual(twoHops.bundle.statements.map((s) => s.id).sort(), ["st-1", "st-2"]);
  const ranks = Object.fromEntries(twoHops.bundle.statements.map((s) => [s.id, twoHops.bundle.scores.find((r) => r.id === s.id)!.ranks.graph]));
  assert.equal(ranks["st-1"], 1);
  assert.equal(ranks["st-2"], 2);
});

test("graph truncation preserves nearest-hop candidates before id ties", async () => {
  const { statements, service } = setup();
  const linked = (id: string, predicate: string, subjectId: string, objectId: string): StatementWrite => ({
    statement: {
      id, subjectId, predicate, objectKind: "entity", objectId,
      polarity: "positive", modality: "asserted", assertedBy: "user",
      epistemicStatus: "user_asserted", confidence: 0.8,
      validFrom: "2026-11-03T00:00:00.000Z", validTo: null, timePrecision: "day", validity: "open_ended",
      recordedAt: "2026-11-03T10:00:00.000Z",
    },
    evidence: [{
      id: `ev:${id}`, kind: "episode_span", episodeId: episode.id,
      messageExternalId: episode.externalId, spanStart: 0, spanEnd: TEXT.length, quote: TEXT,
    }],
    entities: [
      {
        id: subjectId, type: "product", canonicalName: "Entity", aliases: [],
        status: "active", createdAt: "2026-11-03T10:00:00.000Z", updatedAt: "2026-11-03T10:00:00.000Z",
      },
      {
        id: objectId, type: "product", canonicalName: "Entity", aliases: [],
        status: "active", createdAt: "2026-11-03T10:00:00.000Z", updatedAt: "2026-11-03T10:00:00.000Z",
      },
    ],
  });
  // "st-z" is hop 1; "st-a" is hop 2 but sorts first lexicographically.
  await statements.insert({}, linked("st-z", "shortlisted", "ent:hubspot", "ent:attio"));
  await statements.insert({}, linked("st-a", "selected", "ent:attio", "ent:other"));

  const result = await service.retrieve({
    text: "anything", entities: ["ent:hubspot"], hops: 2, poolSize: 1,
  });
  assert.deepEqual(
    result.bundle.statements.map((s) => s.id),
    ["st-z"],
    "nearest hop survives truncation before the id tie-break",
  );
});

test("episode hits are reported separately and never fused into RRF", async () => {
  const { statements, service } = setup();
  await statements.insert({}, write("st-1", "shortlisted"));
  const result = await service.retrieve({ text: "shortlisted" });
  assert.deepEqual(result.episodeHits, ["ep-1"]);
  assert.ok(!result.fusedPaths.includes("episode"));
});

test("bounded pool and final limit keep results predictable", async () => {
  const { statements, service } = setup();
  for (let i = 0; i < 5; i++) await statements.insert({}, write(`st-${i}`, "shortlisted"));
  const result = await service.retrieve({ text: "shortlisted", limit: 2, poolSize: 3 });
  assert.equal(result.bundle.statements.length, 2);
  assert.ok(result.bundle.scores.filter((s) => s.temporal === "active").length <= 3);
});
