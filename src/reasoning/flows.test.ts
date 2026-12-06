import { test } from "node:test";
import assert from "node:assert/strict";
import { fixedClock } from "../core/clock.js";
import type { StatementWrite } from "../contracts/ports.js";
import type { Episode } from "../contracts/schemas.js";
import { InMemoryEpisodeStore } from "../fakes/memoryEpisodeStore.js";
import { InMemoryEvidenceResolver } from "../fakes/memoryEvidenceResolver.js";
import { InMemoryLifecycleStore } from "../fakes/memoryLifecycleStore.js";
import { InMemoryStatementStore } from "../fakes/memoryStatementStore.js";
import { FakeLLMProvider } from "../fakes/providers.js";
import { StructuredSynthesizer } from "../synthesis/synthesizer.js";
import { runFlow } from "./flows.js";
import { routeQuery } from "./router.js";

const TEXT = "We shortlisted Attio on 3 November.";
const episode: Episode = {
  id: "ep-1", externalId: "ext-1", sessionId: "s", seq: 0, role: "user", text: TEXT,
  occurredAt: "2026-11-03T10:00:00.000Z", precision: "second", tz: "UTC", source: "chat",
  createdAt: "2026-11-03T10:00:00.000Z",
};
const write: StatementWrite = {
  statement: {
    id: "stmt-1", subjectId: "ent:we", predicate: "shortlisted", objectKind: "literal",
    objectValue: "Attio", polarity: "positive", modality: "shortlisted", assertedBy: "user",
    epistemicStatus: "user_asserted", confidence: 0.9, validFrom: null, validTo: null,
    timePrecision: "unknown", validity: "open_ended", recordedAt: "2026-11-03T10:00:00.000Z",
  },
  evidence: [{
    id: "ev:stmt-1", kind: "episode_span", episodeId: "ep-1", messageExternalId: "ext-1",
    spanStart: 0, spanEnd: TEXT.length, quote: TEXT,
  }],
  entities: [{
    id: "ent:we", type: "concept", canonicalName: "We", aliases: [], status: "active",
    createdAt: "2026-11-03T10:00:00.000Z", updatedAt: "2026-11-03T10:00:00.000Z",
  }],
};

test("entity/decision recall flows through the shared executor into a flat result", async () => {
  const episodes = new InMemoryEpisodeStore();
  episodes.seed([episode]);
  const statements = new InMemoryStatementStore(new InMemoryLifecycleStore());
  await statements.insert({}, write);

  const llm = new FakeLLMProvider(() => ({
    text: JSON.stringify({
      claims: [{ text: "shortlisted Attio", evidenceIds: ["ev:stmt-1"] }],
    }),
    model: "fake-planner",
    usage: { inputTokens: 10, outputTokens: 10 },
    finishReason: "stop",
  }));
  const deps = {
    episodes,
    statements,
    retrieval: {} as never,
    resolution: {} as never,
    research: {} as never,
    synthesizer: new StructuredSynthesizer({ provider: llm }),
    evidenceResolver: new InMemoryEvidenceResolver(statements, episodes),
  };
  const question = "Which CRMs did we shortlist?";
  const { execution, result } = await runFlow(routeQuery({ question }), deps, { question });

  assert.equal(result.class, "Q4");
  assert.equal(result.claims.length, 1);
  assert.equal(result.claims[0]!.modality, "shortlisted");
  assert.ok(result.evidence.includes("stmt-1"));
  assert.equal(result.verdict, null);
  assert.equal(result.recalled, null);
  assert.equal(result.partial, false);
  assert.deepEqual(execution.steps.map((s) => s.status), ["ok", "ok"]);
});
