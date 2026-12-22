/**
 * Domain-responsibility contracts (ports). No implementations live here — and none
 * should be invented for components that have not been built in an earlier slice.
 * Each interface is shaped around actual domain responsibilities (docs/architecture.md),
 * not around "a generic repository".
 *
 * Neo4j remains the authoritative store (ADR-001). These interfaces are seams for
 * tests and offline evaluation, not abstraction for its own sake.
 */
import type {
  Entity, EntityType, Episode, EpisodeRole, Evidence, Job, Observation, Statement,
  MergeEvent, SplitEvent, ResolutionOutcome, ResolutionDecision, ResolutionRequest,
  MergePlan, SplitPlan, ScoredCandidate, LifecycleEvent, GroundedAnswer, ResolvedEvidence,
  ComparisonOutcome, NormalizedValue, Capture, AnswerRecord, EmbeddingStatus,
  MonitorDefinition, MonitorState, MonitorEvent, MonitorRun, MonitorStatus,
} from "./schemas.js";

export interface EpisodeStore {
  byId(id: string): Promise<Episode | null>;
  /** Half-open [from, to) UTC range; Episode.occurredAt is always UTC.
   *  `from` MUST precede `to`. An invalid range (from >= to) is NOT an error —
   *  it yields an empty result, consistent with the Neo4j implementation
   *  (a `>= from AND occurredAt < to` predicate can match nothing). */
  byOccurredRange(from: Date, to: Date, role?: EpisodeRole): Promise<Episode[]>;
  /** Synchronous-with-writes full-text search (ADR-011). */
  search(text: string): Promise<Episode[]>;
  /** Episodes with no completed extract job — reconciliation input, never crash recovery (ADR-010). */
  withoutCompletedExtraction(olderThan: Date): Promise<Episode[]>;
}

export interface EnqueueOptions {
  maxAttempts?: number;
  nextRunAt?: Date;
}

/**
 * Fenced job ledger (ADR-010). `TX` is the store-transaction handle: Neo4j binds it
 * to ManagedTransaction; fakes bind it to an in-memory context.
 *
 * TX is a SINGLE-USE, OPAQUE CAPABILITY, not a general store handle:
 *   - valid only for the duration of the commitFencedOutput callback;
 *   - must not be stored, captured for later use, or used after the callback settles —
 *     stores must reject such use (Neo4j does: the transaction is closed and every
 *     statement fails). A TX that outlives its callback is not a fence and voids the
 *     exactly-one-winner guarantee;
 *   - it exists so durable outputs commit inside the SAME transaction that re-validates
 *     (status, claimGeneration, lease) — it grants no capability the fence does not
 *     already cover, and callers get no other route from it back to the store.
 * All durable outputs commit only inside a transaction re-validating (status, claimGeneration, lease) —
 * callers cannot bypass the fence through this interface.
 */
export interface JobRepository<TX extends object = object> {
  enqueue(kind: string, payload: unknown, idempotencyKey: string, opts?: EnqueueOptions): Promise<string>;
  /** Child jobs are durable outputs: enqueue inside the caller's fenced transaction. */
  enqueueInTx(
    tx: TX,
    kind: string,
    payload: unknown,
    idempotencyKey: string,
    opts?: EnqueueOptions,
  ): Promise<string>;
  claimNext(workerId: string): Promise<Job | null>;
  renewLease(jobId: string, claimGeneration: number, workerId: string): Promise<boolean>;
  commitFencedOutput<T>(
    jobId: string,
    claimGeneration: number,
    workerId: string,
    write: (tx: TX) => Promise<T>,
  ): Promise<T>;
  complete(jobId: string, claimGeneration: number, workerId: string): Promise<boolean>;
  fail(
    jobId: string,
    claimGeneration: number,
    workerId: string,
    error: string,
    onDead?: (tx: TX) => Promise<void>,
  ): Promise<"requeued" | "dead" | "rejected">;
  sweep(): Promise<{ requeued: number; provisionalsReaped: number }>;
  deadJobs(): Promise<Job[]>;
  redrive(jobId: string): Promise<void>;
}

