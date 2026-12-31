import express from "express";
import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { buildIngestion } from "../ingestion/ingestMessage.js";
import { dayRangeUtc } from "../core/time.js";
import { noopTelemetry, MemoryTelemetry } from "../core/telemetry.js";
import type { ResearchRuntime } from "../research/runtime.js";
import type { ReasoningRuntime } from "../reasoning/runtime.js";
import type { JobLedger } from "../jobs/ledger.js";
import { tombstoneEpisode } from "../memory/tombstone.js";
import {
  AnswerRecordSchema, MonitorDefinitionSchema,
} from "../contracts/schemas.js";
import type { MonitoringRuntime } from "../monitoring/runtime.js";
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
  consistency: z.enum(["default", "strong"]).default("default"),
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

const MonitorCreateSchema = MonitorDefinitionSchema
  .omit({ revision: true, kind: true, supersedes: true, createdAt: true })
  .extend({ id: z.string().min(1).max(200).optional() });

const MonitorReviseSchema = MonitorCreateSchema.partial();

const MonitorFreshnessQuerySchema = z.object({
  monitorId: z.string().min(1).optional(),
  subjectId: z.string().min(1),
  attribute: z.string().min(1),
  dimensions: z.string().max(2000).optional(),
});

const parseDimensions = (raw: string | undefined) => {
  if (!raw) return {};
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("dimensions must be a JSON object");
  return Object.fromEntries(Object.entries(parsed).map(([k, v]) => [k, String(v)]));
};

export interface AppDeps {
  driver: import("neo4j-driver").Driver; // ONE shared driver — created in index.ts, closed on shutdown
  telemetry?: MemoryTelemetry;
  /** Optional research runtime. Without it (or without a search key) enqueue is refused. */
  research?: ResearchRuntime;
  /** Immutable answer records + verification lookup. */
  reasoning?: ReasoningRuntime;
  /** Shared ledger; when supplied, job status is exposed for enqueued answers. */
  ledger?: JobLedger;
  /** Slice 9 monitor lifecycle, history and scoped freshness. */
  monitoring?: MonitoringRuntime<import("neo4j-driver").ManagedTransaction>;
}

/** Credential values presented on a request (Bearer, x-api-token, x-admin-token). */
function presentedTokens(req: Request): string[] {
  const auth = String(req.header("authorization") ?? "");
  const bearer = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
  const xApi = String(req.header("x-api-token") ?? "").trim();
  const xAdmin = String(req.header("x-admin-token") ?? "").trim();
  return [bearer, xApi, xAdmin].filter((t) => t.length > 0);
}

/** Constant-time credential comparison (digests are equal-length, so timingSafeEqual applies). */
function tokenEquals(presented: string, required: string): boolean {
  if (!presented || !required) return false;
  const a = createHash("sha256").update(presented).digest();
  const b = createHash("sha256").update(required).digest();
  return timingSafeEqual(a, b);
}

/**
 * General single-tenant API authentication. When API_TOKEN is set, every route
 * except GET / (static service descriptor), GET /live (liveness),
 * GET /health + GET /ready (readiness probes)
 * and GET /jobs/dead/ui (data-free HTML shell; its data still requires auth)
 * requires a matching credential. The admin token is accepted as a superset
 * credential for general routes; API_TOKEN
 * alone never satisfies requireAdmin. When API_TOKEN is unset the API stays
 * open for trusted local use only (index.ts warns at startup).
 */
function requireApiAuth(req: Request, res: Response, next: NextFunction): void {
  const apiToken = String(process.env.API_TOKEN ?? "").trim();
  if (!apiToken) { next(); return; }
  const adminToken = String(process.env.ADMIN_API_TOKEN ?? "").trim();
  const ok = presentedTokens(req).some(
    (t) => tokenEquals(t, apiToken) || tokenEquals(t, adminToken),
  );
  if (ok) { next(); return; }
  res.set("WWW-Authenticate", "Bearer").status(401).json({ error: "unauthorized" });
}

function requireAdmin(req: Request, res: Response): boolean {
  const required = String(process.env.ADMIN_API_TOKEN ?? "").trim();
  if (!required) {
    res.status(503).json({ error: "admin_endpoint_disabled", message: "Set ADMIN_API_TOKEN to enable destructive admin endpoints." });
    return false;
  }
  if (presentedTokens(req).some((t) => tokenEquals(t, required))) return true;
  res.status(401).json({ error: "unauthorized" });
  return false;
}

