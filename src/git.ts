import { BASE_BRANCH } from "./config.js";
import { checked, exec } from "./exec.js";

const UPSTREAM = `origin/${BASE_BRANCH}`;

/** Git operations on the dedicated target clone. Edits are stashed, never discarded. */
export class Git {
  constructor(readonly cwd: string) {}

  private run(...args: string[]): Promise<string> {
    return checked(exec, "git", args, { cwd: this.cwd, timeoutMs: 180_000 });
  }

  async originUrl(): Promise<string> {
    return (await this.run("remote", "get-url", "origin")).trim();
  }

  async hasRemoteBase(): Promise<boolean> {
    return (await this.run("ls-remote", "--heads", "origin", `refs/heads/${BASE_BRANCH}`)).trim() !== "";
  }

  /** Changed and untracked paths, ignoring the fixer's own .tirion folder. */
  async changes(): Promise<string[]> {
    const output = await this.run("status", "--porcelain", "-z", "--no-renames", "--untracked-files=all");
    return output
      .split("\0")
      .filter(Boolean)
      .map((line) => line.slice(3))
      .filter((path) => !path.startsWith(".tirion/"));
  }

  async currentBranch(): Promise<string> {
    return (await this.run("branch", "--show-current")).trim();
  }

  async branchExists(branch: string): Promise<boolean> {
    return (await this.run("branch", "--list", branch)).trim() !== "";
  }

  async stash(label: string): Promise<void> {
    if ((await this.changes()).length === 0) return;
    await this.run("stash", "push", "--include-untracked", "-m", label, "--", ".", ":(exclude).tirion");
  }

  /** Switch to the issue branch, creating it from the freshly fetched base if needed. */
  async ensureBranch(branch: string): Promise<void> {
    if ((await this.currentBranch()) === branch) return;
    await this.stash(`night-shift: before switching to ${branch}`);
    if (await this.branchExists(branch)) {
      await this.run("switch", branch);
      return;
    }
    await this.run("fetch", "origin", BASE_BRANCH);
    await this.run("switch", "-c", branch, "--no-track", UPSTREAM);
  }

  async hasFixCommit(trailer: string): Promise<boolean> {
    const log = await this.run("log", `${UPSTREAM}..HEAD`, "--fixed-strings", `--grep=${trailer}`, "--format=%H");
    return log.trim() !== "";
  }

  /** Turn any commits made on this branch back into staged changes. */
  async uncommit(): Promise<void> {
    const base = (await this.run("merge-base", "HEAD", UPSTREAM)).trim();
    await this.run("reset", "--soft", base);
  }

  async commit(file: string, message: string): Promise<void> {
    await this.run("add", "--", file);
    await this.run("commit", "-m", message);
  }

  async push(branch: string): Promise<void> {
    await this.run("push", "origin", branch);
  }

  /** Remove the issue branch locally and on origin; already absent counts as done. */
  async deleteBranch(branch: string): Promise<void> {
    if (!branch.startsWith("night-shift/")) throw new Error(`Refusing to delete ${branch}`);
    const remote = await this.run("ls-remote", "--heads", "origin", branch);
    if (remote.trim() !== "") await this.run("push", "origin", "--delete", branch);
    if (!(await this.branchExists(branch))) return;
    await this.stash(`night-shift: before deleting ${branch}`);
    if ((await this.currentBranch()) === branch) await this.run("switch", "--detach", UPSTREAM);
    await this.run("branch", "-D", branch);
  }
}
