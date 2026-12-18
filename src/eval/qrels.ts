import { z } from "zod";
import { readFile } from "node:fs/promises";

/**
 * Retrieval judgments are Statement-level. Citation/evidence judgments are
 * Evidence-level. The two units are deliberately separate: retrieved facts and
 * cited evidence are not interchangeable.
 */
export const QrelDocumentSchema = z.object({
  id: z.string().min(1),
  /** 2 = primary, 1 = supporting, 0 = explicitly non-relevant. */
  gain: z.number().int().min(0).max(2),
  reason: z.string().optional(),
});

export const QrelEntrySchema = z.object({
  retrieval: z.object({
    documentUnit: z.literal("Statement"),
    relevant: z.array(QrelDocumentSchema).default([]),
  }),
  evidence: z.object({
    documentUnit: z.literal("Evidence"),
    relevant: z.array(QrelDocumentSchema).default([]),
  }),
  category: z.string().optional(),
  temporalDifficulty: z.enum(["none", "moderate", "hard"]).optional(),
  entityDifficulty: z.enum(["none", "moderate", "hard"]).optional(),
});

export const QrelsSchema = z.object({
  version: z.string().min(1),
  entries: z.record(QrelEntrySchema),
});
export type QrelEntry = z.infer<typeof QrelEntrySchema>;
export type Qrels = z.infer<typeof QrelsSchema>;

export async function loadQrels(path: string): Promise<Qrels> {
  const raw: unknown = JSON.parse(await readFile(path, "utf8"));
  return QrelsSchema.parse(raw);
}
