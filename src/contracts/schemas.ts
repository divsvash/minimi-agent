/**
 * Data contracts — zod schemas ("code twins" of docs/architecture.md §3).
 * These are the authoritative wire/storage shapes for Slice 2+. Slice 1's
 * Neo4j-backed props types are intentionally untouched; convergence happens
 * per-slice, not by rewriting shipped code.
 *
 * Conventions: datetimes are ISO-8601 UTC strings on the wire; `null` is used
 * (never undefined-omission) for genuinely absent optional temporal fields so
 * "unknown valid-time start" is representable and distinguishable from "not
 * provided by this source".
 */
import { z } from "zod";
import { isValidTimeZone } from "../core/time.js";

const isoDateTime = z.string().datetime({ offset: false });
const nullableIso = z.string().datetime({ offset: false }).nullable();

export const RoleSchema = z.enum(["user", "assistant", "system", "tool"]);
export const EpisodeSourceSchema = z.enum(["chat", "api", "import"]);
export const EpisodePrecisionSchema = z.enum(["second", "minute", "day", "month", "year", "unknown"]);
export const EntityTypeSchema = z.enum(["person", "org", "product", "concept", "place", "event", "team"]);
export const EntityStatusSchema = z.enum(["active", "merged", "contested", "split"]);
export const PolaritySchema = z.enum(["positive", "negative"]);
export type Polarity = z.infer<typeof PolaritySchema>;
export const ModalitySchema = z.enum([
  "asserted", "considered", "shortlisted", "rejected", "uncertain", "proposed", "decided",
  "preferred", "hypothetical", "questioned",
]);
export const DecisionStatusSchema = z.enum(["proposed", "accepted", "rejected", "undecided"]);
export const StatementCategorySchema = z.enum([
  "fact", "preference", "recommendation", "decision", "constraint", "question", "hypothesis", "event",
]);
export const EpistemicStatusSchema = z.enum([
  "user_asserted", "model_inferred", "externally_verified", "user_corrected",
]);
export const AssertedBySchema = z.enum(["user", "assistant", "extraction", "external_verification"]);
export const ValiditySchema = z.enum(["bounded", "open_ended", "ongoing"]);
export const StatementStatusSchema = z.enum(["active", "superseded", "retracted", "contested", "conflicted"]);
export const EvidenceKindSchema = z.enum(["episode_span", "external_url", "document"]);
export const CaptureOutcomeSchema = z.enum(["ok", "http_error", "timeout", "parse_error", "blocked"]);
export const EmbeddingStatusSchema = z.enum([
  "not_requested", "pending", "available", "failed", "incompatible_model_or_dimension",
]);
export type EmbeddingStatus = z.infer<typeof EmbeddingStatusSchema>;
export const ExtractionMethodSchema = z.enum(["api", "selector", "structured_llm", "manual"]);
export const JobStatusSchema = z.enum(["pending", "running", "completed", "dead"]);

export const EpisodeSchema = z.object({
  id: z.string().min(1),
  /** Identity contract: sha256("msg|sessionId|messageId") or content-addressed fallback. */
  externalId: z.string().min(1),
  sessionId: z.string().min(1),
  seq: z.number().int().nonnegative(),
  role: RoleSchema,
  text: z.string(),
  occurredAt: isoDateTime,
  precision: EpisodePrecisionSchema,
  tz: z.string().min(1),
  source: EpisodeSourceSchema,
  createdAt: isoDateTime,
});
export type Episode = z.infer<typeof EpisodeSchema>;
export type EpisodeRole = z.infer<typeof RoleSchema>;
export type EpisodePrecision = z.infer<typeof EpisodePrecisionSchema>;

export const EntitySchema = z.object({
  id: z.string().min(1),
  type: EntityTypeSchema,
  canonicalName: z.string().min(1),
  aliases: z.array(z.string()),
  externalIds: z.record(z.string()).optional(),
  status: EntityStatusSchema,
  createdAt: isoDateTime,
  updatedAt: isoDateTime,
});
export type Entity = z.infer<typeof EntitySchema>;
export type EntityType = z.infer<typeof EntityTypeSchema>;

