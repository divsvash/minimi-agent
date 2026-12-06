import { test } from "node:test";
import assert from "node:assert/strict";
import { ProviderError } from "../core/errors.js";
import type { ResearchConfig } from "../research/config.js";
import { HttpFetchProvider } from "./fetch.js";
import { isDisallowedAddress, type Lookup, type LookupResult } from "./urlSafety.js";

const CONFIG: ResearchConfig = {
  searchApiKey: "k", searchEndpoint: "https://search.example", searchLimit: 5,
  searchTimeoutMs: 100, fetchTimeoutMs: 100, fetchMaxBytes: 1000,
  fetchMaxRedirects: 3, fetchUserAgent: "test",
};
const OPTS = { timeoutMs: 100, maxBytes: 1000, maxRedirects: 2, userAgent: "test" };

const publicLookup: Lookup = async () => [{ address: "93.184.216.34" }];

const response = (status: number, headers: Record<string, string> = {}, body = "ok") => {
  const encoder = new TextEncoder();
  let sent = false;
  return {
    status,
    ok: status >= 200 && status < 300,
    url: "",
    headers: { get: (key: string) => headers[key.toLowerCase()] ?? null },
    body: {
      getReader: () => ({
        read: async () => {
          if (sent) return { done: true, value: undefined };
          sent = true;
          return { done: false, value: encoder.encode(body) };
        },
      }),
    },
  } as unknown as Response;
};

test("bounded manual redirects validate every hop and expose the final URL", async () => {
  const requested: string[] = [];
  const fetchImpl = (async (url: string) => {
    requested.push(String(url));
    if (url.endsWith("/page")) return response(302, { location: "/middle" });
    if (url.includes("/middle")) return response(301, { location: "https://final.example/done" });
    return response(200, { "content-type": "text/html" }, "done");
  }) as typeof globalThis.fetch;

  const result = await new HttpFetchProvider(CONFIG, fetchImpl, publicLookup)
    .get("https://start.example/page", OPTS);
  assert.equal(result.body, "done");
  assert.equal(result.finalUrl, "https://final.example/done");
  assert.deepEqual(requested, [
    "https://start.example/page", "https://start.example/middle", "https://final.example/done",
  ]);
});

test("redirect limit is enforced in the fetch boundary", async () => {
  const fetchImpl = (async (url: string) =>
    response(302, { location: `${url}next` })) as typeof globalThis.fetch;
  await assert.rejects(
    () => new HttpFetchProvider(CONFIG, fetchImpl, publicLookup).get("https://start.example/page", OPTS),
    (err: unknown) => err instanceof ProviderError && err.message.includes("too many redirects"),
  );
});

test("private, loopback, link-local and IPv6 ULA destinations are rejected", () => {
  for (const address of [
    "127.0.0.1", "10.0.0.1", "192.168.1.1", "172.16.0.1", "169.254.169.254",
    "100.64.0.1", "224.0.0.1", "::1", "fe80::1", "fc00::1", "::ffff:127.0.0.1",
  ]) {
    assert.equal(isDisallowedAddress(address), true, `${address} must be blocked`);
  }
  assert.equal(isDisallowedAddress("93.184.216.34"), false);
});

test("a redirect into a private address is blocked", async () => {
  const fetchImpl = (async () => response(302, { location: "https://internal.example/admin" })) as typeof globalThis.fetch;
  const privateLookup: Lookup = async () => [{ address: "10.0.0.5" } as LookupResult];
  await assert.rejects(
    () => new HttpFetchProvider(CONFIG, fetchImpl, privateLookup).get("https://start.example/page", OPTS),
    (err: unknown) => err instanceof ProviderError && err.message.includes("blocked"),
  );
});

test("unresolvable hosts and unsupported schemes are blocked", async () => {
  const failLookup: Lookup = async () => { throw new Error("NXDOMAIN"); };
  await assert.rejects(
    () => new HttpFetchProvider(CONFIG, (async () => response(200)) as typeof globalThis.fetch, failLookup)
      .get("https://unknown.example", OPTS),
    (err: unknown) => err instanceof ProviderError && err.message.includes("blocked"),
  );
  await assert.rejects(
    () => new HttpFetchProvider(CONFIG, (async () => response(200)) as typeof globalThis.fetch, publicLookup)
      .get("file:///etc/passwd", OPTS),
    (err: unknown) => err instanceof ProviderError && err.message.includes("scheme"),
  );
});