/** Two as-of axes, always named explicitly (§4). Omitted axis = unconstrained on that axis. */
export interface ActiveAtFilter {
  /** State of the world at this instant (valid time). */
  asOfValid?: Date | null;
  /** What was recorded/believed at this instant (transaction time). */
  asOfTx?: Date | null;
  subjectId?: string;
  /** Additive batch gate for retrieval: filter a bounded candidate id set in one query. */
  ids?: string[];
  /** Statements supported by evidence from any of these source episodes. */
  episodeIds?: string[];
  predicate?: string;
  modality?: Statement["modality"];
  /** Deterministic cursor for bounded scans: only statements with id > afterId. */
  afterId?: string;
  /** Bounded scan size. When set with/without afterId, results are ordered by id ASC for deterministic paging. */
  limit?: number;
}

/**
 * One atomic statement bundle. Evidence is mandatory: a Statement without a
 * `SUPPORTED_BY` edge is not a valid candidate and must never be persisted.
 * Entities are the subject plus (when objectKind=entity) the object. Slice 3
 * creates unresolved mention-scoped entities; entity resolution/merging is
 * Slice 4 and is intentionally absent here.
 */
export interface StatementWrite {
  statement: Omit<Statement, "status">;
  evidence: readonly Evidence[];
  entities: readonly Entity[];
}

export interface StatementStore<TX extends object = object> {
  byId(id: string): Promise<Statement | null>;
  forSubject(subjectId: string): Promise<Statement[]>;
  /**
   * The ONLY place interval semantics are implemented (§4): open intervals, null
   * validFrom (unknown start — never epoch/now), and transaction-time via the
   * lifecycle event log are all resolved inside this call, not by callers.
   */
  activeAt(filter: ActiveAtFilter): Promise<Statement[]>;
  /**
   * Append-only, idempotent write inside the caller's fenced transaction.
   * Corrections are new statements + lifecycle events, never mutation (ADR-004).
   * The same statement id with different immutable content is a ConflictError.
   */
  insert(tx: TX, write: StatementWrite): Promise<Statement>;
  /** Derived embedding metadata only; immutable Statement content and id are unchanged.
   *  When `onlyIfNotCompatibleAvailableWith` is provided, the write is a no-op (returns
   *  current statement) if the current embedding is already compatible-available with that
   *  target, or if the update would overwrite an existing available embedding with a
   *  different config (stale/older result protection). */
  updateEmbedding(
    tx: TX,
    id: string,
    update: {
      status: EmbeddingStatus;
      model?: string;
      dimensions?: number;
      embedding?: number[];
      provider?: string | null;
      modelRevision?: string | null;
      normalization?: string | null;
      inputConstructionVersion?: string | null;
    },
    options?: {
      onlyIfNotCompatibleAvailableWith?: {
        provider: string;
        model: string;
        modelRevision: string | null;
        dimensions: number;
        normalization: string;
        inputConstructionVersion: string;
      };
    },
  ): Promise<Statement>;
}

/**
 * Append-only lifecycle history (ADR-004). Every mutation takes the caller's
 * fenced transaction handle; the Statement `status` property is a projection
 * derived from these events, never an authoritative input.
 */
export interface LifecycleStore<TX extends object = object> {
  events(): Promise<LifecycleEvent[]>;
  event(id: string): Promise<LifecycleEvent | null>;
  putEvent(tx: TX, event: LifecycleEvent): Promise<void>;
  edges(): Promise<{ kind: string; from: string; to: string }[]>;
}

/** Append-only historical answers. A later verification never edits these. */
export interface AnswerStore<TX extends object = object> {
  byId(id: string): Promise<AnswerRecord | null>;
  byQuestion(question: string): Promise<AnswerRecord[]>;
  insert(tx: TX, record: AnswerRecord): Promise<AnswerRecord>;
}

/**
 * Durable monitoring state. Reads are outside the fence; every write takes the
 * same fenced transaction that advances schedule state or records a run.
 */
export interface MonitorStore<TX extends object = object> {
  byId(id: string): Promise<MonitorState | null>;
  revision(id: string, revision: number): Promise<MonitorDefinition | null>;
  list(status?: MonitorStatus): Promise<MonitorState[]>;
  due(now: Date, limit: number): Promise<MonitorState[]>;
  latestRun(monitorId: string): Promise<MonitorRun | null>;
  history(monitorId: string, limit: number): Promise<MonitorRun[]>;
  forSubject(subjectId: string, attribute: string, limit: number): Promise<MonitorRun[]>;

  /**
   * Lifecycle writes (create/revise/transition) run inside a real store
   * transaction. Job-driven writes use the fenced transaction passed by the
   * worker instead.
   */
  withTransaction<T>(work: (tx: TX) => Promise<T>): Promise<T>;
  /** Fenced re-check: only an active monitor at the expected revision may commit a run. */
  isRunnableInTx(tx: TX, monitorId: string, revision: number): Promise<boolean>;

