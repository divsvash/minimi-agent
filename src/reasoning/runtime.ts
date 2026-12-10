import type { Driver, ManagedTransaction } from "neo4j-driver";
import { ids } from "../core/ids.js";
import type { JobLedger } from "../jobs/ledger.js";
import type { AnswerRecord } from "../contracts/schemas.js";
import { Neo4jAnswerStore } from "../memory/answerStore.js";
import { AnswerJobHandler } from "./answerJobHandler.js";

export interface ReasoningRuntime {
  answers: Neo4jAnswerStore;
  answerHandler: AnswerJobHandler<ManagedTransaction>;
  /** Every answer is persisted through the same fenced ledger as research output. */
  persist(record: AnswerRecord): Promise<{ jobId: string; idempotencyKey: string }>;
  byId(id: string): Promise<AnswerRecord | null>;
  /** Immutable original answer used as the baseline for verification. */
  forVerification(question: string): Promise<AnswerRecord | null>;
}

/** Production wiring for immutable historical answers on the shared driver/ledger. */
export function buildReasoningRuntime(
  driver: Driver,
  ledger: JobLedger,
): ReasoningRuntime {
  const answers = new Neo4jAnswerStore(driver);
  const answerHandler = new AnswerJobHandler(answers);
  return {
    answers,
    answerHandler,
    async persist(record) {
      const idempotencyKey = `answer:${record.id}`;
      const jobId = await ledger.enqueue("answer", { record }, idempotencyKey);
      return { jobId, idempotencyKey };
    },
    byId: (id) => answers.byId(id),
    async forVerification(question) {
      const found = await answers.byQuestion(question);
      return found[0] ?? null;
    },
  };
}

/** Deterministic answer id: repeated identical requests resolve to one record. */
export const answerId = (question: string, answeredAt: string, planHash: string): string =>
  `ans:${ids.sha256([question, answeredAt, planHash].join("|"))}`;
