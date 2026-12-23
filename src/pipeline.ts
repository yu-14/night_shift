import {
  AgentWorkflowRunner,
  DurableRunController,
  DurableRunWorker,
  FileDurableRunStore,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineWorkflow,
  inputStep,
  tool,
  toolStep,
  type AgentSpec,
  type RunInput,
  type RunOutput,
  type AgentWorkflowCheckpoint
} from "@future-agi/omega-core";

import { SCOUT, STEPS, type StepName } from "./agents.js";
import type { Ledger } from "./ledger.js";
import type { Log } from "./logger.js";
import type { Steps } from "./steps.js";

const CHECKPOINT = "workflowCheckpoint";
/** Longer than the fix and gate waits, so no runtime limit cuts a step short. */
const STEP_TIMEOUT_MS = 6 * 3_600_000;

export interface CrewOptions {
  readonly storePath: string;
  readonly ledger: Ledger;
  readonly log: Log;
  readonly steps: Steps;
  /** A running run untouched for this long belonged to a dead process. */
  readonly staleMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

function createWorkflow() {
  return defineWorkflow({
    id: "night-shift-issue",
    name: "Night Shift issue",
    steps: [
      inputStep(),
      ...STEPS.map((name) =>
        toolStep(name, name, {
          arguments: { runId: "{{input.runId}}" },
          ...(name === "ready-or-close" ? { retry: { maxAttempts: 3, backoffMs: 10_000 } } : {})
        })
      )
    ]
  }).workflow;
}

/** One durable run per issue: FileDurableRunStore holds it, DurableRunWorker dispatches and recovers it. */
export function createCrew(options: CrewOptions) {
  const { ledger, log, steps } = options;
  const staleMs = options.staleMs ?? 15_000;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const store = new FileDurableRunStore(options.storePath);
  const workflow = createWorkflow();

  const tools = new ToolRegistry();
  for (const name of STEPS) {
    tools.register(
      tool({
        name,
        description: `Night Shift step ${name}`,
        inputSchema: { runId: "string" },
        annotations: { timeoutMs: STEP_TIMEOUT_MS },
        execute: async ({ runId }: { runId: string }) => {
          await steps[name](runId);
          return { step: name };
        }
      })
    );
  }
  const inner = new OmegaRuntime({ tools, providers: new ProviderRegistry() });

  /** Runs the workflow from the last checkpoint saved on the durable run record. */
  async function execute(runId: string): Promise<string> {
    const record = await store.get(runId);
    if (!record) throw new Error(`Unknown run ${runId}`);
    const saved = record.checkpoints.findLast((checkpoint) => checkpoint.metadata?.[CHECKPOINT])?.metadata?.[
      CHECKPOINT
    ] as unknown as AgentWorkflowCheckpoint | undefined;

    if (ledger.entry(runId)?.started) {
      const next = saved?.nextNodeIds[0] ?? (saved ? undefined : STEPS[0]);
      const step = next === undefined ? STEPS.length + 1 : STEPS.indexOf(next as StepName) + 1;
      log(`resumed from step ${Math.max(step, 1)}`, { runId, next: next ?? "done" });
      ledger.change((data) => {
        data.restarts.push({ at: new Date().toISOString(), runId, step: Math.max(step, 1) });
      });
    } else {
      ledger.update(runId, { started: true });
    }
    if (saved && saved.nextNodeIds.length === 0 && saved.completedNodeIds.includes("ready-or-close")) return "succeeded";

    const runner = new AgentWorkflowRunner({
      runtime: inner,
      agents: [],
      onEvent: async (event) => {
        if (event.kind !== "workflow.checkpointed") return;
        await store.checkpoint(runId, {
          status: "running",
          reason: "workflow step saved",
          metadata: { [CHECKPOINT]: event.checkpoint as never }
        });
      }
    });
    const result = saved
      ? await runner.resume(workflow, { input: saved.state.input }, { checkpoint: saved })
      : await runner.run(workflow, { input: { runId } });
    if (result.status !== "succeeded") {
      const failed = result.steps.find((step) => step.status === "failed");
      throw new Error(result.statusReason ?? (failed ? `Step ${failed.nodeId} failed` : `Workflow ended ${result.status}`));
    }
    return result.status;
  }

  class PipelineRuntime extends OmegaRuntime {
    override async run(agent: AgentSpec, input: RunInput): Promise<RunOutput> {
      const runId = String(input.metadata?.durableRunId);
      const content = await execute(runId);
      return {
        id: runId,
        agentId: agent.id,
        sessionId: input.sessionId ?? runId,
        traceId: String(input.metadata?.durableTraceId ?? runId),
        content,
        messages: [],
        toolResults: [],
        learningItems: [],
        memoriesWritten: []
      };
    }
  }

  const controller = new DurableRunController({ runtime: new PipelineRuntime({ providers: new ProviderRegistry() }), store });
  const worker = new DurableRunWorker({ controller, recoverStaleAfterMs: staleMs });

  /** Close ledger entries whose durable run ended without finishing the issue. */
  async function reconcile(): Promise<void> {
    for (const [runId, entry] of Object.entries(ledger.read().runs)) {
      if (entry.status !== "in_progress") continue;
      const record = await store.get(runId);
      if (record && (record.status === "queued" || record.status === "running")) continue;
      const reason = `Run ended early: ${record?.error || entry.failure || "unknown"}. Check for an open pull request.`;
      ledger.update(runId, { status: "failed", reason });
      log("issue.done", { runId, issue: entry.issue?.key, status: "failed", reason });
    }
  }

  /** Finish whatever an earlier process left queued or running. */
  async function resumePending(): Promise<void> {
    if ((await store.list("running")).length > 0) {
      log("recovery.waiting", { ms: staleMs });
      await sleep(staleMs + 500);
    }
    await worker.run();
    await reconcile();
  }

  async function cycle(): Promise<void> {
    await resumePending();
    const run = await controller.submit(SCOUT, { input: "cycle" });
    ledger.update(run.id, {});
    log("cycle.start", { runId: run.id });
    await worker.run();
    await reconcile();
    log("cycle.end", { runId: run.id, status: ledger.entry(run.id)?.status });
  }

  return { store, controller, resumePending, cycle };
}