  create(tx: TX, definition: MonitorDefinition, state: MonitorState, event: MonitorEvent): Promise<void>;
  revise(tx: TX, definition: MonitorDefinition, state: MonitorState, event: MonitorEvent): Promise<void>;
  /** Persist the complete returned state (including recalculated nextDueAt) atomically. */
  transition(tx: TX, monitorId: string, expected: MonitorStatus, nextState: MonitorState, event: MonitorEvent): Promise<void>;
  /** Optimistic advance: fails if revision or expected nextDueAt no longer matches. */
  advanceSchedule(
    tx: TX,
    monitorId: string,
    revision: number,
    expectedNextDueAt: string,
    nextDueAt: string,
    event: MonitorEvent,
  ): Promise<void>;
  insertRun(tx: TX, run: MonitorRun): Promise<void>;
}

export interface ObservationStore<TX extends object = object> {
  latestFor(subjectId: string, attribute: string, dimensions?: Record<string, string>): Promise<Observation | null>;
  byId(id: string): Promise<Observation | null>;
  byObsKey(obsKey: string): Promise<Observation | null>;
  /** Full supersession chain for one (subject, attribute), oldest first. */
  history(subjectId: string, attribute: string): Promise<Observation[]>;
  capturesFor(observationId: string): Promise<Capture[]>;
  /** Fenced writes: observation identity dedupes; supersession is append-only (ADR-005). */
  insertObservation(
    tx: TX,
    observation: Observation,
    subjectId: string,
    options?: {
      supersededBy?: { previousId: string; detectedAt: Date; researchRunId: string; reason: string };
      conflictsWith?: string[];
      captureId?: string;
    },
  ): Promise<Observation>;
  /** One Capture per fetch attempt, always — including failures (§3.5). */
  recordCapture(tx: TX, capture: Capture, observedObservationId?: string): Promise<void>;
  /** Append a ResearchRun with its attempts and exactly one verdict to the fence. */
  recordRun(tx: TX, outcome: ResearchOutcome): Promise<void>;
}

/** Kept as an alias: candidate ranking is explainable through recorded signals. */
export type EntityCandidate = ScoredCandidate;
export type { ResolutionDecision, ResolutionRequest } from "./schemas.js";

export interface EntityResolver {
  resolve(request: ResolutionRequest): Promise<ResolutionDecision>;
}

/**
 * Durable surface for Slice 4. Every mutating method takes the caller's fenced
 * transaction handle; reads are plain queries. Implemented by both the Neo4j
 * store and the deterministic offline twin. No merge/split is ever a side effect
 * of candidate generation or ordinary extraction.
 */
export interface ResolutionStore<TX extends object = object> {
  entities(): Promise<Entity[]>;
  entityById(id: string): Promise<Entity | null>;
  /** Statements whose effective subject/object is this entity (split-aware). */
  /** Deterministic (id-ordered) statement ids; `limit` is enforced in the database when supplied. */
  statementIdsForEntity(entityId: string, limit?: number): Promise<string[]>;
  evidenceIdsForStatements(statementIds: string[]): Promise<string[]>;
  /** Entities reachable via a statement's SUBJECT/OBJECT edges, for bounded hop expansion. */
  entityIdsForStatements(statementIds: string[], limit?: number): Promise<string[]>;
  mergeEdges(): Promise<{ from: string; to: string }[]>;
  mergeEvent(id: string): Promise<MergeEvent | null>;
  splitEvent(id: string): Promise<SplitEvent | null>;
  mergeEvents(): Promise<MergeEvent[]>;
  splitEvents(): Promise<SplitEvent[]>;
  outcomes(): Promise<ResolutionOutcome[]>;
  putEntity(tx: TX, entity: Entity): Promise<Entity>;
  /** Adds explicit aliases and the MERGED_INTO edge; preserves both entities. */
  putMerge(tx: TX, event: MergeEvent, sourceId: string, target: Entity): Promise<void>;
  /** Reassigns only the listed statements/aliases and records the audit event. */
  putSplit(tx: TX, event: SplitEvent, source: Entity, created: Entity): Promise<void>;
  addAlias(tx: TX, entityId: string, aliases: string[]): Promise<void>;
  /**
   * Re-point a statement's SUBJECT/OBJECT references from the original
   * mention-scoped entity to the resolved identity. The statement id, evidence
   * and immutable statement properties are never changed.
   */
  applyResolution(tx: TX, args: { statementId: string; fromEntityId: string; toEntityId: string }): Promise<void>;
  putOutcome(tx: TX, outcome: ResolutionOutcome): Promise<void>;
}

