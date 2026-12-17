import { test } from "node:test";
import assert from "node:assert/strict";
import type { Driver } from "neo4j-driver";
import { ConflictError } from "../core/errors.js";
import type { MonitorDefinition, MonitorState } from "../contracts/schemas.js";
import { buildMonitoringRuntime } from "../monitoring/runtime.js";

const NOW = new Date("2026-11-01T00:10:00.000Z");
const ANCHOR = "2026-11-01T00:00:00.000Z";

interface Run { cypher: string; params: Record<string, unknown> }
const record = (values: Record<string, unknown>) => ({
  get: (key: string | number) => typeof key === "number"
    ? Object.values(values)[key]
    : values[key],
});

class FakeTx {
  readonly runs: Run[] = [];
  constructor(
    public status: string,
    public revision: number,
  ) {}

  async run(cypher: string, params: Record<string, unknown> = {}) {
    this.runs.push({ cypher, params });
    if (cypher.includes("RETURN m.status AS status, m.revision AS revision")) {
      return { records: [record({ status: this.status, revision: this.revision })] };
    }
    if (cypher.includes("RETURN m.status AS status")) {
      return { records: [record({ status: this.status })] };
    }
    if (cypher.includes("SET m._monitorLock") && cypher.includes("RETURN m.id AS id")) {
      return this.status === "active"
        ? { records: [record({ id: "mon-neo" })] }
        : { records: [] };
    }
    if (cypher.includes("m.nextDueAt = datetime($expected)") && params.revision === this.revision) {
      return { records: [record({ id: "mon-neo" })] };
    }
    return { records: [] };
  }
}

class FakeSession {
  constructor(
    private readonly tx: FakeTx,
    private readonly reads: Run[],
    private readonly state: MonitorState,
    private readonly definition: MonitorDefinition,
  ) {}

  async run(cypher: string, params: Record<string, unknown> = {}) {
    this.reads.push({ cypher, params });
    if (cypher.includes("RETURN properties(m) AS p")) {
      return { records: [record({ p: {
        ...this.state,
        nextDueAt: new Date(this.state.nextDueAt),
        createdAt: new Date(this.state.createdAt),
        factsJson: JSON.stringify(this.state.facts),
      } })] };
    }
    if (cypher.includes("RETURN properties(r) AS p")) {
      return { records: [record({ p: { json: JSON.stringify(this.definition) } })] };
    }
    return { records: [] };
  }

  async executeWrite<T>(work: (tx: FakeTx) => Promise<T>): Promise<T> {
    return work(this.tx);
  }

  async close() {}
}

const harness = (status = "active") => {
  const definition: MonitorDefinition = {
    id: "mon-neo", revision: 1, kind: "created", supersedes: null,
    subjects: [{ entityId: "ent:hubspot", canonicalName: "HubSpot" }],
    attributes: ["pricing.amount"], dimensions: {}, intent: "watch pricing",
    schedule: { kind: "interval", intervalMs: 3_600_000, tz: "UTC", anchorAt: ANCHOR },
    policy: { version: "policy/1", freshnessWindowDays: { "pricing.amount": 30 }, authoritativeSourceIds: ["vendor.example"] },
    baselineRefs: {}, createdAt: NOW.toISOString(),
  };
  const state: MonitorState = {
    id: definition.id, revision: 1, status: status as MonitorState["status"],
    nextDueAt: "2026-11-01T01:00:00.000Z", createdAt: NOW.toISOString(), facts: [],
  };
  const tx = new FakeTx(status, 1);
  const reads: Run[] = [];
  const session = new FakeSession(tx, reads, state, definition);
  const driver = { session: () => session } as unknown as Driver;
  return { driver, tx, reads, state, definition };
};

test("Neo4j lifecycle writes and the initial schedule job share one write transaction", async () => {
  const { driver, tx } = harness();
  let jobTx: unknown = null;
  const { Neo4jMonitorStore } = await import("./monitorStore.js");
  const store = new Neo4jMonitorStore(driver);
  const runtime = buildMonitoringRuntime({
    monitors: store,
    ledger: {
      enqueue: async () => "job",
      enqueueInTx: async (usedTx: unknown) => { jobTx = usedTx; return "job"; },
    } as never,
    research: {} as never, observations: {} as never, resolution: {} as never,
    clock: { now: () => NOW },
  } as never);

  await runtime.create({
    subjects: [{ entityId: "ent:hubspot", canonicalName: "HubSpot" }],
    attributes: ["pricing.amount"], dimensions: {}, intent: "watch pricing",
    schedule: { kind: "interval", intervalMs: 3_600_000, tz: "UTC", anchorAt: ANCHOR },
    policy: { version: "policy/1", freshnessWindowDays: { "pricing.amount": 30 }, authoritativeSourceIds: ["vendor.example"] },
    baselineRefs: {},
  }, NOW);

  assert.equal(jobTx, tx, "the child job is enqueued on the same transaction as store writes");
  assert.ok(tx.runs.some((run) => run.cypher.includes("MERGE (m:Monitor")));
  assert.ok(tx.runs.some((run) => run.cypher.includes("MERGE (r:MonitorRevision")));
  assert.ok(tx.runs.some((run) => run.cypher.includes("MERGE (e:MonitorEvent")));
});

