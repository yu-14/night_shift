import { spawn } from "node:child_process";

const OUTPUT_LIMIT = 200_000;
const activeGroups = new Set<number>();

export interface ExecOptions {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly onSpawn?: (pid: number) => void;
}

export interface ExecResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

export type Exec = (command: string, args: readonly string[], options?: ExecOptions) => Promise<ExecResult>;

export function killGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

/** Children run in their own process groups, so an interrupted parent must stop them itself. */
export function killActiveChildren(): void {
  for (const pid of activeGroups) killGroup(pid);
}

/** Run a program without a shell; a timeout kills its whole process group. */
export const exec: Exec = (command, args, options = {}) =>
  new Promise((done, fail) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const { pid } = child;
    if (pid !== undefined) {
      activeGroups.add(pid);
      options.onSpawn?.(pid);
    }
    child.stdout.on("data", (chunk) => {
      stdout = (stdout + chunk).slice(-OUTPUT_LIMIT);
    });
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-OUTPUT_LIMIT);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      if (pid !== undefined) killGroup(pid);
    }, options.timeoutMs ?? 120_000);
    const settle = () => {
      clearTimeout(timer);
      if (pid !== undefined) activeGroups.delete(pid);
    };
    child.on("error", (error) => {
      settle();
      fail(error);
    });
    child.on("close", (code) => {
      settle();
      done({ code, stdout, stderr, timedOut });
    });
  });

/** Like `exec`, but a non-zero exit throws with the program's error output. */
export async function checked(run: Exec, command: string, args: readonly string[], options?: ExecOptions): Promise<string> {
  const result = await run(command, args, options);
  if (result.code !== 0) {
    const why = result.timedOut ? "timed out" : `exited ${result.code}: ${result.stderr.trim().slice(-500)}`;
    throw new Error(`${command} ${args.slice(0, 2).join(" ")} ${why}`);
  }
  return result.stdout;
}
