import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createApp } from "./app.js";
import type { ResearchRuntime } from "../research/runtime.js";

const driver = {} as import("neo4j-driver").Driver;

const listen = async (research?: ResearchRuntime) => {
  const { app } = createApp({ driver, research });
  const server = app.listen(0);
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return { server, url: `http://127.0.0.1:${port}` };
};

const runtime = (configured: boolean, calls: unknown[]): ResearchRuntime => ({
  configured,
  policyVersion: "policy/1",
  service: {} as ResearchRuntime["service"],
  worker: {} as ResearchRuntime["worker"],
  enqueue: async (input) => {
    calls.push(input);
    return { jobId: "job-1", idempotencyKey: "research:acme:pricing.amount" };
  },
});

test("research status is honest and enqueue is refused without a configured runtime", async () => {
  const { server, url } = await listen();
  const status = await fetch(`${url}/research/status`).then((r) => r.json());
  assert.equal(status.configured, false);
  const res = await fetch(`${url}/research`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ entity: { name: "Acme" }, attribute: "pricing.amount" }),
  });
  assert.equal(res.status, 503);
  server.close();
});

test("a configured runtime enqueues bounded research jobs", async () => {
  const calls: unknown[] = [];
  const { server, url } = await listen(runtime(true, calls));
  const res = await fetch(`${url}/research`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      entity: { name: "Acme CRM", type: "product" },
      attribute: "pricing.amount",
      dimensions: { plan: "team", billingPeriod: "monthly", currency: "USD" },
    }),
  });
  assert.equal(res.status, 202);
  assert.equal((await res.json()).jobId, "job-1");
  assert.equal(calls.length, 1);

  const bad = await fetch(`${url}/research`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ entity: { name: "Acme" }, attribute: "anything" }),
  });
  assert.equal(bad.status, 400, "unknown attributes are refused — no unrestricted crawling");
  server.close();
});

test("a runtime without a search key refuses enqueue explicitly", async () => {
  const { server, url } = await listen(runtime(false, []));
  const res = await fetch(`${url}/research`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ entity: { name: "Acme" }, attribute: "pricing.amount" }),
  });
  assert.equal(res.status, 503);
  assert.match(String((await res.json()).reason), /BRAVE_SEARCH_API_KEY/);
  server.close();
});
