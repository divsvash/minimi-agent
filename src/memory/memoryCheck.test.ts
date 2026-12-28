import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { memoryCheck } from "./memoryCheck.js";

function fakeDriver(rowsByMatch: (cypher: string) => Record<string, unknown>) {
  return {
    session() {
      return {
        async run(cypher: string) {
          return { records: [{ toObject: () => rowsByMatch(cypher) }] };
        },
        async close() {},
      };
    },
  } as any;
}

describe("memoryCheck", () => {
  it("returns ok when all invariant counts are zero", async () => {
    const driver = fakeDriver(() => ({ count: 0, ids: [] }));
    const res = await memoryCheck(driver);
    assert.equal(res.ok, true);
    assert.deepEqual(res.issues, []);
    assert.ok(res.checks.includes("statement_missing_evidence"));
    assert.ok(res.checks.includes("valid_to_before_valid_from"));
    assert.ok(res.checks.includes("orphan_merged_into_target"));
  });

  it("reports issues with counts and sample ids", async () => {
    const driver = fakeDriver((cypher) => {
      if (cypher.includes("NOT (s)-[:SUPPORTED_BY]->(:Evidence)")) return { count: 2, ids: ["s1", "s2"] };
      if (cypher.includes("validTo < s.validFrom")) return { count: 1, ids: ["s3"] };
      return { count: 0, ids: [] };
    });
    const res = await memoryCheck(driver);
    assert.equal(res.ok, false);
    assert.equal(res.issues.length, 2);
    assert.equal(res.issues[0]!.code, "statement_missing_evidence");
    assert.equal(res.issues[0]!.count, 2);
    assert.deepEqual(res.issues[0]!.sampleIds, ["s1", "s2"]);
    assert.equal(res.issues[1]!.code, "valid_to_before_valid_from");
  });
});
