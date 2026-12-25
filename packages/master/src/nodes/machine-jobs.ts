/**
 * Inspections, fix plans and update plans as jobs (task VM-3036, SPEC §17.37): with `wait: false` their routes check the
 * call, start a job that runs at once (like `node.exec`, never repeated by a restart) and answer with it. The commands
 * and their output stream into the job log (`out| ` / `err| ` lines, redacted), so the Machine console shows them while
 * they run and after a reload. A command that ran cannot be stopped from here: a cancelled plan starts no further step.
 */
import type { FixStepResult, Job, JsonObject, ProbeCommand, ProbeExecResult } from '@vibem/shared';
import type { JobContext, JobService } from '../jobs/service.js';
import { ExecOutput, type OnExecOutput } from './exec-output.js';

/** Where a call that runs as a job tells what it does; the calls without a job have none. */
export interface CommandLog {
  readonly jobId: string;
  readonly signal: AbortSignal;
  /** The platform's own line. */
  note(line: string): void;
  /** A command starts: its text goes first; the output until its {@link RunningCommand.end} is its own. */
  command(command: ProbeCommand, title?: string): RunningCommand;
}

export interface RunningCommand {
  /** Raw output as a probe sends it: cut anywhere. */
  onChunk: (stream: 'stdout' | 'stderr', data: string) => void;
  /** Output lines as a node sends them. */
  onLines: OnExecOutput;
  /** The command ended: what is left of its output, all of it when none came while it ran, and how it ended. */
  end(result: ProbeExecResult): void;
}

/** How a command ended, in words. */
export function commandOutcome(r: ProbeExecResult): string {
  return r.error ?? (r.timed_out ? 'timed out' : `exit ${r.exit_code ?? r.signal}`);
}

export function commandLog(ctx: Pick<JobContext, 'job' | 'signal' | 'log'>, redact: (s: string) => string): CommandLog {
  return {
    jobId: ctx.job.id,
    signal: ctx.signal,
    note: (line) => ctx.log(line),
    command: (command, title) => {
      if (title) ctx.log(title);
      ctx.log(`$ ${redact('argv' in command ? command.argv.join(' ') : command.script)}`);
      const out = new ExecOutput((line) => ctx.log(line), redact);
      const open = { stdout: false, stderr: false };
      let came = false;
      const onChunk: RunningCommand['onChunk'] = (stream, data) => {
        if (!data) return;
        came = true;
        out.add(stream, data.split('\n'), true);
        open[stream] = !data.endsWith('\n');
      };
      return {
        onChunk,
        onLines: (stream, lines, continues) => {
          came = true;
          out.add(stream, lines, continues);
        },
        end: (result) => {
          if (!came) {
            onChunk('stdout', result.stdout);
            onChunk('stderr', result.stderr);
          }
          // Without a result the rest of an open line may be missing: `out.end` leaves it out.
          if (!result.error) for (const s of ['stdout', 'stderr'] as const) if (open[s]) out.add(s, ['']);
          out.end();
          ctx.log(`${redact(commandOutcome(result))}${result.truncated && !came ? ' (output cut)' : ''}`);
        },
      };
    },
  };
}

export interface MachineJobsDeps {
  jobs: Pick<JobService, 'startNow'>;
  redact?: (text: string) => string;
}

/** What a call that ran as a job leaves: its result, and an error when it did not do what was asked. */
export interface MachineJobEnd {
  result: JsonObject;
  error?: string;
}

export class MachineJobs {
  constructor(private readonly deps: MachineJobsDeps) {}

  start(
    kind: string,
    input: { node_id?: string | undefined; params: JsonObject; actor: string },
    run: (log: CommandLog) => Promise<MachineJobEnd>,
  ): { job_id: string; job: Job } {
    const redact = this.deps.redact ?? ((s: string) => s);
    const job = this.deps.jobs.startNow(
      {
        kind,
        scope: input.node_id ? 'node' : 'global',
        node_id: input.node_id ?? null,
        params: input.params,
        max_attempts: 1,
        created_by: input.actor,
      },
      async (ctx) => {
        const end = await run(commandLog(ctx, redact));
        if (end.error !== undefined) throw Object.assign(new Error(redact(end.error)), { result: end.result });
        return end.result;
      },
    );
    return { job_id: job.id, job };
  }
}

const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

export const stepTitle = (i: number, of: number, title: string) => `Step ${i + 1}/${of}: ${title}`;
export const skippedStep = (i: number, of: number, title: string) => `${stepTitle(i, of, title)} (not run)`;

/** What the job of a root plan shows of it. */
export function planParams(reason: string, steps: readonly Pick<FixStepResult, 'title' | 'command'>[]): JsonObject {
  return { reason: cut(reason, 500), steps: steps.map((s) => ({ title: s.title, command: s.command })) };
}

/** How the job of a root plan ends: the outcome of each step (the output is its log), failed with the first failed one. */
export function planEnd(steps: readonly FixStepResult[], more: JsonObject): MachineJobEnd {
  const at = steps.findIndex((s) => s.status === 'failed');
  const failed = steps[at];
  const result: JsonObject = {
    ok: steps.every((s) => s.status === 'ok'),
    steps: steps.map((s) => ({ title: s.title, status: s.status, exit_code: s.result?.exit_code ?? null })),
    exit_code: failed ? (failed.result?.exit_code ?? null) : 0,
    ...more,
  };
  return failed?.result
    ? { result, error: `step ${at + 1} "${cut(failed.title, 80)}": ${commandOutcome(failed.result)}` }
    : { result };
}
