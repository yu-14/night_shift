import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { writeReport } from "../src/report.js";
import { createSteps } from "../src/steps.js";
import { ISSUE, createFakes } from "./fakes.js";

const temp = () => mkdtempSync(join(tmpdir(), "night-shift-"));
const only = (fakes: ReturnType<typeof createFakes>) => Object.values(fakes.ledger.read().runs)[0]!;

test("a passing gate leaves a ready PR and reports it as waiting for a human", async () => {
  const dir = temp();
  const fakes = createFakes(dir);
  await fakes.crew.cycle();
  assert.equal(only(fakes).status, "fixed");
  assert.equal(fakes.remote().prs[0]?.isDraft, false);
  await writeReport(join(dir, "report.md"), fakes.ledger, fakes.deps.github);
  const report = readFileSync(join(dir, "report.md"), "utf8");
  assert.match(report, /waiting for human approval\n\n- https:\/\/example.invalid\/pull\/1/);
});

for (const [gate, reason] of [
  ["ERROR", /quality gate failed/],
  ["PENDING", /did not finish in time/]
] as const) {
  test(`a ${gate} gate closes the PR, deletes the branch and skips the issue`, async () => {
    const fakes = createFakes(temp(), { gate });
    await fakes.crew.cycle();
    assert.equal(only(fakes).status, "skipped");
    assert.match(only(fakes).reason!, reason);
    assert.equal(fakes.remote().prs[0]?.state, "CLOSED");
    assert.deepEqual(fakes.remote().branches, []);
  });
}

test("the gate deadline saved before a restart still applies", async () => {
  const fakes = createFakes(temp(), { gate: "PENDING" });
  fakes.ledger.update("r1", { issue: ISSUE, prNumber: 1, gateDeadline: Date.now() - 1 });
  let slept = 0;
  const steps = createSteps({ ...fakes.deps, gateTimeoutMs: 3_600_000, sleep: async () => void (slept += 1) });
  await steps["wait-gate"]("r1");
  assert.equal(fakes.ledger.entry("r1")?.gate, "TIMEOUT");
  assert.equal(slept, 0);
});

test("a failed fix is recorded, opens no PR and is not attempted again", async () => {
  const fakes = createFakes(temp());
  const steps = createSteps({
    ...fakes.deps,
    fix: async () => {
      throw new Error("tirion made no change");
    }
  });
  fakes.ledger.update("r1", {});
  for (const name of ["pick", "branch", "fix", "push-and-draft-pr", "wait-gate", "ready-or-close"] as const) await steps[name]("r1");
  assert.equal(fakes.ledger.entry("r1")?.status, "failed");
  assert.match(fakes.ledger.entry("r1")!.reason!, /no change/);
  assert.ok(!fakes.effects().includes("pr:create"));
  assert.deepEqual(fakes.remote().branches, []);
  fakes.ledger.update("r2", {});
  await steps.pick("r2");
  assert.equal(fakes.ledger.entry("r2")?.status, "no-issue");
});

test("no eligible issue ends the cycle without a model call", async () => {
  const fakes = createFakes(temp(), { issues: [] });
  await fakes.crew.cycle();
  assert.equal(only(fakes).status, "no-issue");
  assert.deepEqual(fakes.effects(), []);
});
