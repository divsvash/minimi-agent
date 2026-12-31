import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { CostGuard, guardedLLMProvider, BudgetExceededError } from "./costGuard.js";

describe("CostGuard / kill switch", () => {
  it("halts when kill switch is enabled", async () => {
    const guard = new CostGuard({ killSwitch: true });
    let called = 0;
    const provider = guardedLLMProvider({
      async complete() { called++; return { text: "ok", model: "m", usage: { inputTokens: 1, outputTokens: 1 }, finishReason: "stop" }; }
    }, guard);
    await assert.rejects(() => provider.complete({ model: "m", messages: [] }), (e: any) => e instanceof BudgetExceededError && e.code === "BUDGET_EXCEEDED");
    assert.equal(called, 0);
  });

  it("halts when budget would be exceeded", () => {
    const guard = new CostGuard({ budgetUsd: 1 });
    guard.record(0.8);
    assert.throws(() => guard.assertAllowed(0.3), BudgetExceededError); // 0.8+0.3 > 1
    // still allows small amount that fits
    guard.assertAllowed(0.1);
  });

  it("fromEnv reads kill switch and budget", () => {
    const guard = CostGuard.fromEnv({ LLM_KILL_SWITCH: "1", LLM_BUDGET_USD: "2.5" } as any);
    const snap = guard.snapshot();
    assert.equal(snap.killSwitch, true);
    assert.equal(snap.budgetUsd, 2.5);
    assert.equal(snap.spentUsd, 0);
  });

  it("records priced usage so the budget actually binds after spend", async () => {
    const guard = new CostGuard({ budgetUsd: 0.001 });
    let called = 0;
    const provider = guardedLLMProvider({
      async complete() { called++; return { text: "ok", model: "m", usage: { inputTokens: 1_000_000, outputTokens: 0 }, finishReason: "stop" }; }
    }, guard, (u) => (u.inputTokens / 1_000_000) * 0.001);
    await provider.complete({ model: "m", messages: [] });
    assert.equal(guard.snapshot().spentUsd, 0.001);
    await assert.rejects(() => provider.complete({ model: "m", messages: [] }), BudgetExceededError);
    assert.equal(called, 1, "second call is halted before spend");
  });

  it("allows calls when under budget and not killed", async () => {
    const guard = new CostGuard({ killSwitch: false, budgetUsd: 10 });
    let called = 0;
    const provider = guardedLLMProvider({
      async complete() { called++; return { text: "ok", model: "m", usage: { inputTokens: 1, outputTokens: 1 }, finishReason: "stop" }; }
    }, guard);
    const res = await provider.complete({ model: "m", messages: [] });
    assert.equal(res.text, "ok");
    assert.equal(called, 1);
  });
});
