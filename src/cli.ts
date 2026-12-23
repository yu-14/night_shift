#!/usr/bin/env node
import { existsSync } from "node:fs";
import { join } from "node:path";

import { GATEKEEPER, REPORTER, createScout } from "./agents.js";
import { loadConfig, type Config } from "./config.js";
import { killActiveChildren } from "./exec.js";
import { errorMessage } from "./files.js";
import { createFixer } from "./fixer.js";
import { Git } from "./git.js";
import { createGitHub } from "./github.js";
import { Ledger } from "./ledger.js";
import { acquireLock } from "./lock.js";
import { createLogger } from "./logger.js";
import { createNotes } from "./notes.js";
import { createCrew } from "./pipeline.js";
import { checkTarget } from "./preflight.js";
import { writeReport } from "./report.js";
import { runSchedule } from "./scheduler.js";
import { createSonar, type Sonar } from "./sonar.js";
import { createSteps } from "./steps.js";

/** Read Sonar only and show what would be picked. Nothing local or remote is changed. */
async function dryRun(sonar: Sonar, ledger: Ledger): Promise<void> {
  const attempted = ledger.attempted();
  const issues = (await sonar.issues()).filter((issue) => !attempted.has(issue.key));
  console.log(`${issues.length} eligible issue(s).`);
  console.log(issues[0] ? `Next pick: ${JSON.stringify(issues[0], null, 2)}` : "Nothing to pick.");
}

async function main(command: string): Promise<void> {
  if (!["run", "once", "resume", "dry-run"].includes(command)) throw new Error("Usage: cli.js run | once | resume | dry-run");
  if (existsSync(".env")) process.loadEnvFile(".env");
  const config: Config = loadConfig(process.env);
  const stateDir = join(process.cwd(), "state");
  const ledger = new Ledger(join(stateDir, "ledger.json"));
  const sonar = createSonar({ token: config.sonarToken, org: config.sonarOrg, projectKey: config.sonarProjectKey });
  if (command === "dry-run" || config.dryRun) return dryRun(sonar, ledger);

  const release = acquireLock(join(stateDir, "lock"));
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      killActiveChildren();
      release();
      process.exit(signal === "SIGINT" ? 130 : 143);
    });
  }

  try {
    const runsDir = join(process.cwd(), "runs");
    const log = createLogger(runsDir, [config.geminiApiKey, config.sonarToken, config.githubToken]);
    const git = new Git(config.targetRepo);
    await checkTarget(git, ledger);
    const github = createGitHub(config.githubToken, config.targetRepo);
    const steps = createSteps({
      ledger,
      log,
      sonar,
      git,
      github,
      fix: createFixer({
        git,
        tirionBin: config.tirionBin,
        timeoutMs: config.fixTimeoutMs,
        pidFile: join(stateDir, "tirion.pid.json")
      }),
      brief: createScout({ apiKey: config.geminiApiKey, log }),
      notes: createNotes(join(stateDir, "memory.json")),
      gateTimeoutMs: config.gateTimeoutMs,
      gatePollMs: config.gatePollMs,
      sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
      now: Date.now
    });
    const crew = createCrew({ storePath: join(stateDir, "runs.json"), ledger, log, steps });
    const report = () => writeReport(join(runsDir, "morning-report.md"), ledger, github);
    const cycle = async () => {
      try {
        await crew.cycle();
      } finally {
        log("agent.handoff", { from: GATEKEEPER.id, to: REPORTER.id });
        await report();
      }
    };

    await crew.resumePending();
    await report();
    if (command === "once") await cycle();
    else if (command === "run") {
      await runSchedule({
        ledger,
        log,
        intervalMs: config.cycleIntervalMs,
        durationMs: config.runDurationMs,
        cycle
      });
    }
  } finally {
    release();
  }
}

main(process.argv[2] ?? "run").catch((error: unknown) => {
  console.error(errorMessage(error));
  process.exitCode = 1;
});
