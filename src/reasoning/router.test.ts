import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveDateReference } from "../temporal/dateReference.js";
import { routeQuery } from "./router.js";

const NOW = new Date("2026-11-04T12:00:00.000Z"); // Wednesday

test("the router extracts every supported relative form for historical recall", () => {
  const cases: { question: string; expression: string; date: string }[] = [
    { question: "What did I ask Monday?", expression: "Monday", date: "2026-11-02" },
    { question: "What did I ask on Monday?", expression: "on Monday", date: "2026-11-02" },
    { question: "What did I ask last Monday?", expression: "last Monday", date: "2026-11-02" },
    { question: "What did I ask today?", expression: "today", date: "2026-11-04" },
    { question: "What did I ask yesterday?", expression: "yesterday", date: "2026-11-03" },
    { question: "What did I ask tomorrow?", expression: "tomorrow", date: "2026-11-05" },
    { question: "What did I ask 3 November?", expression: "3 November", date: "2026-11-03" },
  ];

  for (const { question, expression, date } of cases) {
    const plan = routeQuery({ question, tz: "UTC" });
    assert.equal(plan.class, "Q1", question);
    assert.equal(plan.timeRange?.date, expression, question);
    const resolved = resolveDateReference(plan.timeRange!.date, plan.tz, NOW);
    assert.equal(resolved.status, "resolved", question);
    assert.equal((resolved as { date: string }).date, date, question);
  }
});

test("bare weekdays do not override non-recall classifications", () => {
  const plan = routeQuery({ question: "Which CRMs did we shortlist Monday?", tz: "UTC" });
  assert.equal(plan.class, "Q4");
  assert.equal(plan.timeRange, undefined);
});
