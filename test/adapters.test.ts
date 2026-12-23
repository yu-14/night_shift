import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { createScout, templateBrief } from "../src/agents.js";
import { loadConfig } from "../src/config.js";
import { checked, exec, type Exec } from "../src/exec.js";
import { childEnv, createFixer } from "../src/fixer.js";
import { Git } from "../src/git.js";
import { createGitHub } from "../src/github.js";
import { Ledger } from "../src/ledger.js";
import { createNotes } from "../src/notes.js";
import { checkTarget } from "../src/preflight.js";
import { runSchedule } from "../src/scheduler.js";
import { createSonar, toSafeIssue, type RawIssue } from "../src/sonar.js";
import { ISSUE } from "./fakes.js";

const temp = () => mkdtempSync(join(tmpdir(), "night-shift-"));
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const RAW: RawIssue = { key: "k", rule: "js:S1", severity: "MINOR", type: "CODE_SMELL", component: "proj:lib/a.js", line: 2, message: "m" };

test("only minor or major single-file code smells are safe", () => {
  assert.equal(toSafeIssue(RAW)?.file, "lib/a.js");
  assert.equal(toSafeIssue({ ...RAW, type: "BUG" }), undefined);
  assert.equal(toSafeIssue({ ...RAW, severity: "CRITICAL" }), undefined);
  assert.equal(toSafeIssue({ ...RAW, line: undefined }), undefined);
  assert.equal(toSafeIssue({ ...RAW, component: "proj:../x.js" }), undefined);
  assert.equal(toSafeIssue({ ...RAW, flows: [{ locations: [{ component: "proj:lib/b.js" }] }] }), undefined);
});

test("Sonar calls back off on 429, and an unanalysed PR is pending", async () => {
  const replies = [json({}, 429, { "retry-after": "2" }), json({ issues: [RAW] }), json({}, 404), json({ projectStatus: { status: "NONE" } })];
  const waits: number[] = [];
  const sonar = createSonar({ token: "t", org: "o", projectKey: "p", fetch: async () => replies.shift()!, sleep: async (ms) => void waits.push(ms) });
  assert.equal((await sonar.issues()).length, 1);
  assert.deepEqual(waits, [2000]);
  assert.equal(await sonar.gate(1), "PENDING");
  assert.equal(await sonar.gate(1), "PENDING");
});

const RETRY = { maxRetries: 2, baseDelayMs: 1, maxDelayMs: 5 };
/** The runtime streams, so the fake answers with server-sent events. */
const completion = () => {
  const chunk = { id: "c", choices: [{ index: 0, finish_reason: "stop", delta: { role: "assistant", content: "Use const." } }] };
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
};

test("the Scout retries a 429 and uses the model's brief", async () => {
  let calls = 0;
  const brief = createScout({
    apiKey: "test-key",
    log: () => {},
    retry: RETRY,
    fetch: async () => (++calls < 3 ? json({ error: { message: "rate limited" } }, 429) : completion())
  });
  assert.equal(await brief(ISSUE, []), "Use const.");
  assert.equal(calls, 3);
});

test("the Scout falls back to a template when the model stays rate limited", async () => {
  let calls = 0;
  const brief = createScout({
    apiKey: "test-key",
    log: () => {},
    retry: RETRY,
    fetch: async () => (++calls, json({ error: { message: "rate limited" } }, 429))
  });
  assert.equal(await brief(ISSUE, []), templateBrief(ISSUE));
  assert.equal(calls, 3);
});

test("outcome notes are kept per rule across restarts", async () => {
  const path = join(temp(), "memory.json");
  await createNotes(path).add("js:S1", "skipped: gate failed");
  assert.deepEqual(await createNotes(path).forRule("js:S1"), ["skipped: gate failed"]);
  assert.deepEqual(await createNotes(path).forRule("js:S2"), []);
});

test("every gh call is pinned to yu-14/express and PRs are drafts against master", async () => {
  const calls: (readonly string[])[] = [];
  const run: Exec = async (_command, args) => {
    calls.push(args);
    return { code: 0, stdout: "[]", stderr: "", timedOut: false };
  };
  const github = createGitHub("token", ".", run);
  await github.find("night-shift/x");
  await github.createDraft("night-shift/x", "title", "body");
  await github.ready(1);
  await github.close(1, "why");
  for (const args of calls) assert.deepEqual(args.slice(-2), ["--repo", "yu-14/express"]);
  assert.deepEqual(calls[1]?.slice(0, 5), ["pr", "create", "--draft", "--base", "master"]);
});