export const StatementSchema = z
  .object({
    id: z.string().min(1),
    subjectId: z.string().min(1),
    predicate: z.string().min(1),
    predicateQualifier: z.record(z.string()).optional(),
    objectKind: z.enum(["entity", "literal"]),
    objectId: z.string().min(1).optional(),
    objectValue: z.union([z.string(), z.number(), z.boolean()]).optional(),
    polarity: PolaritySchema,
    modality: ModalitySchema,
    assertedBy: AssertedBySchema,
    epistemicStatus: EpistemicStatusSchema,
    /** Extraction confidence only — never a truth score, never averaged (ADR-003). */
    confidence: z.number().min(0).max(1),
    extractionModel: z.string().optional(),
    extractionPromptHash: z.string().optional(),
    /** null = unknown valid-time start (never epoch, never "now"). */
    validFrom: nullableIso,
    validTo: nullableIso,
    timePrecision: EpisodePrecisionSchema,
    validity: ValiditySchema,
    /** IANA timezone whose local calendar day/week was resolved into the bounds above. */
    validTimeZone: z.string().min(1).refine(isValidTimeZone, "invalid IANA timezone").optional(),
    /** Derived vector metadata: NEVER part of immutable content / contentHash. */
    embeddingModel: z.string().min(1).optional(),
    embeddingDimensions: z.number().int().positive().optional(),
    embedding: z.array(z.number()).optional(),
    embeddingStatus: EmbeddingStatusSchema.optional(),
    embeddingProvider: z.string().min(1).optional(),
    embeddingModelRevision: z.string().min(1).optional(),
    embeddingNormalization: z.string().min(1).optional(),
    embeddingInputConstructionVersion: z.string().min(1).optional(),
    recordedAt: isoDateTime,
    /** Rebuildable projection of the lifecycle event log — never authoritative (ADR-004). */
    status: StatementStatusSchema.optional(),
  })
  .superRefine((s, ctx) => {
    if (s.objectKind === "entity" && s.objectId === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["objectId"], message: "objectKind 'entity' requires objectId" });
    }
    if (s.objectKind === "literal" && s.objectValue === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["objectValue"], message: "objectKind 'literal' requires objectValue" });
    }
    // Equal bounds are allowed: ADR-004 uses them for point-like facts, with
    // the `timePrecision` determining the size of that point.
    if (s.validFrom !== null && s.validTo !== null && s.validTo < s.validFrom) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["validTo"], message: "validTo precedes validFrom" });
    }
    if (s.validity === "bounded") {
      if (s.validFrom === null) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["validFrom"], message: "validity 'bounded' requires validFrom" });
      }
      if (s.validTo === null) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["validTo"], message: "validity 'bounded' requires validTo" });
      }
    }
    if (s.validity === "ongoing") {
      if (s.validFrom === null) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["validFrom"], message: "validity 'ongoing' requires validFrom" });
      }
      if (s.validTo !== null) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["validTo"], message: "validity 'ongoing' cannot have validTo" });
      }
    }
    if (s.validity === "open_ended" && s.validTo !== null) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["validTo"], message: "validity 'open_ended' cannot have validTo" });
    }
    if (s.embedding) {
      if (!s.embeddingModel) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["embeddingModel"], message: "an embedding requires its model id" });
      }
      if (s.embeddingDimensions !== s.embedding.length) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["embeddingDimensions"], message: "embedding dimensions must match the vector length" });
      }
    }
  });
export type Statement = z.infer<typeof StatementSchema>;
export type Modality = z.infer<typeof ModalitySchema>;

export const NormalizedScalarSchema = z.union([z.string(), z.number(), z.boolean()]);

/** Typed structured values for domains a scalar cannot represent faithfully. */
export const NormalizedStructuredValueSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("pricing.amount"),
    amountMinor: z.number().int(),
    currency: z.string().min(3),
    billingPeriod: z.string().min(1),
    plan: z.string().min(1),
    edition: z.string().optional(),
    region: z.string().optional(),
  }),
  z.object({
    kind: z.literal("software.version"),
    version: z.string().min(1),
    releasedAt: nullableIso,
    edition: z.string().optional(),
    features: z.array(z.string()).default([]),
  }),
  z.object({
    kind: z.literal("hosting.cost"),
    amountMinor: z.number().int(),
    currency: z.string().min(3),
    billingUnit: z.string().min(1),
    provider: z.string().min(1),
    plan: z.string().min(1),
    cpu: z.string().optional(),
    ramGb: z.number().optional(),
    storageGb: z.number().optional(),
    region: z.string().optional(),
  }),
  z.object({
    kind: z.literal("feature.availability"),
    feature: z.string().min(1),
    plan: z.string().min(1),
    available: z.boolean(),
    qualifications: z.array(z.string()).default([]),
  }),
]);
export const ObservationValueSchema = z.union([NormalizedScalarSchema, NormalizedStructuredValueSchema]);
export type NormalizedValue = z.infer<typeof ObservationValueSchema>;

/* ------------------------------------------------------------------ *
 * Slice 8: bounded reasoning plans (ADR-007 amendment)
 * ------------------------------------------------------------------ */

export const QueryClassSchema = z.enum(["Q1", "Q2", "Q3", "Q4", "Q5", "Q6"]);
export type QueryClass = z.infer<typeof QueryClassSchema>;

/** Closed operation set. The LLM cannot invent a tool or step kind. */
export const PlanOperationSchema = z.enum([
  "episode_recall", "statement_recall", "hybrid_retrieve",
  "entity_resolve", "research", "compare", "synthesize",
]);
export type PlanOperation = z.infer<typeof PlanOperationSchema>;

export const PlanStepSchema = z.object({
  id: z.string().regex(/^step-[a-z0-9-]+$/),
  op: PlanOperationSchema,
  dependsOn: z.array(z.string()).default([]),
  input: z.record(z.unknown()).default({}),
});
export type PlanStep = z.infer<typeof PlanStepSchema>;

