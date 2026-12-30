/**
 * The `agent` pipeline target (SPEC §17.45.10, task VM-1190; the exception: a script checks what a script can): the
 * step starts a run of its project for the step's mode — `test` a test run, `research` a dev run that follows the research
 * rules (VM-1905: research is a task type of dev runs, `pipeline_step.kind`) — whose prompt carries the instruction and
 * the values of the step's inputs (vars and earlier steps' outputs; no pipeline secret ever reaches the run) instead
 * of the mode's task loop. The run reports `vibem verdict pass|fail -m <why>`; the step waits for the run to end and
 * succeeds on a `pass` verdict only (`fail`, no verdict, a failed or stopped run fail it). The run id, the verdict and
 * the run's summary go into the step log; outputs `run_id` and `verdict`. An abort (timeout, cancel, shutdown) stops
 * the run, and so does the next start of a master that crashed (VM-2440). Chat mode and global pipelines are refused at save (a run belongs to a project).
 *
 * Token cap (VM-1191): a step without `token_cap`, or above config `pipelines.agent.max_token_cap`, is skipped with a
 * note (the pipeline goes on); so is a step whose account (the one the run would get) has less headroom left in its
 * tighter provider window than the cap costs at the model's input price. The run's tokens (input + output + cache
 * writes; cache reads are cheap re-reads of the context and do not count) are watched: past the cap the run is stopped
 * and the step fails, and so does a run that ended past it. The dry-run reports both checks.
 */
import { estimateCostUsd } from '@vibem/agent-adapters';
import type { PipelineCheck, PipelineStep, Run, RunPipelineStep, Usage, WorkMode } from '@vibem/shared';
import type { AccountHeadroom } from '../../accounts/strategy.js';
import { HttpError } from '../../errors.js';
import { ENDED_RUN_STATUSES as ENDED } from '../../runs/service.js';
import type {
  PipelineStepContext,
  PipelineStepResult,
  PipelineTargetPipeline,
  PipelineTargetRunner,
} from '../targets.js';

/** Who a step's run would run as, before it starts (a dry start: placement, model policy, account choice). */
export interface AgentPreview {
  model: string;
  /** Null when the run would use no account (none usable; the start then fails with its own error). */
  account: string | null;
  /** The account's headroom; null = unbounded or unknown (API key, windows never reported). */
  headroom: AccountHeadroom | null;
}

export interface AgentTargetOptions {
  /** Starts the step's run (RunService.start with `pipelineStep`, actor `pipeline`); throws when it cannot start. */
  start(projectId: string, mode: WorkMode, step: RunPipelineStep): Promise<Run>;
  get(runId: string): Run | undefined;
  /** Every agent step run that has not ended (`pipeline_step` set). */
  active(): Run[];
  /** Stops a run the step no longer waits for (timeout, cancel, shutdown, its token cap). */
  stop(runId: string, why: string): Promise<void>;
  /** The run's summary (`vibem summary`, else the generated one); null without one. */
  summary(run: Run): string | null;
  /** Config `pipelines.agent.max_token_cap` for the project. */
  maxTokenCap(projectId: string): number;
  /** The run a start would give now (no run is created); throws what the start would. */
  preview(projectId: string, mode: WorkMode): Promise<AgentPreview>;
  /** How often the run's state is read (ms; default 2000). */
  pollMs?: number;
}

type AgentSettings = NonNullable<PipelineStep['target']['agent']>;

function settings(step: PipelineStep): AgentSettings {
  const t = step.target.agent;
  if (!t) throw new Error(`step ${step.name} is not an agent step`);
  return t;
}

/** The tokens a cap counts (VM-1191): input, output and cache writes; cache reads do not count. */
export const capTokens = (u: Pick<Usage, 'input' | 'output' | 'cache_write'>): number =>
  u.input + u.output + u.cache_write;

const usd = (x: number) => `$${x < 1 ? x.toFixed(2) : x.toFixed(1)}`;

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

/**
 * The run mode of a step mode (VM-1905): `test` a test run; `research` (and a stored `chat`, refused at save) a dev run —
 * research is a task type of dev runs (VM-1727), the step's run follows its rules through `pipeline_step.kind`.
 */
