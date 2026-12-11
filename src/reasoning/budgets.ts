/**
 * Bounded research fan-out. The CRM challenge needs 5 entities × 2 attributes
 * = 10 checks, so the default must cover that case without becoming unbounded.
 */
export const MAX_RESEARCH_CALLS = 12;
export const DEFAULT_RESEARCH_CALLS = 10;

export function clampResearchBudget(value: number | undefined): number {
  const raw = value ?? DEFAULT_RESEARCH_CALLS;
  return Math.min(Math.max(Math.trunc(raw), 0), MAX_RESEARCH_CALLS);
}
