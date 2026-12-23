import { writeAtomic } from "./files.js";
import type { GitHub } from "./github.js";
import type { Entry, Ledger } from "./ledger.js";

const cell = (text: string): string => text.replace(/\s+/g, " ").replaceAll("|", "/").slice(0, 200);

function table(entries: readonly Entry[]): string[] {
  if (entries.length === 0) return ["None."];
  return [
    "| Issue | Rule | File | PR | Note |",
    "|---|---|---|---|---|",
    ...entries.map((entry) => {
      const { issue } = entry;
      const where = issue ? `${issue.file}:${issue.line}` : "-";
      return `| ${issue?.key ?? "-"} | ${issue?.rule ?? "-"} | ${cell(where)} | ${entry.prUrl ?? "-"} | ${cell(entry.reason ?? "")} |`;
    })
  ];
}

/** The Reporter: a templated morning report, rebuilt from the ledger after every cycle. */
export async function writeReport(path: string, ledger: Ledger, github: Pick<GitHub, "view">): Promise<void> {
  const data = ledger.read();
  const entries = Object.values(data.runs);
  const withStatus = (status: Entry["status"]) => entries.filter((entry) => entry.status === status);

  const waiting: string[] = [];
  for (const entry of withStatus("fixed")) {
    if (entry.prNumber === undefined) continue;
    try {
      if ((await github.view(entry.prNumber)).state === "OPEN") waiting.push(`- ${entry.prUrl}`);
    } catch {
      waiting.push(`- ${entry.prUrl} (current state could not be checked)`);
    }
  }

  const lines = [
    "# Night Shift morning report",
    "",
    `Updated ${new Date().toISOString()}`,
    "",
    "## PRs waiting for human approval",
    "",
    ...(waiting.length > 0 ? waiting : ["None."]),
    "",
    `## Fixed (${withStatus("fixed").length})`,
    "",
    ...table(withStatus("fixed")),
    "",
    `## Skipped (${withStatus("skipped").length})`,
    "",
    ...table(withStatus("skipped")),
    "",
    `## Failed (${withStatus("failed").length})`,
    "",
    ...table(withStatus("failed")),
    "",
    `## Restarts detected (${data.restarts.length})`,
    "",
    ...(data.restarts.length > 0
      ? data.restarts.map((restart) => `- ${restart.at}: run ${restart.runId} resumed from step ${restart.step}`)
      : ["None."]),
    "",
    `Cycles with no eligible issue: ${withStatus("no-issue").length}`,
    ""
  ];
  writeAtomic(path, lines.join("\n"));
}
