import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { arch, cpus, platform, totalmem, version as nodeVersion } from "node:os";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { EVIDENCE_CLASSES, type EvidenceClass } from "./metricDefinitions.js";

export interface DatasetVersionInfo {
  version: string;
  directory: string;
  directoryHash: string;
  lockFile: string;
  lockHash: string;
}

export interface ReproducibilityMetadata {
  generatedAt: string;
  commitSha: string | null;
  datasetVersion: string;
  datasets: {
    dev: DatasetVersionInfo;
    holdout: DatasetVersionInfo;
    qrels: { version: string; file: string; hash: string };
  };
  runtime: {
    node: string;
    platform: string;
    arch: string;
    cpuModel: string | null;
    totalMemoryBytes: number;
  };
  evidenceClasses: readonly EvidenceClass[];
  providers: {
    embedding: "not_configured_in_m1";
    llm: "not_configured_in_m1";
    search: "not_configured_in_m1";
  };
  methodology: {
    coldVersusWarm: "not_measured_in_m1";
    providerNondeterminism: "not_measured_in_m1";
  };
}

const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

function commitSha(cwd: string): string | null {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
  } catch {
    return null;
  }
}

export async function collectRunMetadata(cwd: string = process.cwd()): Promise<ReproducibilityMetadata> {
  const manifestRaw = await readFile(join(cwd, "eval", "datasets.json"), "utf8");
  const manifest = JSON.parse(manifestRaw) as Omit<ReproducibilityMetadata, "generatedAt" | "commitSha" | "runtime" | "evidenceClasses" | "providers" | "methodology"> & {
    version: string;
    dev: DatasetVersionInfo;
    holdout: DatasetVersionInfo;
    qrels: { version: string; file: string; hash: string };
  };
  const [devLock, holdoutLock, qrelsRaw] = await Promise.all([
    readFile(join(cwd, manifest.dev.lockFile), "utf8"),
    readFile(join(cwd, manifest.holdout.lockFile), "utf8"),
    readFile(join(cwd, manifest.qrels.file), "utf8"),
  ]);
  return {
    generatedAt: new Date().toISOString(),
    commitSha: commitSha(cwd),
    datasetVersion: manifest.version,
    datasets: {
      dev: { ...manifest.dev, lockHash: sha256(devLock) },
      holdout: { ...manifest.holdout, lockHash: sha256(holdoutLock) },
      qrels: { ...manifest.qrels, hash: sha256(qrelsRaw) },
    },
    runtime: {
      node: nodeVersion(),
      platform: platform(),
      arch: arch(),
      cpuModel: cpus()[0]?.model ?? null,
      totalMemoryBytes: totalmem(),
    },
    evidenceClasses: EVIDENCE_CLASSES,
    providers: {
      embedding: "not_configured_in_m1",
      llm: "not_configured_in_m1",
      search: "not_configured_in_m1",
    },
    methodology: {
      coldVersusWarm: "not_measured_in_m1",
      providerNondeterminism: "not_measured_in_m1",
    },
  };
}
