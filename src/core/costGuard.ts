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

  /** Throws before spending when kill switch is on or budget exhausted. */
  assertAllowed(estimatedUsd = 0): void {
    if (this.killSwitch) throw new BudgetExceededError("LLM kill switch is enabled; LLM spend halted");
    if (this.budgetUsd !== null && this.spentUsd + Math.max(0, estimatedUsd) > this.budgetUsd) {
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
/** Wraps an LLM provider with kill-switch/budget enforcement. No provider call occurs when halted. */
export function guardedLLMProvider(inner: LLMProvider, guard: CostGuard): LLMProvider {
  return {
    async complete(request: LLMRequest): Promise<LLMResponse> {
      guard.assertAllowed(0);
      const res = await inner.complete(request);
      // No USD amount is carried on LLMResponse; record 0 here. Callers with pricing can record separately.
      guard.record(0);
      return res;
    },
  };
}