export interface RetrievalQuery {
  text: string;
  asOfValid?: Date | null;
  asOfTx?: Date | null;
  entities?: string[];
  predicates?: string[];
  hops?: number; // clamped to 2 by implementations (§5.1)
  limit?: number;
  /** Bounded candidate pool per leg BEFORE the temporal gate and final truncation. */
  poolSize?: number;
  /** Closed set of retrieval legs to execute. Absent means all configured legs. */
  legs?: readonly ("graph" | "fulltext" | "vector")[];
  /** Explicit per-leg candidate budget; defaults to poolSize. */
  perLegCandidateBudget?: number;
  /** Explicit total budget across the whole configuration; no cap when absent. */
  totalRetrievalBudget?: number;
  /** `strong` skips the vector leg entirely (ADR-011) for read-after-write correctness. */
  consistency?: "default" | "strong";
}

export interface EvidenceBundle {
  statements: Statement[];
  episodes: Episode[];
  entities: Entity[];
  scores: {
    id: string;
    vector: number | null;
    fulltext: number | null;
    graph: number | null;
    rrf: number;
    /** Which legs contributed this candidate (diagnostics, never a score). */
    paths: string[];
    /** Original per-leg ranks, retained after fusion/truncation. */
    ranks: Record<string, number>;
    /** Whether the temporal/lifecycle gate admitted the candidate. */
    temporal: "active" | "excluded";
  }[];
  planHash: string;
}

export interface Retriever {
  /** As-of filter is injected by the store layer for every leg; callers cannot forget it (§5.2). */
  retrieve(query: RetrievalQuery): Promise<EvidenceBundle>;
}

/** Explicit embedding configuration: no implicit dimension or model defaults. */
export interface VectorIndexConfig {
  readonly model: string;
  readonly dimensions: number;
}

export interface VectorIndex {
  readonly config: VectorIndexConfig;
  /** False when no real model/config is available — the leg must say so explicitly. */
  readonly available: boolean;
  /** Creates the index with the caller's explicit model/dimension configuration. */
  ensureIndex(): Promise<void>;
  query(embedding: number[], limit: number): Promise<{ id: string; score: number }[]>;
}

export interface FullTextIndex {
  searchStatements(text: string, limit: number): Promise<{ id: string; score: number }[]>;
}

export interface EvidenceResolver {
  resolve(statementIds: string[]): Promise<ResolvedEvidence[]>;
}

/** Current findings the final answer must reflect, not merely side-channel fields. */
export interface ResearchSynthesisInput {
  perEntity: {
    entityId: string;
    entityName?: string;
    attribute: string;
    verdict: string;
    reason?: string | null;
    baselineValue?: unknown;
    currentValue?: unknown;
    comparisonVerdict?: string | null;
    evidenceIds: string[];
    sources: string[];
  }[];
  unresolved: string[];
  coverage: {
    strategy: "cover_shortlist" | "bounded_partial";
    requiredCalls: number;
    executedCalls: number;
    truncated: boolean;
    skipped: { entityId: string; attribute: string }[];
  } | null;
}

/** Only monitor facts relevant to the current question are injected. */
export interface MonitorEvidenceInput {
  facts: {
    monitorId: string;
    subjectId: string;
    attribute: string;
    dimensions: Record<string, string>;
    classification: string;
    verdict: string | null;
    reason: string | null;
    certainty: string;
    uncertaintyReasons: string[];
    evidenceRefs: string[];
    priorRefs: string[];
    policyVersion: string;
    checkedAt: string | null;
  }[];
}

export interface Synthesizer {
  synthesize(input: {
    question: string;
    bundle: EvidenceBundle;
    evidence: ResolvedEvidence[];
    research?: ResearchSynthesisInput;
    monitor?: MonitorEvidenceInput;
  }): Promise<GroundedAnswer>;
}

