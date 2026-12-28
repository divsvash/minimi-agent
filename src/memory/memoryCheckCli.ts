import { createDriver, neo4jConfigFromEnv } from "../interfaces/neo4j.js";
import { memoryCheck } from "./memoryCheck.js";

const driver = createDriver(neo4jConfigFromEnv());
try {
  const result = await memoryCheck(driver);
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) {
    console.error(`memory:check FAILED (${result.issues.length} issue(s))`);
    process.exitCode = 1;
  } else {
    console.log(`memory:check OK (${result.checks.length} checks)`);
  }
} finally {
  await driver.close();
}
