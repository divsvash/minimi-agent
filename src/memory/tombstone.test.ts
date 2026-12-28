import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { tombstoneEpisode } from "./tombstone.js";

function mockDriver(script: Array<{ match: string; records: any[] }>) {
  const calls: string[] = [];
  return {
    calls,
    driver: {
      session() {
        return {
          async executeWrite(fn: any) {
            const tx = {
              async run(cypher: string, _params: any) {
                calls.push(cypher);
                const step = script.find((s) => cypher.includes(s.match));
                const records = (step?.records ?? []).map((r: any) => ({ get: (k: string) => r[k], toObject: () => r }));
                return { records };
              },
            };
            return fn(tx);
          },
          async close() {},
        };
      },
    } as any,
  };
}

describe("tombstoneEpisode", () => {
  it("returns idempotent result when already tombstoned", async () => {
    const { driver, calls } = mockDriver([
      { match: "WHERE e.tombstonedAt IS NULL", records: [] }, // atomic claim fails
      { match: "RETURN e.tombstonedAt AS tombstonedAt", records: [{ tombstonedAt: "2026-01-01T00:00:00Z" }] },
    ]);
    const res = await tombstoneEpisode(driver, { episodeId: "ep1", reason: "privacy_request" });
    assert.equal(res.tombstoned, false);
    assert.deepEqual(res.redactedStatements, []);
    assert.equal(calls.filter(c => c.includes("SET ev.quote = '[redacted]'")).length, 0);
    assert.equal(calls.filter(c => c.includes("MERGE (le:LifecycleEvent")).length, 0);
  });

  it("redacts episode and retracts exclusively-evidenced statements", async () => {
    const { driver, calls } = mockDriver([
      { match: "WHERE e.tombstonedAt IS NULL", records: [{ id: "ep1" }] }, // atomic claim succeeds
      { match: "WHERE NOT EXISTS", records: [{ id: "st1" }, { id: "st2" }] },
    ]);
    const res = await tombstoneEpisode(driver, { episodeId: "ep1", reason: "privacy_request", actor: "admin", at: "2026-12-29T00:00:00Z" });
    assert.equal(res.tombstoned, true);
    assert.deepEqual(res.redactedStatements, ["st1", "st2"]);
    assert.ok(calls.some(c => c.includes("MERGE (le:LifecycleEvent {id: $eid})")));
    assert.ok(calls.some(c => c.includes("SET ev.quote = '[redacted]'")));
  });

  it("throws when episode not found", async () => {
    const { driver } = mockDriver([
      { match: "WHERE e.tombstonedAt IS NULL", records: [] },
      { match: "RETURN e.tombstonedAt AS tombstonedAt", records: [] },
    ]);
    await assert.rejects(() => tombstoneEpisode(driver, { episodeId: "missing", reason: "x" }), /episode not found/);
  });
});
