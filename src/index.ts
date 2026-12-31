import { createApp } from "./api/app.js";
import { migrate } from "./memory/migrate.js";
import { JobLedger } from "./jobs/ledger.js";
import { createDriver, neo4jConfigFromEnv } from "./interfaces/neo4j.js";
import { createLLMProvider, llmConfigFromEnv, llmUsageCostUsd } from "./interfaces/llm.js";
import { CostGuard, guardedLLMProvider } from "./core/costGuard.js";
import { createEmbeddingProvider, embeddingConfigFromEnv } from "./interfaces/embedding.js";
import { Neo4jVectorIndex } from "./memory/neo4jVectorIndex.js";
import { Neo4jLifecycleStore } from "./memory/lifecycleStore.js";
import { Neo4jStatementStore } from "./memory/statementStore.js";
import { Neo4jEpisodeReader } from "./memory/episodeReader.js";
import { EpisodeStore as RawEpisodeStore } from "./memory/episodeStore.js";
import { ExtractionService } from "./extraction/extractEpisode.js";
import { ExtractionJobHandler } from "./extraction/extractionJobHandler.js";
import { EmbeddingJobHandler } from "./jobs/embeddingJobHandler.js";
import { embeddingWorkPayload, embeddingWorkTarget } from "./jobs/embeddingWork.js";
import { buildResearchRuntime } from "./research/runtime.js";
import { buildAnswerPersistence, buildReasoningRuntime, unconfiguredLlm } from "./reasoning/runtime.js";
import { Neo4jMonitorStore } from "./memory/monitorStore.js";
import { Neo4jObservationStore } from "./memory/observationStore.js";
import { Neo4jResolutionStore } from "./memory/resolutionStore.js";
import { EntityResolutionService } from "./resolution/service.js";
import { buildMonitoringRuntime } from "./monitoring/runtime.js";

