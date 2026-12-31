import type { Driver, ManagedTransaction } from "neo4j-driver";
import { ids } from "../core/ids.js";
import type { JobLedger } from "../jobs/ledger.js";
import type { JobHandler } from "../jobs/worker.js";
import { JobWorker } from "../jobs/worker.js";
import { BraveSearchProvider } from "../interfaces/search.js";
import { HttpFetchProvider } from "../interfaces/fetch.js";
import { Neo4jObservationStore } from "../memory/observationStore.js";
import { researchConfigFromEnv, searchAvailable, type ResearchConfig } from "./config.js";
import { SchemaAttributeExtractor } from "./extract.js";
import { ResearchJobHandler } from "./researchJobHandler.js";
import { ResearchService } from "./service.js";
import type { FreshnessPolicy } from "./verdict.js";
import type { SourceIdentityConfig } from "./sourceIdentity.js";

export interface ResearchRequestInput {
  entity: { id?: string; name: string; type?: "person" | "org" | "product" | "concept" | "place" | "event" | "team" };
  attribute: string;
  dimensions?: Record<string, string>;
}

export interface ResearchRuntime {
  /** False without a real search key: the API refuses to enqueue rather than fake results. */
  configured: boolean;
  policyVersion: string;
  service: ResearchService<ManagedTransaction>;
  worker: JobWorker<ManagedTransaction>;
  enqueue(input: ResearchRequestInput): Promise<{ jobId: string; idempotencyKey: string }>;
}

export function policyFromEnv(env: NodeJS.ProcessEnv = process.env): FreshnessPolicy {
  const sourceIds = (env.RESEARCH_AUTHORITATIVE_SOURCE_IDS ?? "")
    .split(",").map((s) => s.trim()).filter(Boolean);
  return {
    version: "policy/1",
    freshnessWindowDays: {
      "pricing.amount": 30, "hosting.cost": 30,
      "software.version": 14, "feature.availability": 30,
    },
    authoritativeSourceIds: sourceIds,
  };
}

/** Production wiring: real adapters + fenced worker on the shared driver/ledger. */
export function buildResearchRuntime(
  driver: Driver,
  ledger: JobLedger,
  env: NodeJS.ProcessEnv = process.env,
  config: ResearchConfig = researchConfigFromEnv(env),
  extraHandlers: readonly JobHandler<ManagedTransaction>[] = [],
): ResearchRuntime {
  const observations = new Neo4jObservationStore(driver);
  const sourceIdentity: SourceIdentityConfig = {};
  const service = new ResearchService<ManagedTransaction>({
    search: new BraveSearchProvider(config),
    fetch: new HttpFetchProvider(config),
    // No production LLM adapter is configured: deterministic extraction only.
    extractor: new SchemaAttributeExtractor(),
    observations,
    config,
    policy: policyFromEnv(env),
    sourceIdentity,
  });
  const worker = new JobWorker<ManagedTransaction>(ledger, [new ResearchJobHandler(service), ...extraHandlers], {
    workerId: "research-worker",
    // Lease heartbeat ON (30s default): extra handlers include long LLM-backed
    // prepare steps (extraction) that can exceed the 120s lease; without
    // renewal they are reclaimed mid-call and retry-storm. Fencing at commit
    // time remains the correctness authority.
    idleDelayMs: Number(env.RESEARCH_POLL_MS ?? 5000),
  });

  return {
    configured: searchAvailable(config),
    policyVersion: policyFromEnv(env).version,
    service,
    worker,
    async enqueue(input) {
      const idempotencyKey = ids.jobKey(
        "research",
        input.entity.name,
        input.attribute,
        ...Object.entries(input.dimensions ?? {}).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`),
      );
      const jobId = await ledger.enqueue("research", input, idempotencyKey);
      return { jobId, idempotencyKey };
    },
  };
}