export const runModeOf = (mode: AgentSettings['mode']): WorkMode => (mode === 'test' ? 'test' : 'dev');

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

  /**
   * Why the step would not start now (a skip note), else null; `info` gets the cap's numbers either way. Throws what a
   * start would throw (no placement, …).
   */
  private async capCheck(
    projectId: string,
    t: AgentSettings,
    info: (check: PipelineCheck) => void,
  ): Promise<string | null> {
    const max = this.opts.maxTokenCap(projectId);
    const mode = runModeOf(t.mode);
    if (t.token_cap === undefined) {
      const why = `no token_cap: an agent step needs one (at most ${max}, config pipelines.agent.max_token_cap)`;
      info({ check: 'token cap', status: 'warn', detail: `${why}; the step would be skipped` });
      return why;
    }
    if (t.token_cap > max) {
      const why = `token_cap ${t.token_cap} is above config pipelines.agent.max_token_cap (${max})`;
      info({ check: 'token cap', status: 'warn', detail: `${why}; the step would be skipped` });
      return why;
    }
    info({ check: 'token cap', status: 'ok', detail: `${t.token_cap} tokens (at most ${max})` });
    const p = await this.opts.preview(projectId, mode);
    const cost = estimateCostUsd(p.model, { input: t.token_cap, output: 0, cache_read: 0, cache_write: 0 });
    const who = p.account ? `account ${p.account}` : 'no account';
    if (cost === undefined) {
      info({ check: 'headroom', status: 'warn', detail: `${who}, model ${p.model}: no price known, not checked` });
      return null;
    }
    const h = p.headroom;
    if (!h) {
      info({ check: 'headroom', status: 'ok', detail: `${who}, ${p.model}: cap ≈ ${usd(cost)}, no window bounds it` });
      return null;
    }
    const left =
      `${who} has about ${usd(h.usd)} left in its ${h.window} window (${Math.round(h.utilization * 100)} % used, ` +
      `${h.capacity_from === 'plan' ? "the plan's nominal" : 'measured'} capacity ${usd(h.capacity_usd)})`;
    if (h.usd < cost) {
      const why = `${left}; the cap of ${t.token_cap} tokens costs about ${usd(cost)} on ${p.model}`;
      info({ check: 'headroom', status: 'warn', detail: `${why}; the step would be skipped` });
      return why;
    }
    info({ check: 'headroom', status: 'ok', detail: `${left}; the cap costs about ${usd(cost)} on ${p.model}` });
    return null;
  }

  async dryRun(step: PipelineStep, pipeline: PipelineTargetPipeline): Promise<PipelineCheck[]> {
    const t = settings(step);
    if (!pipeline.project_id) return [];
    const checks: PipelineCheck[] = [];
    try {
      await this.capCheck(pipeline.project_id, t, (c) => checks.push(c));
    } catch (err) {
      checks.push({
        check: 'run start',
        status: 'error',
        detail: `the run would not start: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
    return checks;
  }

  /**
   * After a master crash nobody waits for the runs of its agent steps any more (VM-2440): no token cap, no timeout, and
   * a rerun or the resumed step starts a second one. They are stopped, like after a shutdown.
   */
  async recover(): Promise<void> {
    await Promise.allSettled(
      this.opts
        .active()
        .map((run) =>
          this.opts.stop(run.id, `pipeline step ${run.pipeline_step?.step}: interrupted by a master restart`),
        ),
    );
  }

  /** A start refused because an outside service does not answer (VM-3123) waits for it, within the step's timeout. */
  private async whenServicesAnswer<T>(ctx: PipelineStepContext, attempt: () => Promise<T>): Promise<T> {
    for (let said = ''; ;) {
      try {
        return await attempt();
      } catch (err) {
        if (!(err instanceof HttpError) || err.code !== 'service_unavailable') throw err;
        if (ctx.signal.aborted)
          throw new Error(`${err.message} (${String(ctx.signal.reason ?? 'cancel')})`, { cause: err });
        if (err.message !== said) ctx.log(`waiting: ${err.message}\n`);
        said = err.message;
        await sleep(Math.max(this.opts.pollMs ?? 2000, 1), ctx.signal);
      }
    }
  }

  async run(ctx: PipelineStepContext): Promise<PipelineStepResult> {
    const t = settings(ctx.step);
    if (t.mode === 'chat') throw new Error('agent step mode chat is not supported (use research or test)');
    const projectId = ctx.run.project_id;
    if (!projectId) throw new Error('agent steps need a project pipeline');
    const skip = await this.whenServicesAnswer(ctx, () =>
      this.capCheck(projectId, t, (c) => ctx.log(`${c.check}: ${c.detail}\n`)),
    );
    if (skip) return { exit_code: 0, skipped: skip };
    const cap = t.token_cap!;
    const step: RunPipelineStep = {
      pipeline_run_id: ctx.run.id,
      pipeline: ctx.pipeline.name,
      step: ctx.step.name,
      instruction: t.instruction,
      inputs: agentInputs(t.inputs ?? [], ctx),
      ...(t.mode === 'research' ? { kind: 'research' as const } : {}),
    };
    let run = await this.whenServicesAnswer(ctx, () => this.opts.start(projectId, runModeOf(t.mode), step));
    ctx.log(`agent ${t.mode} step: ${run.mode} run ${run.id} started\n`);
    const poll = this.opts.pollMs ?? 2000;
    const stopRun = async (why: string) => {
      ctx.log(`stopping run ${run.id} (${why})\n`);
      await this.opts.stop(run.id, `pipeline step ${ctx.step.name}: ${why}`).catch((err: unknown) => {
        ctx.log(`stopping run ${run.id} failed: ${err instanceof Error ? err.message : String(err)}\n`);
      });
    };
    while (!ENDED.has(run.status)) {
      if (ctx.signal.aborted) {
        const why = String(ctx.signal.reason ?? 'cancel');
        await stopRun(why);
        throw new Error(`run ${run.id} stopped (${why})`);
      }
      const used = capTokens(run.usage);
      if (used >= cap) {
        await stopRun(`token cap reached: ${used} of ${cap} tokens`);
        throw new Error(`token cap reached: run ${run.id} used ${used} of ${cap} tokens`);
      }
      await sleep(poll, ctx.signal);
      run = this.opts.get(run.id) ?? run;
    }
    ctx.log(`run ${run.id} ${run.status}${run.reason ? ` (${run.reason})` : ''}, ${capTokens(run.usage)} tokens\n`);
    const summary = this.opts.summary(run);
    if (summary?.trim()) ctx.log(`summary:\n${summary.trim()}\n`);
    const verdict = run.verdict ?? null;
    ctx.log(verdict ? `verdict ${verdict.result}: ${verdict.message}\n` : 'no verdict: the run ended without one\n');
    const output = `run_id=${run.id}\nverdict=${verdict?.result ?? 'none'}\n`;
    // A run that ended past its cap (the last turn's usage arrives with its end) fails the step whatever it said.
    const used = capTokens(run.usage);
    if (used > cap) {
      ctx.log(`token cap reached: ${used} of ${cap} tokens\n`);
      return { exit_code: 1, output };
    }
    return { exit_code: verdict?.result === 'pass' ? 0 : 1, output };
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
