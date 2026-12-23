import { resolve } from "node:path";

/** The only place pull requests may be opened. Deliberately not configurable. */
export const PR_REPO = "yu-14/express";
export const BASE_BRANCH = "master";
export const MODEL = "google:gemini-3.5-flash-lite";

const REQUIRED = [
  "GEMINI_API_KEY",
  "SONAR_TOKEN",
  "SONAR_ORG",
  "SONAR_PROJECT_KEY",
  "TARGET_REPO",
  "GITHUB_TOKEN"
] as const;

export interface Config {
  readonly geminiApiKey: string;
  readonly sonarToken: string;
  readonly sonarOrg: string;
  readonly sonarProjectKey: string;
  readonly targetRepo: string;
  readonly githubToken: string;
  readonly cycleIntervalMs: number;
  readonly runDurationMs: number;
  readonly gateTimeoutMs: number;
  readonly gatePollMs: number;
  readonly fixTimeoutMs: number;
  readonly dryRun: boolean;
  readonly tirionBin: string;
}

function positive(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number`);
  return value;
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const missing = REQUIRED.filter((name) => !env[name]);
  if (missing.length > 0) throw new Error(`Missing required settings: ${missing.join(", ")}`);
  const value = (name: (typeof REQUIRED)[number]): string => env[name] as string;
  return {
    geminiApiKey: value("GEMINI_API_KEY"),
    sonarToken: value("SONAR_TOKEN"),
    sonarOrg: value("SONAR_ORG"),
    sonarProjectKey: value("SONAR_PROJECT_KEY"),
    targetRepo: resolve(value("TARGET_REPO")),
    githubToken: value("GITHUB_TOKEN"),
    cycleIntervalMs: positive(env, "CYCLE_INTERVAL_MINUTES", 30) * 60_000,
    runDurationMs: positive(env, "RUN_DURATION_HOURS", 6) * 3_600_000,
    gateTimeoutMs: positive(env, "GATE_TIMEOUT_MINUTES", 30) * 60_000,
    gatePollMs: positive(env, "GATE_POLL_SECONDS", 30) * 1000,
    fixTimeoutMs: positive(env, "FIX_TIMEOUT_MINUTES", 15) * 60_000,
    dryRun: env.DRY_RUN === "true" || env.DRY_RUN === "1",
    tirionBin: env.TIRION_BIN || "tirion"
  };
}
