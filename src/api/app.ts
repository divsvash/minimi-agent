import express from "express";
import { z } from "zod";
import { buildIngestion } from "../ingestion/ingestMessage.js";
import { dayRangeUtc } from "../core/time.js";
import { noopTelemetry, MemoryTelemetry } from "../core/telemetry.js";
import type { ResearchRuntime } from "../research/runtime.js";
import type { ReasoningRuntime } from "../reasoning/runtime.js";
import type { JobLedger } from "../jobs/ledger.js";
import { AnswerRecordSchema } from "../contracts/schemas.js";
import type { Request, Response, NextFunction, RequestHandler } from "express";

/** Express 4 does not forward rejected async handlers to error middleware — wrap them. */
const ah = (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>): RequestHandler =>
  (req, res, next) => void fn(req, res, next).catch(next);

const IngestSchema = z.object({
  messageId: z.string().min(1).max(200).optional(),
  sessionId: z.string().min(1),
  text: z.string().min(1),
  role: z.enum(["user", "assistant", "system", "tool"]).default("user"),
  seq: z.number().int().optional(),
  occurredAt: z.string().datetime().optional(),
  precision: z.enum(["second", "minute", "day", "month", "year", "unknown"]).optional(),
  tz: z.string().min(1).default("UTC"),
  source: z.enum(["chat", "api", "import"]).default("chat"),
});

/** A question goes through planning, execution and fenced answer persistence. */
const ChatRequestSchema = z.object({
  question: z.string().min(1).max(2000),
  tz: z.string().min(1).max(100).default("UTC"),
  entityNames: z.array(z.string().min(1).max(200)).max(16).optional(),
  limits: z.object({
    maxSteps: z.number().int().min(1).max(8).optional(),
    maxResearchCalls: z.number().int().min(0).max(12).optional(),
    deadlineMs: z.number().int().min(1).max(60_000).optional(),
  }).optional(),
});

/** Controlled research enqueue: no client-supplied URLs or crawling targets. */
const ResearchRequestSchema = z.object({
  entity: z.object({
    id: z.string().min(1).max(200).optional(),
    name: z.string().min(1).max(200),
    type: z.enum(["person", "org", "product", "concept", "place", "event", "team"]).optional(),
  }),
  attribute: z.enum(["pricing.amount", "software.version", "hosting.cost", "feature.availability"]),
  dimensions: z.record(z.string().min(1).max(100)).refine(
    (d) => Object.keys(d).length <= 12, "too many dimensions",
  ).default({}),
});

export interface AppDeps {
  driver: import("neo4j-driver").Driver; // ONE shared driver — created in index.ts, closed on shutdown
  telemetry?: MemoryTelemetry;
  /** Optional research runtime. Without it (or without a search key) enqueue is refused. */
  research?: ResearchRuntime;
  /** Immutable answer records + verification lookup. */
  reasoning?: ReasoningRuntime;
  /** Shared ledger; when supplied, job status is exposed for enqueued answers. */
  ledger?: JobLedger;
}

