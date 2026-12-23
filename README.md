# Night Shift: Tech Debt Crew

An Omega agent team that fixes one safe SonarQube Cloud code smell per cycle and leaves a pull request on
`yu-14/express` for a human to merge. A killed process resumes from the last saved step.

## Architecture

| Agent | Steps | What it does | Model calls |
|---|---|---|---|
| Scout | `pick` | Picks an unresolved `CODE_SMELL` (`MINOR` or `MAJOR`, one file, never attempted) and writes a fix brief | 1 per picked issue (`google:gemini-3.5-flash-lite`) |
| Fixer | `branch`, `fix` | Creates `night-shift/<issueKey>` from `origin/master`, runs `tirion --prompt`, commits | 0 (`tirion` uses its own model) |
| Gatekeeper | `push-and-draft-pr`, `wait-gate`, `ready-or-close` | Opens a draft PR, waits for the quality gate, marks it ready or closes it | 0 |
| Reporter | after each cycle | Writes `runs/morning-report.md` | 0 |

Only the Scout calls a model. The other roles are deterministic, which keeps free-tier use low and means no
model chooses where to push. The pull request repository (`yu-14/express`) and base (`master`, the fork's default branch) are fixed in code.

The Scout retries a 429 with exponential backoff and jitter, honouring `Retry-After`, up to 5 attempts, then
falls back to a template brief. These limits do not cover the calls `tirion` makes.

### Durability

- Each cycle is one run in Omega's `FileDurableRunStore` (`state/runs.json`), dispatched and recovered by
  `DurableRunWorker`.
- The six steps are an Omega workflow. A checkpoint is saved on the run record after every step, so a finished
  step never runs again.
- A step that was interrupted runs again, so each one is safe to repeat: the branch is reused, an existing fix
  commit is kept, an existing PR is found before one is created, and the quality gate deadline is kept.
- `state/ledger.json` records which issues were attempted and how each ended. `state/memory.json` holds
  per-rule outcome notes (`omega-memory`) that feed later briefs.

## Setup

Requires Node 22, `git`, `gh`, `tirion` and Linux (process checks read `/proc`).

```bash
npm install
cp .env.example .env   # then fill in the six required values
npm run build
```

- `TARGET_REPO` is the path to a clean clone used only by Night Shift, with `origin` set to `yu-14/express`.
  `git push` must work there without a prompt.
- `GITHUB_TOKEN` is used by `gh`. `git push` uses the clone's own credentials.
- `tirion` must be configured with a provider, and able to edit files in `--prompt` mode without asking. It can
  run shell commands under your account, so check `tirion doctor --only sandbox` on the machine you use.
- SonarQube Cloud automatic analysis must be on for the project.

Only the `@future-agi/omega-*` packages are used. `npm run check:scope` fails if anything from `@omega` is
locked.

## Run

| Command | Effect |
|---|---|
| `npm run dry-run` | Reads SonarQube and shows the next pick. Changes nothing |
| `npm run once` | Finishes unfinished runs, then runs one cycle |
| `npm run resume` | Finishes unfinished runs only |
| `npm start` | A cycle every 30 minutes for 6 hours (13 cycles) |

Run from the project directory. Optional settings: `CYCLE_INTERVAL_MINUTES` (30), `RUN_DURATION_HOURS` (6),
`GATE_TIMEOUT_MINUTES` (30), `GATE_POLL_SECONDS` (30), `FIX_TIMEOUT_MINUTES` (15), `DRY_RUN`, `TIRION_BIN`.
Cycles never overlap, so a long one delays the next.

Output:

- `runs/<date>.jsonl`: one timestamped line per step start, end, error and resume.
- `runs/morning-report.md`: fixed, skipped and failed issues, restarts, and PRs waiting for approval.

## Pull-the-plug test

This opens a real pull request.

1. Run `npm run once`.
2. When the log shows `"event":"step.start"` with `"step":"fix"`, run `kill -9 $(cat state/lock)` in another
   terminal.
3. Run `npm run resume`. It waits about 15 seconds for the dead run to count as stale.
4. The log shows `resumed from step 3`, with no second `pick` or `branch`. The report lists one restart.

A `tirion` process left behind by the kill is stopped before the fix is retried.

## Tests

```bash
npm test
```

The tests need no network or keys. The resume tests kill a real child process with `SIGKILL` inside each step.