test("missing settings are reported by name only, and secrets are kept from the fixer", () => {
  assert.throws(() => loadConfig({ SONAR_TOKEN: "secret-value" }), (error: Error) => {
    assert.match(error.message, /GEMINI_API_KEY/);
    assert.doesNotMatch(error.message, /secret-value/);
    return true;
  });
  assert.deepEqual(childEnv({ PATH: "/bin", SONAR_TOKEN: "a", GITHUB_TOKEN: "b", GEMINI_API_KEY: "c" }), { PATH: "/bin" });
});

test("startup refuses another repository or a dirty clone", async () => {
  const ledger = new Ledger(join(temp(), "ledger.json"));
  const git = (url: string, changes: string[], hasBase = true) => ({
    originUrl: async () => url,
    hasRemoteBase: async () => hasBase,
    changes: async () => changes
  });
  await assert.rejects(checkTarget(git("https://github.com/yu-14/express", [], false), ledger), /no master branch/);
  await checkTarget(git("git@github.com:yu-14/express.git", []), ledger);
  await assert.rejects(checkTarget(git("https://github.com/expressjs/express.git", []), ledger), /origin must be/);
  await assert.rejects(checkTarget(git("https://github.com/yu-14/express", ["a.js"]), ledger), /uncommitted/);
});

test("a 6 hour window at 30 minutes runs 13 cycles, and a restart adds none", async () => {
  const ledger = new Ledger(join(temp(), "ledger.json"));
  let clock = 1_000_000;
  let cycles = 0;
  const run = (stopAfter: number) =>
    runSchedule({
      ledger,
      log: () => {},
      intervalMs: 1_800_000,
      durationMs: 21_600_000,
      now: () => clock,
      sleep: async (ms) => {
        if (cycles === stopAfter) throw new Error("killed");
        clock += ms;
      },
      cycle: async () => void (cycles += 1)
    });
  await assert.rejects(run(4), /killed/);
  await run(Number.POSITIVE_INFINITY);
  assert.equal(cycles, 13);
});

/** A clone with an origin, and a shell script standing in for tirion. */
async function repository(script: string) {
  const root = temp();
  const work = join(root, "work");
  const git = (...args: string[]) => checked(exec, "git", args, { cwd: root });
  const identify = async (dir: string) => {
    await git("-C", dir, "config", "user.email", "test@example.invalid");
    await git("-C", dir, "config", "user.name", "test");
    await git("-C", dir, "config", "commit.gpgsign", "false");
  };
  // Seed the origin and clone it: no push, which some sandboxed temp directories refuse.
  await git("init", "-q", "-b", "master", "origin");
  await identify("origin");
  writeFileSync(join(root, "origin", "a.js"), "var x = 1;\n");
  writeFileSync(join(root, "origin", "b.js"), "b\n");
  await git("-C", "origin", "add", ".");
  await git("-C", "origin", "commit", "-qm", "init");
  await git("clone", "-q", "--no-hardlinks", "origin", "work");
  await identify("work");
  const bin = join(root, "tirion");
  writeFileSync(bin, `#!/bin/sh\n${script}\n`);
  chmodSync(bin, 0o755);
  const repo = new Git(work);
  await repo.ensureBranch("night-shift/AX1");
  const fix = createFixer({ git: repo, tirionBin: bin, timeoutMs: 2000, pidFile: join(root, "pid.json") });
  const commits = async () => (await git("-C", "work", "rev-list", "--count", "origin/master..HEAD")).trim();
  return { repo, commits, fix: () => fix({ ...ISSUE, file: "a.js" }, "brief") };
}

test("the fixer commits once, even when run again or when tirion commits itself", async () => {
  const { fix, commits } = await repository("echo 'const x = 1;' > a.js; git commit -qam own");
  await fix();
  await fix();
  assert.equal(await commits(), "1");
});

for (const [name, script, reason] of [
  ["no change", "true", /made no change/],
  ["a change to another file", "echo 1 > a.js; echo 2 > b.js", /other than a.js/],
  ["a timeout", "echo 1 > a.js; sleep 30", /timed out/],
  ["a failing exit", "echo 1 > a.js; exit 1", /exited 1/]
] as const) {
  test(`the fixer rejects ${name} and leaves a clean tree`, async () => {
    const { fix, commits, repo } = await repository(script);
    await assert.rejects(fix(), reason);
    assert.equal(await commits(), "0");
    assert.deepEqual(await repo.changes(), []);
  });
}
