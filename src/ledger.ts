import { readJson, writeAtomic } from "./files.js";
import type { Issue } from "./sonar.js";

export type Status = "in_progress" | "fixed" | "skipped" | "failed" | "no-issue";

export interface Entry {
  status: Status;
  started?: boolean;
  issue?: Issue;
  brief?: string;
  reason?: string;
  prNumber?: number;
  prUrl?: string;
  gateDeadline?: number;
  gate?: "OK" | "ERROR" | "TIMEOUT";
  /** Why an earlier step failed; ready-or-close acts on it. */
  failure?: string;
  updatedAt?: string;
}

export interface LedgerData {
  windowStartedAt?: number;
  lastCycleStartedAt?: number;
  runs: Record<string, Entry>;
  restarts: { at: string; runId: string; step: number }[];
}

/** The record of truth for what was attempted and how it ended. */
export class Ledger {
  constructor(private readonly path: string) {}

  read(): LedgerData {
    return readJson<LedgerData>(this.path, { runs: {}, restarts: [] });
  }

  change(mutate: (data: LedgerData) => void): void {
    const data = this.read();
    mutate(data);
    writeAtomic(this.path, `${JSON.stringify(data, null, 2)}\n`);
  }

  entry(runId: string): Entry | undefined {
    return this.read().runs[runId];
  }

  update(runId: string, patch: Partial<Entry>): void {
    this.change((data) => {
      const current = data.runs[runId] ?? { status: "in_progress" };
      data.runs[runId] = { ...current, ...patch, updatedAt: new Date().toISOString() };
    });
  }

  attempted(): Set<string> {
    return new Set(Object.values(this.read().runs).flatMap((entry) => (entry.issue ? [entry.issue.key] : [])));
  }
}
