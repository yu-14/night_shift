# Night Shift: Tech Debt Crew

An Omega agent team that fixes small SonarQube Cloud issues overnight, so you wake up to pull requests that are already checked.

Every cycle, the crew picks one safe maintainability issue from SonarQube, has **Tirion** fix it on a new branch, opens a draft pull request, and waits for SonarQube's **quality gate**. The PR is marked ready for review **only if the gate passes**; otherwise it's closed with a reason. A human always does the final merge.

If the process is killed mid-job, it resumes from the last saved step and never repeats finished work.

- **Built with:** [Tirion](https://www.tirioncode.com), Sonar's coding agent (plan first, then build)
- **Runs on:** [Omega](https://github.com/future-agi/omega), Future AGI's agent framework (durable runs and workflows)
- **Checked by:** SonarQube Cloud. The quality gate passes on `main`: [SonarQube project](https://sonarcloud.io/summary/new_code?id=yu-14_night_shift)
- **Target repo:** `yu-14/express`, a fork of [expressjs/express](https://github.com/expressjs/express). PRs only ever open on the fork.
- **Run log:** [`runs/2026-12-23.jsonl`](runs/2026-12-23.jsonl) and the [morning report](runs/morning-report.md)

## How the tools work together

```
SonarQube issues ─► Scout ─► Fixer ──(tirion --prompt)──► branch + commit
                                                              │
        human merges ◄── ready PR ◄── gate passed ◄── Gatekeeper (draft PR → SonarQube PR analysis)
                                          │
                                gate failed → PR closed, reason logged
```

Omega keeps the work going and saves progress. Tirion writes every code change. SonarQube decides whether a change is good enough. Nothing becomes "ready" without a passing quality gate.

## Architecture

| Agent | Steps | What it does | Model calls |
|---|---|---|---|
| Scout | `pick` | Picks an unresolved maintainability issue (`MINOR` or `MAJOR`, one file, never attempted, never security) and writes a fix brief | 1 per picked issue (`google:gemini-3.5-flash-lite`) |
| Fixer | `branch`, `fix` | Creates `night-shift/<issueKey>` from `origin/master`, runs `tirion --prompt`, commits | 0 (`tirion` uses its own model) |
| Gatekeeper | `push-and-draft-pr`, `wait-gate`, `ready-or-close` | Opens a draft PR, waits for the quality gate, marks it ready or closes it | 0 |
| Reporter | after each cycle | Writes `runs/morning-report.md` | 0 |

Only the Scout calls a model. The other roles are deterministic, which keeps free-tier use low and means no model decides where to push. The pull request repository (`yu-14/express`) and base branch (`master`, the fork's default) are fixed in code.

The Scout retries a 429 with exponential backoff and jitter, honouring `Retry-After`, up to 5 attempts, then falls back to a template brief. These limits don't cover the calls `tirion` makes.

SonarQube Cloud's free plan analyses pull requests but not plain branches, so the Gatekeeper opens a **draft** PR first, waits for the PR analysis, and only then marks it ready or closes it.

### Durability

- Each cycle is one run in Omega's `FileDurableRunStore` (`state/runs.json`), dispatched and recovered by `DurableRunWorker`.
- The six steps are an Omega workflow. A checkpoint is saved on the run record after every step, so a finished step never runs again.
- An interrupted step runs again, so each step is safe to repeat: the branch is reused, an existing fix commit is kept, an existing PR is found before a new one is created, and the quality gate deadline is kept.
- `state/ledger.json` records which issues were attempted and how each ended. `state/memory.json` holds per-rule outcome notes (`omega-memory`) that feed later briefs.

## Setup

Requires Node 22.18+, `git`, `gh`, `tirion` and Linux (process checks read `/proc`).

```bash
npm install
cp .env.example .env   # then fill in the required values
npm run build
```

- `TARGET_REPO` is the path to a clean clone used only by Night Shift, with `origin` set to `yu-14/express`. `git push` must work there without a prompt.
- `GITHUB_TOKEN` is used by `gh`, and by `git push` through gh's credential helper. Copy it from `gh auth token`, and update it whenever you log in to `gh` again (see "What went wrong" below).
- `tirion` must be configured with a provider and able to edit files in `--prompt` mode without asking. It can run shell commands under your account, so check `tirion doctor --only sandbox` on the machine you use.
- SonarQube Cloud automatic analysis must be on for the target project.

Only the `@future-agi/omega-*` packages are used. `npm run check:scope` fails if anything from `@omega` is locked.

## Run

| Command | Effect |
|---|---|
| `npm run dry-run` | Reads SonarQube and shows the next pick. Changes nothing |
| `npm run once` | Finishes unfinished runs, then runs one cycle |
| `npm run resume` | Finishes unfinished runs only |
| `npm start` | A cycle every 30 minutes for 6 hours (13 cycles) |

Run from the project directory. Optional settings: `CYCLE_INTERVAL_MINUTES` (30), `RUN_DURATION_HOURS` (6), `GATE_TIMEOUT_MINUTES` (30), `GATE_POLL_SECONDS` (30), `FIX_TIMEOUT_MINUTES` (15), `DRY_RUN`, `TIRION_BIN`. Cycles never overlap, so a long one delays the next, and no new cycle starts if it can't finish inside the window.

For an unattended night, run it inside `tmux` so it survives a closed terminal:

```bash
tmux new -s night
npm run build && npm start
# Ctrl+B, then D to detach. tmux attach -t night to look again.
```

Output:

- `runs/<date>.jsonl`: one timestamped line per step start, end, error and resume.
- `runs/morning-report.md`: fixed, skipped and failed issues, restarts, and PRs waiting for approval.

## Pull-the-plug test

This opens a real pull request.

1. Run `npm run once`.
2. When the log shows `"event":"step.start"` with `"step":"fix"`, run `kill -9 $(cat state/lock)` in another terminal.
3. Run `npm run resume`. It waits about 15 seconds for the dead run to count as stale.
4. The log shows `resumed from step 3`, with no second `pick` or `branch`. The report lists one restart.

A `tirion` process left behind by the kill is stopped before the fix is retried.

This was tested live before the long run: `kill -9` during `fix`, restart, `resumed from step 3`, then the quality gate passed and [PR #1](https://github.com/yu-14/express/pull/1) was marked ready for review.

## Tests

```bash
npm test
```

27 tests. They need no network or keys. The resume tests kill a real child process with `SIGKILL` inside each step.

## The first night shift (23 Dec 2026)

The crew ran unattended for about **6.5 hours** (14:20 to 20:51 IST), one cycle every 30 minutes, with `RUN_DURATION_HOURS=7`. It stopped by itself (`window.end`) because no further cycle could finish inside the window. The full log is in [`runs/2026-12-23.jsonl`](runs/2026-12-23.jsonl).

| Result | Count |
|---|---|
| Issues picked from SonarQube during the run | 14 |
| Fixes Tirion made (committed on a local branch) | 8 |
| Fixes pushed and opened as PRs | 0 (GitHub rejected the stale token) |
| Cycles that ended without a fix commit (most hit the 15-minute timeout) | 6 |
| Fixed end to end before the run (live test) | 1 ([PR #1](https://github.com/yu-14/express/pull/1): quality gate passed, ready for review) |

### What went wrong

**A stale GitHub token.** The `GITHUB_TOKEN` in `.env` was an old copy of my `gh` login. After `gh` refreshed its login, GitHub rejected every push and PR call (HTTP 401, "Invalid username or token"). The crew didn't crash: it logged each failure, marked the issue failed and moved on, so the run itself stayed healthy until the window ended. The 8 fixes Tirion made are still on local branches, ready to push.

**Slow fixes.** Several fixes hit the 15-minute timeout. Tirion's headless runs sometimes waited a long time before running a command. Those branches have no commit, and the issues were marked failed.

**What I changed:** synced the token with `gh auth token`.

### Next steps

- Read the token from `gh auth token` at startup and check it before each cycle, so a bad login stops the run early with a clear message instead of failing every cycle.
- Stop and alert after the same error repeats a few times in a row.
- Push the 8 waiting fixes as draft PRs so SonarQube checks them.
- Run the target repo's own tests (`npm test`) after each fix, and close the PR if they fail.

### Known limitations

- Express's own tests don't run on each fix yet; only the SonarQube quality gate checks it.
- Omega warns that tool calls can re-run on resume because there's no durable tool journal. Finished steps are never repeated, but a step interrupted mid-way can run again (each step is written to be safe to repeat).
- Tirion isn't sandboxed on this machine, so for real use it should run as a separate user or in a container.

## AI tools used

- **Tirion** (with Claude Sonnet 5.6) built the whole project: plan, code, tests and the first README.
- **Gemini 3.5 Flash Lite** (through Omega) is the model the Scout agent uses at run time.
- **Claude** (chat) helped me with setup steps, reading errors, checking Tirion's plan and writing up the results. It did not write the project code.

## License

Apache-2.0. See [LICENSE](LICENSE).