export function createApp(deps: AppDeps) {
  const telemetry = deps.telemetry ?? noopTelemetry;
  const { driver } = deps;
  const { ingestion, episodes, ledger: ingestionLedger } = buildIngestion(driver);
  const ledger = deps.ledger ?? ingestionLedger;

  const app = express();
  app.use(express.json({ limit: "256kb" }));
  app.use((req, res, next) => {
    if (req.method === "GET" && (req.path === "/" || req.path === "/live" || req.path === "/health" || req.path === "/ready" || req.path === "/jobs/dead/ui")) return next();
    return requireApiAuth(req, res, next);
  });

  // Root descriptor so browsing the service URL doesn't dead-end on the
  // framework-default 404. Static text only — no data, auth-exempt like probes.
  app.get("/", (_req, res) => {
    res.json({ service: "minimi", live: "/live", health: "/health", ready: "/ready" });
  });

  // Liveness: process is up. Readiness (/health, /ready): the Neo4j-backed
  // dead-letter query succeeds — 503 with deadLetters=null (unknown, not 0)
  // when the database is unavailable, so probes never report healthy over a
  // dead store. Success shape is unchanged for existing consumers.
  app.get("/live", (_req, res) => { res.json({ ok: true }); });
  const readiness = ah(async (_req: Request, res: Response) => {
    try {
      const deadLetters = (await ledger.deadJobs()).length;
      res.json({ ok: true, deadLetters, banner: deadLetters > 0 ? "dead_letters_present" : null });
    } catch {
      res.status(503).json({ ok: false, deadLetters: null, banner: "database_unavailable" });
    }
  });
  app.get("/health", readiness);
  app.get("/ready", readiness);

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

  /** Slice 9: durable monitor lifecycle, history and scoped freshness. */
  app.post("/monitors", ah(async (req, res) => {
    const monitoring = deps.monitoring;
    if (!monitoring) return res.status(503).json({ error: "monitoring runtime not configured" });
    const parsed = MonitorCreateSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
    res.status(201).json(await monitoring.create(parsed.data));
  }));

  app.get("/monitors", ah(async (req, res) => {
    const monitoring = deps.monitoring;
    if (!monitoring) return res.status(503).json({ error: "monitoring runtime not configured" });
    const status = z.enum(["active", "paused", "cancelled"]).safeParse(req.query.status);
    if (req.query.status && !status.success) return res.status(400).json({ error: "invalid monitor status" });
    const states = status.success ? await monitoring.list(status.data) : await monitoring.list();
    res.json({ monitors: states });
  }));

  app.get("/monitors/:id", ah(async (req, res) => {
    const monitoring = deps.monitoring;
    if (!monitoring) return res.status(503).json({ error: "monitoring runtime not configured" });
    const state = await monitoring.get(String(req.params.id));
    if (!state) return res.status(404).json({ error: "monitor_not_found" });
    const definition = await monitoring.monitors.revision(state.id, state.revision);
    res.json({ state, definition });
  }));

  app.post("/monitors/:id/revise", ah(async (req, res) => {
    const monitoring = deps.monitoring;
    if (!monitoring) return res.status(503).json({ error: "monitoring runtime not configured" });
    const parsed = MonitorReviseSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
    res.json(await monitoring.revise(String(req.params.id), parsed.data));
  }));

  for (const action of ["pause", "resume", "cancel"] as const) {
    app.post(`/monitors/:id/${action}`, ah(async (req, res) => {
      const monitoring = deps.monitoring;
      if (!monitoring) return res.status(503).json({ error: "monitoring runtime not configured" });
      const status = action === "pause" ? "paused" : action === "resume" ? "active" : "cancelled";
      res.json({ state: await monitoring.transition(String(req.params.id), status) });
    }));
  }

  app.get("/monitors/:id/runs", ah(async (req, res) => {
    const monitoring = deps.monitoring;
    if (!monitoring) return res.status(503).json({ error: "monitoring runtime not configured" });
    res.json({ runs: await monitoring.history(String(req.params.id), Number(req.query.limit ?? 50)) });
  }));
  app.get("/monitors/:id/latest", ah(async (req, res) => {
    const monitoring = deps.monitoring;
    if (!monitoring) return res.status(503).json({ error: "monitoring runtime not configured" });
    const run = await monitoring.latest(String(req.params.id));
    if (!run) return res.status(404).json({ error: "monitor_run_not_found" });
    res.json(run);
  }));
  app.get("/monitors/:id/changes", ah(async (req, res) => {
    const monitoring = deps.monitoring;
    if (!monitoring) return res.status(503).json({ error: "monitoring runtime not configured" });
    res.json({ changes: await monitoring.changes(String(req.params.id), Number(req.query.limit ?? 50)) });
  }));

  app.get("/freshness", ah(async (req, res) => {
    const monitoring = deps.monitoring;
    if (!monitoring) return res.status(503).json({ error: "monitoring runtime not configured" });
    let dimensions: Record<string, string>;
    try { dimensions = parseDimensions(String(req.query.dimensions ?? "")); }
    catch { return res.status(400).json({ error: "dimensions must be a JSON object" }); }
    const parsed = MonitorFreshnessQuerySchema.safeParse({
      ...(req.query.monitorId ? { monitorId: String(req.query.monitorId) } : {}),
      subjectId: String(req.query.subjectId ?? ""),
      attribute: String(req.query.attribute ?? ""),
    });
    if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
    const freshness = await monitoring.freshness({ ...parsed.data, dimensions });
    if (!freshness) return res.status(404).json({ error: "monitor_fact_not_found" });
    res.json(freshness);
  }));

  /** Dead-letter visibility + manual re-drive (ADR-010). */
  app.get("/jobs/dead", ah(async (_req, res) => {
    const jobs = await ledger.deadJobs();
    res.json({ jobs, deadLetterCount: jobs.length, banner: jobs.length > 0 ? "dead_letters_present" : null });
  }));

  /** Minimal dead-letter UI/banner (Slice 11). No external assets. */
  app.get("/jobs/dead/ui", ah(async (_req, res) => {
    res.type("html").send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Minimi Dead Letters</title>
<style>
body{font-family:system-ui,sans-serif;margin:24px;line-height:1.4;background:#fafaf8;color:#1f1f1d}
.banner{padding:12px 14px;border-radius:8px;background:#fff3cd;border:1px solid #e6d28a;margin-bottom:16px}
.ok{background:#eef8ee;border-color:#b9dbb9}
table{border-collapse:collapse;width:100%;background:#fff} th,td{border:1px solid #ddd;padding:8px;text-align:left;vertical-align:top;font-size:14px}
button{padding:6px 10px;cursor:pointer} pre{white-space:pre-wrap;word-break:break-word;margin:0}
.muted{color:#666}
</style></head><body>
<h1>Dead-letter jobs</h1>
<div id="banner" class="banner">Loading...</div>
<p class="muted">Manual redrive uses the existing fenced ledger redrive path. Refresh after redrive.</p>
<div id="root">Loading...</div>
<script>
async function load(){
  let token = sessionStorage.getItem('minimi_admin_token') || '';
  let r = await fetch('/jobs/dead', {headers: token ? {'x-admin-token': token} : {}});
  if(r.status===401){
    token = prompt('API token:') || '';
    if(token){ sessionStorage.setItem('minimi_admin_token', token); r = await fetch('/jobs/dead', {headers: {'x-admin-token': token}}); }
  }
  const data = await r.json();
  const jobs = data.jobs || [];
  const b = document.getElementById('banner');
  if(jobs.length===0){ b.className='banner ok'; b.textContent='No dead-letter jobs.'; }
  else { b.className='banner'; b.textContent = jobs.length + ' dead-letter job(s) require attention.'; }
  const root = document.getElementById('root');
  if(jobs.length===0){ root.innerHTML='<p class="muted">Empty.</p>'; return; }
  root.innerHTML = '<table><thead><tr><th>ID</th><th>Kind</th><th>Attempts</th><th>Error</th><th>Action</th></tr></thead><tbody>'
    + jobs.map(j => '<tr><td><code>'+esc(j.id)+'</code></td><td>'+esc(j.kind)+'</td><td>'+esc(String(j.attempts??''))+'</td><td><pre>'+esc(String(j.lastError??''))+'</pre></td><td><button onclick="redrive(\\''+escAttr(j.id)+'\\')">Redrive</button></td></tr>').join('')
    + '</tbody></table>';
}
async function redrive(id){
  if(!confirm('Redrive job '+id+'?')) return;
  let token = sessionStorage.getItem('minimi_admin_token') || '';
  if(!token){ token = prompt('Admin token (x-admin-token):') || ''; if(token) sessionStorage.setItem('minimi_admin_token', token); }
  const r = await fetch('/jobs/'+encodeURIComponent(id)+'/redrive', {method:'POST', headers: token ? {'x-admin-token': token} : {}});
  const t = await r.text();
  if(r.status===401 || r.status===503){ sessionStorage.removeItem('minimi_admin_token'); }
  alert(r.ok ? 'Redrived: '+t : 'Error: '+t);
  load();
}
function esc(s){ return String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;'); }
function escAttr(s){ return esc(s).replaceAll("'","&#39;"); }
load().catch(e=>{ document.getElementById('banner').textContent='Failed to load: '+e; });
</script></body></html>`);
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
    if (!requireAdmin(req, res)) return;
    await ledger.redrive(String(req.params.id));
    res.json({ ok: true });
  }));

  /** GDPR-style tombstone/redaction (Slice 11). Destructive privacy operation; requires ADMIN_API_TOKEN. */
  app.post("/episodes/:id/tombstone", ah(async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const reason = typeof (req.body as any)?.reason === "string" && (req.body as any).reason.trim() ? String((req.body as any).reason) : "privacy_request";
    const result = await tombstoneEpisode(driver, { episodeId: String(req.params.id), reason });
    res.json(result);
  }));

  // Final error middleware — unexpected failures become controlled 500s, never unhandled rejections
  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    console.error("unhandled request error:", err);
    if (res.headersSent) return next(err);
    res.status(500).json({ error: "internal_error" });
  });

  return { app };
}
