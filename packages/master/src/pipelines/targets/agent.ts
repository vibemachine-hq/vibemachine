/**
 * The `agent` pipeline target (SPEC §17.45.10, task VM-1190; the exception: a script checks what a script can): the
 * step starts a run of its project in the step's mode (`research` or `test`) whose prompt carries the instruction and
 * the values of the step's inputs (vars and earlier steps' outputs; no pipeline secret ever reaches the run) instead
 * of the mode's task loop. The run reports `vibem verdict pass|fail -m <why>`; the step waits for the run to end and
 * succeeds on a `pass` verdict only (`fail`, no verdict, a failed or stopped run fail it). The run id, the verdict and
 * the run's summary go into the step log; outputs `run_id` and `verdict`. An abort (timeout, cancel, shutdown) stops
 * the run. Chat mode and global pipelines are refused at save (a run belongs to a project).
 */
import type { PipelineStep, Run, RunPipelineStep } from '@vibem/shared';
import { ENDED_RUN_STATUSES as ENDED } from '../../runs/service.js';
import type {
  PipelineStepContext,
  PipelineStepResult,
  PipelineTargetPipeline,
  PipelineTargetRunner,
} from '../targets.js';

export interface AgentTargetOptions {
  /** Starts the step's run (RunService.start with `pipelineStep`, actor `pipeline`); throws when it cannot start. */
  start(projectId: string, mode: 'research' | 'test', step: RunPipelineStep): Promise<Run>;
  get(runId: string): Run | undefined;
  /** Stops a run the step no longer waits for (timeout, cancel, shutdown). */
  stop(runId: string, why: string): Promise<void>;
  /** The run's summary (`vibem summary`, else the generated one); null without one. */
  summary(run: Run): string | null;
  /** How often the run's state is read (ms; default 2000). */
  pollMs?: number;
}

type AgentSettings = NonNullable<PipelineStep['target']['agent']>;

function settings(step: PipelineStep): AgentSettings {
  const t = step.target.agent;
  if (!t) throw new Error(`step ${step.name} is not an agent step`);
  return t;
}

/** The inputs' values: `step.key` from an earlier step's outputs, else a var (the run's vars over the pipeline's). */
export function agentInputs(
  names: readonly string[],
  ctx: Pick<PipelineStepContext, 'outputs' | 'run' | 'pipeline'>,
): Record<string, string> {
  const vars: Record<string, string> = { ...ctx.pipeline.vars, ...ctx.run.vars };
  const out: Record<string, string> = {};
  for (const name of names) {
    const [step, key] = name.split('.', 2);
    const v = key !== undefined ? ctx.outputs[step!]?.[key] : vars[name];
    if (v === undefined) throw new Error(`input ${name} has no value in this run`);
    out[name] = v;
  }
  return out;
}

export class AgentTarget implements PipelineTargetRunner {
  constructor(private readonly opts: AgentTargetOptions) {}

  validate(step: PipelineStep, pipeline: PipelineTargetPipeline): string[] {
    const t = settings(step);
    const out: string[] = [];
    if (t.mode === 'chat') out.push('mode: chat is not a step mode (use research or test)');
    if (!pipeline.project_id) out.push('agent steps need a project pipeline (the run belongs to a project)');
    if (t.account !== undefined) out.push('account: not supported yet (the model policy picks the account)');
    return out;
  }

  async run(ctx: PipelineStepContext): Promise<PipelineStepResult> {
    const t = settings(ctx.step);
    if (t.mode === 'chat') throw new Error('agent step mode chat is not supported (use research or test)');
    const projectId = ctx.run.project_id;
    if (!projectId) throw new Error('agent steps need a project pipeline');
    const step: RunPipelineStep = {
      pipeline_run_id: ctx.run.id,
      pipeline: ctx.pipeline.name,
      step: ctx.step.name,
      instruction: t.instruction,
      inputs: agentInputs(t.inputs ?? [], ctx),
    };
    let run = await this.opts.start(projectId, t.mode, step);
    ctx.log(`agent ${t.mode} run ${run.id} started\n`);
    const poll = this.opts.pollMs ?? 2000;
    while (!ENDED.has(run.status)) {
      if (ctx.signal.aborted) {
        const why = String(ctx.signal.reason ?? 'cancel');
        ctx.log(`stopping run ${run.id} (${why})\n`);
        await this.opts.stop(run.id, `pipeline step ${ctx.step.name}: ${why}`).catch((err: unknown) => {
          ctx.log(`stopping run ${run.id} failed: ${err instanceof Error ? err.message : String(err)}\n`);
        });
        throw new Error(`run ${run.id} stopped (${why})`);
      }
      await sleep(poll, ctx.signal);
      run = this.opts.get(run.id) ?? run;
    }
    ctx.log(`run ${run.id} ${run.status}${run.reason ? ` (${run.reason})` : ''}\n`);
    const summary = this.opts.summary(run);
    if (summary?.trim()) ctx.log(`summary:\n${summary.trim()}\n`);
    const verdict = run.verdict ?? null;
    ctx.log(verdict ? `verdict ${verdict.result}: ${verdict.message}\n` : 'no verdict: the run ended without one\n');
    return {
      exit_code: verdict?.result === 'pass' ? 0 : 1,
      output: `run_id=${run.id}\nverdict=${verdict?.result ?? 'none'}\n`,
    };
  }
}

/** Waits `ms`, or less when `signal` aborts. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}