export const RetrievalPlanSchema = z.object({
  planHash: z.string().min(1),
  question: z.string().min(1),
  class: QueryClassSchema,
  source: z.enum(["router", "llm", "fallback"]),
  tz: z.string().min(1).default("UTC"),
  asOfValid: nullableIso.optional(),
  asOfTx: nullableIso.optional(),
  entities: z.array(z.string()).default([]),
  predicates: z.array(z.string()).default([]),
  hops: z.number().int().min(1).max(2).default(1),
  /** ADR-011: strong reads skip the vector leg. */
  consistency: z.enum(["default", "strong"]).default("default"),
  timeRange: z.object({ date: z.string().min(1), tz: z.string().min(1) }).optional(),
  needsVerification: z.boolean().default(false),
  /** Explicit bounded fan-out strategy; research calls are bounded independently of DAG steps. */
  researchBudget: z.object({
    maxCalls: z.number().int().min(0).max(12),
    strategy: z.enum(["cover_shortlist", "bounded_partial"]),
  }).optional(),
  steps: z.array(PlanStepSchema).max(8),
  fallbackAttempts: z.number().int().min(0).max(2).default(0),
});
export type RetrievalPlan = z.infer<typeof RetrievalPlanSchema>;

export const ObservationSchema = z.object({
  id: z.string().min(1),
  /** sha256 over canonical subject|attribute|dims|url|dates|value (obs-norm/1, §9). */
  obsKey: z.string().min(1),
  /** Stable publisher/source identity (ADR-005), never inferred from a URL alone. */
  sourceId: z.string().min(1),
  attribute: z.string().min(1),
  dimensions: z.record(z.string()),
  value: ObservationValueSchema,
  unit: z.string().optional(),
  /** Three distinct axes — never conflated (§3.5). */
  sourceEffectiveAt: nullableIso,
  sourcePublishedAt: nullableIso,
  recordedAt: isoDateTime,
  source: z.object({
    url: z.string().url(),
    title: z.string(),
    publisher: z.string(),
    publishedAt: nullableIso.optional(),
    accessedAt: isoDateTime,
  }),
  extractionMethod: ExtractionMethodSchema,
  extractionConfidence: z.number().min(0).max(1),
  /** Versioned canon: new observations default to 1; old ones never migrate silently. */
  obsNormVersion: z.number().int().positive().default(1),
});
export type Observation = z.infer<typeof ObservationSchema>;

/** Provider- and LLM-independent comparison result. Never a verdict. */
export const ComparisonOutcomeSchema = z.discriminatedUnion("verdict", [
  z.object({ verdict: z.literal("comparable"), valueEqual: z.boolean() }),
  z.object({ verdict: z.literal("dimension_mismatch"), mismatchedKeys: z.array(z.string()) }),
  z.object({
    verdict: z.literal("normalization_mismatch"),
    normVersionA: z.number().int().positive(),
    normVersionB: z.number().int().positive(),
  }),
]);
export type ComparisonOutcome = z.infer<typeof ComparisonOutcomeSchema>;

export const EvidenceSchema = z
  .object({
    id: z.string().min(1),
    kind: EvidenceKindSchema,
    episodeId: z.string().min(1).optional(),
    messageExternalId: z.string().min(1).optional(),
    /** UTF-16 code units into Episode.text (documented convention). */
    spanStart: z.number().int().nonnegative().optional(),
    spanEnd: z.number().int().nonnegative().optional(),
    quote: z.string().optional(),
    url: z.string().url().optional(),
    accessedAt: isoDateTime.optional(),
    captureId: z.string().min(1).optional(),
  })
  .superRefine((e, ctx) => {
    if (e.kind === "episode_span" && e.episodeId === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["episodeId"], message: "episode_span evidence requires episodeId" });
    }
    if (e.kind === "external_url" && e.url === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["url"], message: "external_url evidence requires url" });
    }
    if (e.spanStart !== undefined && e.spanEnd !== undefined && e.spanEnd < e.spanStart) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["spanEnd"], message: "spanEnd precedes spanStart" });
    }
  });
export type Evidence = z.infer<typeof EvidenceSchema>;

export const CaptureSchema = z
  .object({
    id: z.string().min(1),
    fetchedAt: isoDateTime,
    /** Stable source identity, resolved by the documented lineage policy. */
    sourceId: z.string().min(1),
    /** Requested URL (canonicalized) and, after redirects, the final URL. */
    sourceUrl: z.string().url(),
    finalUrl: z.string().url().optional(),
    outcome: CaptureOutcomeSchema,
    httpStatus: z.number().int().optional(),
    errorKind: z.string().optional(),
    bodyHash: z.string().optional(),
    extractedFieldHashes: z.record(z.string()).optional(),
    jobId: z.string().min(1),
  })
  .superRefine((c, ctx) => {
    if (c.outcome === "ok" && c.bodyHash === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["bodyHash"], message: "outcome 'ok' requires bodyHash" });
    }
  });
export type Capture = z.infer<typeof CaptureSchema>;

