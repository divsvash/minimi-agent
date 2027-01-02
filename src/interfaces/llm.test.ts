import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createLLMProvider, llmConfigFromEnv } from "./llm.js";
import { ProviderError } from "../core/errors.js";

test("config: none disables, model is required, non-local endpoints require a key", () => {
  assert.equal(llmConfigFromEnv({ LLM_PROVIDER: "none" }), null);
  assert.equal(llmConfigFromEnv({}), null);
  assert.throws(() => llmConfigFromEnv({ LLM_PROVIDER: "ollama" }), /LLM_MODEL/);
  assert.throws(() => llmConfigFromEnv({
    LLM_PROVIDER: "openai-compatible", LLM_MODEL: "m",
  }), /LLM_API_KEY/);
  const local = llmConfigFromEnv({ LLM_PROVIDER: "ollama", LLM_MODEL: "qwen-x" })!;
  assert.equal(local.endpoint, "http://localhost:11434/v1");
  assert.equal(local.apiKey, undefined);
  // Docker host-gateway hostnames (container -> host-local model server) are local too.
  const dockerHost = llmConfigFromEnv({
    LLM_PROVIDER: "ollama", LLM_MODEL: "qwen-x", LLM_ENDPOINT: "http://host.docker.internal:11434/v1",
  })!;
  assert.equal(dockerHost.endpoint, "http://host.docker.internal:11434/v1");
  const hosted = llmConfigFromEnv({
    LLM_PROVIDER: "openai-compatible", LLM_MODEL: "m", LLM_API_KEY: "secret",
  })!;
  assert.equal(hosted.endpoint, "https://api.openai.com/v1");
});

test("adapter posts chat completions and maps usage/model from the response", async () => {
  const original = globalThis.fetch;
  const calls: { url: string; init: RequestInit }[] = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(JSON.stringify({
      model: "model-a-2026",
      choices: [{ message: { content: "{\"ok\":true}" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 12, completion_tokens: 4 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const provider = createLLMProvider({
      kind: "openai-compatible", endpoint: "https://llm.example/v1", model: "model-a",
      apiKey: "secret", timeoutMs: 1000,
    })!;
    const res = await provider.complete({
      messages: [{ role: "user", content: "hi" }], temperature: 0, maxTokens: 50,
    });
    assert.equal(res.text, "{\"ok\":true}");
    assert.equal(res.model, "model-a-2026");
    assert.deepEqual(res.usage, { inputTokens: 12, outputTokens: 4 });
    assert.equal(calls[0]!.url, "https://llm.example/v1/chat/completions");
    assert.equal((calls[0]!.init.headers as Record<string, string>).authorization, "Bearer secret");
    const sent = JSON.parse(String(calls[0]!.init.body));
    assert.equal(sent.model, "model-a");
    assert.equal(sent.max_tokens, 50);
  } finally {
    globalThis.fetch = original;
  }
});

test("adapter maps HTTP failures to retryable ProviderError only for 429/5xx", async () => {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = (async () => new Response("nope", { status: 503 })) as typeof fetch;
    const provider = createLLMProvider({
      kind: "ollama", endpoint: "http://localhost:11434/v1", model: "m", timeoutMs: 1000,
    })!;
    await assert.rejects(
      provider.complete({ messages: [{ role: "user", content: "x" }] }),
      (e: unknown) => e instanceof ProviderError && e.retryable === true,
    );
    globalThis.fetch = (async () => new Response("nope", { status: 400 })) as typeof fetch;
    await assert.rejects(
      provider.complete({ messages: [{ role: "user", content: "x" }] }),
      (e: unknown) => e instanceof ProviderError && e.retryable === false,
    );
  } finally {
    globalThis.fetch = original;
  }
});

// Real HTTP loopback against a stub OpenAI-compatible server: exercises the
// hosted wire path (the same code serves local Ollama /v1 and hosted APIs).
test("loopback hosted endpoint: success, auth/rate errors, and malformed bodies map correctly", async () => {
  let mode: "ok" | "unauthorized" | "rate-limited" | "garbage" = "ok";
  const seenAuth: Array<string | undefined> = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    seenAuth.push(req.headers.authorization);
    if (mode === "unauthorized") { res.writeHead(401, { "content-type": "application/json" }).end("{}"); return; }
    if (mode === "rate-limited") { res.writeHead(429, { "content-type": "application/json" }).end("{}"); return; }
    if (mode === "garbage") { res.writeHead(200, { "content-type": "application/json" }).end("this is not json"); return; }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      model: "stub-1",
      choices: [{ message: { content: "hello from stub" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 5, completion_tokens: 2 },
    }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    const provider = createLLMProvider({
      kind: "openai-compatible", endpoint: `http://127.0.0.1:${port}/v1`, model: "stub-1",
      apiKey: "test-key", timeoutMs: 5000,
    })!;
    const ok = await provider.complete({ messages: [{ role: "user", content: "hi" }] });
    assert.equal(ok.text, "hello from stub");
    assert.equal(seenAuth[0], "Bearer test-key");
    mode = "unauthorized";
    await assert.rejects(
      provider.complete({ messages: [{ role: "user", content: "x" }] }),
      (e: unknown) => e instanceof ProviderError && e.retryable === false,
    );
    mode = "rate-limited";
    await assert.rejects(
      provider.complete({ messages: [{ role: "user", content: "x" }] }),
      (e: unknown) => e instanceof ProviderError && e.retryable === true,
    );
    mode = "garbage";
    await assert.rejects(
      provider.complete({ messages: [{ role: "user", content: "x" }] }),
      (e: unknown) => e instanceof ProviderError && e.retryable === true && /unreadable/.test(e.message),
    );
  } finally {
    server.close();
  }
});
