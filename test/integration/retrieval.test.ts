import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import type { ManagedTransaction } from "neo4j-driver";
import { freshDatabase, closeDatabase, wipeData, type TestContext } from "./helpers.js";
import { newSession } from "../../src/interfaces/neo4j.js";
import { EpisodeStore } from "../../src/memory/episodeStore.js";
import { Neo4jStatementStore } from "../../src/memory/statementStore.js";
import { Neo4jLifecycleStore } from "../../src/memory/lifecycleStore.js";
import { Neo4jResolutionStore } from "../../src/memory/resolutionStore.js";
import { Neo4jFullTextIndex } from "../../src/memory/fullTextIndex.js";
import { Neo4jEvidenceResolver } from "../../src/memory/evidenceResolver.js";
import { RetrievalService } from "../../src/retrieval/service.js";
import type { StatementWrite } from "../../src/contracts/ports.js";
import type { Episode } from "../../src/contracts/schemas.js";

/** Slice 6 real-Neo4j retrieval checks. NOT run without explicit approval. */

let ctx: TestContext;
const TEXT = "We shortlisted HubSpot for the CRM.";

before(async () => { ctx = await freshDatabase(); });
beforeEach(async () => { await wipeData(ctx); });
after(async () => { await closeDatabase(ctx); });

const write: StatementWrite = {
  statement: {
    id: "st-1", subjectId: "ent:hubspot", predicate: "shortlisted", objectKind: "literal",
    objectValue: "CRM", polarity: "positive", modality: "shortlisted", assertedBy: "user",
    epistemicStatus: "user_asserted", confidence: 0.9,
    validFrom: "2026-11-03T00:00:00.000Z", validTo: null, timePrecision: "day", validity: "open_ended",
    recordedAt: "2026-11-03T10:00:00.000Z",
  },
  evidence: [{
    id: "ev:st-1", kind: "episode_span", episodeId: "ep-ret", messageExternalId: "ext-ret",
    spanStart: 0, spanEnd: TEXT.length, quote: TEXT,
  }],
  entities: [{
    id: "ent:hubspot", type: "product", canonicalName: "HubSpot", aliases: [],
    status: "active", createdAt: "2026-11-03T10:00:00.000Z", updatedAt: "2026-11-03T10:00:00.000Z",
  }],
};

const toEpisode = (e: Awaited<ReturnType<EpisodeStore["byId"]>>): Episode => ({
  ...e!,
  occurredAt: e!.occurredAt.toISOString(),
  createdAt: e!.createdAt.toISOString(),
});

async function seed(): Promise<void> {
  const session = newSession(ctx.driver, "WRITE");
  try {
    await session.run(
      `CREATE (e:Episode {
         id: 'ep-ret', externalId: 'ext-ret', sessionId: 'sess-ret', seq: 0,
         role: 'user', text: $text, occurredAt: datetime('2026-11-03T10:00:00.000Z'),
         precision: 'second', tz: 'UTC', source: 'chat', createdAt: datetime('2026-11-03T10:00:00.000Z')
       })`,
      { text: TEXT },
    );
  } finally {
    await session.close();
  }
  const statements = new Neo4jStatementStore(ctx.driver, new Neo4jLifecycleStore(ctx.driver));
  const s2 = newSession(ctx.driver, "WRITE");
  try {
    await s2.executeWrite((tx) => statements.insert(tx as ManagedTransaction, write));
  } finally {
    await s2.close();
  }
}

test("full-text index finds a committed statement immediately (no delay)", async () => {
  await seed();
  const hits = await new Neo4jFullTextIndex(ctx.driver).searchStatements("shortlisted", 10);
  assert.ok(hits.some((h) => h.id === "st-1"));
});

test("graph leg uses relationship-based entity ownership", async () => {
  await seed();
  const resolution = new Neo4jResolutionStore(ctx.driver);
  assert.deepEqual(await resolution.statementIdsForEntity("ent:hubspot"), ["st-1"]);
  assert.deepEqual(await resolution.statementIdsForEntity("ent:hubspot", 1), ["st-1"]);
});

test("retrieval fuses graph and full-text and reports vector as unavailable", async () => {
  await seed();
  const lifecycle = new Neo4jLifecycleStore(ctx.driver);
  const statements = new Neo4jStatementStore(ctx.driver, lifecycle);
  const rawEpisodes = new EpisodeStore(ctx.driver);
  const service = new RetrievalService({
    statements,
    episodes: {
      byId: async (id) => {
        const found = await rawEpisodes.byId(id);
        return found ? toEpisode(found) : null;
      },
      byOccurredRange: async (from, to, role) =>
        (await rawEpisodes.byOccurredRange(from, to, role)).map(toEpisode),
      search: async (text) => (await rawEpisodes.search(text)).map(toEpisode),
      withoutCompletedExtraction: async (cutoff) =>
        (await rawEpisodes.withoutCompletedExtraction(cutoff)).map(toEpisode),
    },
    resolution: new Neo4jResolutionStore(ctx.driver),
    fullText: new Neo4jFullTextIndex(ctx.driver),
  });
  const result = await service.retrieve({ text: "shortlisted", entities: ["ent:hubspot"] });
  assert.deepEqual(result.bundle.statements.map((s) => s.id), ["st-1"]);
  const score = result.bundle.scores.find((s) => s.id === "st-1")!;
  assert.ok(score.paths.includes("graph"));
  assert.ok(score.paths.includes("fulltext"));
  assert.ok(result.unavailable.some((reason) => reason.includes("vector")));
});

test("evidence resolves to the exact originating episode span", async () => {
  await seed();
  const resolved = await new Neo4jEvidenceResolver(ctx.driver).resolve(["st-1"]);
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0]!.episode.id, "ep-ret");
  assert.equal(resolved[0]!.exact, true);
  assert.equal(resolved[0]!.quote, TEXT);
});