export const JobSchema = z.object({
  id: z.string().min(1),
  kind: z.string().min(1),
  idempotencyKey: z.string().min(1),
  payloadJson: z.string(),
  status: JobStatusSchema,
  attempts: z.number().int().nonnegative(),
  maxAttempts: z.number().int().positive(),
  /** Monotonic fencing token — checked in the same transaction as every durable output (ADR-010). */
  claimGeneration: z.number().int().nonnegative(),
  workerId: z.string().nullable(),
  leaseUntil: nullableIso,
  nextRunAt: nullableIso,
  lastError: z.string().nullable(),
  createdAt: isoDateTime.optional(),
});
export type Job = z.infer<typeof JobSchema>;

/* ------------------------------------------------------------------ *
 * Slice 3: extraction candidates (untrusted model output -> validated)
 * ------------------------------------------------------------------ */

export const CandidateEntityMentionSchema = z.object({
  name: z.string().min(1).max(200),
  type: EntityTypeSchema.optional(),
});

export const CandidateObjectSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("entity"),
    name: z.string().min(1).max(200),
    type: EntityTypeSchema.optional(),
  }),
  z.object({
    kind: z.literal("literal"),
    value: z.union([z.string().min(1), z.number(), z.boolean()]),
  }),
]);

export const CandidateEvidenceSchema = z.object({
  /** Must be an exact substring of Episode.text at [spanStart, spanEnd). */
  quote: z.string().min(1).max(4000),
  /**
   * UTF-16 code units, matching the Evidence contract. Optional (candidate/2):
   * when both are omitted the validator derives the span deterministically by
   * locating the quote, and requires it to occur exactly once; when the quote
   * is ambiguous the model must supply the span. Never exactly one of the pair.
   */
  spanStart: z.number().int().nonnegative().optional(),
  spanEnd: z.number().int().nonnegative().optional(),
});

export const CandidateTemporalSchema = z.object({
  /** The temporal words as stated in the episode, never a normalized replacement. */
  expression: z.string().min(1).nullable().optional(),
  /** Only set when the episode timestamp/context justifies the resolution. */
  validFrom: nullableIso.optional(),
  validTo: nullableIso.optional(),
  timePrecision: EpisodePrecisionSchema.optional(),
  validity: ValiditySchema.optional(),
});

export const CandidateStatementSchema = z.object({
  subject: CandidateEntityMentionSchema,
  predicate: z.string().min(1).max(80),
  object: CandidateObjectSchema,
  polarity: PolaritySchema,
  modality: ModalitySchema,
  decisionStatus: DecisionStatusSchema.nullable().optional(),
  category: StatementCategorySchema.optional(),
  /** Extraction confidence only — never a truth score (ADR-003). */
  confidence: z.number().min(0).max(1).default(0.5),
  temporal: CandidateTemporalSchema.optional(),
  scope: z.record(z.string()).optional(),
  qualifications: z.array(z.string().min(1)).max(20).optional(),
  evidence: CandidateEvidenceSchema,
});
export type CandidateStatement = z.infer<typeof CandidateStatementSchema>;

export const ExtractResultSchema = z.object({
  candidates: z.array(CandidateStatementSchema).max(32),
});
export type ExtractResult = z.infer<typeof ExtractResultSchema>;

/* ------------------------------------------------------------------ *
 * Slice 4: entity resolution
 * ------------------------------------------------------------------ */

/** Signals that may GENERATE a candidate. None of them alone authorizes identity. */
export const CandidateSignalKindSchema = z.enum([
  "exact_canonical_name",
  "exact_alias",
  "normalized_name",
  "external_id",
  "confirmed_entity",
  "same_type",
  "trigram",
  "embedding",
  "type_mismatch",
]);
export const CandidateSignalSchema = z.object({
  kind: CandidateSignalKindSchema,
  detail: z.string(),
  score: z.number().min(0),
});

export const ScoredCandidateSchema = z.object({
  entityId: z.string().min(1),
  canonicalName: z.string().min(1),
  type: EntityTypeSchema,
  score: z.number().min(0),
  signals: z.array(CandidateSignalSchema),
  /** True only for an identity-authoritative signal (ADR-006), never for similarity. */
  authoritative: z.boolean(),
});
export type ScoredCandidate = z.infer<typeof ScoredCandidateSchema>;
export type CandidateSignal = z.infer<typeof CandidateSignalSchema>;

export const IdentityEvidenceSchema = z.object({
  /** An external identifier already known to designate this identity (e.g. {wikidata: "Q42"}). */
  externalIds: z.record(z.string()).optional(),
  /** An entity id the user previously confirmed as the same identity (remembered policy). */
  confirmedEntityId: z.string().min(1).optional(),
});

export const ResolutionRequestSchema = z.object({
  mention: CandidateEntityMentionSchema,
  context: z.string().optional(),
  episodeId: z.string().optional(),
  evidence: IdentityEvidenceSchema.optional(),
});
export type ResolutionRequest = z.infer<typeof ResolutionRequestSchema>;

