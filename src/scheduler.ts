import type { Ledger } from "./ledger.js";
import type { Log } from "./logger.js";

export interface ScheduleOptions {
  readonly ledger: Ledger;
  readonly log: Log;
  readonly intervalMs: number;
  readonly durationMs: number;
  readonly cycle: () => Promise<void>;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

/**
 * Start a cycle every interval until one starts at or after the end of the window.
 * The window and last start are saved, so a restart neither resets the clock nor adds a cycle.
 */
export async function runSchedule(options: ScheduleOptions): Promise<void> {
  const { ledger, log, intervalMs, durationMs, cycle } = options;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));

  const saved = ledger.read().windowStartedAt;
  const resumed = saved !== undefined && now() <= saved + durationMs + intervalMs;
  const start = resumed ? saved : now();
  ledger.change((data) => {
    data.windowStartedAt = start;
    if (!resumed) delete data.lastCycleStartedAt;
  });
  log("window.start", { startedAt: new Date(start).toISOString(), resumed });

  for (;;) {
    const last = ledger.read().lastCycleStartedAt;
    if (last !== undefined && last >= start + durationMs) break;
    if (last !== undefined) await sleep(Math.max(0, last + intervalMs - now()));
    ledger.change((data) => {
      data.lastCycleStartedAt = now();
    });
    try {
      await cycle();
    } catch (error) {
      log("cycle.error", { error: error instanceof Error ? error.message : String(error) });
    }
  }

  ledger.change((data) => {
    delete data.windowStartedAt;
    delete data.lastCycleStartedAt;
  });
  log("window.end");
}
