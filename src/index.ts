import { createApp } from "./api/app.js";
import { migrate } from "./memory/migrate.js";
import { JobLedger } from "./jobs/ledger.js";
import { createDriver, neo4jConfigFromEnv } from "./interfaces/neo4j.js";
import { buildResearchRuntime } from "./research/runtime.js";
import { buildAnswerPersistence, buildReasoningRuntime } from "./reasoning/runtime.js";
import { Neo4jMonitorStore } from "./memory/monitorStore.js";
import { Neo4jObservationStore } from "./memory/observationStore.js";
import { Neo4jResolutionStore } from "./memory/resolutionStore.js";
import { EntityResolutionService } from "./resolution/service.js";
import { buildMonitoringRuntime } from "./monitoring/runtime.js";

async function main() {
  // ONE shared driver for the whole process — created here, closed on shutdown.
  const driver = createDriver(neo4jConfigFromEnv());
  await migrate(neo4jConfigFromEnv(), driver); // idempotent

  // ONE ledger for the sweeper and the research worker.
  const ledger = new JobLedger(driver, {
    leaseSeconds: Number(process.env.JOB_LEASE_SECONDS ?? 120),
    sweepIntervalMs: 30_000,
  });
  // Answer persistence is built first so the same fenced worker serves both
  // research and answer jobs, and the reasoning runtime can enqueue answers.
  const answerPersistence = buildAnswerPersistence(driver);
  const research = buildResearchRuntime(driver, ledger, process.env, undefined, [answerPersistence.answerHandler]);

  // Slice 9: monitor scheduling/revalidation share the same worker and ledger.
  const monitoring = buildMonitoringRuntime({
    monitors: new Neo4jMonitorStore(driver),
    research: research.service,
    observations: new Neo4jObservationStore(driver),
    resolution: new EntityResolutionService(new Neo4jResolutionStore(driver)),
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

  const reasoning = buildReasoningRuntime(driver, ledger, research.service, answerPersistence, { monitoring });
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

  const port = Number(process.env.PORT ?? 3000);
  const server = app.listen(port, () => {
    console.log(`minimi listening on :${port} (research ${research.configured ? "configured" : "disabled"})`);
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
