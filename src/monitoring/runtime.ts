import { systemClock, type Clock } from "../core/clock.js";
import type { JobHandler } from "../jobs/worker.js";
import type { MonitorStore } from "../contracts/ports.js";
import type { MonitorScheduleHandler, MonitorHandlerDeps, MonitorRunHandler } from "./handlers.js";
import { MonitorRunHandler as RunHandler, MonitorScheduleHandler as ScheduleHandler } from "./handlers.js";
import { monitorScheduleJobKey } from "./lifecycle.js";

export interface MonitoringRuntime<TX extends object> {
  monitors: MonitorStore<TX>;
  handlers: JobHandler<TX>[];
  /** Idempotent durable due scan: enqueue a wake-up per due monitor revision/window. */
  enqueueDue(now?: Date, limit?: number): Promise<number>;
}

/** Wiring only — no timer and no scheduler state outside the ledger/store. */
export function buildMonitoringRuntime<TX extends object>(
  deps: MonitorHandlerDeps<TX>,
  clock: Clock = systemClock,
): MonitoringRuntime<TX> {
  const scheduleHandler: MonitorScheduleHandler<TX> = new ScheduleHandler(deps);
  const runHandler: MonitorRunHandler<TX> = new RunHandler(deps);
  return {
    monitors: deps.monitors,
    handlers: [scheduleHandler, runHandler],
    async enqueueDue(now = clock.now(), limit = 100) {
      const due = await deps.monitors.due(now, limit);
      for (const state of due) {
        await deps.ledger.enqueue(
          "monitor.schedule",
          { monitorId: state.id, revision: state.revision, dueAt: state.nextDueAt },
          monitorScheduleJobKey(state.id, state.revision, state.nextDueAt),
          { nextRunAt: new Date(now.getTime() - 5_000) },
        );
      }
      return due.length;
    },
  };
}
