import { BASE_BRANCH, PR_REPO } from "./config.js";
import { checked, exec, type Exec } from "./exec.js";

export interface PullRequest {
  readonly number: number;
  readonly url: string;
  readonly state: "OPEN" | "CLOSED" | "MERGED";
  readonly isDraft: boolean;
}

export interface GitHub {
  find(branch: string): Promise<PullRequest | undefined>;
  createDraft(branch: string, title: string, body: string): Promise<void>;
  view(prNumber: number): Promise<PullRequest>;
  ready(prNumber: number): Promise<void>;
  close(prNumber: number, comment: string): Promise<void>;
}

const FIELDS = "number,url,state,isDraft";

/** Every `gh` call names the one allowed repository. */
export function createGitHub(token: string, cwd: string, run: Exec = exec): GitHub {
  const gh = (...args: string[]) =>
    checked(run, "gh", [...args, "--repo", PR_REPO], { cwd, env: { ...process.env, GH_TOKEN: token, GH_PROMPT_DISABLED: "1" } });
  return {
    async find(branch) {
      const list = JSON.parse(await gh("pr", "list", "--head", branch, "--state", "all", "--json", FIELDS)) as PullRequest[];
      return list.find((pr) => pr.state === "OPEN") ?? list[0];
    },
    async createDraft(branch, title, body) {
      await gh("pr", "create", "--draft", "--base", BASE_BRANCH, "--head", branch, "--title", title, "--body", body);
    },
    async view(prNumber) {
      return JSON.parse(await gh("pr", "view", String(prNumber), "--json", FIELDS)) as PullRequest;
    },
    async ready(prNumber) {
      await gh("pr", "ready", String(prNumber));
    },
    async close(prNumber, comment) {
      await gh("pr", "close", String(prNumber), "--comment", comment);
    }
  };
}
