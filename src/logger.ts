import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export type Log = (event: string, fields?: Record<string, unknown>) => void;

/** Appends one JSON line per event to runs/<date>.jsonl, masking any secret value. */
export function createLogger(runsDir: string, secrets: readonly string[] = [], now: () => Date = () => new Date()): Log {
  mkdirSync(runsDir, { recursive: true });
  return (event, fields = {}) => {
    const time = now().toISOString();
    let line = JSON.stringify({ time, event, ...fields });
    for (const secret of secrets) {
      if (secret.length >= 6) line = line.replaceAll(secret, "***");
    }
    appendFileSync(join(runsDir, `${time.slice(0, 10)}.jsonl`), `${line}\n`);
    console.log(line);
  };
}
