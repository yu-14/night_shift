import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { readJson, writeAtomic } from "../src/files.js";
import type { GitHub, PullRequest } from "../src/github.js";
import { Ledger } from "../src/ledger.js";
import type { Issue } from "../src/sonar.js";
import { createSteps, type Deps } from "../src/steps.js";
import { createCrew } from "../src/pipeline.js";

export const ISSUE: Issue = { key: "AX1", rule: "javascript:S3504", severity: "MAJOR", file: "lib/a.js", line: 3, message: "Use let or const" };

export type HangAt = "pick" | "branch" | "fix" | "push" | "create" | "gate" | "ready";

export interface FakeOptions {
  readonly hangAt?: HangAt;
  readonly gate?: "OK" | "ERROR" | "PENDING";
  readonly issues?: Issue[];
}

interface Remote {
  branches: string[];
  prs: (PullRequest & { branch: string })[];
}

/** A fake world kept in files, so it survives the death of the process that changed it. */
export function createFakes(dir: string, options: FakeOptions = {}) {
  const remotePath = join(dir, "remote.json");
  const remote = () => readJson<Remote>(remotePath, { branches: [], prs: [] });
  const save = (next: Remote) => writeAtomic(remotePath, JSON.stringify(next));
  const effect = (name: string) => appendFileSync(join(dir, "effects.log"), `${name}\n`);
  const hang = async (at: HangAt) => {
    if (options.hangAt !== at) return;
    effect(`hanging:${at}`);
    await new Promise(() => setInterval(() => {}, 1000));
  };
  const setPr = (number: number, patch: Partial<PullRequest>) => {
    const next = remote();
    next.prs = next.prs.map((pr) => (pr.number === number ? { ...pr, ...patch } : pr));
    save(next);
  };

  const github: GitHub = {
    async find(branch) {
      return remote().prs.find((pr) => pr.branch === branch);
    },
    async createDraft(branch) {
      const next = remote();
      next.prs.push({ branch, number: next.prs.length + 1, url: `https://example.invalid/pull/${next.prs.length + 1}`, state: "OPEN", isDraft: true });
      save(next);
      effect("pr:create");
      await hang("create");
    },
    async view(number) {
      const found = remote().prs.find((pr) => pr.number === number);
      if (!found) throw new Error("no such PR");
      return found;
    },
    async ready(number) {
      setPr(number, { isDraft: false });
      effect("pr:ready");
      await hang("ready");
    },
    async close(number) {
      setPr(number, { state: "CLOSED" });
      effect("pr:close");
    }
  };

  const ledger = new Ledger(join(dir, "ledger.json"));
  const events: { event: string; fields: Record<string, unknown> }[] = [];
  const log = (event: string, fields: Record<string, unknown> = {}) => {
    events.push({ event, fields });
    appendFileSync(join(dir, "events.log"), `${event}\n`);
  };

  const deps: Deps = {
    ledger,
    log,
    sonar: {
      async issues() {
        await hang("pick");
        return options.issues ?? [ISSUE];
      },
      async gate() {
        await hang("gate");
        return options.gate ?? "OK";
      }
    },
    git: {
      async ensureBranch(branch) {
        const next = remote();
        if (!next.branches.includes(branch)) {
          next.branches.push(branch);
          save(next);
          effect("branch:create");
        }
        await hang("branch");
      },
      async push() {
        effect("push");
        await hang("push");
      },
      async deleteBranch(branch) {
        const next = remote();
        next.branches = next.branches.filter((name) => name !== branch);
        save(next);
        effect("branch:delete");
      }
    },
    github,
    async fix() {
      await hang("fix");
      effect("fix:commit");
    },
    async brief() {
      effect("model:call");
      return "use const";
    },
    notes: { add: async () => {}, forRule: async () => [] },
    gateTimeoutMs: 1000,
    gatePollMs: 10,
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
    now: Date.now
  };

  const effects = () => {
    try {
      return readFileSync(join(dir, "effects.log"), "utf8").split("\n").filter(Boolean);
    } catch {
      return [];
    }
  };
  const crew = createCrew({ storePath: join(dir, "runs.json"), ledger, log, steps: createSteps(deps), staleMs: 400 });
  return { crew, deps, ledger, events, effects, remote };
}
