import { createDriver, neo4jConfigFromEnv } from "../interfaces/neo4j.js";
import { createEmbeddingProvider, embeddingConfigFromEnv } from "../interfaces/embedding.js";
import { JobLedger } from "../jobs/ledger.js";
import { Neo4jLifecycleStore } from "./lifecycleStore.js";
import { Neo4jStatementStore } from "./statementStore.js";
import { rebuildVectorIndexes } from "./rebuildIndexes.js";

const config = embeddingConfigFromEnv(process.env);
if (!config || !createEmbeddingProvider(config)) {
  throw new Error("rebuild requires EMBEDDING_PROVIDER, model and dimensions to be configured");
}
const driver = createDriver(neo4jConfigFromEnv());
const ledger = new JobLedger(driver, {
  leaseSeconds: Number(process.env.JOB_LEASE_SECONDS ?? 120),
  sweepIntervalMs: 30_000,
});
const statements = new Neo4jStatementStore(driver, new Neo4jLifecycleStore(driver));
const result = await rebuildVectorIndexes({
  driver, statements, ledger,
  config: { model: config.model, dimensions: config.dimensions },
  provider: config.kind,
  modelRevision: config.modelRevision ?? null,
  normalization: config.normalization,
  inputConstructionVersion: config.inputConstructionVersion,
  limit: Number(process.env.REBUILD_LIMIT ?? 200),
});
console.log(JSON.stringify(result, null, 2));
await driver.close();