export const ResolutionDecisionSchema = z.discriminatedUnion("outcome", [
  z.object({
    outcome: z.literal("matched"),
    entityId: z.string().min(1),
    resolutionId: z.string().min(1),
    candidates: z.array(ScoredCandidateSchema),
    rationale: z.string().min(1),
  }),
  z.object({
    outcome: z.literal("new_entity"),
    entityId: z.string().min(1),
    resolutionId: z.string().min(1),
    candidates: z.array(ScoredCandidateSchema),
    rationale: z.string().min(1),
  }),
  z.object({
    outcome: z.literal("ambiguous"),
    resolutionId: z.string().min(1),
    candidates: z.array(ScoredCandidateSchema),
    rationale: z.string().min(1),
  }),
  z.object({
    outcome: z.literal("review_required"),
    resolutionId: z.string().min(1),
    candidates: z.array(ScoredCandidateSchema),
    rationale: z.string().min(1),
  }),
]);
export type ResolutionDecision = z.infer<typeof ResolutionDecisionSchema>;

export const MergePlanSchema = z.object({
  sourceId: z.string().min(1),
  targetId: z.string().min(1),
  /** Explicit, remembered authorization for this identity action. Never inferred. */
  authorization: z.string().min(1),
  reason: z.string().min(1),
  /** Aliases explicitly transferred to the target; unlisted aliases stay with the source. */
  aliases: z.array(z.string().min(1)).default([]),
});
export type MergePlan = z.infer<typeof MergePlanSchema>;

export const SplitPlanSchema = z.object({
  sourceId: z.string().min(1),
  /** Deterministic id when omitted; explicit when the caller designates the new entity. */
  newEntityId: z.string().min(1).optional(),
  type: EntityTypeSchema,
  canonicalName: z.string().min(1),
  statementIds: z.array(z.string().min(1)).default([]),
  evidenceIds: z.array(z.string().min(1)).default([]),
  /** Aliases explicitly transferred to the new entity; never inferred. */
  aliases: z.array(z.string().min(1)).default([]),
  authorization: z.string().min(1),
  reason: z.string().min(1),
});
export type SplitPlan = z.infer<typeof SplitPlanSchema>;

export const MergeEventSchema = z.object({
  id: z.string().min(1),
  kind: z.literal("merge"),
  sourceId: z.string().min(1),
  targetId: z.string().min(1),
  aliases: z.array(z.string()),
  authorization: z.string(),
  reason: z.string(),
  planHash: z.string(),
  recordedAt: isoDateTime,
});
export type MergeEvent = z.infer<typeof MergeEventSchema>;

export const SplitEventSchema = z.object({
  id: z.string().min(1),
  kind: z.literal("split"),
  sourceId: z.string().min(1),
  newEntityId: z.string().min(1),
  statementIds: z.array(z.string()),
  evidenceIds: z.array(z.string()),
  aliases: z.array(z.string()),
  authorization: z.string(),
  reason: z.string(),
  planHash: z.string(),
  recordedAt: isoDateTime,
});
export type SplitEvent = z.infer<typeof SplitEventSchema>;

export const ResolutionOutcomeSchema = z.object({
  id: z.string().min(1),
  resolutionId: z.string().min(1),
  episodeId: z.string().optional(),
  statementId: z.string().optional(),
  mentionName: z.string().min(1),
  mentionType: EntityTypeSchema.optional(),
  outcome: z.enum(["matched", "new_entity", "ambiguous", "review_required"]),
  /** The original mention-scoped entity id whose references are being resolved. */
  fromEntityId: z.string().optional(),
  /** Persisted when the decision creates an identity, so audit and graph agree. */
  createdEntity: EntitySchema.optional(),
  entityId: z.string().optional(),
  candidates: z.array(ScoredCandidateSchema),
  rationale: z.string(),
  recordedAt: isoDateTime,
});
export type ResolutionOutcome = z.infer<typeof ResolutionOutcomeSchema>;

/* ------------------------------------------------------------------ *
 * Slice 5: temporal semantics and corrections
 * ------------------------------------------------------------------ */

export const LifecycleEventKindSchema = z.enum([
  "superseded", "retracted", "conflicted", "resolution_contested",
]);

/** Immutable audit record. Status is derived from these, never written onto content. */
export const LifecycleEventSchema = z.object({
  id: z.string().min(1),
  kind: LifecycleEventKindSchema,
  targetId: z.string().min(1),
  replacementId: z.string().optional(),
  otherId: z.string().optional(),
  at: isoDateTime,
  actor: z.string().min(1),
  reason: z.string().min(1),
  jobId: z.string().optional(),
  claimGeneration: z.number().int().nonnegative().optional(),
  planHash: z.string().min(1),
});
export type LifecycleEvent = z.infer<typeof LifecycleEventSchema>;

export const AsOfSchema = z.object({
  asOfValid: nullableIso.optional(),
  asOfTx: nullableIso.optional(),
  tz: z.string().min(1).optional(),
});
export type AsOf = z.infer<typeof AsOfSchema>;

