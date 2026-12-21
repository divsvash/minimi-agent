import { test } from "node:test";
import assert from "node:assert/strict";
import type { Driver } from "neo4j-driver";
import { Neo4jVectorIndex } from "./neo4jVectorIndex.js";

interface Call { cypher: string; params: Record<string, unknown> }

function harness() {
  const calls: Call[] = [];
  const session = {
    async run(cypher: string, params: Record<string, unknown> = {}) {
      calls.push({ cypher, params });
      if (cypher.includes("db.index.vector.queryNodes")) {
        return {
          records: [{
            get: (key: string) => key === "id" ? "st-1" : 0.91,
          }],
        };
      }
      return { records: [] };
    },
    async close() {},
  };
  const driver = { session: () => session } as unknown as Driver;
  return { driver, calls };
}

test("Neo4j vector index is model/dimension versioned and checked before use", async () => {
  const { driver, calls } = harness();
  const index = new Neo4jVectorIndex(driver, { model: "text-embedding-3-small", dimensions: 1536 });
  assert.equal(index.available, false);
  await index.ensureIndex();
  assert.equal(index.available, true);
  assert.equal(index.indexName, "statement_embedding_text_embedding_3_small_1536");
  assert.match(calls[0]!.cypher, /CREATE VECTOR INDEX statement_embedding_text_embedding_3_small_1536/);
  assert.match(calls[0]!.cypher, /vector\.dimensions`: 1536/);

  const hits = await index.query(new Array(1536).fill(0.01), 5);
  assert.deepEqual(hits, [{ id: "st-1", score: 0.91 }]);
  const query = calls[1]!;
  assert.equal(query.params.model, "text-embedding-3-small");
  assert.equal(query.params.dimensions, 1536);
  assert.match(String(query.cypher), /s\.embeddingModel = \$model/);
  assert.match(String(query.cypher), /s\.embeddingDimensions = \$dimensions/);
  assert.match(String(query.cypher), /s\.embedding IS NOT NULL/);
});

test("Neo4j vector index rejects incompatible vectors", async () => {
  const { driver } = harness();
  const index = new Neo4jVectorIndex(driver, { model: "model-a", dimensions: 2 });
  await index.ensureIndex();
  await assert.rejects(index.query([1], 5), /dimension/);
});
