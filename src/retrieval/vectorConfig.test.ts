import { test } from "node:test";
import assert from "node:assert/strict";
import { ValidationError } from "../core/errors.js";
import { cosineSimilarity, validateEmbedding } from "./vectorConfig.js";

test("embedding model identity and dimensions are explicit and enforced", () => {
  const config = { model: "prod-embed-v2", dimensions: 3 };
  assert.doesNotThrow(() => validateEmbedding(config, "prod-embed-v2", [1, 0, 0]));
  assert.throws(
    () => validateEmbedding(config, "other-model", [1, 0, 0]),
    (err: unknown) => err instanceof ValidationError && err.message.includes("does not match configured model"),
  );
  assert.throws(
    () => validateEmbedding(config, "prod-embed-v2", [1, 0]),
    (err: unknown) => err instanceof ValidationError && err.message.includes("dimension"),
  );
  assert.throws(() => validateEmbedding({ model: "", dimensions: 3 }, "", [1, 0, 0]), ValidationError);
});

test("cosine similarity is deterministic and dimension-safe", () => {
  assert.equal(cosineSimilarity([1, 0], [1, 0]), 1);
  assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
  assert.equal(cosineSimilarity([1], [1, 0]), 0);
});