/** Deterministic correction intent. The fingerprint guards against wrong targets. */
export const CorrectionPlanSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("supersede"),
    targetId: z.string().min(1),
    expectedFingerprint: z.string().min(1),
    /** A validated StatementWrite; validated again by the service. */
    replacement: z.unknown(),
    reason: z.string().min(1),
    actor: z.string().min(1).default("user"),
  }),
  z.object({
    kind: z.literal("retract"),
    targetId: z.string().min(1),
    expectedFingerprint: z.string().min(1),
    reason: z.string().min(1),
    actor: z.string().min(1).default("user"),
  }),
  z.object({
    kind: z.literal("conflict"),
    targetId: z.string().min(1),
    otherId: z.string().min(1),
    expectedFingerprint: z.string().min(1),
    otherFingerprint: z.string().min(1),
    reason: z.string().min(1),
    actor: z.string().min(1).default("user"),
  }),
]);
export type CorrectionPlan = z.infer<typeof CorrectionPlanSchema>;

export const CorrectionResultSchema = z.object({
  kind: z.enum(["supersede", "retract", "conflict"]),
  status: z.enum(["applied", "already_applied"]),
  eventIds: z.array(z.string()),
  targetId: z.string(),
  replacementId: z.string().optional(),
  otherId: z.string().optional(),
  planHash: z.string(),
  recordedAt: isoDateTime,
});
export type CorrectionResult = z.infer<typeof CorrectionResultSchema>;

/* ------------------------------------------------------------------ *
 * Slice 6: evidence-grounded answers
 * ------------------------------------------------------------------ */

export const GroundedClaimSchema = z.object({
  text: z.string().min(1),
  polarity: PolaritySchema.optional(),
  modality: ModalitySchema.optional(),
  epistemicStatus: EpistemicStatusSchema.optional(),
  /** Evidence ids that actually support this claim (never invented). */
  evidenceIds: z.array(z.string()),
  supported: z.boolean(),
});
export type GroundedClaim = z.infer<typeof GroundedClaimSchema>;

export const GroundedAnswerSchema = z.object({
  status: z.enum(["answered", "partial", "insufficient_evidence"]),
  /**
   * `answered` means every included claim is supported and every requested
   * check was established. Any rejected claim, unsupported/uncertain finding
   * or truncated research coverage MUST downgrade this to `partial`.
   */
  partial: z.boolean(),
  question: z.string(),
  claims: z.array(GroundedClaimSchema),
  /** Factual claims with no valid evidence — rejected, never asserted as truth. */
  uncitedClaims: z.array(z.string()),
  /** Conflicting statements are surfaced, never silently resolved. */
  conflicts: z.array(z.string()),
  citations: z.array(z.string()),
  insufficientEvidence: z.boolean(),
});
export type GroundedAnswer = z.infer<typeof GroundedAnswerSchema>;

/* ------------------------------------------------------------------ *
 * Slice 8: immutable historical answers
 * ------------------------------------------------------------------ */

export const AnswerRecordSchema = z.object({
  id: z.string().min(1),
  question: z.string().min(1),
  answeredAt: isoDateTime,
  /** Original grounded answer — never edited by later verification. */
  answer: GroundedAnswerSchema,
  /** Episode/statement/evidence/observation/capture ids that supported it. */
  evidenceRefs: z.array(z.string()),
  planHash: z.string().min(1),
  planSource: z.enum(["router", "llm", "fallback"]),
  asOfValid: nullableIso.optional(),
  asOfTx: nullableIso.optional(),
});
export type AnswerRecord = z.infer<typeof AnswerRecordSchema>;

/** Canonical flat flow output. Older SUT envelopes are adapted into this shape. */
export const FlowResultSchema = z.object({
  question: z.string(),
  class: QueryClassSchema,
  planHash: z.string(),
  planSource: z.enum(["router", "llm", "fallback"]),
  claims: z.array(GroundedClaimSchema),
  evidence: z.array(z.string()),
  recalled: z.object({
    interpretedAs: z.object({ date: z.string(), tz: z.string(), fromUtc: z.string(), toUtc: z.string() }).nullable(),
    episodes: z.array(z.string()),
    mode: z.enum(["date", "semantic"]).nullable().optional(),
    /** Non-null when a date reference could not be resolved confidently. */
    ambiguity: z.object({
      status: z.enum(["ambiguous", "invalid"]),
      candidates: z.array(z.string()),
      reason: z.string(),
    }).nullable().optional(),
  }).nullable(),
  verdict: z.string().nullable(),
  reason: z.string().nullable(),
  perClaimStatuses: z.array(z.object({
    claim: z.string(), verdict: z.string(), reason: z.string().nullable(), evidenceIds: z.array(z.string()),
  })),
  report: z.object({
    baseline: z.object({ value: z.unknown() }),
    current: z.object({ value: z.unknown() }),
    citations: z.array(z.string()),
  }),
  sources: z.array(z.string()),
  conflicts: z.array(z.string()),
  answer: GroundedAnswerSchema.nullable(),
  /** Ready to persist immutably via AnswerJobHandler; never rewritten by verification. */
  answerRecord: AnswerRecordSchema.nullable(),
  /** The immutable original answer read from the store when verifying. */
  originalAnswer: AnswerRecordSchema.nullable(),
  /** One entry per researched entity/attribute, each with its own evidence. */
  perEntity: z.array(z.object({
    entityId: z.string(),
    entityName: z.string().nullable().optional(),
    attribute: z.string(),
    verdict: z.string(),
    reason: z.string().nullable(),
    comparison: ComparisonOutcomeSchema.nullable(),
    evidenceRefs: z.array(z.string()),
    /** Source statements that discovered this entity, so attribution survives fan-out. */
    sourceStatementIds: z.array(z.string()).default([]),
    context: z.string().nullable().default(null),
  })),
  /** Explicit coverage of the bounded fan-out; truncated checks are named, never implied complete. */
  researchCoverage: z.object({
    strategy: z.enum(["cover_shortlist", "bounded_partial"]),
    requiredCalls: z.number().int().min(0),
    executedCalls: z.number().int().min(0),
    truncated: z.boolean(),
    skipped: z.array(z.object({ entityId: z.string(), attribute: z.string() })),
  }).nullable(),
  evidenceRefs: z.array(z.string()),
  steps: z.array(z.object({
    stepId: z.string(), op: z.string(), status: z.string(), error: z.string().nullable(),
  })),
  partial: z.boolean(),
});
export type FlowResult = z.infer<typeof FlowResultSchema>;

