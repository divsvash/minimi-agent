import { ProviderError, ProviderTimeoutError } from "../core/errors.js";
import type { FetchProvider, FetchResult } from "../contracts/ports.js";
import type { ResearchConfig } from "../research/config.js";

type FetchLike = typeof globalThis.fetch;

/** Bounded HTTP fetch. Every failure is thrown; the service records a Capture. */
export class HttpFetchProvider implements FetchProvider {
  constructor(
    private readonly config: ResearchConfig,
    private readonly fetchImpl: FetchLike = globalThis.fetch,
  ) {}

  async get(url: string, options: {
    timeoutMs: number; maxBytes: number; maxRedirects: number; userAgent: string;
  }): Promise<FetchResult> {
    try {
      const response = await this.fetchImpl(url, {
        redirect: "follow",
        headers: { "user-agent": options.userAgent || this.config.fetchUserAgent, accept: "text/html,application/json" },
        signal: AbortSignal.timeout(options.timeoutMs),
      });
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
      const body = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
      return {
        url,
        finalUrl: response.url || url,
        status: response.status,
        body,
        contentType: response.headers.get("content-type") ?? undefined,
      };
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
        throw new ProviderTimeoutError("fetch timed out");
      }
      throw new ProviderError(`fetch failed: ${err instanceof Error ? err.message : String(err)}`, true);
    }
  }
}
