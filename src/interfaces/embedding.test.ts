import { test } from "node:test";
import assert from "node:assert/strict";
import type { EmbeddingConfig } from "./embedding.js";
import {
  createEmbeddingProvider, embeddingConfigFromEnv,
} from "./embedding.js";
import { ProviderError } from "../core/errors.js";

test("config requires explicit model and dimensions for real providers", () => {
  assert.equal(embeddingConfigFromEnv({ EMBEDDING_PROVIDER: "none" }), null);
  assert.throws(() => embeddingConfigFromEnv({
    EMBEDDING_PROVIDER: "hosted", EMBEDDING_MODEL: "model-a",
  }), /EMBEDDING_DIMENSIONS/);
  assert.throws(() => embeddingConfigFromEnv({
    EMBEDDING_PROVIDER: "hosted", EMBEDDING_DIMENSIONS: "2",
  }), /EMBEDDING_MODEL/);
});

test("hosted adapter posts to the OpenAI-compatible embeddings endpoint", async () => {
  const original = globalThis.fetch;
  const calls: { url: string; init: RequestInit }[] = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(JSON.stringify({
      data: [{ index: 0, embedding: [0.1, 0.2] }, { index: 1, embedding: [0.3, 0.4] }],
    }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const config: EmbeddingConfig = {
      kind: "hosted", endpoint: "https://embed.example/v1", model: "model-a",
      dimensions: 2, apiKey: "secret", normalization: "l2",
      inputConstructionVersion: "statement-v1", timeoutMs: 1000,
    };
    const provider = createEmbeddingProvider(config)!;
    const vectors = await provider.embed(["a", "b"]);
    assert.deepEqual(vectors, [[0.1, 0.2], [0.3, 0.4]]);
    assert.equal(calls[0]!.url, "https://embed.example/v1/embeddings");
    assert.equal((calls[0]!.init.headers as Record<string, string>).authorization, "Bearer secret");
    assert.equal(provider.metadata?.normalization, "l2");
    assert.equal(provider.metadata?.inputConstructionVersion, "statement-v1");
  } finally {
    globalThis.fetch = original;
  }
});

test("local adapter posts one request per input to the Ollama embed endpoint", async () => {
  const original = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push(String(url));
    const body = JSON.parse(String(init?.body)) as { input: string };
    return new Response(JSON.stringify({ embeddings: [body.input === "a" ? [0.1, 0.2] : [0.3, 0.4]] }), {
      status: 200, headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  try {
    const provider = createEmbeddingProvider({
      kind: "local", endpoint: "http://localhost:11434", model: "local-a",
      dimensions: 2, normalization: "none", inputConstructionVersion: "statement-v1", timeoutMs: 1000,
    })!;
    assert.deepEqual(await provider.embed(["a", "b"]), [[0.1, 0.2], [0.3, 0.4]]);
    assert.deepEqual(calls, ["http://localhost:11434/api/embed", "http://localhost:11434/api/embed"]);
  } finally {
    globalThis.fetch = original;
  }
});

test("hosted adapter maps an unreadable response body to a retryable ProviderError", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response("not json", {
    status: 200, headers: { "content-type": "application/json" },
  })) as typeof fetch;
  try {
    const provider = createEmbeddingProvider({
      kind: "hosted", endpoint: "https://embed.example/v1", model: "model-a",
      dimensions: 2, apiKey: "secret", normalization: "none",
      inputConstructionVersion: "statement-v1", timeoutMs: 1000,
    })!;
    await assert.rejects(
      provider.embed(["a"]),
      (e: unknown) => e instanceof ProviderError && e.retryable === true && /unreadable/.test(e.message),
    );
  } finally {
    globalThis.fetch = original;
  }
});
