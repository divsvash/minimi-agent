import { join } from "node:path";
import { checkDatasetIntegrity } from "./datasetIntegrity.js";

const root = process.cwd();
const report = await checkDatasetIntegrity(
  join(root, "eval", "golden"),
  join(root, "eval", "holdout"),
  join(root, "eval", "qrels.json"),
);
console.log(JSON.stringify(report, null, 2));
if (!report.ok) process.exitCode = 1;
