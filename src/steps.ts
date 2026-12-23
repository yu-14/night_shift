import { OWNER, STEPS, type Brief, type StepName } from "./agents.js";
import { errorMessage } from "./files.js";
import type { Git } from "./git.js";
import type { GitHub } from "./github.js";
import type { Entry, Ledger } from "./ledger.js";
import type { Log } from "./logger.js";
import type { Notes } from "./notes.js";
import type { Issue, Sonar } from "./sonar.js";

export interface Deps {
  readonly ledger: Ledger;
  readonly log: Log;
  readonly sonar: Sonar;
  readonly git: Pick<Git, "ensureBranch" | "push" | "deleteBranch">;
  readonly github: GitHub;
  readonly fix: (issue: Issue, brief: string) => Promise<void>;
  readonly brief: Brief;
  readonly notes: Notes;
  readonly gateTimeoutMs: number;
  readonly gatePollMs: number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
}

export type Steps = Record<StepName, (runId: string) => Promise<void>>;

export const branchFor = (issue: Issue): string => `night-shift/${issue.key}`;

/**
 * The six steps. Each is safe to run again, because a step interrupted by a kill is repeated.
 * A step that fails records why; the later steps then do nothing and ready-or-close cleans up.
 */
export function createSteps(deps: Deps): Steps {
  const { ledger, log, sonar, git, github } = deps;

  function entryFor(runId: string): Entry {
    const entry = ledger.entry(runId);
    if (!entry) throw new Error(`No ledger entry for run ${runId}`);
    return entry;
  }

  function issueFor(entry: Entry): Issue {
    if (!entry.issue) throw new Error("No issue was picked for this run");
    return entry.issue;
  }

  async function settle(runId: string, status: "fixed" | "skipped" | "failed", reason: string): Promise<void> {
    const entry = entryFor(runId);
    if (entry.issue) {
      try {
        await deps.notes.add(entry.issue.rule, `${status}: ${reason}`);
      } catch (error) {
        log("notes.error", { runId, error: errorMessage(error) });
      }
    }
    ledger.update(runId, { status, reason });
    log("issue.done", { runId, issue: entry.issue?.key, status, reason, pr: entry.prUrl });
  }

  const bodies: Steps = {
    async pick(runId) {
      if (entryFor(runId).issue) return;
      const attempted = ledger.attempted();
      const issue = (await sonar.issues()).find((candidate) => !attempted.has(candidate.key));
      if (!issue) {
        ledger.update(runId, { status: "no-issue", reason: "No eligible SonarQube issue" });
        return;
      }
      let notes: string[] = [];
      try {
        notes = await deps.notes.forRule(issue.rule);
      } catch (error) {
        log("notes.error", { runId, error: errorMessage(error) });
      }
      ledger.update(runId, { issue, brief: await deps.brief(issue, notes) });
      log("issue.picked", { runId, issue: issue.key, rule: issue.rule, file: issue.file, line: issue.line });
    },

    async branch(runId) {
      await git.ensureBranch(branchFor(issueFor(entryFor(runId))));
    },

    async fix(runId) {
      const entry = entryFor(runId);
      const issue = issueFor(entry);
      await git.ensureBranch(branchFor(issue));
      await deps.fix(issue, entry.brief ?? "");
    },

    async "push-and-draft-pr"(runId) {
      const issue = issueFor(entryFor(runId));
      const branch = branchFor(issue);
      await git.push(branch);
      let pr = await github.find(branch);
      if (!pr) {
        await github.createDraft(
          branch,
          `fix: resolve ${issue.rule} in ${issue.file}`,
          [
            `Automated fix by Night Shift for SonarQube issue \`${issue.key}\`.`,
            "",
            `- Rule: ${issue.rule} (${issue.severity})`,
            `- Location: ${issue.file}:${issue.line}`,
            `- Finding: ${issue.message}`,
            "",
            "A human reviews and merges this pull request."
          ].join("\n")
        );
        pr = await github.find(branch);
      }
      if (!pr) throw new Error(`No pull request found for ${branch} after creating it`);
      ledger.update(runId, { prNumber: pr.number, prUrl: pr.url });
      log("pr.draft", { runId, pr: pr.url });
    },

    async "wait-gate"(runId) {
      const entry = entryFor(runId);
      if (entry.gate) return;
      if (entry.prNumber === undefined) throw new Error("No pull request to check");
      const deadline = entry.gateDeadline ?? deps.now() + deps.gateTimeoutMs;
      ledger.update(runId, { gateDeadline: deadline });
      for (;;) {
        try {
          const gate = await sonar.gate(entry.prNumber);
          if (gate !== "PENDING") {
            ledger.update(runId, { gate });
            log("gate.result", { runId, gate });
            return;
          }
        } catch (error) {
          log("gate.poll_error", { runId, error: errorMessage(error) });
        }
        if (deps.now() >= deadline) {
          ledger.update(runId, { gate: "TIMEOUT" });
          log("gate.result", { runId, gate: "TIMEOUT" });
          return;
        }
        await deps.sleep(deps.gatePollMs);
      }
    },

    async "ready-or-close"(runId) {
      const entry = entryFor(runId);
      if (entry.status !== "in_progress") return;
      const issue = entry.issue;
      if (!issue) return settle(runId, "failed", entry.failure ?? "No issue was picked");
      const branch = branchFor(issue);
      const pr = entry.prNumber === undefined ? await github.find(branch) : await github.view(entry.prNumber);
      if (pr) ledger.update(runId, { prNumber: pr.number, prUrl: pr.url });
      if (pr?.state === "MERGED") return settle(runId, "fixed", "Merged");
      if (pr && pr.state === "OPEN" && entry.gate === "OK" && !entry.failure) {
        if (pr.isDraft) await github.ready(pr.number);
        return settle(runId, "fixed", "Quality gate passed; waiting for human approval");
      }
      const reason =
        entry.failure ??
        (entry.gate === "ERROR"
          ? "SonarQube quality gate failed"
          : entry.gate === "TIMEOUT"
            ? "SonarQube analysis did not finish in time"
            : "Pull request was closed");
      if (pr?.state === "OPEN") await github.close(pr.number, `Night Shift: ${reason.slice(0, 500)}`);
      await git.deleteBranch(branch);
      return settle(runId, pr ? "skipped" : "failed", reason);
    }
  };

  const guard = (name: StepName) => async (runId: string): Promise<void> => {
    const entry = entryFor(runId);
    const agent = OWNER[name];
    if (name !== "ready-or-close" && (entry.status !== "in_progress" || entry.failure)) {
      log("step.skipped", { runId, step: name, agent });
      return;
    }
    const previous = STEPS[STEPS.indexOf(name) - 1];
    if (previous && OWNER[previous] !== agent) log("agent.handoff", { runId, from: OWNER[previous], to: agent });
    log("step.start", { runId, step: name, agent });
    try {
      await bodies[name](runId);
    } catch (error) {
      log("step.error", { runId, step: name, agent, error: errorMessage(error) });
      // Cleanup has nowhere to hand a failure to: let the workflow retry it.
      if (name === "ready-or-close") throw error;
      ledger.update(runId, { failure: `${name}: ${errorMessage(error)}` });
      return;
    }
    log("step.end", { runId, step: name, agent });
  };

  return {
    pick: guard("pick"),
    branch: guard("branch"),
    fix: guard("fix"),
    "push-and-draft-pr": guard("push-and-draft-pr"),
    "wait-gate": guard("wait-gate"),
    "ready-or-close": guard("ready-or-close")
  };
}
