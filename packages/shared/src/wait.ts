/**
 * Waits (task VM-809): one implementation of "wait until a run ends, a node is online, a provisioning session or step
 * gets somewhere, a job ends or an artifact appears", shared by the `vibem … wait` commands (client-side polling with
 * the CLI's clock) and the `POST /wait` API route behind the MCP `wait_for` tool (server-side, capped). Zod-free: the
 * CLI loads it through `@vibem/shared/light`.
 */

export const WAIT_KINDS = ['run', 'node', 'provision', 'job', 'artifact', 'pipeline_run'] as const;
export type WaitKind = (typeof WAIT_KINDS)[number];

/** Run states a run can be waited for: `ended` (any end state), `running`, or one status. */
export const RUN_ENDED_STATUSES = ['succeeded', 'failed', 'stopped', 'lost', 'yielded', 'limited', 'idle'] as const;
const RUN_ENDED = new Set<string>(RUN_ENDED_STATUSES.filter((s) => s !== 'idle'));
const INTERACTIVE = new Set(['controller', 'chat']);

/**
 * Whether a run has ended. `idle` ends only an interactive session (controller, chat or a taken-over run): a work run
 * is `idle` only while its session is kept on a usage limit, and it resumes after the reset with its tasks (VM-1677,
 * VM-1794). A run read without its mode counts `idle` as ended.
 */
export function runEnded(run: { status: string; mode?: string; takeover?: boolean | null }): boolean {
  if (run.status !== 'idle') return RUN_ENDED.has(run.status);
  return run.mode === undefined || INTERACTIVE.has(run.mode) || run.takeover === true;
}
/**
 * Steps of a run's system log (`RUN_LOG_STEPS` of the run schema, kept zod-free here; a test keeps them equal) that
 * `vibem run wait <id> --step <name>` waits for (VM-1769).
 */
export const RUN_WAIT_STEPS = [
  'queued',
  'placement',
  'dispatch',
  'secrets',
  'workspace',
  'files',
  'tools',
  'image',
  'container',
  'session',
  'push',
  'end',
  'merge',
  'git',
] as const;
/** Steps that come after the run ended (the master merges an ended run's branch): their absence at the end is no answer. */
const AFTER_END_STEPS = new Set(['end', 'merge']);
const JOB_ENDED = new Set(['succeeded', 'failed', 'cancelled']);
const PROVISION_ENDED = new Set(['done', 'failed', 'cancelled']);
const STEP_FINISHED = new Set(['done', 'skipped']);
const PIPELINE_RUN_ENDED = new Set(['succeeded', 'failed', 'cancelled', 'rejected', 'skipped']);

/** What to wait for. `id`: run, provision or job id; node ULID or name. */
export interface WaitSpec {
  kind: WaitKind;
  id?: string;
  /**
   * run: `ended` (default) | `running` | a run status; node: `online` (default: connected, not unreachable) | a node
   * status; provision: `ended` (default without `step`) | a session status.
   */
  until?: string;
  /**
   * provision: wait until this step (id or 1-based number) is done or skipped; run (VM-1769): until this system log step
   * (`push`, `merge`, `container`, …) finished — ok, warn or info reach it, failed cannot.
   */
  step?: string;
  /** artifact: the task (key or id) the artifact is linked to. */
  task?: string;
  /** artifact: only artifacts of this run. */
  run?: string;
  /** artifact: name glob (`*`, `?`); default `*`. */
  name?: string;
}

/**
 * One check: `reached`, `pending` (keep waiting) or `never` (cannot be reached any more, e.g. a run waited for
 * `running` that already ended, a failed step). `state` is a one-line summary; `item` the object read (null when
 * there is none yet, e.g. a node that has not joined).
 */
export interface WaitCheck {
  outcome: 'reached' | 'pending' | 'never';
  state: string;
  item: unknown;
}

export interface WaitResult extends Omit<WaitCheck, 'outcome'> {
  outcome: 'reached' | 'timeout' | 'never';
  waited_ms: number;
}

/** Calls an API operation (the CLI's `ctx.call`, the master's in-process client). Errors carry `status`. */
export type WaitFetch = (operationId: string, input: unknown) => Promise<unknown>;

/** Poll interval: starts at `min`, grows ×1.5 per poll up to `max`. */
export const WAIT_INTERVAL = { min: 1000, max: 10_000 } as const;

export function nextWaitInterval(
  prev: number | undefined,
  min: number = WAIT_INTERVAL.min,
  max: number = WAIT_INTERVAL.max,
): number {
  return prev === undefined ? min : Math.min(max, Math.round(prev * 1.5));
}