async function main() {
  if (!String(process.env.API_TOKEN ?? "").trim()) {
    console.warn("API_TOKEN unset: API is unauthenticated (trusted local network only). Set API_TOKEN before exposing beyond localhost.");
  }
  // ONE shared driver for the whole process — created here, closed on shutdown.
  const driver = createDriver(neo4jConfigFromEnv());
  await migrate(neo4jConfigFromEnv(), driver); // idempotent

  // ONE ledger for the sweeper and the research worker.
  const ledger = new JobLedger(driver, {
    leaseSeconds: Number(process.env.JOB_LEASE_SECONDS ?? 120),
    sweepIntervalMs: 30_000,
  });
  // Answer persistence is built first so the same fenced worker serves answer,
  // extraction, embedding, research and monitoring jobs.
  const answerPersistence = buildAnswerPersistence(driver);
  const lifecycle = new Neo4jLifecycleStore(driver);
  const statements = new Neo4jStatementStore(driver, lifecycle);
  const resolutionStore = new Neo4jResolutionStore(driver);
  const resolution = new EntityResolutionService(resolutionStore);

  const embeddingConfig = embeddingConfigFromEnv(process.env);
  const embeddingProvider = createEmbeddingProvider(embeddingConfig);
  const vectorIndex = embeddingConfig && embeddingProvider
    ? new Neo4jVectorIndex(driver, {
      model: embeddingConfig.model, dimensions: embeddingConfig.dimensions,
    })
    : null;
  if (vectorIndex) await vectorIndex.ensureIndex();

  const embedHandler = embeddingProvider && vectorIndex
    ? new EmbeddingJobHandler({
      statements, provider: embeddingProvider, config: vectorIndex.config,
    })
    : null;

  // Real LLM only when explicitly configured (LLM_PROVIDER/LLM_MODEL/...);
  // otherwise extraction stays an explicit dead letter, never silently faked.
  // Configured providers are wrapped by the cost guard (kill switch/budget env).
  const llmConfig = llmConfigFromEnv();
  const llmProvider = llmConfig
    ? guardedLLMProvider(createLLMProvider(llmConfig)!, CostGuard.fromEnv(), (u) => llmUsageCostUsd(llmConfig, u))
    : null;

  const extractionHandler = new ExtractionJobHandler<import("neo4j-driver").ManagedTransaction>({
    episodes: new Neo4jEpisodeReader(new RawEpisodeStore(driver)),
    extractor: new ExtractionService({
      provider: llmProvider ?? unconfiguredLlm,
      ...(llmConfig ? { model: llmConfig.model, timeoutMs: llmConfig.timeoutMs } : {}),
    }),
    statements,
    resolver: resolution,
    resolutions: resolutionStore,
    ...(embedHandler && embeddingProvider && vectorIndex
      ? {
        embedding: {
          config: vectorIndex.config,
          provider: (() => {
            const p = embeddingProvider.metadata?.provider ?? embeddingConfig?.kind;
            if (p !== "hosted" && p !== "local") throw new Error("embedding target requires an explicit configured provider identity");
            return p;
          })(),
          modelRevision: embeddingProvider.metadata?.modelRevision ?? embeddingConfig?.modelRevision ?? null,
          normalization: embeddingProvider.metadata?.normalization ?? embeddingConfig?.normalization ?? "none",
          inputConstructionVersion:
            embeddingProvider.metadata?.inputConstructionVersion
            ?? embeddingConfig?.inputConstructionVersion
            ?? "statement-v1",
          enqueue: async (tx, statementId, config) => {
            const providerIdentity = embeddingProvider.metadata?.provider ?? embeddingConfig?.kind;
            if (providerIdentity !== "hosted" && providerIdentity !== "local") {
              throw new Error("embedding enqueue requires an explicit configured provider identity");
            }
            const target = embeddingWorkTarget({
              provider: providerIdentity,
              model: config.model,
              modelRevision: embeddingProvider.metadata?.modelRevision ?? embeddingConfig?.modelRevision ?? null,
              dimensions: config.dimensions,
              normalization: embeddingProvider.metadata?.normalization ?? embeddingConfig?.normalization ?? "none",
              inputConstructionVersion:
                embeddingProvider.metadata?.inputConstructionVersion
                ?? embeddingConfig?.inputConstructionVersion
                ?? "statement-v1",
            });
            const work = embeddingWorkPayload(statementId, target);
            await ledger.enqueueInTx(tx, "embed", work.payload, work.key);
          },
        },
      }
      : {}),
  });

  const extraHandlers = [
    answerPersistence.answerHandler,
    extractionHandler,
    ...(embedHandler ? [embedHandler] : []),
  ];
  const research = buildResearchRuntime(driver, ledger, process.env, undefined, extraHandlers);

  // Slice 9: monitor scheduling/revalidation share the same worker and ledger.
  const monitoring = buildMonitoringRuntime({
    monitors: new Neo4jMonitorStore(driver),
    research: research.service,
    observations: new Neo4jObservationStore(driver),
    resolution,
    ledger,
  });
  research.worker.register(...monitoring.handlers);
  const dueLimit = Math.max(1, Number(process.env.MONITOR_DUE_SCAN_LIMIT ?? 100));
  // Durable liveness: startup and bounded recurring recovery scans enqueue
  // wake-ups from ledger/store state, never from an in-memory timer.
  const scanDue = () => monitoring.enqueueDue(new Date(), dueLimit)
    .catch((err) => console.error("monitor due scan failed", err));
  void scanDue();
  const dueScanner = setInterval(scanDue, Math.max(5_000, Number(process.env.MONITOR_DUE_SCAN_MS ?? 30_000)));
  dueScanner.unref();

  const reasoning = buildReasoningRuntime(driver, ledger, research.service, answerPersistence, {
    ...(llmProvider ? { llm: llmProvider } : {}),
    monitoring,
    ...(embeddingProvider && vectorIndex
      ? { vector: { index: vectorIndex, provider: embeddingProvider } }
      : {}),
  });
  const { app } = createApp({ driver, research, reasoning, ledger, monitoring });

  // In-process sweeper: requeues expired running jobs, reaps invisible provisionals.
  // Fences — not the sweeper — are the correctness mechanism (ADR-010); this is hygiene.
  const sweeper = setInterval(() => {
    ledger.sweep().catch((err) => console.error("sweep failed", err));
  }, 30_000);
  sweeper.unref();

  // Research worker loop: provider calls stay outside the fence; durable output
  // commits through JobLedger.commitFencedOutput. Stop cooperatively on shutdown.
  const researchAbort = new AbortController();
  const loop = research.worker.runLoop(researchAbort.signal);
  // Defensive: runLoop is designed not to reject, but a rejection must log
  // here instead of crashing the process as an unhandled rejection.
  void loop.catch((err) => console.error("research worker loop stopped", err));

  const port = Number(process.env.PORT ?? 3000);
  const server = app.listen(port, () => {
    console.log(
      `minimi listening on :${port} ` +
      `(research ${research.configured ? "configured" : "disabled"}, ` +
      `vector ${vectorIndex ? "configured" : "disabled"})`,
    );
  });

  const shutdown = async (signal: string) => {
    console.log(`${signal} received — closing HTTP and driver…`);
    clearInterval(sweeper);
    clearInterval(dueScanner);
    researchAbort.abort();
    await loop.catch((err) => console.error("research worker stopped with error", err));
    server.close(async () => {
      await driver.close();
      process.exit(0);
    });
    // hard deadline — never hang shutdown
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
