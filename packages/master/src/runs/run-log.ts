/**
 * The run's system log (task VM-54, SPEC §6.5.1): lifecycle steps besides the agent's transcript. The master records
 * its own steps (queued, placement, dispatch, end, merge); nodes on protocol ≥ 24 report theirs (`run.step`: secrets,
 * workspace, tools, image, container, session, push). Output and details are redacted before they are stored; an
 * entry that ends a step gets the duration since the step's `started` entry; a failed step gets a fix hint. Every entry
 * is published as the ephemeral `run.log` event for live views.
 */
import { RUN_LOG_OUTPUT_MAX, type RunLogEntry, type RunLogState, type RunLogStep } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import { fixHint } from './setup-hold.js';

export interface RunLogRecord {
  step: RunLogStep;
  state: RunLogState;
  source?: 'master' | 'node';
  at?: string;
  duration_ms?: number | null;
  detail?: string | null;
  output?: string | null;
  hint?: string | null;
}

export interface RunLogServiceOptions {
  repos: Pick<Repositories, 'runLog' | 'runs'>;
  events?: EventBus;
  redact?: (text: string) => string;
  now?: () => number;
}

/** Hints for a failed step when its error names nothing more specific. */
const STEP_HINTS: Partial<Record<RunLogStep, string>> = {
  placement: 'Check that a node with free capacity and a usable account is connected (Nodes, Accounts pages).',
  dispatch: 'Check that the node is connected (Nodes page).',
  secrets: "Check the project's secrets and the account login (Secrets, Accounts pages).",
  workspace: 'Check the repo remotes and their credentials (Repos page).',
  tools: 'Check the tool install on the node (Nodes page, tools).',
  image: "Check the project's run image (.vibemachine/Dockerfile) and the node's Docker (Nodes page).",
  container: "Check the node's Docker or systemd and its free memory (Nodes page).",
  push: 'Check push access to the repo remote (Repos page; branch protection, credentials).',
  merge: 'Look at the merge task the master created, or merge the run branch by hand.',
};

const LINE_MAX = 500;

export class RunLogService {
  constructor(private readonly opts: RunLogServiceOptions) {}

  private get now(): number {
    return (this.opts.now ?? Date.now)();
  }

  private redact(text: string | null | undefined, max: number): string | null {
    if (!text) return null;
    const red = this.opts.redact ? this.opts.redact(text) : text;
    return red.length > max ? `…${red.slice(red.length - max + 1)}` : red;
  }

  /** Appends an entry (unknown runs are ignored → null). */
  record(runId: string, input: RunLogRecord): RunLogEntry | null {
    const { repos } = this.opts;
    const run = repos.runs.get(runId);
    if (!run) return null;
    const at = input.at ?? new Date(this.now).toISOString();
    let duration = input.duration_ms ?? null;
    if (duration === null && input.state !== 'started' && input.state !== 'info') {
      const started = repos.runLog
        .list(runId)
        .reverse()
        .find((e) => e.step === input.step);
      if (started?.state === 'started') duration = Math.max(0, Date.parse(at) - Date.parse(started.at));
    }
    const output = this.redact(input.output, RUN_LOG_OUTPUT_MAX);
    const detail = this.redact(input.detail?.replace(/\s+/g, ' '), LINE_MAX);
    const hint =
      input.hint !== undefined
        ? input.hint
        : input.state === 'failed'
          ? (fixHint(`${detail ?? ''}\n${output ?? ''}`) ?? STEP_HINTS[input.step] ?? null)
          : null;
    const entry = repos.runLog.append({
      run_id: runId,
      step: input.step,
      state: input.state,
      at,
      duration_ms: duration,
      source: input.source ?? 'master',
      detail,
      output,
      hint,
    });
    this.opts.events?.publish({
      type: 'run.log',
      actor: 'system',
      project_id: run.project_id,
      run_id: runId,
      summary: `${input.step} ${input.state}`,
      data: { run_id: runId, entry } as never,
    });
    return entry;
  }

  list(runId: string): RunLogEntry[] {
    return this.opts.repos.runLog.list(runId);
  }
}

/** The log as plain text (download, `vibem run log --system`). */
export function runLogText(entries: readonly RunLogEntry[]): string {
  const lines: string[] = [];
  for (const e of entries) {
    const dur = e.duration_ms !== null ? ` (${formatDuration(e.duration_ms)})` : '';
    lines.push(`${e.at}  ${`${e.step} ${e.state}${dur}`.padEnd(28)}${e.detail ? `  ${e.detail}` : ''}`.trimEnd());
    if (e.output) for (const l of e.output.split('\n')) lines.push(`    | ${l}`);
    if (e.hint) lines.push(`    hint: ${e.hint}`);
  }
  return lines.join('\n') + (lines.length ? '\n' : '');
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const m = Math.floor(ms / 60_000);
  return `${m} min ${Math.round((ms % 60_000) / 1000)} s`;
}