export function createApp(deps: AppDeps) {
  const telemetry = deps.telemetry ?? noopTelemetry;
  const { driver } = deps;
  const { ingestion, episodes, ledger: ingestionLedger } = buildIngestion(driver);
  const ledger = deps.ledger ?? ingestionLedger;

  const app = express();
  app.use(express.json({ limit: "256kb" }));

  app.get("/health", (_req, res) => res.json({ ok: true }));

  /** Ingest one conversational turn. Episode + outbox job commit atomically. */
  app.post("/episodes", ah(async (req, res) => {
    const parsed = IngestSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
    const p = parsed.data;
    const t0 = Date.now();
    const result = await ingestion.ingestMessage({
      ...p,
      occurredAt: p.occurredAt ? new Date(p.occurredAt) : undefined,
    });
    telemetry.incr("ingest.total");
    telemetry.timing("ingest.ms", Date.now() - t0);
    res.status(result.created ? 201 : 200).json(result);
  }));

  /** Verbatim recall for a local calendar day, e.g. /recall?date=2026-11-03&tz=Europe/Lisbon */
  app.get("/recall", ah(async (req, res) => {
    const date = String(req.query.date ?? "");
    const tz = String(req.query.tz ?? "UTC");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      res.status(400).json({ error: "date must be YYYY-MM-DD" });
      return;
    }
    const { from, to } = dayRangeUtc(date, tz);
    const items = await episodes.byOccurredRange(from, to);
    // "interpreted as" echo — mandatory per architecture.md §4/§5
    res.json({
      interpretedAs: { date, tz, fromUtc: from.toISOString(), toUtc: to.toISOString() },
      episodes: items.map((e) => ({
        id: e.id, sessionId: e.sessionId, seq: e.seq, role: e.role, text: e.text,
        occurredAt: e.occurredAt, precision: e.precision,
      })),
    });
  }));

  /** Full-text search over what was said. */
  app.get("/search", ah(async (req, res) => {
    const q = String(req.query.q ?? "");
    if (!q.trim()) {
      res.status(400).json({ error: "q required" });
      return;
    }
    const items = await episodes.search(q);
    res.json({ query: q, episodes: items });
  }));

  /** Read-only research capability status — never claims real-provider quality. */
  app.get("/research/status", (_req, res) => {
    const research = deps.research;
    res.json({
      configured: research?.configured ?? false,
      policyVersion: research?.policyVersion ?? null,
      note: research?.configured
        ? "discovery configured; provider quality not measured"
        : "research disabled: set BRAVE_SEARCH_API_KEY to enable discovery",
    });
  });

  /** Enqueue a bounded, fenced research job for a remembered entity/attribute. */
  app.post("/research", ah(async (req, res) => {
    const research = deps.research;
    if (!research) return res.status(503).json({ error: "research runtime not configured" });
    if (!research.configured) {
      return res.status(503).json({ error: "search provider unavailable", reason: "BRAVE_SEARCH_API_KEY missing" });
    }
    const parsed = ResearchRequestSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
    const result = await research.enqueue(parsed.data);
    res.status(202).json(result);
  }));

  /** Question → plan → execution → grounded answer → fenced durable record. */
  app.post("/chat", ah(async (req, res) => {
    const reasoning = deps.reasoning;
    if (!reasoning) return res.status(503).json({ error: "reasoning runtime not configured" });
    const parsed = ChatRequestSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
    const outcome = await reasoning.answerQuestion(parsed.data);
    res.json(outcome);
  }));

  /** Fenced, immutable answer persistence for manual/imported records. */
  app.post("/answers", ah(async (req, res) => {
    const reasoning = deps.reasoning;
    if (!reasoning) return res.status(503).json({ error: "answer runtime not configured" });
    const parsed = AnswerRecordSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
    res.status(202).json(await reasoning.persist(parsed.data));
  }));

  /** Read the original answer for verification; never edited by later reports. */
  app.get("/answers/:id", ah(async (req, res) => {
    const reasoning = deps.reasoning;
    if (!reasoning) return res.status(503).json({ error: "answer runtime not configured" });
    const record = await reasoning.byId(String(req.params.id));
    if (!record) return res.status(404).json({ error: "answer_not_found" });
    res.json(record);
  }));

  app.get("/answers", ah(async (req, res) => {
    const reasoning = deps.reasoning;
    if (!reasoning) return res.status(503).json({ error: "answer runtime not configured" });
    const question = String(req.query.question ?? "").trim();
    if (!question) return res.status(400).json({ error: "question required" });
    const record = await reasoning.forVerification(question);
    if (!record) return res.status(404).json({ error: "answer_not_found" });
    res.json(record);
  }));

  /** Dead-letter visibility + manual re-drive (ADR-010). */
  app.get("/jobs/dead", ah(async (_req, res) => {
    res.json({ jobs: await ledger.deadJobs() });
  }));
  /** Job status + whether its answer is actually readable, before claiming durability. */
  app.get("/jobs/:id", ah(async (req, res) => {
    const job = await ledger.jobById(req.params.id as string);
    if (!job) return res.status(404).json({ error: "job_not_found" });
    let answerId: string | null = null;
    if (job.kind === "answer") {
      try {
        const payload = JSON.parse(job.payloadJson) as { record?: { id?: string } };
        answerId = payload.record?.id ?? null;
      } catch {
        answerId = null;
      }
    }
    const readable = answerId && deps.reasoning
      ? Boolean(await deps.reasoning.byId(answerId))
      : null;
    res.json({
      id: job.id, kind: job.kind, status: job.status,
      attempts: job.attempts, answerId, answerReadable: readable,
    });
  }));
  app.post("/jobs/:id/redrive", ah(async (req, res) => {
    await ledger.redrive(String(req.params.id));
    res.json({ ok: true });
  }));

  // Final error middleware — unexpected failures become controlled 500s, never unhandled rejections
  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    console.error("unhandled request error:", err);
    if (res.headersSent) return next(err);
    res.status(500).json({ error: "internal_error" });
  });

  return { app };
}
