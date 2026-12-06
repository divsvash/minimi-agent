import { ids } from "../core/ids.js";
import { systemClock, type Clock } from "../core/clock.js";
import type {
  AttributeExtractor, FetchProvider, ObservationStore, ResearchAttempt,
  ResearchOutcome, SearchProvider,
} from "../contracts/ports.js";
import type { Capture, Observation } from "../contracts/schemas.js";
import type { ResearchConfig } from "./config.js";
import { canonicalUrl, normalizeDimensions, obsKey, valueHash } from "./normalize.js";
import { canSupersede } from "./lineage.js";
import { resolveSourceId, type SourceIdentityConfig } from "./sourceIdentity.js";
import { decideVerdict, type FreshnessPolicy } from "./verdict.js";

export interface ResearchDeps<TX extends object> {
  search: SearchProvider;
  fetch: FetchProvider;
  extractor: AttributeExtractor;
  observations: ObservationStore<TX>;
  clock?: Clock;
  config: ResearchConfig;
  policy: FreshnessPolicy;
  sourceIdentity?: SourceIdentityConfig;
}

export interface PreparedResearch<TX extends object> {
  outcome: ResearchOutcome;
  captures: { capture: Capture; observationId?: string }[];
  commit(tx: TX): Promise<void>;
}

/** Orchestrates providers OUTSIDE the fence; all durable writes are in commit(tx). */
export class ResearchService<TX extends object> {
  private readonly clock: Clock;

  constructor(private readonly deps: ResearchDeps<TX>) {
    this.clock = deps.clock ?? systemClock;
  }