export type ResearchAttempt = {
  query?: string;
  url?: string;
  sourceId?: string;
  outcome: "ok" | "http_error" | "timeout" | "parse_error" | "blocked";
  relevant?: boolean;
  accessible?: boolean;
  attributeExtracted?: boolean;
  dimsComparable?: boolean | null;
  /** Links the attempt to the exact observation and capture it produced. */
  observationId?: string;
  captureId?: string;
  /** Hash of the observation value this attempt actually produced. */
  valueHash?: string;
  value?: string | number | boolean | null;
  sourceEffectiveAt?: string | null;
  sourcePublishedAt?: string | null;
  authoritative?: boolean;
  fresh?: boolean;
  conflictWith?: string | null;
};

export type Verdict = "insufficient_evidence" | "changed" | "verified_unchanged" | "no_change_found";
/** One reason vocabulary for BOTH insufficient_evidence and no_change_found. */
export type ResearchReason =
  | "no_baseline" | "entity_resolution_failed" | "no_successful_attempt"
  | "normalization_mismatch"
  | "stale_source" | "source_not_authoritative" | "dimension_mismatch"
  | "attribute_not_extracted" | "no_relevant_source" | "conflicting_unresolved";
export type NoChangeReason = ResearchReason;

export interface ResearchRun {
  id: string;
  entity: string;
  attribute: string;
  dimensions: Record<string, string>;
  queries: string[];
  startedAt: string;
  completedAt?: string;
  attempts: ResearchAttempt[];
}

export interface ResearchOutcome {
  run: ResearchRun;
  verdict: Verdict;
  /** Mandatory for "no_change_found" and "insufficient_evidence" (§6.4, ADR-009). */
  reason?: ResearchReason;
  /** False until a fenced job commit has actually persisted the outputs. */
  persisted?: boolean;
  /** Provider-independent comparison result; present whenever a baseline exists. */
  comparison?: ComparisonOutcome;
  baseline?: Observation | null;
  current?: Observation | null;
}

/** Bounded discovery. Providers return candidates; they never decide relevance truth. */
export interface SearchProvider {
  search(query: string, options: { limit: number; timeoutMs: number }): Promise<{
    url: string;
    title?: string;
    snippet?: string;
    publisher?: string;
    publishedAt?: string | null;
  }[]>;
}

export interface FetchResult {
  url: string;
  finalUrl: string;
  status: number;
  body: string;
  contentType?: string;
}

/** Every attempt, including failures, is reported through a Capture by the service. */
export interface FetchProvider {
  get(url: string, options: {
    timeoutMs: number;
    maxBytes: number;
    maxRedirects: number;
    userAgent: string;
  }): Promise<FetchResult>;
}

/** Structured, schema-validated extraction. Confidence is NOT a truth score. */
export interface AttributeExtraction {
  value: NormalizedValue;
  rawValue: string | number | boolean | null;
  confidence: number;
  fieldHashes: Record<string, string>;
  method: "api" | "selector" | "structured_llm" | "manual";
}

export interface AttributeExtractor {
  extract(input: {
    attribute: string;
    text: string;
    url: string;
    dimensions: Record<string, string>;
  }): Promise<AttributeExtraction>;
}

/** ResearchProvider ships data shapes only. Verdict-rule correctness
 *  (comparability, authority, freshness, conflicts) is specified and tested in
 *  slice 7's verdict engine — NOT by the fake fixtures in src/fakes/research.ts. */
export interface ResearchProvider {
  /** Captures an observation (or records why it could not). Never auto-rewrites claims (ADR-009). */
  observe(request: {
    entity: { id?: string; name: string; type?: EntityType };
    attribute: string;
    dimensions?: Record<string, string>;
    baseline?: Observation | null;
  }): Promise<ResearchOutcome>;
}

export interface LLMUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface LLMRequest {
  messages: { role: "system" | "user" | "assistant"; content: string }[];
  maxTokens?: number;
  temperature?: number;
  model?: string;
}

export interface LLMResponse {
  text: string;
  model: string;
  usage: LLMUsage;
  finishReason?: string;
}

export interface LLMProvider {
  complete(request: LLMRequest): Promise<LLMResponse>;
}

export interface EmbeddingProvider {
  /** Model identifier the vectors were produced with — stored alongside every embedding (§3.4). */
  readonly model: string;
  /** Reproducibility metadata; never used to mutate Statement identity. */
  readonly metadata?: {
    provider: "hosted" | "local" | "scripted";
    modelRevision?: string;
    dimensions?: number;
    normalization?: string;
    inputConstructionVersion?: string;
    available: boolean;
  };
  embed(texts: string[]): Promise<number[][]>;
}

export type { Clock } from "../core/clock.js";
export type { IdGenerator } from "../core/idGenerator.js";