/** `*` = any characters, `?` = one, everything else literal; case-insensitive (artifact names are files). */
export function globMatch(glob: string, name: string): boolean {
  const re = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${re}$`, 'is').test(name);
}

/** Problems with a spec (missing id, unknown state), as messages; empty when it is valid. */
export function waitSpecProblems(spec: WaitSpec): string[] {
  const out: string[] = [];
  if (!(WAIT_KINDS as readonly string[]).includes(spec.kind)) out.push(`unknown kind ${String(spec.kind)}`);
  if (spec.kind === 'artifact') {
    if (!spec.task && !spec.run) out.push('artifact waits need a task or a run');
  } else if (!spec.id) out.push(`${spec.kind} waits need an id`);
  const states: Partial<Record<WaitKind, readonly string[]>> = {
    run: ['ended', 'running', 'queued', 'starting', ...RUN_ENDED_STATUSES],
    node: ['online', 'ready', 'cordoned', 'draining', 'unreachable'],
    provision: ['ended', 'inspecting', 'awaiting_approval', 'executing', 'joining', 'done', 'failed', 'cancelled'],
  };
  const allowed = states[spec.kind];
  if (spec.until !== undefined) {
    if (!allowed) out.push(`${spec.kind} waits take no state`);
    else if (!allowed.includes(spec.until)) out.push(`${spec.kind} state must be one of ${allowed.join(', ')}`);
  }
  if (spec.step !== undefined && spec.kind !== 'provision' && spec.kind !== 'run') {
    out.push('only run and provision waits take a step');
  }
  if (spec.step !== undefined && spec.kind === 'run' && !(RUN_WAIT_STEPS as readonly string[]).includes(spec.step)) {
    out.push(`run step must be one of ${RUN_WAIT_STEPS.join(', ')}`);
  }
  if (spec.step !== undefined && spec.until !== undefined) out.push('pass a state or a step, not both');
  return out;
}

const statusOf = (e: unknown) => (e as { status?: number } | null)?.status;

type Run = {
  id: string;
  status: string;
  mode?: string;
  takeover?: boolean | null;
  task_id?: string | null;
  exit_code?: number | null;
};
type RunLogItem = { seq: number; step: string; state: string; detail?: string | null };
type Node = { id: string; name: string; status: string; cordon_reason?: string | null };
type Step = { id: string; title: string; status: string; note?: string | null };
type Provision = { id: string; status: string; error?: string | null; plan?: { steps: Step[] } | null };
type Job = { id: string; kind: string; status: string; error?: string | null };
type Artifact = { id: string; name: string; kind: string; created_at: string };
type PipelineRunView = { id: string; pipeline_name: string; status: string; error?: string | null };

/** One check of `spec` (one or a few API reads). */
export async function checkWait(spec: WaitSpec, fetch: WaitFetch): Promise<WaitCheck> {
  switch (spec.kind) {
    case 'run': {
      const run = (await fetch('getRun', { params: { id: spec.id } })) as Run;
      const until = spec.until ?? 'ended';
      const ended = runEnded(run);
      const kept = run.status === 'idle' && !ended ? ' (kept on a usage limit; resumes after the reset)' : '';
      const state = `run ${run.id} ${run.status}${kept}`;
      if (spec.step !== undefined) return runStepCheck(spec.step, run, ended, state, fetch);
      if (until === 'ended') return { outcome: ended ? 'reached' : 'pending', state, item: run };
      if (until === 'running') {
        if (run.status === 'running') return { outcome: 'reached', state, item: run };
        return { outcome: ended ? 'never' : 'pending', state, item: run };
      }
      if (run.status === until) return { outcome: 'reached', state, item: run };
      return { outcome: ended ? 'never' : 'pending', state, item: run };
    }
    case 'node': {
      let node: Node;
      try {
        node = (await fetch('getNode', { params: { id: spec.id } })) as Node;
      } catch (e) {
        // Not joined yet: keep waiting.
        if (statusOf(e) === 404) return { outcome: 'pending', state: `node ${spec.id} not joined yet`, item: null };
        throw e;
      }
      const until = spec.until ?? 'online';
      const state = `node ${node.name} ${node.status}${node.cordon_reason ? ` (${node.cordon_reason})` : ''}`;
      const reached = until === 'online' ? node.status !== 'unreachable' : node.status === until;
      return { outcome: reached ? 'reached' : 'pending', state, item: node };
    }
    case 'provision': {
      const s = (await fetch('getProvision', { params: { id: spec.id } })) as Provision;
      const ended = PROVISION_ENDED.has(s.status);
      if (spec.step !== undefined) {
        const steps = s.plan?.steps ?? [];
        const n = /^\d+$/.test(spec.step) ? Number(spec.step) : NaN;
        const step = steps.find((x) => x.id === spec.step) ?? (n >= 1 ? steps[n - 1] : undefined);
        if (!step) {
          const state = `provision ${s.id} ${s.status}, no step ${spec.step} yet`;
          return { outcome: ended ? 'never' : 'pending', state, item: s };
        }
        const state = `provision ${s.id} ${s.status}, step ${step.id} ${step.status}: ${step.title}`;
        if (STEP_FINISHED.has(step.status)) return { outcome: 'reached', state, item: s };
        return { outcome: step.status === 'failed' || ended ? 'never' : 'pending', state, item: s };
      }
      const until = spec.until ?? 'ended';
      const state = `provision ${s.id} ${s.status}${s.error ? `: ${s.error}` : ''}`;
      if (until === 'ended') return { outcome: ended ? 'reached' : 'pending', state, item: s };
      if (s.status === until) return { outcome: 'reached', state, item: s };
      return { outcome: ended ? 'never' : 'pending', state, item: s };
    }
    case 'job': {
      const job = (await fetch('getJob', { params: { id: spec.id } })) as Job;
      const state = `job ${job.kind} ${job.id} ${job.status}${job.status === 'failed' && job.error ? `: ${job.error}` : ''}`;
      return { outcome: JOB_ENDED.has(job.status) ? 'reached' : 'pending', state, item: job };
    }
    case 'pipeline_run': {
      const r = (await fetch('getPipelineRun', { params: { id: spec.id } })) as PipelineRunView;
      const state = `pipeline ${r.pipeline_name} run ${r.id} ${r.status}${r.error ? `: ${r.error}` : ''}`;
      return { outcome: PIPELINE_RUN_ENDED.has(r.status) ? 'reached' : 'pending', state, item: r };
    }
    case 'artifact': {
      const glob = spec.name ?? '*';
      const query = { ...(spec.task ? { task: spec.task } : {}), ...(spec.run ? { run: spec.run } : {}), limit: 200 };
      const page = (await fetch('listArtifacts', { query })) as { items: Artifact[] };
      const hit = page.items.find((a) => globMatch(glob, a.name));
      const where = [spec.task && `task ${spec.task}`, spec.run && `run ${spec.run}`].filter(Boolean).join(', ');
      if (hit) return { outcome: 'reached', state: `artifact ${hit.id} ${hit.kind} ${hit.name}`, item: hit };
      return { outcome: 'pending', state: `no artifact ${glob} on ${where} yet`, item: null };
    }
  }
}

/**
 * A run's system log step (VM-1769): the newest entry of the step decides — `started` keeps waiting, `failed` cannot be
 * reached any more, any other state reaches it. Without an entry an ended run's step never comes, except the steps that
 * follow the end (`end`, `merge`): those keep waiting until the timeout.
 */
async function runStepCheck(
  step: string,
  run: Run,
  ended: boolean,
  runState: string,
  fetch: WaitFetch,
): Promise<WaitCheck> {
  const log = (await fetch('getRunLog', { params: { id: run.id }, query: {} })) as { items: RunLogItem[] };
  const last = log.items
    .filter((e) => e.step === step)
    .sort((a, b) => a.seq - b.seq)
    .at(-1);
  if (!last) {
    const state = `${runState}, no ${step} step yet`;
    return { outcome: ended && !AFTER_END_STEPS.has(step) ? 'never' : 'pending', state, item: run };
  }
  const state = `${runState}, step ${step} ${last.state}${last.detail ? `: ${last.detail}` : ''}`;
  const item = { ...run, step: last };
  if (last.state === 'started')
    return { outcome: ended && !AFTER_END_STEPS.has(step) ? 'never' : 'pending', state, item };
  return { outcome: last.state === 'failed' ? 'never' : 'reached', state, item };
}

export interface WaitLoopOptions {
  fetch: WaitFetch;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  timeoutMs: number;
  /** Poll interval bounds (default WAIT_INTERVAL). */
  interval?: { min: number; max: number };
  /** Called with every new state line (the CLI prints progress). */
  onState?: (state: string) => void;
  /** Stops early (the request went away). */
  signal?: AbortSignal;
}

/** Polls until reached, never reachable, or `timeoutMs` passed (the last sleep is cut to the deadline). */
export async function waitFor(spec: WaitSpec, opts: WaitLoopOptions): Promise<WaitResult> {
  const start = opts.now();
  const deadline = start + opts.timeoutMs;
  const { min, max } = opts.interval ?? WAIT_INTERVAL;
  let interval: number | undefined;
  let last = '';
  for (;;) {
    const check = await checkWait(spec, opts.fetch);
    if (check.state !== last) opts.onState?.(check.state);
    last = check.state;
    const waited_ms = opts.now() - start;
    if (check.outcome !== 'pending') return { ...check, outcome: check.outcome, waited_ms };
    const left = deadline - opts.now();
    if (left <= 0 || opts.signal?.aborted) return { ...check, outcome: 'timeout', waited_ms };
    interval = nextWaitInterval(interval, min, max);
    await opts.sleep(Math.min(interval, left));
  }
}
