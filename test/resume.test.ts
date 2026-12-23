import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { createFakes, type HangAt } from "./fakes.js";

const CHILD = fileURLToPath(new URL("./crash-child.js", import.meta.url));

/** Run a cycle in another process and SIGKILL it once it is stuck inside the chosen step. */
async function killDuring(dir: string, hangAt: HangAt): Promise<void> {
  const child = spawn(process.execPath, [CHILD, dir, hangAt], { stdio: "ignore" });
  const exited = new Promise((done) => child.once("exit", done));
  const started = Date.now();
  for (;;) {
    let effects = "";
    try {
      effects = readFileSync(join(dir, "effects.log"), "utf8");
    } catch {
      // Not written yet.
    }
    if (effects.includes(`hanging:${hangAt}`)) break;
    if (child.exitCode !== null || Date.now() - started > 20_000) throw new Error(`child never reached ${hangAt}`);
    await new Promise((done) => setTimeout(done, 20));
  }
  child.kill("SIGKILL");
  await exited;
}

const CASES: [HangAt, number][] = [
  ["pick", 1],
  ["branch", 2],
  ["fix", 3],
  ["push", 4],
  ["create", 4],
  ["gate", 5],
  ["ready", 6]
];

for (const [hangAt, step] of CASES) {
  test(`a kill during ${hangAt} resumes from step ${step} without repeating finished steps`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "night-shift-"));
    try {
      await killDuring(dir, hangAt);
      const after = createFakes(dir);
      await after.crew.resumePending();

      const count = (name: string) => after.effects().filter((line) => line === name).length;
      assert.ok(after.events.some((entry) => entry.event === `resumed from step ${step}`));
      assert.equal(count("branch:create"), 1);
      assert.equal(count("fix:commit"), 1);
      assert.equal(count("pr:create"), 1);
      assert.equal(count("pr:ready"), 1);
      assert.equal(count("model:call"), 1);
      // Only an interrupted push is sent again.
      assert.equal(count("push"), hangAt === "push" || hangAt === "create" ? 2 : 1);
      const entries = Object.values(after.ledger.read().runs);
      assert.deepEqual(entries.map((entry) => entry.status), ["fixed"]);
      assert.equal(after.ledger.read().restarts.length, 1);
      assert.equal((await after.crew.store.list("succeeded")).length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
