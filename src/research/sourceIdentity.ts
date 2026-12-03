/**
 * Source identity / lineage policy (ADR-005). A URL is an address, not an
 * identity. Resolution order, first match wins:
 *  1. explicitly configured source id for the canonical host/URL;
 *  2. configured publisher identity;
 *  3. canonical host (stable default);
 *  4. an explicitly declared source family — never guessed from similarity.
 * Redirect final URLs do not change sourceId.
 */
export interface SourceIdentityConfig {
  configuredByHost?: Record<string, string>;
  configuredByUrl?: Record<string, string>;
  publisherIds?: Record<string, string>;
  families?: Record<string, string>;
}

export function canonicalHost(url: string): string {
  return new URL(url).hostname.toLowerCase();
}

export function resolveSourceId(
  input: { url: string; publisher?: string; explicitSourceId?: string },
  config: SourceIdentityConfig = {},
): string {
  if (input.explicitSourceId) return input.explicitSourceId;
  const host = canonicalHost(input.url);
  return config.configuredByUrl?.[input.url]
    ?? config.configuredByHost?.[host]
    ?? (input.publisher ? config.publisherIds?.[input.publisher.toLowerCase()] : undefined)
    ?? config.families?.[host]
    ?? host;
}
