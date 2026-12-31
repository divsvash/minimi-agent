import { MinimiError } from "./errors.js";
import type { LLMProvider, LLMRequest, LLMResponse } from "../contracts/ports.js";


export class BudgetExceededError extends MinimiError {
  constructor(message: string) {
    super("BUDGET_EXCEEDED", message);
    this.name = "BudgetExceededError";
  }
}

export interface CostGuardOptions {
  killSwitch?: boolean;
  budgetUsd?: number;
}

export class CostGuard {
  private spentUsd = 0;
  private readonly killSwitch: boolean;
  private readonly budgetUsd: number | null;

  constructor(opts: CostGuardOptions = {}) {
    this.killSwitch = opts.killSwitch === true;
    this.budgetUsd = typeof opts.budgetUsd === "number" && Number.isFinite(opts.budgetUsd) && opts.budgetUsd >= 0 ? opts.budgetUsd : null;
  }

  static fromEnv(env: NodeJS.ProcessEnv = process.env): CostGuard {
    return new CostGuard({
      killSwitch: env.LLM_KILL_SWITCH === "1" || env.LLM_KILL_SWITCH === "true",
      budgetUsd: env.LLM_BUDGET_USD !== undefined && env.LLM_BUDGET_USD !== "" ? Number(env.LLM_BUDGET_USD) : undefined,
    });
  }

  /** Throws before spending when kill switch is on or budget exhausted. At-cap also blocks: with a zero pre-call estimate, `spent > budget` alone would let one extra call through after the cap is reached. */
  assertAllowed(estimatedUsd = 0): void {
    if (this.killSwitch) throw new BudgetExceededError("LLM kill switch is enabled; LLM spend halted");
    if (this.budgetUsd !== null && (this.spentUsd >= this.budgetUsd || this.spentUsd + Math.max(0, estimatedUsd) > this.budgetUsd)) {
      throw new BudgetExceededError(`LLM budget exceeded: spent=${this.spentUsd.toFixed(6)} estimated=${estimatedUsd.toFixed(6)} budget=${this.budgetUsd.toFixed(6)} USD`);
    }
  }

  record(usd: number): void {
    if (Number.isFinite(usd) && usd > 0) this.spentUsd += usd;
  }

  snapshot(): { killSwitch: boolean; budgetUsd: number | null; spentUsd: number } {
    return { killSwitch: this.killSwitch, budgetUsd: this.budgetUsd, spentUsd: this.spentUsd };
  }
}
/**
 * Wraps an LLM provider with kill-switch/budget enforcement. No provider call
 * occurs when halted. Spend is recorded from `costOf(usage)` when supplied;
 * without a pricing function the recorded spend stays 0 and LLM_BUDGET_USD is
 * unenforceable (kill switch still halts) — production wiring passes real
 * per-token prices when they are configured.
 */
export function guardedLLMProvider(
  inner: LLMProvider,
  guard: CostGuard,
  costOf?: (usage: LLMResponse["usage"]) => number,
): LLMProvider {
  return {
    async complete(request: LLMRequest): Promise<LLMResponse> {
      guard.assertAllowed(0);
      const res = await inner.complete(request);
      guard.record(costOf ? costOf(res.usage) : 0);
      return res;
    },
  };
}
