import { BASE_BRANCH, PR_REPO } from "./config.js";
import type { Git } from "./git.js";
import type { Ledger } from "./ledger.js";

const ORIGIN = new RegExp(`github\\.com[:/]${PR_REPO}(\\.git)?/?$`);

/** Refuse to start on the wrong repository or on a clone holding someone's edits. */
export async function checkTarget(git: Pick<Git, "originUrl" | "hasRemoteBase" | "changes">, ledger: Ledger): Promise<void> {
  if (!ORIGIN.test(await git.originUrl())) throw new Error(`TARGET_REPO's origin must be github.com/${PR_REPO}`);
  // Without the base branch every picked issue would be recorded as failed, so stop before picking one.
  if (!(await git.hasRemoteBase())) throw new Error(`${PR_REPO} has no ${BASE_BRANCH} branch`);
  // An unfinished run may rightly leave edits behind; otherwise the clone must be clean.
  const unfinished = Object.values(ledger.read().runs).some((entry) => entry.status === "in_progress");
  if (!unfinished && (await git.changes()).length > 0) {
    throw new Error("TARGET_REPO has uncommitted changes; use a clean, dedicated clone");
  }
}