export const ResolvedEvidenceSchema = z.object({
  statementId: z.string().min(1),
  evidence: EvidenceSchema,
  episode: EpisodeSchema,
  /** True only when the stored UTF-16 span still matches the episode text. */
  exact: z.boolean(),
  quote: z.string(),
});
export type ResolvedEvidence = z.infer<typeof ResolvedEvidenceSchema>;

/* ------------------------------------------------------------------ *
 * Slice 9: persistent change monitoring
 * ------------------------------------------------------------------ */

export const MonitorStatusSchema = z.enum(["active", "paused", "cancelled"]);
export type MonitorStatus = z.infer<typeof MonitorStatusSchema>;

export const MonitorRevisionKindSchema = z.enum([
  "created", "schedule_policy", "scope", "baseline_lineage",
]);
export type MonitorRevisionKind = z.infer<typeof MonitorRevisionKindSchema>;

/** Interval-only schedules: no cron parser, bounded cadence, explicit tz anchor. */
export const MonitorScheduleSchema = z.object({
  kind: z.literal("interval"),
  intervalMs: z.number().int().min(60_000).max(30 * 24 * 3600 * 1000),
  tz: z.string().min(1).refine(isValidTimeZone, "invalid IANA timezone"),
  anchorAt: isoDateTime,
});
export type MonitorSchedule = z.infer<typeof MonitorScheduleSchema>;

export const MonitorSubjectSchema = z.object({
  entityId: z.string().min(1),
  canonicalName: z.string().min(1),
  type: EntityTypeSchema.optional(),
});
export type MonitorSubject = z.infer<typeof MonitorSubjectSchema>;

/** Serializable form of FreshnessPolicy + source identity rules (ADR-005/009). */
export const MonitorSourcePolicySchema = z.object({
  version: z.string().min(1),
  freshnessWindowDays: z.record(z.number().int().positive()),
  authoritativeSourceIds: z.array(z.string().min(1)),
  configuredByHost: z.record(z.string()).optional(),
  configuredByUrl: z.record(z.string()).optional(),
  publisherIds: z.record(z.string()).optional(),
  families: z.record(z.string()).optional(),
});
export type MonitorSourcePolicy = z.infer<typeof MonitorSourcePolicySchema>;

/** One monitored fact = subject × attribute × dimensions, with its own baseline. */
export const MonitorFactKeySchema = z.object({
  key: z.string().min(1),
  subjectId: z.string().min(1),
  attribute: z.string().min(1),
  dimensions: z.record(z.string()).default({}),
});
export type MonitorFactKey = z.infer<typeof MonitorFactKeySchema>;

export const MonitorInitializationSchema = z.enum([
  "not_initialized", "baseline_established", "initialized",
]);
export type MonitorInitialization = z.infer<typeof MonitorInitializationSchema>;

export const MonitorFactStateSchema = MonitorFactKeySchema.extend({
  initialization: MonitorInitializationSchema.default("not_initialized"),
  baselineRefs: z.array(z.string()).default([]),
  currentRefs: z.array(z.string()).default([]),
  lastCheckedAt: nullableIso.optional(),
});
export type MonitorFactState = z.infer<typeof MonitorFactStateSchema>;

/** Immutable definition snapshot; a revision never rewrites its predecessor. */
export const MonitorDefinitionSchema = z.object({
  id: z.string().min(1),
  revision: z.number().int().positive(),
  kind: MonitorRevisionKindSchema,
  supersedes: z.number().int().positive().nullable().default(null),
  subjects: z.array(MonitorSubjectSchema).min(1).max(8),
  attributes: z.array(z.string().min(1)).min(1).max(8),
  dimensions: z.record(z.string()).default({}),
  intent: z.string().min(1).max(2000),
  schedule: MonitorScheduleSchema,
  policy: MonitorSourcePolicySchema,
  /** Baseline refs are keyed by fact key, never one global baseline. */
  baselineRefs: z.record(z.array(z.string())).default({}),
  createdAt: isoDateTime,
});
export type MonitorDefinition = z.infer<typeof MonitorDefinitionSchema>;
export type MonitorRevision = MonitorDefinition;

