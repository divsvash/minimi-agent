import { test } from "node:test";
import assert from "node:assert/strict";
import { fuseRankings, type RankedHit } from "./rrf.js";

const hit = (id: string, rank: number, path: string): RankedHit => ({ id, rank, score: 1 / rank, path });

test("RRF sums 1/(k+rank) across legs and keeps contributing paths and ranks", () => {
  const result = fuseRankings({
    graph: [hit("s1", 1, "graph"), hit("s2", 2, "graph")],
    fulltext: [hit("s1", 2, "fulltext")],
  });
  assert.deepEqual(result.map((r) => r.id), ["s1", "s2"]);
  assert.equal(result[0]!.rrf, 1 / 61 + 1 / 62);
  assert.deepEqual(result[0]!.paths, ["graph", "fulltext"]);
  assert.deepEqual(result[0]!.ranks, { graph: 1, fulltext: 2 });
});

test("dedupe by id happens before truncation", () => {
  const result = fuseRankings({
    vector: [hit("s1", 1, "vector"), hit("s2", 2, "vector"), hit("s3", 3, "vector")],
    graph: [hit("s1", 1, "graph"), hit("s2", 2, "graph")],
  }, { limit: 2 });
  assert.deepEqual(result.map((r) => r.id), ["s1", "s2"]);
});

test("ties break deterministically by id and k is configurable", () => {
  const tied = fuseRankings({ graph: [hit("b", 1, "graph"), hit("a", 1, "graph")] });
  assert.deepEqual(tied.map((r) => r.id), ["a", "b"]);
  const custom = fuseRankings({ graph: [hit("a", 1, "graph")] }, { k: 10 });
  assert.equal(custom[0]!.rrf, 1 / 11);
});

test("empty and malformed legs produce no candidates", () => {
  assert.deepEqual(fuseRankings({ vector: [] }), []);
  assert.deepEqual(fuseRankings({}), []);
});
