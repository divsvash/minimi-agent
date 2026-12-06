import { z } from "zod";
import { ValidationError } from "../core/errors.js";
import { AnswerRecordSchema } from "../contracts/schemas.js";
import type { AnswerStore } from "../contracts/ports.js";
import type { JobHandler, PreparedJob, WorkerJob } from "../jobs/worker.js";

/** kind="answer": the original answer is written immutably inside the fence. */
export class AnswerJobHandler<TX extends object> implements JobHandler<TX> {
  readonly kind = "answer";

  constructor(private readonly answers: AnswerStore<TX>) {}

  async prepare(job: WorkerJob): Promise<PreparedJob<TX>> {
    let payload: unknown;
    try {
      payload = JSON.parse(job.payloadJson);
    } catch {
      throw new ValidationError("answer job payload is not valid JSON");
    }
    const parsed = z.object({ record: AnswerRecordSchema }).safeParse(payload);
    if (!parsed.success) throw new ValidationError("answer job payload is invalid", parsed.error.issues);
    const record = parsed.data.record;
    return {
      summary: `answer ${record.id} recorded`,
      commit: async (tx) => { await this.answers.insert(tx, record); },
    };
  }
}