export const MonitorStateSchema = z.object({
  id: z.string().min(1),
  revision: z.number().int().positive(),
  status: MonitorStatusSchema,
  /** Canonical due state owned by the monitor, not by the job ledger. */
  nextDueAt: isoDateTime,
  lastScheduledAt: nullableIso.optional(),
  lastExecutionAt: nullableIso.optional(),
  createdAt: isoDateTime,
  facts: z.array(MonitorFactStateSchema),
});
export type MonitorState = z.infer<typeof MonitorStateSchema>;

export const MonitorEventKindSchema = z.enum([
  "created", "revised", "paused", "resumed", "cancelled", "schedule_advanced",
]);
export type MonitorEventKind = z.infer<typeof MonitorEventKindSchema>;

export const MonitorEventSchema = z.object({
  id: z.string().min(1),
  monitorId: z.string().min(1),
  revision: z.number().int().positive(),
  kind: MonitorEventKindSchema,
  at: isoDateTime,
  detail: z.string().max(500).nullable().default(null),
});
export type MonitorEvent = z.infer<typeof MonitorEventSchema>;

export const MonitorCertaintySchema = z.enum(["established", "uncertain", "unknown"]);
export type MonitorCertainty = z.infer<typeof MonitorCertaintySchema>;

export const MonitorClassificationSchema = z.enum([
  "not_initialized",
  "baseline_established",
  "verified_unchanged",
  "confirmed_change",
  "no_change_found",
  "formatting_or_source_change",
  "run_failed",
]);
export type MonitorClassification = z.infer<typeof MonitorClassificationSchema>;

export const MonitorFactOutcomeSchema = MonitorFactKeySchema.extend({
  initialization: MonitorInitializationSchema,
  classification: MonitorClassificationSchema,
  verdict: z.string().nullable(),
  reason: z.string().nullable(),
  comparison: ComparisonOutcomeSchema.nullable(),
  certainty: MonitorCertaintySchema,
  uncertaintyReasons: z.array(z.string()).default([]),
  baselineRefs: z.array(z.string()).default([]),
  currentRefs: z.array(z.string()).default([]),
  evidenceRefs: z.array(z.string()).default([]),
  researchRunId: z.string().nullable(),
});
export type MonitorFactOutcome = z.infer<typeof MonitorFactOutcomeSchema>;

export const MonitorRunSchema = z.object({
  /** Unique per monitor/revision/window; used for idempotency and dedupe. */
  key: z.string().min(1),
  id: z.string().min(1),
  monitorId: z.string().min(1),
  revision: z.number().int().positive(),
  windowStart: isoDateTime,
  windowEnd: isoDateTime,
  jobId: z.string().nullable(),
  classification: MonitorClassificationSchema,
  verdict: z.string().nullable(),
  reason: z.string().nullable(),
  certainty: MonitorCertaintySchema,
  uncertaintyReasons: z.array(z.string()).default([]),
  facts: z.array(MonitorFactOutcomeSchema).default([]),
  conflicts: z.array(z.string()).default([]),
  coverage: z.object({
    requiredChecks: z.number().int().nonnegative(),
    /** Research.prepare was called, including calls that later threw. */
    attemptedChecks: z.number().int().nonnegative(),
    /** Processing began but stopped before research (entity/baseline precheck failed). */
    precheckFailedChecks: z.number().int().nonnegative(),
    /** Research.prepare completed without throwing (successful research check). */
    executedChecks: z.number().int().nonnegative(),
    /** Checks that established current or baseline evidence. */
    evidenceEstablishedChecks: z.number().int().nonnegative(),
    /** Checks never processed because the bounded budget was exhausted. */
    unattemptedChecks: z.number().int().nonnegative(),
    truncated: z.boolean(),
    skipped: z.array(MonitorFactKeySchema),
  }),
  overdueMs: z.number().int().nonnegative(),
  missedCadences: z.number().int().nonnegative(),
  backfillSkipped: z.boolean(),
  failure: z.object({
    code: z.string().min(1),
    message: z.string().min(1),
    failedAt: isoDateTime,
  }).nullable(),
  startedAt: isoDateTime,
  completedAt: nullableIso,
  createdAt: isoDateTime,
});
export type MonitorRun = z.infer<typeof MonitorRunSchema>;

/** Explicitly scoped freshness answer — never a claim that all memory is fresh. */
export const MonitorFreshnessSchema = z.object({
  monitorId: z.string().min(1),
  subjectId: z.string().min(1),
  attribute: z.string().min(1),
  dimensions: z.record(z.string()).default({}),
  policyVersion: z.string().min(1),
  lastCheckedAt: nullableIso,
  classification: MonitorClassificationSchema,
  certainty: MonitorCertaintySchema,
  evidenceRefs: z.array(z.string()).default([]),
  priorRefs: z.array(z.string()).default([]),
  reasons: z.array(z.string()).default([]),
});
export type MonitorFreshness = z.infer<typeof MonitorFreshnessSchema>;