test("Neo4j transition persists the complete state inside the write transaction", async () => {
  const { driver, tx, state } = harness();
  const { Neo4jMonitorStore } = await import("./monitorStore.js");
  const store = new Neo4jMonitorStore(driver);
  const runtime = buildMonitoringRuntime({
    monitors: store,
    ledger: { enqueue: async () => "job", enqueueInTx: async () => "job" } as never,
    research: {} as never, observations: {} as never, resolution: {} as never,
    clock: { now: () => new Date("2026-11-01T01:30:00.000Z") },
  } as never);
  assert.equal((await store.byId(state.id))!.status, "active");
  assert.ok(await store.revision(state.id, 1));

  await runtime.transition(state.id, "paused", new Date("2026-11-01T01:30:00.000Z"));
  state.status = "paused";
  tx.status = "paused";
  assert.ok(tx.runs.some((run) => run.cypher.includes("SET m._monitorLock")),
    "transition takes the Monitor-node lock before changing state");
  assert.ok(tx.runs.some((run) => run.cypher.includes("RETURN m.status AS status, m.revision AS revision")));
  assert.ok(tx.runs.some((run) => run.cypher.includes("m.status=$status") && run.params.status === "paused"));
  assert.ok(tx.runs.some((run) => run.cypher.includes("m.nextDueAt=datetime($nextDueAt)")));

  tx.status = "paused";
  await runtime.transition(state.id, "active", new Date("2026-11-01T01:30:00.000Z"));
  const setRun = tx.runs.find((run) => run.cypher.includes("m.nextDueAt=datetime($nextDueAt)") && run.params.status === "active");
  assert.ok(setRun, "resume writes the recalculated nextDueAt, not just status");
  assert.equal(setRun!.params.nextDueAt, "2026-11-01T02:00:00.000Z");
});

test("Neo4j schedule advance is a locked compare-and-set", async () => {
  const { driver, tx } = harness();
  const { Neo4jMonitorStore } = await import("./monitorStore.js");
  const store = new Neo4jMonitorStore(driver);
  await store.withTransaction((writeTx) => store.advanceSchedule(
    writeTx, "mon-neo", 1, "2026-11-01T01:00:00.000Z", "2026-11-01T02:00:00.000Z",
    {
      id: "evt:advance", monitorId: "mon-neo", revision: 1,
      kind: "schedule_advanced", at: "2026-11-01T01:00:00.000Z", detail: null,
    },
  ));
  assert.ok(tx.runs.some((run) => run.cypher.includes("SET m._monitorLock")));
  assert.ok(tx.runs.some((run) => run.cypher.includes("m.nextDueAt = datetime($expected)")
    && run.cypher.includes("m.revision = $revision")));
  assert.ok(tx.runs.some((run) => run.cypher.includes("REMOVE m._monitorLock")));
});

test("Neo4j revise rejects a stale current revision under the lock", async () => {
  const { driver, tx, definition, state } = harness();
  const { Neo4jMonitorStore } = await import("./monitorStore.js");
  const store = new Neo4jMonitorStore(driver);
  tx.revision = 2; // another revision committed between preparation and this write
  await assert.rejects(store.withTransaction((writeTx) => store.revise(
    writeTx,
    { ...definition, revision: 2, supersedes: 1 },
    { ...state, revision: 2 },
    { id: "evt:stale", monitorId: definition.id, revision: 2, kind: "revised", at: NOW.toISOString(), detail: null },
  )), ConflictError);
  assert.ok(tx.runs.some((run) => run.cypher.includes("RETURN m.revision AS revision")));
});

test("Neo4j isRunnableInTx reads status and revision from the transaction", async () => {
  const { driver, tx } = harness("paused");
  const { Neo4jMonitorStore } = await import("./monitorStore.js");
  const store = new Neo4jMonitorStore(driver);
  const result = await store.withTransaction((writeTx) => store.isRunnableInTx(writeTx, "mon-neo", 1));
  assert.equal(result, false);
  assert.ok(tx.runs.some((run) => run.cypher.includes("SET m._monitorLock")
    && run.cypher.includes("m.status = 'active'")
    && run.cypher.includes("m.revision = $revision")),
  "recheck locks the Monitor node and conditions on status/revision");
  assert.ok(tx.runs.some((run) => run.cypher.includes("REMOVE m._monitorLock")));
});