  async prepare(request: {
    entity: { id?: string; name: string; type?: string };
    attribute: string;
    dimensions?: Record<string, string>;
    baseline?: Observation | null;
    jobId: string;
  }): Promise<PreparedResearch<TX>> {
    const subjectId = request.entity.id ?? `ent:${ids.sha256(request.entity.name.toLowerCase())}`;
    const dimensions = normalizeDimensions(request.dimensions ?? {});
    const startedAt = this.clock.now().toISOString();
    const baseline = request.baseline !== undefined
      ? request.baseline
      : await this.deps.observations.latestFor(subjectId, request.attribute, dimensions);

    const queries = this.discoverQueries(request.entity.name, request.attribute, dimensions);
    const attempts: ResearchAttempt[] = [];
    const captures: { capture: Capture; observationId?: string }[] = [];
    const observations: { observation: Observation; supersededBy?: string; conflictsWith?: string[] }[] = [];
    const extracted: {
      observation: Observation;
      sourceId: string;
      captureId: string;
      authoritative: boolean;
      dimsComparable: boolean;
      valueHash: string;
    }[] = [];

    for (const query of queries) {
      let results: { url: string; title?: string; snippet?: string; publisher?: string; publishedAt?: string | null }[];
      try {
        results = await this.deps.search.search(query, {
          limit: this.deps.config.searchLimit, timeoutMs: this.deps.config.searchTimeoutMs,
        });
      } catch {
        attempts.push({ query, outcome: "http_error", relevant: false, accessible: false });
        continue;
      }
      if (results.length === 0) {
        attempts.push({ query, outcome: "ok", relevant: false, accessible: true });
        continue;
      }

      for (const [index, hit] of results.slice(0, this.deps.config.searchLimit).entries()) {
        const captureId = `cap:${ids.sha256([request.jobId, hit.url, String(index)].join("|"))}`;
        // One Capture per attempt carries the time THAT attempt ran, not the
        // time the whole research job started.
        const fetchedAt = this.clock.now().toISOString();
        let fetched;
        try {
          fetched = await this.deps.fetch.get(hit.url, {
            timeoutMs: this.deps.config.fetchTimeoutMs,
            maxBytes: this.deps.config.fetchMaxBytes,
            maxRedirects: this.deps.config.fetchMaxRedirects,
            userAgent: this.deps.config.fetchUserAgent,
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const outcome: Capture["outcome"] = message.includes("timed out") ? "timeout"
            : message.includes("blocked") ? "blocked" : "http_error";
          captures.push({
            capture: {
              id: captureId, fetchedAt, sourceId: resolveSourceId(hit, this.deps.sourceIdentity),
              sourceUrl: canonicalUrl(hit.url), outcome, errorKind: message, jobId: request.jobId,
            },
          });
          attempts.push({ query, url: hit.url, outcome, relevant: false, accessible: false });
          continue;
        }

        const sourceId = resolveSourceId(
          { url: hit.url, publisher: hit.publisher, explicitSourceId: undefined },
          this.deps.sourceIdentity,
        );
        let extraction;
        try {
          extraction = await this.deps.extractor.extract({
            attribute: request.attribute, text: fetched.body, url: hit.url, dimensions,
          });
        } catch {
          captures.push({
            capture: {
              id: captureId, fetchedAt, sourceId,
              sourceUrl: canonicalUrl(hit.url), finalUrl: canonicalUrl(fetched.finalUrl),
              outcome: "parse_error", httpStatus: fetched.status, bodyHash: ids.sha256(fetched.body),
              jobId: request.jobId,
            },
          });
          attempts.push({
            query, url: hit.url, sourceId, outcome: "ok", relevant: true, accessible: true,
            attributeExtracted: false, authoritative: false, fresh: false,
          });
          continue;
        }

        // Both dates are source-declared (discovery metadata or explicit
        // dimensions). A fetch time is never used as an effective date.
        const effectiveAt = dimensions.effectiveAt ?? hit.publishedAt ?? null;
        const publishedAt = hit.publishedAt ?? dimensions.publishedAt ?? null;
        const source = {
          url: canonicalUrl(hit.url), title: hit.title ?? hit.url, publisher: hit.publisher ?? sourceId,
          ...(hit.publishedAt ? { publishedAt: hit.publishedAt } : {}), accessedAt: fetchedAt,
        };
        const candidate: Observation = {
          id: `obs:${ids.sha256([request.jobId, hit.url, String(index)].join("|"))}`,
          obsKey: obsKey({
            subjectId, attribute: request.attribute, dimensions,
            canonicalSourceUrl: source.url, sourceEffectiveAt: effectiveAt,
            sourcePublishedAt: publishedAt, value: extraction.value,
          }),
          sourceId,
          attribute: request.attribute,
          dimensions,
          value: extraction.value,
          sourceEffectiveAt: effectiveAt,
          sourcePublishedAt: publishedAt,
          recordedAt: this.clock.now().toISOString(),
          source,
          extractionMethod: extraction.method,
          extractionConfidence: extraction.confidence,
          obsNormVersion: 1,
        };
        const existing = await this.deps.observations.byObsKey(candidate.obsKey);
        const current = existing ?? candidate;
        const extractedHash = valueHash(current.value);
        const dimsComparable = JSON.stringify(normalizeDimensions(current.dimensions))
          === JSON.stringify(normalizeDimensions(dimensions));
        const authoritative = this.deps.policy.authoritativeSourceIds.includes(sourceId);
        extracted.push({
          observation: current, sourceId, captureId, authoritative, dimsComparable,
          valueHash: extractedHash,
        });
        if (!existing) {
          const supersede = baseline && baseline.sourceId === current.sourceId
            && canSupersede({ previous: baseline, successor: current })
            ? baseline.id : undefined;
          const conflict = baseline && baseline.sourceId !== current.sourceId ? [baseline.id] : undefined;
          observations.push({ observation: current, supersededBy: supersede, conflictsWith: conflict });
        }
        captures.push({
          capture: {
            id: captureId, fetchedAt, sourceId,
            sourceUrl: canonicalUrl(hit.url), finalUrl: canonicalUrl(fetched.finalUrl),
            outcome: "ok", httpStatus: fetched.status, bodyHash: ids.sha256(fetched.body),
            extractedFieldHashes: extraction.fieldHashes, jobId: request.jobId,
          },
          observationId: current.id,
        });
        attempts.push({
          query, url: hit.url, sourceId, outcome: "ok", relevant: true, accessible: true,
          attributeExtracted: true, dimsComparable,
          observationId: current.id, captureId, valueHash: extractedHash,
          value: typeof current.value === "object" ? null : current.value,
          sourceEffectiveAt: effectiveAt, sourcePublishedAt: publishedAt,
          authoritative, fresh: false,
        });
      }
    }

    // Current evidence is selected by explicit eligibility + source policy,
    // NEVER by search-result order. An authoritative attempt must belong to the
    // observation being compared and have extracted comparable dimensions.
    const eligible = extracted
      .filter((e) => e.authoritative && e.dimsComparable)
      .sort((a, b) => a.observation.id.localeCompare(b.observation.id));
    const current = eligible[0]?.observation
      ?? extracted.sort((a, b) => a.observation.id.localeCompare(b.observation.id))[0]?.observation
      ?? (await this.deps.observations.latestFor(subjectId, request.attribute, dimensions));

    const conflicts = new Set<string>();
    for (const w of observations) for (const id of w.conflictsWith ?? []) conflicts.add(id);

    // Reconcile ALL eligible current observations on matching dimensions as a
    // set. Disagreeing values in different lineages are preserved, never
    // averaged or resolved by result order.
    const dimSignature = (observation: Observation): string =>
      JSON.stringify(normalizeDimensions(observation.dimensions));
    const currentSignature = current ? dimSignature(current) : null;
    const comparableEligible = currentSignature
      ? eligible.filter((e) => dimSignature(e.observation) === currentSignature)
      : [];
    const distinctValues = new Set(comparableEligible.map((e) => e.valueHash));
    const currentConflict = distinctValues.size > 1;
    if (currentConflict) {
      for (const entry of comparableEligible) {
        const other = comparableEligible.find((e) => e.observation.id !== entry.observation.id);
        if (!other) continue;
        conflicts.add(other.observation.id);
        const attempt = attempts.find((a) => a.observationId === entry.observation.id);
        if (attempt) attempt.conflictWith = other.observation.id;
      }
    }

    const decision = decideVerdict({
      entityResolved: true,
      baseline,
      current: current ?? null,
      attempts,
      conflicts: [...conflicts],
      currentConflict,
      now: this.clock.now(),
      policy: this.deps.policy,
    });
    const run = {
      id: `run:${ids.sha256([request.jobId, subjectId, request.attribute].join("|"))}`,
      entity: request.entity.name,
      attribute: request.attribute,
      dimensions,
      queries,
      startedAt,
      completedAt: this.clock.now().toISOString(),
      attempts,
    };
    const outcome: ResearchOutcome = {
      run,
      persisted: false,
      verdict: decision.verdict,
      ...(decision.reason ? { reason: decision.reason } : {}),
      ...(decision.comparison ? { comparison: decision.comparison } : {}),
      baseline: baseline ?? null,
      current: current ?? null,
    };

    return {
      outcome,
      captures,
      commit: async (tx) => {
        for (const write of observations) {
          await this.deps.observations.insertObservation(tx, write.observation, subjectId, {
            ...(write.supersededBy ? {
              supersededBy: {
                previousId: write.supersededBy,
                detectedAt: this.clock.now(),
                researchRunId: run.id,
                reason: "observed value changed",
              },
            } : {}),
            ...(write.conflictsWith ? { conflictsWith: write.conflictsWith } : {}),
          });
        }
        for (const { capture, observationId } of captures) {
          await this.deps.observations.recordCapture(tx, capture, observationId);
        }
        await this.deps.observations.recordRun(tx, outcome);
        outcome.persisted = true;
      },
    };
  }

  /**
   * EXPLICITLY UNCOMMITTED provider-style observation. No Capture, Observation
   * or ResearchRun is persisted; the returned outcome carries persisted:false.
   * Production callers must use ResearchJobHandler / commit(tx) instead.
   */
  async observeUncommitted(request: {
    entity: { id?: string; name: string; type?: string };
    attribute: string;
    dimensions?: Record<string, string>;
    baseline?: Observation | null;
  }): Promise<ResearchOutcome> {
    const prepared = await this.prepare({
      ...request,
      jobId: `uncommitted:${ids.sha256([request.entity.name, request.attribute].join("|"))}`,
    });
    return prepared.outcome;
  }

  private discoverQueries(name: string, attribute: string, dimensions: Record<string, string>): string[] {
    const vocab: Record<string, string> = {
      "pricing.amount": "pricing cost plan",
      "software.version": "latest release version notes",
      "hosting.cost": "hosting pricing region instance",
      "feature.availability": "feature plan availability",
    };
    const dims = Object.values(dimensions).filter(Boolean).join(" ");
    return [
      `"${name}" ${vocab[attribute] ?? attribute} ${dims}`.trim(),
      `${name} ${attribute} ${dims}`.trim(),
    ].slice(0, 2);
  }
}
