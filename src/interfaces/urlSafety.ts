import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { ProviderError } from "../core/errors.js";

export interface LookupResult { address: string }
export type Lookup = (hostname: string, options?: { all?: boolean }) => Promise<LookupResult[]>;

const defaultLookup: Lookup = async (hostname) =>
  (await dnsLookup(hostname, { all: true })) as unknown as LookupResult[];

/** Conservative SSRF guard. Unknown/unresolvable destinations are rejected. */
export function isDisallowedAddress(address: string): boolean {
  const bare = address.replace(/^\[|\]$/g, "");
  if (isIP(bare) === 4) {
    const [a, b] = bare.split(".").map(Number) as [number, number];
    return a === 0 || a === 10 || a === 127
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 192 && b === 0)
      || (a === 198 && (b === 18 || b === 19))
      || a >= 224;
  }
  if (isIP(bare) === 6) {
    const low = bare.toLowerCase();
    if (low === "::" || low === "::1") return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(low);
    if (mapped) return isDisallowedAddress(mapped[1]!);
    const bytes = expandIpv6(low);
    if (!bytes) return true;
    if (bytes[0] === 0xfc || bytes[0] === 0xfd) return true; // fc00::/7
    if (bytes[0] === 0xfe && (bytes[1]! & 0xc0) === 0x80) return true; // fe80::/10
    if (bytes[0] === 0xff) return true; // multicast
    return false;
  }
  return true;
}

function expandIpv6(value: string): number[] | null {
  const [left, right] = value.split("::");
  const parse = (part: string | undefined): number[] =>
    part ? part.split(":").filter(Boolean).map((h) => parseInt(h, 16)) : [];
  const head = parse(left);
  const tail = parse(right);
  if ([...head, ...tail].some((n) => !Number.isFinite(n) || n < 0 || n > 0xffff)) return null;
  const missing = 8 - head.length - tail.length;
  if (value.includes("::") ? missing < 0 : missing !== 0) return null;
  const groups = [...head, ...Array(missing).fill(0), ...tail];
  return groups.flatMap((g) => [(g >> 8) & 0xff, g & 0xff]);
}

/** Validate scheme, embedded credentials and every resolved destination address. */
export async function assertSafeUrl(raw: string, lookup: Lookup = defaultLookup): Promise<URL> {
  const url = new URL(raw);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ProviderError(`blocked: unsupported URL scheme '${url.protocol}'`, false);
  }
  if (url.username || url.password) {
    throw new ProviderError("blocked: embedded credentials are not allowed", false);
  }
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".localhost")
    || host === "metadata.google.internal" || host.endsWith(".internal")) {
    throw new ProviderError("blocked: destination host is not allowed", false);
  }
  const literal = isIP(host);
  const addresses = literal
    ? [{ address: host }]
    : await lookup(host, { all: true }).catch(() => {
      throw new ProviderError("blocked: destination host could not be resolved", false);
    });
  if (addresses.length === 0 || addresses.some((a) => isDisallowedAddress(a.address))) {
    throw new ProviderError("blocked: destination resolves to a disallowed address", false);
  }
  return url;
}
