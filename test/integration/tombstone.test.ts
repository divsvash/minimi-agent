import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { freshDatabase, closeDatabase, type TestContext } from "./helpers.js";
import { newSession } from "../../src/interfaces/neo4j.js";
import { tombstoneEpisode } from "../../src/memory/tombstone.js";

let ctx: TestContext;
before(async () => { ctx = await freshDatabase(); });
after(async () => { await closeDatabase(ctx); });

async function write(cypher: string, params: Record<string, unknown> = {}) {
  const s = newSession(ctx.driver, "WRITE");
  try { return await s.run(cypher, params); } finally { await s.close(); }
}
async function read<T = any>(cypher: string, params: Record<string, unknown> = {}): Promise<T[]> {
  const s = newSession(ctx.driver, "READ");
  try { const r = await s.run(cypher, params); return r.records.map(x => x.toObject() as T); } finally { await s.close(); }
}

let seqCounter = 0;
async function seedEpisodeWithStatement(opts: { episodeId: string; statementId: string; evidenceId: string; alsoEvidenceFrom?: string }) {
  const seq = seqCounter++;
  await write(`CREATE (e:Episode {id:$eid, externalId:$ext, sessionId:'s1', seq:$seq, role:'user', text:'secret text', occurredAt:datetime('2026-11-01T00:00:00Z'), precision:'second', tz:'UTC', source:'chat', createdAt:datetime('2026-11-01T00:00:00Z')})`, { eid: opts.episodeId, ext: `ext-${opts.episodeId}`, seq });
  await write(`CREATE (s:Statement {id:$sid, subjectId:'ent:1', predicate:'said', objectKind:'literal', objectValue:'v', polarity:'positive', modality:'asserted', assertedBy:'user', epistemicStatus:'user_asserted', confidence:0.9, validFrom:null, validTo:null, timePrecision:'unknown', validity:'open_ended', recordedAt:datetime('2026-11-01T00:00:00Z'), status:'active'})`, { sid: opts.statementId });
  await write(`MATCH (s:Statement {id:$sid}) CREATE (ev:Evidence {id:$evid, kind:'episode_span', episodeId:$eid, messageExternalId:$ext, spanStart:0, spanEnd:6, quote:'secret'}) CREATE (s)-[:SUPPORTED_BY]->(ev)`, { sid: opts.statementId, evid: opts.evidenceId, eid: opts.episodeId, ext: `ext-${opts.episodeId}` });
  if (opts.alsoEvidenceFrom) {
    await write(`MATCH (s:Statement {id:$sid}) CREATE (ev:Evidence {id:$evid2, kind:'episode_span', episodeId:$eid2, messageExternalId:$ext2, spanStart:0, spanEnd:6, quote:'secret2'}) CREATE (s)-[:SUPPORTED_BY]->(ev)`, { sid: opts.statementId, evid2: `${opts.evidenceId}-b`, eid2: opts.alsoEvidenceFrom, ext2: `ext-${opts.alsoEvidenceFrom}` });
  }
}

test("tombstone is idempotent under concurrent requests and does not duplicate lifecycle events", async () => {
  const eid = "ep-concurrent";
  const sid = "st-concurrent";
  await seedEpisodeWithStatement({ episodeId: eid, statementId: sid, evidenceId: "ev-concurrent" });

  const [a, b] = await Promise.all([
    tombstoneEpisode(ctx.driver, { episodeId: eid, reason: "privacy", at: "2026-12-29T00:00:00Z" }),
    tombstoneEpisode(ctx.driver, { episodeId: eid, reason: "privacy", at: "2026-12-29T00:00:00Z" }),
  ]);
  assert.equal([a.tombstoned, b.tombstoned].filter(Boolean).length, 1);

  const eps = await read<{ text: string; tombstonedAt: any }>("MATCH (e:Episode {id:$id}) RETURN e.text AS text, e.tombstonedAt AS tombstonedAt", { id: eid });
  assert.equal(eps[0].text, "[redacted]");
  assert.ok(eps[0].tombstonedAt);

  const events = await read<{ id: string }>("MATCH (:Statement {id:$sid})-[:HAS_LIFECYCLE_EVENT]->(le:LifecycleEvent) RETURN le.id AS id", { sid });
  assert.equal(events.length, 1);
  assert.equal(events[0].id, `tombstone:${eid}:${sid}`);
});

test("tombstone does not retract statements that still have evidence from another episode", async () => {
  const eid = "ep-shared";
  const other = "ep-other";
  const sid = "st-shared";
  await write(`CREATE (e:Episode {id:$eid, externalId:'ext-other', sessionId:'s1', seq:$seq, role:'user', text:'other text', occurredAt:datetime('2026-11-01T00:00:00Z'), precision:'second', tz:'UTC', source:'chat', createdAt:datetime('2026-11-01T00:00:00Z')})`, { eid: other, seq: seqCounter++ });
  await seedEpisodeWithStatement({ episodeId: eid, statementId: sid, evidenceId: "ev-shared", alsoEvidenceFrom: other });

  const res = await tombstoneEpisode(ctx.driver, { episodeId: eid, reason: "privacy" });
  assert.equal(res.tombstoned, true);
  assert.deepEqual(res.redactedStatements, []); // shared statement must remain

  const st = await read<{ status: string }>("MATCH (s:Statement {id:$sid}) RETURN s.status AS status", { sid });
  assert.equal(st[0].status, "active");
  const events = await read<{ id: string }>("MATCH (:Statement {id:$sid})-[:HAS_LIFECYCLE_EVENT]->(le:LifecycleEvent) RETURN le.id AS id", { sid });
  assert.equal(events.length, 0);

  // evidence quote for tombstoned episode is redacted, other episode's evidence remains
  const quotes = await read<{ episodeId: string; quote: string }>("MATCH (:Statement {id:$sid})-[:SUPPORTED_BY]->(ev:Evidence) RETURN ev.episodeId AS episodeId, ev.quote AS quote ORDER BY ev.episodeId", { sid });
  const byEp = Object.fromEntries(quotes.map(q => [q.episodeId, q.quote]));
  assert.equal(byEp[eid], "[redacted]");
  assert.equal(byEp[other], "secret2");
});

test("tombstone failure leaves state unchanged (no partial redaction)", async () => {
  const eid = "ep-rollback";
  const sid = "st-rollback";
  await seedEpisodeWithStatement({ episodeId: eid, statementId: sid, evidenceId: "ev-rollback" });

  await assert.rejects(() => tombstoneEpisode(ctx.driver, { episodeId: "no-such-episode", reason: "privacy" }), /episode not found/);

  // existing episode untouched
  const eps = await read<{ text: string; tombstonedAt: any }>("MATCH (e:Episode {id:$id}) RETURN e.text AS text, e.tombstonedAt AS tombstonedAt", { id: eid });
  assert.equal(eps[0].text, "secret text");
  assert.equal(eps[0].tombstonedAt, null);
  const st = await read<{ status: string }>("MATCH (s:Statement {id:$sid}) RETURN s.status AS status", { sid });
  assert.equal(st[0].status, "active");
});
