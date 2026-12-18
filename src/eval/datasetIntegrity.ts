import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { GoldenCaseSchema, type GoldenCase } from "./goldenCase.js";
import { loadQrels, type Qrels } from "./qrels.js";

export interface DatasetCase extends GoldenCase {
  dataset: "dev" | "holdout";
  sourceFile: string;
}

export interface NearDuplicate {
  devId: string;
  holdoutId: string;
  questionJaccard: number;
  entityOverlap: number;
  attributeOverlap: number;
  sameCorpusFingerprint: boolean;
}

export interface DatasetIntegrityReport {
  devCount: number;
  holdoutCount: number;
  exactQuestionDuplicates: { devId: string; holdoutId: string; hash: string }[];
  sameCorpusFingerprints: { devId: string; holdoutId: string; fingerprint: string }[];
  nearDuplicates: NearDuplicate[];
  missingQrels: string[];
  orphanQrels: string[];
  holdoutCaseIds: string[];
  ok: boolean;
}

const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

const normalizeQuestion = (question: string): string =>
  question.toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();

const questionHash = (question: string) => sha256(normalizeQuestion(question));

const stable = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(stable).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([key]) => key !== "question")
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => [key, stable(item)]));
  }
  return value;
};

const corpusFingerprint = (c: DatasetCase) => sha256(JSON.stringify(stable(c.input ?? {})));

const tokens = (question: string) => new Set(normalizeQuestion(question).split(" ").filter(Boolean));
const jaccard = <T>(a: Set<T>, b: Set<T>): number => {
  const intersection = [...a].filter((value) => b.has(value)).length;
  const union = new Set([...a, ...b]).size;
  return union === 0 ? 0 : intersection / union;
};

const overlap = (a: Set<string>, b: Set<string>): number => {
  if (a.size === 0 || b.size === 0) return 0;
  return [...a].filter((value) => b.has(value)).length / Math.min(a.size, b.size);
};

const textValues = (value: unknown, out: string[] = []): string[] => {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const item of value) textValues(item, out);
  else if (value && typeof value === "object") {
    for (const item of Object.values(value as Record<string, unknown>)) textValues(item, out);
  }
  return out;
};

const entities = (c: DatasetCase): Set<string> => {
  const input = (c.input ?? {}) as Record<string, unknown>;
  const values = [
    ...textValues(input.entities).filter((v) => v.startsWith("ent:")),
    ...textValues((input.query as Record<string, unknown> | undefined)?.entityIds ?? []).filter((v) => v.startsWith("ent:")),
    ...textValues(input.statements ?? []).filter((v) => v.startsWith("ent:")),
  ];
  return new Set(values);
};

const attributes = (c: DatasetCase): Set<string> => {
  const input = (c.input ?? {}) as Record<string, unknown>;
  const values = [
    ...textValues(input.attributes ?? []),
    ...textValues(input.statements ?? []).filter((v) => v.includes(".")),
    ...textValues((input.research as Record<string, unknown> | undefined)?.attribute ?? []),
  ];
  return new Set(values);
};

async function loadDir(dir: string, dataset: "dev" | "holdout"): Promise<DatasetCase[]> {
  const files = (await readdir(dir)).filter((file) => file.endsWith(".json")).sort();
  const cases: DatasetCase[] = [];
  for (const file of files) {
    const parsed = GoldenCaseSchema.safeParse(JSON.parse(await readFile(join(dir, file), "utf8")));
    if (!parsed.success) throw new Error(`${dataset}/${file}: invalid case: ${parsed.error.message}`);
    cases.push({ ...parsed.data, dataset, sourceFile: file });
  }
  return cases;
}

export async function checkDatasetIntegrity(
  devDir: string,
  holdoutDir: string,
  qrelsPath: string,
): Promise<DatasetIntegrityReport> {
  const [dev, holdout, qrels] = await Promise.all([
    loadDir(devDir, "dev"),
    loadDir(holdoutDir, "holdout"),
    loadQrels(qrelsPath),
  ]);

  const devByHash = new Map(dev.map((c) => [questionHash(c.question ?? c.id), c]));
  const devByFingerprint = new Map(dev.map((c) => [corpusFingerprint(c), c]));
  const exactQuestionDuplicates: DatasetIntegrityReport["exactQuestionDuplicates"] = [];
  const sameCorpusFingerprints: DatasetIntegrityReport["sameCorpusFingerprints"] = [];
  const nearDuplicates: NearDuplicate[] = [];

  for (const h of holdout) {
    const qHash = questionHash(h.question ?? h.id);
    const exact = devByHash.get(qHash);
    if (exact) exactQuestionDuplicates.push({ devId: exact.id, holdoutId: h.id, hash: qHash });

    const fingerprint = corpusFingerprint(h);
    const sameCorpus = devByFingerprint.get(fingerprint);
    if (sameCorpus) sameCorpusFingerprints.push({ devId: sameCorpus.id, holdoutId: h.id, fingerprint });

    const hTokens = tokens(h.question ?? h.id);
    const hEntities = entities(h);
    const hAttributes = attributes(h);
    for (const d of dev) {
      const questionJaccard = jaccard(hTokens, tokens(d.question ?? d.id));
      const entityOverlap = overlap(hEntities, entities(d));
      const attributeOverlap = overlap(hAttributes, attributes(d));
      if (questionJaccard >= 0.5 && entityOverlap >= 0.5 && attributeOverlap >= 0.5) {
        nearDuplicates.push({
          devId: d.id, holdoutId: h.id, questionJaccard, entityOverlap,
          attributeOverlap, sameCorpusFingerprint: sameCorpus !== undefined,
        });
      }
    }
  }

  const holdoutIds = new Set(holdout.map((c) => c.id));
  const knownIds = new Set([...dev.map((c) => c.id), ...holdoutIds]);
  const missingQrels = holdout
    .filter((c) => qrels.entries[c.id] === undefined)
    .map((c) => c.id);
  const orphanQrels = Object.keys(qrels.entries).filter((id) => !knownIds.has(id));

  return {
    devCount: dev.length,
    holdoutCount: holdout.length,
    exactQuestionDuplicates,
    sameCorpusFingerprints,
    nearDuplicates,
    missingQrels,
    orphanQrels,
    holdoutCaseIds: [...holdoutIds].sort(),
    ok: exactQuestionDuplicates.length === 0 && missingQrels.length === 0 && orphanQrels.length === 0,
  };
}

export function qrelsFor(qrels: Qrels, caseId: string) {
  return qrels.entries[caseId] ?? null;
}
