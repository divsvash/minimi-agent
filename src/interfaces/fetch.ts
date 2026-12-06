import { ProviderError, ProviderTimeoutError } from "../core/errors.js";
import type { FetchProvider, FetchResult } from "../contracts/ports.js";
import type { ResearchConfig } from "../research/config.js";
import { assertSafeUrl, type Lookup } from "./urlSafety.js";

type FetchLike = typeof globalThis.fetch;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Bounded HTTP fetch with MANUAL redirects: every destination (initial and each
 * hop) is validated before a request is made. No automatic redirect following,
 * so external search results cannot steer the fetcher into private networks.
 */
export class HttpFetchProvider implements FetchProvider {
  constructor(
    private readonly config: ResearchConfig,
    private readonly fetchImpl: FetchLike = globalThis.fetch,
    private readonly lookup?: Lookup,
  ) {}

  async get(url: string, options: {
    timeoutMs: number; maxBytes: number; maxRedirects: number; userAgent: string;
  }): Promise<FetchResult> {
    try {
      let current = await assertSafeUrl(url, this.lookup);
      for (let hop = 0; ; hop++) {
        const response = await this.fetchImpl(current.toString(), {
          redirect: "manual",
          headers: {
            "user-agent": options.userAgent || this.config.fetchUserAgent,
            accept: "text/html,application/json",
          },
          signal: AbortSignal.timeout(options.timeoutMs),
        });

        if (REDIRECT_STATUSES.has(response.status)) {
          const location = response.headers.get("location");
          if (!location) throw new ProviderError("blocked: redirect without a location", false);
          if (hop >= options.maxRedirects) throw new ProviderError("blocked: too many redirects", false);
          current = await assertSafeUrl(new URL(location, current).toString(), this.lookup);
          continue;
        }
        if (response.status === 403 || response.status === 429) {
          throw new ProviderError(`blocked: HTTP ${response.status}`, false);
        }
        if (!response.ok) throw new ProviderError(`HTTP ${response.status}`, response.status >= 500);

        const chunks: Uint8Array[] = [];
        let total = 0;
        const reader = response.body?.getReader();
        if (reader) {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > options.maxBytes) throw new ProviderError("oversized response body", false);
            chunks.push(value);
          }
        }
        return {
          url,
          finalUrl: current.toString(),
          status: response.status,
          body: Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8"),
          contentType: response.headers.get("content-type") ?? undefined,
        };
      }
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
        throw new ProviderTimeoutError("fetch timed out");
      }
      throw new ProviderError(`fetch failed: ${err instanceof Error ? err.message : String(err)}`, true);
    }
  }
}
