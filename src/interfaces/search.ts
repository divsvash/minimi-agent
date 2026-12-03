import { ProviderError } from "../core/errors.js";
import type { SearchProvider } from "../contracts/ports.js";
import type { ResearchConfig } from "../research/config.js";

type FetchLike = typeof globalThis.fetch;

/**
 * Real, configurable Brave Search integration. Without BRAVE_SEARCH_API_KEY the
 * provider is explicitly unavailable — it never fabricates discovery results.
 */
export class BraveSearchProvider implements SearchProvider {
  constructor(
    private readonly config: ResearchConfig,
    private readonly fetchImpl: FetchLike = globalThis.fetch,
  ) {}

  get available(): boolean {
    return Boolean(this.config.searchApiKey);
  }

  async search(query: string, options: { limit: number; timeoutMs: number }): Promise<{
    url: string; title?: string; snippet?: string; publisher?: string; publishedAt?: string | null;
  }[]> {
    if (!this.available) throw new ProviderError("Brave Search is not configured (BRAVE_SEARCH_API_KEY)", false);
    const url = new URL(this.config.searchEndpoint);
    url.searchParams.set("q", query);
    url.searchParams.set("count", String(Math.min(Math.max(options.limit, 1), 20)));
    const response = await this.fetchImpl(url.toString(), {
      headers: { Accept: "application/json", "X-Subscription-Token": this.config.searchApiKey! },
      signal: AbortSignal.timeout(options.timeoutMs),
    });
    if (!response.ok) throw new ProviderError(`Brave Search returned HTTP ${response.status}`, response.status >= 500);
    const body = await response.json() as { web?: { results?: {
      url: string; title?: string; description?: string; source?: string; page_age?: string;
    }[] } };
    return (body.web?.results ?? []).map((r) => ({
      url: r.url,
      title: r.title,
      snippet: r.description,
      publisher: r.source,
      publishedAt: r.page_age ?? null,
    }));
  }
}
