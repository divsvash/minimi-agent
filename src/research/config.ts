/** Explicit research configuration. No credentials are assumed or invented. */
export interface ResearchConfig {
  searchApiKey?: string;
  searchEndpoint: string;
  searchLimit: number;
  searchTimeoutMs: number;
  fetchTimeoutMs: number;
  fetchMaxBytes: number;
  fetchMaxRedirects: number;
  fetchUserAgent: string;
}

const int = (value: string | undefined, fallback: number): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

export function researchConfigFromEnv(env: NodeJS.ProcessEnv = process.env): ResearchConfig {
  return {
    searchApiKey: env.BRAVE_SEARCH_API_KEY || undefined,
    searchEndpoint: env.BRAVE_SEARCH_ENDPOINT || "https://api.search.brave.com/res/v1/web/search",
    searchLimit: int(env.RESEARCH_SEARCH_LIMIT, 10),
    searchTimeoutMs: int(env.RESEARCH_SEARCH_TIMEOUT_MS, 8000),
    fetchTimeoutMs: int(env.RESEARCH_FETCH_TIMEOUT_MS, 8000),
    fetchMaxBytes: int(env.RESEARCH_MAX_BYTES, 1_000_000),
    fetchMaxRedirects: int(env.RESEARCH_MAX_REDIRECTS, 3),
    fetchUserAgent: env.RESEARCH_USER_AGENT || "minimi-research/1.0",
  };
}

export const searchAvailable = (config: ResearchConfig): boolean => Boolean(config.searchApiKey);
