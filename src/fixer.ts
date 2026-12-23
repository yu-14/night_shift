import { readFileSync, rmSync } from "node:fs";

import { exec, killGroup } from "./exec.js";
import { readJson, writeAtomic } from "./files.js";
import type { Git } from "./git.js";
import type { Issue } from "./sonar.js";

const SECRETS = ["GEMINI_API_KEY", "SONAR_TOKEN", "GITHUB_TOKEN", "GH_TOKEN"];

export interface FixerOptions {
  readonly git: Git;
  readonly tirionBin: string;
  readonly timeoutMs: number;
  /** Remembers the running child, so a restarted crew can stop it. */
  readonly pidFile: string;
}

export function fixInstruction(issue: Issue, brief: string): string {
  return [
    `Fix SonarQube rule ${issue.rule} in ${issue.file} at line ${issue.line}: ${issue.message}`,
    `Change only ${issue.file}. Keep behaviour identical. Do not commit, push or create other files.`,
    `Guidance: ${brief}`
  ].join("\n");
}

export function childEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !SECRETS.includes(name)));
}

/** Stop a fixer left running by a killed crew, checking first that the pid is still that program. */
function stopLeftover(pidFile: string): void {
  const saved = readJson<{ pid: number; command: string } | null>(pidFile, null);
  if (!saved) return;
  try {
    if (readFileSync(`/proc/${saved.pid}/cmdline`, "utf8").includes(saved.command)) killGroup(saved.pid);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  rmSync(pidFile, { force: true });
}

export function createFixer(options: FixerOptions) {
  const { git, pidFile, tirionBin, timeoutMs } = options;
  return async (issue: Issue, brief: string): Promise<void> => {
    stopLeftover(pidFile);
    const trailer = `Night-Shift-Issue: ${issue.key}`;
    if (await git.hasFixCommit(trailer)) return;
    await git.uncommit();
    await git.stash(`night-shift: partial fix of ${issue.key}`);

    const result = await exec(tirionBin, ["--prompt", fixInstruction(issue, brief)], {
      cwd: git.cwd,
      env: childEnv(process.env),
      timeoutMs,
      onSpawn: (pid) => writeAtomic(pidFile, JSON.stringify({ pid, command: tirionBin }))
    });
    rmSync(pidFile, { force: true });
    await git.uncommit();

    const changed = await git.changes();
    const reject = async (why: string): Promise<never> => {
      await git.stash(`night-shift: rejected fix of ${issue.key}`);
      throw new Error(why);
    };
    if (result.timedOut) return reject(`tirion timed out after ${timeoutMs / 60_000} minutes`);
    if (result.code !== 0) return reject(`tirion exited ${result.code}: ${result.stderr.trim().slice(-300)}`);
    if (changed.length === 0) return reject("tirion made no change");
    const outside = changed.filter((path) => path !== issue.file);
    if (outside.length > 0) return reject(`tirion changed files other than ${issue.file}: ${outside.join(", ")}`);
    await git.commit(issue.file, `fix: resolve ${issue.rule} in ${issue.file}\n\n${trailer}`);
  };
}
