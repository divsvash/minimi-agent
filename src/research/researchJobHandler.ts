import { z } from "zod";
import { ValidationError } from "../core/errors.js";
import type { Observation, EntityType } from "../contracts/schemas.js";
import type { JobHandler, PreparedJob, WorkerJob } from "../jobs/worker.js";
import type { PreparedResearch, ResearchService } from "./service.js";

const ResearchPayloadSchema = z.object({
  entity: z.object({
    id: z.string().optional(),
    name: z.string().min(1),
    type: z.enum(["person", "org", "product", "concept", "place", "event", "team"]).optional() as z.ZodType<EntityType | undefined>,
  }),
  attribute: z.string().min(1),
  dimensions: z.record(z.string()).default({}),
  baseline: z.custom<Observation | null | undefined>(),
});

/** kind="research": provider work in prepare(), durable output only in commit(tx). */
export class ResearchJobHandler<TX extends object> implements JobHandler<TX> {
  readonly kind = "research";

  constructor(private readonly service: ResearchService<TX>) {}

  async prepare(job: WorkerJob): Promise<PreparedJob<TX>> {
    let payload: unknown;
    try {
      payload = JSON.parse(job.payloadJson);
    } catch {
      throw new ValidationError("research job payload is not valid JSON");
    }
    const parsed = ResearchPayloadSchema.safeParse(payload);
    if (!parsed.success) throw new ValidationError("research job payload is invalid", parsed.error.issues);

    const prepared: PreparedResearch<TX> = await this.service.prepare({
      ...parsed.data,
      jobId: job.id,
    });
    return {
      summary: `${prepared.outcome.verdict} research run`,
      commit: (tx) => prepared.commit(tx),
    };
  }
}
