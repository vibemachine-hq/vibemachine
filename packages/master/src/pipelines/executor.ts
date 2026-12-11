/**
 * Pipeline executor (SPEC §17.45.5, task VM-988). Each run is a `pipeline_run` job in a queue of its own (at most
 * `pipelines.max_parallel` at once), never behind other master jobs.
 *
 * - **Steps** run in order on their target ({@link PipelineTargets}); each gets its env (vars, the run's vars, the
 *   step's env, secret values, `VIBEM_*`, earlier steps' outputs as `VIBEM_STEP_<STEP>_<KEY>`). A failed attempt is
 *   retried `retries` times after `retry_delay_seconds`; then `on_failure` decides: `stop`, `continue` (the run still
 *   fails) or `rollback` (the `rollback_steps` run with `VIBEM_FAILED_STEP`, then the run fails). A step's timeout
 *   aborts its target.
 * - **Logs**: per step, the redacted tail (256 KiB). Output is redacted line by line before it is stored: the run's
 *   secret values (and each line of multi-line ones) and everything the master's redactor knows.
 * - **Concurrency** per pipeline (`rules.concurrency`): `queue` (one run at a time, the next waits), `replace` (a new
 *   run cancels the waiting and the running ones) or `skip` (recorded as a `skipped` run).
 * - **Cancel** stops the current step and runs nothing else (no rollback). **Rerun** starts a new run of the same
 *   version with the same trigger and vars from a step, copying earlier steps' outputs.
 * - **Results**: events `pipeline.started|succeeded|failed|cancelled`; a failed run keeps one open, non-blocking inbox
 *   item per pipeline (updated by later failures, resolved by the next success).
 * - A run interrupted by a master shutdown or restart fails and is never repeated on its own (a deploy must not run
 *   twice unasked); rerun it from the step. Except a step marked `resume_after_restart` (a wait or a check that is safe
 *   to repeat, VM-1025: a pipeline that updates this very master): interrupted there, the run goes back to the queue
 *   and continues at that step after the restart.
 */
import {
  PIPELINE_OUTPUT_MAX_BYTES,
  PIPELINE_OUTPUT_MAX_KEYS,
  PIPELINE_RUN_TERMINAL,
  PIPELINE_STEP_LOG_MAX_BYTES,
  parseExternalSecretRef,
  pipelineTargetKind,
  type JsonObject,
  type Pipeline,
  type PipelineRun,
  type PipelineRunRequest,
  type PipelineRunStatus,
  type PipelineRunStep,
  type PipelineRunTrigger,
  type PipelineStep,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import { HealthItems } from '../inbox/health.js';
import type { JobContext, JobService } from '../jobs/index.js';
import { inWindows } from './rules.js';
import { summary, type PipelineCaller, type PipelineService } from './service.js';
import type { PipelineReconcileEnd, PipelineTargets } from './targets.js';

export const PIPELINE_RUN_JOB = 'pipeline_run';
/** Dedup key prefix of a run's approval card: `pipeline-run:<run id>`. */
export const PIPELINE_APPROVAL_KEY = 'pipeline-run:';

/** The fields of a pipeline a run needs, at one version. */
export type PipelineDefinition = Pick<
  Pipeline,
  'id' | 'version' | 'project_id' | 'name' | 'rules' | 'vars' | 'secrets' | 'steps' | 'rollback_steps'
>;

/** Runs that hold or wait for the pipeline's one slot. */
const ACTIVE: readonly PipelineRunStatus[] = ['queued', 'waiting_window', 'waiting_approval', 'running'];
const DEFAULT_TIMEOUT_MIN = 15;
const DEFAULT_RETRY_DELAY_S = 30;
/** How long a target may take to return after its step was aborted before the executor gives up on it. */
const ABORT_GRACE_MS = 10_000;
const LOG_FLUSH_MS = 1000;
const PENDING_LINE_MAX = 64 * 1024;

export interface PipelineRunServiceDeps {
  repos: Pick<Repositories, 'pipelines' | 'pipelineRuns' | 'history' | 'jobs' | 'inbox'>;
  pipelines: PipelineService;
  /** The pipelines' own job queue (`kinds.only: ['pipeline_run']`). */
  jobs: JobService;
  targets: PipelineTargets;
  /** Secret metadata and values by name; absent = pipelines with secrets fail their run. */
  secrets?: {
    get(name: string): { name: string; project_ids: readonly string[] } | undefined;
    reveal(name: string): string;
    /**
     * External secret refs (VM-1218, `<integration>:<mount>/<path>#<key>`): read from the secrets integration, waiting
     * for its backend (`projectId` null = a global pipeline: the integration must serve every project).
     */
    resolve?(name: string, opts: { projectId?: string | null }): Promise<string>;
  };
  /**
   * The credential refs (`auth.secret`, `auth.extra.*`) of an integration a step names, for the run to read its
   * external ones before it starts (VM-1218); [] when it is unknown or not usable by the project.
   */
  integrationCredentials?: (ref: string, projectId: string | null) => string[];
  /** The master's redactor (known secrets and patterns). */
  redact?: (text: string) => string;
  events?: EventBus;
  now?: () => number;
  /** Waits (retry delays); resolves early when the signal aborts. Tests pass a fast one. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Length of a timeout minute (tests shrink it). */
  minuteMs?: number;
  /** Grace after an abort before a target that does not return is left behind (tests shrink it). */
  abortGraceMs?: number;
  /** The owner's timezone for `rules.windows` (`schedule.timezone`); UTC when absent. */
  timeZone?: () => string;
  /** Approval cards (§17.45.4, VM-989): one inbox item per run waiting for the owner. */
  approvals?: PipelineApprovals;
}

/** The inbox side of approvals: the card with the planned steps, closed when the run no longer waits. */
export interface PipelineApprovals {
  open(run: PipelineRun, plan: string): void;
  close(run: PipelineRun, note: string): void;
}

const defaultSleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });

/** `build-web` → `BUILD_WEB` (env names of step outputs). */
export const stepEnvName = (step: string) => step.toUpperCase().replace(/[^A-Z0-9]/g, '_');

/**
 * `key=value` lines of `$VIBEM_OUTPUT`: at most 64 keys of 4 KiB; other lines are reported, redacted by `redact` before
 * they are cut to 80 characters (a cut secret is no longer the value the redactor knows, VM-1272).
 */
export function parseOutputs(
  text: string,
  redact: (text: string) => string = (t) => t,
): { outputs: Record<string, string>; problems: string[] } {
  const outputs: Record<string, string> = {};
  const problems: string[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (!line.trim() || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    const key = eq > 0 ? line.slice(0, eq).trim() : '';
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key)) {
      problems.push(`output line ignored (expected key=value): ${redact(line).slice(0, 80)}`);
      continue;
    }
    const value = line.slice(eq + 1);
    if (Buffer.byteLength(value) > PIPELINE_OUTPUT_MAX_BYTES) {
      problems.push(`output ${key} ignored: longer than ${PIPELINE_OUTPUT_MAX_BYTES} bytes`);
      continue;
    }
    if (!(key in outputs) && Object.keys(outputs).length >= PIPELINE_OUTPUT_MAX_KEYS) {
      problems.push(`output ${key} ignored: at most ${PIPELINE_OUTPUT_MAX_KEYS} keys`);
      continue;
    }
    outputs[key] = value;
  }
  return { outputs, problems };
}

/** Replaces known values in text; multi-line values also line by line (output arrives in lines). */
export class RunRedactor {
  private readonly values: string[] = [];

  constructor(private readonly base?: (text: string) => string) {}

  add(value: string): void {
    const parts = [value, ...value.split(/\r?\n/).map((l) => l.trim())].filter((v) => v.length >= 4);
    for (const v of parts) if (!this.values.includes(v)) this.values.push(v);
    // Longest first, so a value that contains another is replaced whole.
    this.values.sort((a, b) => b.length - a.length);
  }

  /**
   * Where `text` may be cut at or before `at` without splitting a known value (VM-1272): each half alone would no
   * longer be recognised. A cut also moves back to just after a whitespace within the last 4 KiB, so a token the
   * base patterns know (no whitespace inside) stays whole too.
   */
  cutPoint(text: string, at: number): number {
    let cut = Math.max(0, Math.min(at, text.length));
    const window = text.slice(Math.max(0, cut - 4096), cut);
    const ws = window.search(/\s\S*$/);
    if (ws >= 0) cut = cut - window.length + ws + 1;
    for (let moved = true; moved;) {
      moved = false;
      for (const v of this.values) {
        const i = text.indexOf(v, Math.max(0, cut - v.length + 1));
        if (i >= 0 && i < cut) [cut, moved] = [i, true];
      }
    }
    return cut;
  }

  /** The longest known value (characters a cut keeps back so a value can still arrive whole). */
  get longest(): number {
    return this.values[0]?.length ?? 0;
  }

  redact(text: string): string {
    let out = text;
    for (const v of this.values) out = out.split(v).join('[REDACTED]');
    return this.base ? this.base(out) : out;
  }
}

/** A step's log: complete lines are redacted and appended, the tail is capped, writes are batched. */
export class StepLog {
  private text = '';
  private pending = '';
  private cut = false;
  private lastFlush = 0;
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly redactor: RunRedactor,
    private readonly store: (text: string) => void,
    private readonly now: () => number,
    initial = '',
  ) {
    this.text = initial;
  }

  write(chunk: string): void {
    this.pending += chunk;
    const nl = this.pending.lastIndexOf('\n');
    if (nl >= 0) {
      this.append(this.pending.slice(0, nl + 1));
      this.pending = this.pending.slice(nl + 1);
    } else if (this.pending.length > PENDING_LINE_MAX) {
      // A long line is split, but never through a known value (VM-1272): the cut keeps back the longest one's length
      // (its rest may still be on the way) and moves before any value it would split.
      const keep = Math.min(Math.max(this.redactor.longest, 4096), PENDING_LINE_MAX / 2);
      const at = this.redactor.cutPoint(this.pending, this.pending.length - keep) || this.pending.length - keep;
      this.append(`${this.pending.slice(0, at)}\n`);
      this.pending = this.pending.slice(at);
    }
    const wait = LOG_FLUSH_MS - (this.now() - this.lastFlush);
    if (wait <= 0) this.flush();
    else if (!this.timer) {
      // A quiet step's last lines are stored within a second too (live logs), not only when it ends.
      this.timer = setTimeout(() => this.flush(), wait);
      this.timer.unref();
    }
  }

  /** A line of the executor's own (attempts, exit codes, retries). */
  note(line: string): void {
    this.end();
    this.append(`── ${line}\n`);
    this.flush();
  }

  /** Writes out a last partial line. */
  end(): void {
    if (this.pending) this.append(`${this.pending}\n`);
    this.pending = '';
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.lastFlush = this.now();
    this.store(this.cut ? `… (earlier output cut: the log keeps the last 256 KiB)\n${this.text}` : this.text);
  }

  private append(raw: string): void {
    this.text += this.redactor.redact(raw);
    if (Buffer.byteLength(this.text) > PIPELINE_STEP_LOG_MAX_BYTES) {
      const buf = Buffer.from(this.text);
      let tail = buf.subarray(buf.length - PIPELINE_STEP_LOG_MAX_BYTES).toString();
      const nl = tail.indexOf('\n');
      if (nl >= 0 && nl < 4096) tail = tail.slice(nl + 1);
      this.text = tail;
      this.cut = true;
    }
  }
}

interface Execution {
  run: PipelineRun;
  def: PipelineDefinition;
  steps: PipelineRunStep[];
  env: Record<string, string>;
  redactor: RunRedactor;
  signal: AbortSignal;
  /** Step outputs as written (the run record keeps them redacted); copied ones come from the record. */
  outputs: Record<string, Record<string, string>>;
  /** Values of the external secret refs the run uses, read before it started (VM-1218). */
  external: Map<string, string>;
  /** A step said there is nothing more to do (VM-1563, `PipelineStepResult.end_run`): the reason. */
  endRun?: string;
}

/** Every secret ref a definition names: its secrets, ssh/docker credentials and header values (VM-1218). */
export function secretRefsOf(def: Pick<PipelineDefinition, 'secrets' | 'steps' | 'rollback_steps'>): string[] {
  const refs = new Set<string>(def.secrets.map((s) => s.secret));
  for (const step of [...def.steps, ...def.rollback_steps]) {
    const t = step.target;
    for (const name of [
      t.ssh?.key_secret,
      t.ssh?.password_secret,
      t.docker?.ca_secret,
      t.docker?.cert_secret,
      t.docker?.key_secret,
    ]) {
      if (name) refs.add(name);
    }
    for (const v of Object.values(t.http?.headers ?? {})) if (typeof v !== 'string') refs.add(v.secret);
  }
  return [...refs];
}

/** The integrations a definition's steps name (ssh, docker, portainer, kubernetes targets). */
export function integrationsOf(def: Pick<PipelineDefinition, 'steps' | 'rollback_steps'>): string[] {
  const refs = new Set<string>();
  for (const { target: t } of [...def.steps, ...def.rollback_steps]) {
    for (const ref of [t.ssh?.integration, t.docker?.integration, t.portainer?.integration, t.kubernetes?.integration])
      if (ref) refs.add(ref);
  }
  return [...refs];
}

export class PipelineRunService {
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly minuteMs: number;
  private readonly graceMs: number;
  private readonly health: HealthItems;

  constructor(private readonly deps: PipelineRunServiceDeps) {
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? defaultSleep;
    this.minuteMs = deps.minuteMs ?? 60_000;
    this.graceMs = deps.abortGraceMs ?? ABORT_GRACE_MS;
    this.health = new HealthItems({ repos: deps.repos, events: deps.events, now: this.now });
    deps.jobs.register(PIPELINE_RUN_JOB, (ctx) => this.execute(ctx));
  }

  private get runs() {
    return this.deps.repos.pipelineRuns;
  }

  private iso(): string {
    return new Date(this.now()).toISOString();
  }

  // ── reading ────────────────────────────────────────────────────────────────

  /** A run the caller may see (confined callers: their project's). */
  get(id: string, caller: PipelineCaller): PipelineRun {
    const run = this.runs.get(id);
    if (!run || (caller.project !== null && run.project_id !== caller.project)) {
      throw HttpError.notFound(`pipeline run ${id} not found`);
    }
    return run;
  }

  detail(id: string, caller: PipelineCaller): PipelineRun & { logs: Record<string, string> } {
    const run = this.get(id, caller);
    return { ...run, logs: this.runs.logs(run.id) };
  }

  list(ref: string, projectRef: string | undefined, caller: PipelineCaller): PipelineRun[] {
    const p = this.deps.pipelines.get(ref, projectRef, caller);
    return this.runs.list(p.id);
  }

  /** The definition a run uses: the pipeline now, or its history at that version. */
  definition(pipelineId: string, version: number): PipelineDefinition {
    const now = this.deps.repos.pipelines.get(pipelineId);
    if (now && now.version === version) return now;
    const rec = this.deps.repos.history.get('pipeline', pipelineId, version);
    if (!rec) throw HttpError.conflict(`version ${version} of the pipeline is no longer in its history`);
    return rec.data as unknown as PipelineDefinition;
  }

  // ── starting ───────────────────────────────────────────────────────────────

  /** `POST /pipelines/:id/run`: a manual run. */
  manual(ref: string, body: PipelineRunRequest, projectRef: string | undefined, caller: PipelineCaller): PipelineRun {
    const p = this.deps.pipelines.get(ref, projectRef, caller);
    this.mayRun(p, caller);
    if (!p.enabled) throw HttpError.conflict(`pipeline ${p.name} is disabled`);
    // Runs start only pipelines meant to be started by hand (§17.45.3); the owner and controllers start any.
    if (caller.kind === 'run' && !p.triggers.some((t) => t.type === 'manual')) {
      throw new HttpError(403, 'forbidden', `pipeline ${p.name} has no manual trigger: runs cannot start it`);
    }
    for (const k of Object.keys(body.vars ?? {})) {
      if (p.secrets.some((s) => s.env === k)) {
        throw HttpError.badRequest(`--var ${k} would replace a secret of the pipeline`, { field: 'vars' });
      }
    }
    const from = body.from_step === undefined ? 0 : this.stepIndex(p, body.from_step);
    return this.start(p, {
      trigger: { type: 'manual', event_seq: null, ref: null, sha: null, data: { by: caller.actor } },
      vars: body.vars ?? {},
      from,
      copied: [],
      actor: caller.actor,
      // The owner starting a run is the approval; anyone else's start waits for the owner's card.
      approval: p.approval && caller.kind !== 'owner',
    });
  }

  /** Who may start, cancel and rerun runs of a pipeline (§17.45.6). */
  private mayRun(p: PipelineDefinition & { runs_may_run?: boolean; approval?: boolean }, caller: PipelineCaller) {
    if (caller.kind === 'run' && !p.runs_may_run) {
      throw new HttpError(
        403,
        'forbidden',
        `runs may not start pipeline ${p.name}: the owner has not turned on runs_may_run`,
      );
    }
    if (caller.kind === 'other')
      throw new HttpError(403, 'forbidden', 'only the owner, controllers and runs run pipelines');
    if (p.project_id === null && caller.kind !== 'owner') {
      throw new HttpError(403, 'forbidden', 'global pipelines are the owner’s (SPEC §17.45.6)');
    }
  }

  private stepIndex(def: PipelineDefinition, step: string | number): number {
    const i = typeof step === 'number' ? step - 1 : def.steps.findIndex((s) => s.name === step);
    if (i < 0 || i >= def.steps.length) {
      throw HttpError.badRequest(`step ${step} is not a step of pipeline ${def.name}`, { field: 'from_step' });
    }
    return i;
  }

  /**
   * Creates a run under the pipeline's concurrency rule and dispatches it. `copied` are earlier steps' records (a
   * rerun's), the steps before `from` are skipped.
   */
  start(
    def: PipelineDefinition,
    input: {
      trigger: PipelineRunTrigger;
      vars: Record<string, string>;
      from: number;
      copied: PipelineRunStep[];
      actor: string;
      rerun_of?: string;
      /** The run waits for the owner's approval card first. */
      approval?: boolean;
    },
  ): PipelineRun {
    const active = this.runs.list(def.id, ACTIVE);
    const concurrency = def.rules.concurrency ?? 'queue';
    const steps = this.initialSteps(def, input.from, input.copied, input.rerun_of);
    const base = {
      pipeline_id: def.id,
      pipeline_name: def.name,
      pipeline_version: def.version,
      project_id: def.project_id,
      trigger: input.trigger,
      vars: input.vars,
      steps,
      rerun_of: input.rerun_of ?? null,
      from_step: input.from > 0 ? def.steps[input.from]!.name : null,
      created_by: input.actor,
    };
    if (concurrency === 'skip' && active.length) {
      const run = this.runs.create({
        ...base,
        status: 'skipped',
        steps: steps.map((s) => (s.status === 'pending' ? { ...s, status: 'skipped' } : s)),
        error: `skipped: run ${active[0]!.id} of ${def.name} is ${active[0]!.status} (concurrency skip)`,
        ended_at: this.iso(),
      });
      this.publish('pipeline.skipped', run, `pipeline ${def.name} skipped: another run is active`);
      return run;
    }
    const inside = inWindows(this.now(), def.rules.windows, this.tz());
    if (!inside && !input.approval && def.rules.window_policy === 'skip') {
      const run = this.runs.create({
        ...base,
        status: 'skipped',
        steps: steps.map((s) => (s.status === 'pending' ? { ...s, status: 'skipped' } : s)),
        error: `skipped: outside the pipeline's windows (window_policy skip)`,
        ended_at: this.iso(),
      });
      this.publish('pipeline.skipped', run, `pipeline ${def.name} skipped: outside its windows`);
      return run;
    }
    const status: PipelineRunStatus = input.approval ? 'waiting_approval' : inside ? 'queued' : 'waiting_window';
    const run = this.runs.create({ ...base, status });
    if (concurrency === 'replace') {
      for (const old of active) this.cancelRun(old, input.actor, `replaced by run ${run.id}`);
    }
    if (status === 'waiting_approval') this.deps.approvals?.open(run, this.planText(def, run));
    if (status === 'waiting_window') {
      this.publish('pipeline.waiting', run, `pipeline ${def.name} waits for its window`);
    }
    this.dispatch(def.id);
    return this.runs.get(run.id) ?? run;
  }

  private tz(): string {
    return this.deps.timeZone?.() ?? 'UTC';
  }

  /** What the approval card shows: trigger, commits, vars and every step's target and command. */
  planText(def: PipelineDefinition, run: PipelineRun): string {
    const t = run.trigger;
    const lines = [
      `Pipeline **${def.name}** v${def.version}, run ${run.id}, started by ${run.created_by}.`,
      `Trigger: ${t.type}${t.event_seq !== null ? ` (event ${t.event_seq})` : ''}${t.ref ? `, ref ${t.ref}` : ''}${t.sha ? ` at ${t.sha}` : ''}.`,
      ...(Object.keys(run.vars).length ? [`Vars for this run: ${Object.keys(run.vars).join(', ')}.`] : []),
      '',
      'Steps:',
      ...def.steps.map(
        (s, i) =>
          `${i + 1}. ${s.name}: ${summary(s)}${run.steps[i]?.status === 'skipped' ? ' (skipped: the run starts later)' : ''}`,
      ),
      ...(def.rollback_steps.length
        ? ['', 'On rollback:', ...def.rollback_steps.map((s) => `- ${s.name}: ${summary(s)}`)]
        : []),
    ];
    return lines.join('\n');
  }

  /** The owner answered a run's approval card: it runs (now or in its window), or ends `rejected`. */
  decide(runId: string, approved: boolean, by: string): PipelineRun | undefined {
    const run = this.runs.get(runId);
    if (!run || run.status !== 'waiting_approval') return run;
    if (!approved) {
      const ended = this.runs.update(
        run.id,
        {
          status: 'rejected',
          error: `not approved by ${by}`,
          ended_at: this.iso(),
          steps: run.steps.map((s) => (s.status === 'pending' ? { ...s, status: 'skipped' } : s)),
        },
        ['waiting_approval'],
      );
      if (ended) this.publish('pipeline.rejected', ended, `pipeline ${ended.pipeline_name} not approved`, by);
      this.dispatch(run.pipeline_id);
      return ended;
    }
    const def = this.deps.repos.pipelines.get(run.pipeline_id);
    const inside = inWindows(this.now(), def?.rules.windows, this.tz());
    const next = this.runs.update(run.id, { status: inside ? 'queued' : 'waiting_window' }, ['waiting_approval']);
    this.dispatch(run.pipeline_id);
    return next && this.runs.get(next.id);
  }

  /** Runs waiting for their window that are inside it now are queued (the schedules tick calls it). */
  tickWindows(): number {
    let n = 0;
    for (const run of this.runs.byStatus(['waiting_window'])) {
      const def = this.deps.repos.pipelines.get(run.pipeline_id);
      if (def && !inWindows(this.now(), def.rules.windows, this.tz())) continue;
      if (this.runs.update(run.id, { status: 'queued' }, ['waiting_window'])) n++;
      this.dispatch(run.pipeline_id);
    }
    return n;
  }

  private initialSteps(
    def: PipelineDefinition,
    from: number,
    copied: PipelineRunStep[],
    rerunOf: string | undefined,
  ): PipelineRunStep[] {
    const blank = (s: PipelineStep, phase: 'main' | 'rollback'): PipelineRunStep => ({
      name: s.name,
      phase,
      target: pipelineTargetKind(s.target),
      status: 'pending',
      attempts: 0,
      exit_code: null,
      started_at: null,
      ended_at: null,
      duration_ms: null,
      outputs: {},
      error: null,
    });
    return [
      ...def.steps.map((s, i) => {
        const b = blank(s, 'main');
        if (i >= from) return b;
        const prev = copied.find((c) => c.name === s.name && c.phase === 'main');
        return {
          ...b,
          status: 'skipped' as const,
          outputs: prev?.outputs ?? {},
          exit_code: prev?.exit_code ?? null,
          error: rerunOf ? `not run: outputs copied from run ${rerunOf}` : 'not run: the run started at a later step',
        };
      }),
      ...def.rollback_steps.map((s) => blank(s, 'rollback')),
    ];
  }

  /** Gives the pipeline's next queued run its job when none of its runs holds one (one run at a time). */
  private dispatch(pipelineId: string): void {
    // A queued run whose job ended without it (cancelled through /jobs) would block the pipeline: end it.
    for (const r of this.runs.list(pipelineId, ['queued'])) {
      const job = r.job_id ? this.deps.repos.jobs.get(r.job_id) : undefined;
      if (r.job_id && (!job || job.status === 'cancelled' || job.status === 'failed')) {
        const ended = this.runs.update(
          r.id,
          { status: 'cancelled', error: `its job ${job?.status ?? 'is gone'}`, ended_at: this.iso() },
          ['queued'],
        );
        if (ended) this.finished(ended);
      }
    }
    const active = this.runs.list(pipelineId, ACTIVE);
    if (active.some((r) => r.status === 'running' || (r.status === 'queued' && r.job_id))) return;
    const next = active.filter((r) => r.status === 'queued').at(-1); // oldest (the list is newest first)
    if (!next) return;
    const { job } = this.deps.jobs.enqueue({
      kind: PIPELINE_RUN_JOB,
      scope: next.project_id ? 'project' : 'global',
      project_id: next.project_id,
      params: { run_id: next.id, pipeline: next.pipeline_name },
      max_attempts: 1,
      key: next.id,
      created_by: next.created_by,
    });
    this.runs.update(next.id, { job_id: job.id });
  }

  /** `POST /pipeline-runs/:id/rerun`: same version, trigger and vars, from a step (default: the first failed one). */
  rerun(id: string, fromStep: string | number | undefined, caller: PipelineCaller): PipelineRun {
    const old = this.get(id, caller);
    const pipeline = this.deps.repos.pipelines.get(old.pipeline_id);
    if (!pipeline) throw HttpError.notFound('the pipeline of this run was removed');
    this.mayRun(pipeline, caller);
    if (!PIPELINE_RUN_TERMINAL.includes(old.status)) {
      throw HttpError.conflict(`run ${old.id} is ${old.status}: rerun it when it has ended`);
    }
    const def = this.definition(old.pipeline_id, old.pipeline_version);
    let from: number;
    if (fromStep !== undefined) from = this.stepIndex(def, fromStep);
    else {
      const main = old.steps.filter((s) => s.phase === 'main');
      from = main.findIndex(
        (s) => s.status !== 'succeeded' && !(s.status === 'skipped' && s.error?.startsWith('not run')),
      );
      if (from < 0)
        throw HttpError.badRequest('every step succeeded: name the step to rerun from', { field: 'from_step' });
    }
    // Outputs of the steps before `from` must exist: they ran (or were copied) in the old run.
    for (const s of old.steps.filter((x) => x.phase === 'main').slice(0, from)) {
      if (s.status !== 'succeeded' && s.status !== 'skipped') {
        throw HttpError.badRequest(
          `step ${s.name} did not succeed in run ${old.id}: rerun from it or an earlier step`,
          {
            field: 'from_step',
          },
        );
      }
    }
    return this.start(def, {
      trigger: old.trigger,
      vars: old.vars,
      from,
      copied: old.steps,
      actor: caller.actor,
      rerun_of: old.id,
      approval: pipeline.approval && caller.kind !== 'owner',
    });
  }

  // ── cancelling ─────────────────────────────────────────────────────────────

  /** `POST /pipeline-runs/:id/cancel`. */
  cancel(id: string, caller: PipelineCaller): PipelineRun {
    const run = this.get(id, caller);
    const pipeline = this.deps.repos.pipelines.get(run.pipeline_id);
    if (caller.kind === 'run' && !pipeline?.runs_may_run) {
      throw new HttpError(403, 'forbidden', 'runs may not cancel runs of this pipeline');
    }
    if (PIPELINE_RUN_TERMINAL.includes(run.status)) {
      throw new HttpError(409, 'invalid_transition', `cannot cancel a run that is ${run.status}`, { from: run.status });
    }
    return this.cancelRun(run, caller.actor, `cancelled by ${caller.actor}`);
  }

  /** A running run is aborted (its runner ends it `cancelled`); a waiting one ends at once. */
  private cancelRun(run: PipelineRun, actor: string, why: string): PipelineRun {
    const job = run.job_id ? this.deps.repos.jobs.get(run.job_id) : undefined;
    if (run.status === 'running' && job?.status === 'running') {
      this.runs.update(run.id, { error: why });
      this.deps.jobs.cancel(job, actor);
      return this.runs.get(run.id) ?? run;
    }
    if (job && job.status === 'queued') this.deps.jobs.cancel(job, actor);
    const ended = this.runs.update(
      run.id,
      {
        status: 'cancelled',
        error: why,
        ended_at: this.iso(),
        steps: run.steps.map((s) =>
          s.status === 'pending' || s.status === 'running' ? { ...s, status: 'cancelled' } : s,
        ),
      },
      ACTIVE,
    );
    if (!ended) return this.runs.get(run.id) ?? run;
    if (run.status === 'waiting_approval') this.deps.approvals?.close(ended, why);
    this.publish('pipeline.cancelled', ended, `pipeline ${ended.pipeline_name} cancelled`, actor);
    this.dispatch(run.pipeline_id);
    return ended;
  }

  // ── restart ────────────────────────────────────────────────────────────────

  /**
   * After the job queue started: runs whose job a restart ended (or that never got one) fail with a note, never
   * repeated on their own; then every pipeline's next queued run gets its turn. A run interrupted in a
   * `resume_after_restart` step goes back to the queue there; a run no such step picks up is offered to its targets'
   * `reconcile` first (VM-1395: a self-update rollback rewound the run's record with the restored backup).
   */
  async recover(): Promise<void> {
    const pipelines = new Set<string>();
    for (const run of this.runs.byStatus(ACTIVE)) {
      pipelines.add(run.pipeline_id);
      const job = run.job_id ? this.deps.repos.jobs.get(run.job_id) : undefined;
      const lost =
        run.status === 'running'
          ? !job || job.status !== 'running'
          : run.job_id !== null && (!job || job.status !== 'queued');
      if (!lost) continue;
      let step = run.status === 'running' ? this.resumableStep(run, run.steps) : undefined;
      let steps = run.steps;
      if (!step && run.status === 'running') {
        const plan = await this.reconciled(run);
        if (plan && 'end' in plan) {
          // The run had ended before the record was rewound (VM-1400): end it as it ended.
          for (const [name, text] of plan.logs) this.runs.setLog(run.id, name, text);
          const ended = this.runs.update(
            run.id,
            { status: 'failed', error: plan.end.error, ended_at: this.iso(), steps: plan.end.steps },
            ['running'],
          );
          if (ended) {
            this.finished(ended);
            continue;
          }
        } else if (plan) ({ step, steps } = plan);
      }
      if (step) {
        // Interrupted in a step that is safe to repeat: back to the queue with a new job (dispatch below).
        const requeued = this.runs.update(
          run.id,
          { status: 'queued', job_id: null, error: null, steps: this.resetFrom(steps, step) },
          ['running'],
        );
        if (requeued) {
          this.publishResumed(requeued, step);
          continue;
        }
      }
      const ended = this.runs.update(run.id, {
        status: 'failed',
        error: 'interrupted by a master restart: rerun it from the step',
        ended_at: this.iso(),
        steps: run.steps.map((s) =>
          s.status === 'pending' || s.status === 'running' ? { ...s, status: 'cancelled' } : s,
        ),
      });
      if (ended) this.finished(ended);
    }
    for (const target of Object.values(this.deps.targets)) {
      try {
        target?.recovered?.();
      } catch {
        // Housekeeping only.
      }
    }
    for (const id of pipelines) this.dispatch(id);
  }

  /**
   * The step a restart interrupted when it is marked `resume_after_restart` (main steps only): the first main step
   * that did not succeed (running, cancelled by the shutdown, or not started yet), every earlier one succeeded or
   * skipped, and no rollback started.
   */
  private resumableStep(run: PipelineRun, steps: readonly PipelineRunStep[]): string | undefined {
    if (steps.some((s) => s.phase === 'rollback' && s.status !== 'pending')) return undefined;
    const current = steps.find((s) => s.phase === 'main' && s.status !== 'succeeded' && s.status !== 'skipped');
    if (!current || !['running', 'cancelled', 'pending'].includes(current.status)) return undefined;
    let def: PipelineDefinition;
    try {
      def = this.definition(run.pipeline_id, run.pipeline_version);
    } catch {
      return undefined;
    }
    const step = def.steps.find((s) => s.name === current.name);
    return step?.resume_after_restart ? current.name : undefined;
  }

  /**
   * Asks the targets of the run's steps whether they know where a lost run really is (VM-1395); the first plan whose
   * step is a `resume_after_restart` main step wins. Earlier main steps become `succeeded` with the plan's outputs (the
   * ones the record had finished keep theirs).
   */
  private async reconciled(
    run: PipelineRun,
  ): Promise<
    | { step: string; steps: PipelineRunStep[] }
    | { end: { error: string; steps: PipelineRunStep[] }; logs: [string, string][] }
    | undefined
  > {
    if (run.steps.some((s) => s.phase === 'rollback' && s.status !== 'pending')) return undefined;
    let def: PipelineDefinition;
    try {
      def = this.definition(run.pipeline_id, run.pipeline_version);
    } catch {
      return undefined;
    }
    const kinds = new Set(def.steps.map((s) => pipelineTargetKind(s.target)));
    for (const kind of kinds) {
      const target = this.deps.targets[kind];
      if (!target?.reconcile) continue;
      let plan: Awaited<ReturnType<NonNullable<typeof target.reconcile>>>;
      try {
        plan = await target.reconcile(run, def);
      } catch {
        plan = null;
      }
      if (!plan) continue;
      if ('end' in plan) return this.endedPlan(run, plan.end);
      const at = def.steps.findIndex((s) => s.name === plan.resume_at);
      if (at < 0 || !def.steps[at]!.resume_after_restart) continue;
      const before = new Set(def.steps.slice(0, at).map((s) => s.name));
      const now = this.iso();
      const steps = run.steps.map((s) =>
        s.phase !== 'main' || !before.has(s.name) || s.status === 'succeeded' || s.status === 'skipped'
          ? s
          : {
              ...s,
              status: 'succeeded' as const,
              exit_code: 0,
              started_at: s.started_at ?? now,
              ended_at: now,
              duration_ms: null,
              outputs: { ...s.outputs, ...plan.outputs[s.name] },
              error: plan.note,
            },
      );
      return { step: plan.resume_at, steps };
    }
    return undefined;
  }

  /** The run's steps as a target's end plan says (VM-1400); the steps it does not name: pending/running → cancelled. */
  private endedPlan(
    run: PipelineRun,
    end: PipelineReconcileEnd['end'],
  ): { end: { error: string; steps: PipelineRunStep[] }; logs: [string, string][] } {
    const now = this.iso();
    const logs: [string, string][] = [];
    const kept = this.runs.logs(run.id);
    const steps = run.steps.map((s): PipelineRunStep => {
      const p = end.steps.find((x) => x.phase === s.phase && x.name === s.name)?.step;
      if (!p) return s.status === 'pending' || s.status === 'running' ? { ...s, status: 'cancelled' } : s;
      if (p.log) logs.push([s.name, `${kept[s.name] ?? ''}${p.log}`]);
      return {
        ...s,
        status: p.status,
        exit_code: p.exit_code !== undefined ? p.exit_code : p.status === 'skipped' ? null : (s.exit_code ?? 0),
        started_at: p.status === 'skipped' ? s.started_at : (s.started_at ?? now),
        ended_at: p.status === 'skipped' ? s.ended_at : (s.ended_at ?? now),
        duration_ms: s.status === p.status ? s.duration_ms : null,
        outputs: { ...s.outputs, ...p.outputs },
        error: p.note !== undefined ? p.note : s.error,
      };
    });
    return { end: { error: end.error, steps }, logs };
  }

  /** The steps with `name` and every later one pending again; earlier results and outputs stay. */
  private resetFrom(steps: readonly PipelineRunStep[], name: string): PipelineRunStep[] {
    const at = steps.findIndex((s) => s.phase === 'main' && s.name === name);
    return steps.map((s, i) =>
      i < at
        ? s
        : {
            ...s,
            status: 'pending',
            attempts: 0,
            exit_code: null,
            started_at: null,
            ended_at: null,
            duration_ms: null,
            outputs: {},
            error: null,
          },
    );
  }

  /** A shutdown aborted the run: requeue it at a resumable step (the step name), else undefined. */
  private resumeAfterShutdown(ex: Execution): string | undefined {
    const step = this.resumableStep(ex.run, ex.steps);
    if (!step) return undefined;
    const requeued = this.runs.update(
      ex.run.id,
      { status: 'queued', error: null, steps: this.resetFrom(ex.steps, step) },
      ['running'],
    );
    if (!requeued) return undefined;
    this.publishResumed(requeued, step);
    return step;
  }

  private publishResumed(run: PipelineRun, step: string): void {
    this.deps.events?.publish({
      type: 'pipeline.resumed',
      actor: `pipeline:${run.pipeline_id}`,
      ...(run.project_id ? { project_id: run.project_id } : {}),
      summary: `pipeline ${run.pipeline_name}: interrupted by a master restart, resumes at step ${step}`,
      data: { id: run.id, pipeline_id: run.pipeline_id, pipeline: run.pipeline_name, step } as unknown as JsonObject,
    });
  }

  // ── running ────────────────────────────────────────────────────────────────

  /** The `pipeline_run` job runner. */
  private async execute(ctx: JobContext): Promise<JsonObject> {
    const runId = String(ctx.params['run_id'] ?? '');
    const queued = this.runs.get(runId);
    if (!queued || queued.status !== 'queued') {
      // Removed, cancelled while queued, or ended by a shutdown that requeued the job: nothing runs twice.
      return { run_id: runId, status: queued?.status ?? 'missing' };
    }
    const run = this.runs.update(runId, { status: 'running', started_at: this.iso() }, ['queued'])!;
    ctx.log(`pipeline ${run.pipeline_name} v${run.pipeline_version}, run ${run.id}`);
    this.publish('pipeline.started', run, `pipeline ${run.pipeline_name} started`);
    let ex: Execution | undefined;
    let status: PipelineRunStatus;
    let error: string | null;
    try {
      ex = await this.prepare(run, ctx.signal);
      const outcome = await this.runSteps(ex, ctx);
      status = outcome.status;
      error = outcome.error;
    } catch (err) {
      status = 'failed';
      error = err instanceof Error ? err.message : String(err);
    }
    const reason: unknown = ctx.signal.aborted ? ctx.signal.reason : undefined;
    if (reason === 'cancel') {
      status = 'cancelled';
      error = this.runs.get(runId)?.error ?? 'cancelled';
    } else if (reason === 'shutdown') {
      const resumed = ex ? this.resumeAfterShutdown(ex) : undefined;
      if (resumed) {
        // The job service queues the job again: after the restart it runs the run from the resumable step.
        ctx.log(`interrupted by master shutdown at step ${resumed}: the run resumes there after the restart`);
        return { run_id: runId, status: 'queued', resume_at: resumed };
      }
      status = 'failed';
      error = 'interrupted by master shutdown: rerun it from the step';
    }
    const steps = (ex?.steps ?? run.steps).map((s) =>
      s.status === 'pending' || s.status === 'running'
        ? { ...s, status: status === 'cancelled' ? ('cancelled' as const) : ('skipped' as const) }
        : s,
    );
    const redact = (t: string | null) =>
      t === null ? null : ex ? ex.redactor.redact(t) : (this.deps.redact?.(t) ?? t);
    const ended = this.runs.update(runId, { status, error: redact(error), steps, ended_at: this.iso() });
    if (!ended) {
      // The pipeline was removed while it ran (its runs go with it).
      await this.cleanup(run);
      return { run_id: runId, status: 'removed' };
    }
    await this.cleanup(ended);
    this.finished(ended);
    this.dispatch(ended.pipeline_id);
    ctx.log(`run ${status}${error ? `: ${redact(error)}` : ''}`);
    if (status === 'failed') {
      throw Object.assign(new Error(redact(error) ?? 'pipeline run failed'), {
        permanent: true,
        result: { run_id: runId, status },
      });
    }
    return { run_id: runId, status };
  }

  private async cleanup(run: PipelineRun): Promise<void> {
    for (const target of Object.values(this.deps.targets)) {
      try {
        await target?.cleanup?.(run.id);
      } catch {
        // Best effort: a leftover checkout is removed by the node's own sweep.
      }
    }
  }

  /** Definition, secrets and the base env of a run. */
  private async prepare(run: PipelineRun, signal: AbortSignal): Promise<Execution> {
    const redactor = new RunRedactor(this.deps.redact);
    const def = this.definition(run.pipeline_id, run.pipeline_version);
    const external = await this.readExternal(def, redactor);
    const secrets: Record<string, string> = {};
    for (const ref of def.secrets) secrets[ref.env] = this.reveal(def, ref.secret, redactor, external);
    const t = run.trigger;
    const env: Record<string, string> = {
      ...def.vars,
      ...run.vars,
      ...secrets,
      VIBEM_PIPELINE: def.name,
      VIBEM_PIPELINE_RUN: run.id,
      VIBEM_TRIGGER_TYPE: t.type,
      VIBEM_TRIGGER_REF: t.ref ?? '',
      VIBEM_TRIGGER_SHA: t.sha ?? '',
      VIBEM_TRIGGER_JSON: JSON.stringify(t.data),
    };
    const outputs = Object.fromEntries(
      run.steps.filter((s) => Object.keys(s.outputs).length).map((s) => [s.name, { ...s.outputs }]),
    );
    return { run, def, steps: run.steps.map((s) => ({ ...s })), env, redactor, signal, outputs, external };
  }

  /**
   * The external secret refs the run uses, read now (VM-1218): a backend that is down or refuses fails the run before
   * any step with its reason (never a stale value from before the run). Registered for redaction.
   */
  private async readExternal(def: PipelineDefinition, redactor: RunRedactor): Promise<Map<string, string>> {
    const values = new Map<string, string>();
    const named = secretRefsOf(def);
    const creds = this.deps.integrationCredentials;
    if (creds) for (const ref of integrationsOf(def)) for (const name of creds(ref, def.project_id)) named.push(name);
    const refs = [...new Set(named)].filter((r) => parseExternalSecretRef(r));
    if (!refs.length) return values;
    const resolve = this.deps.secrets?.resolve?.bind(this.deps.secrets);
    if (!resolve) throw new Error(`secret ${refs[0]}: no secrets integrations on this master`);
    for (const ref of refs) {
      try {
        const value = await resolve(ref, { projectId: def.project_id });
        redactor.add(value);
        values.set(ref, value);
      } catch (err) {
        const status = err instanceof HttpError ? ` (${err.statusCode} ${err.code})` : '';
        const why = err instanceof Error ? err.message : String(err);
        throw new Error(`${why.startsWith('secret ') ? why : `secret ${ref}: ${why}`}${status}`, { cause: err });
      }
    }
    return values;
  }

  /**
   * A secret the pipeline may use (its project's or a global one), registered for redaction; an external ref comes
   * from what the run read before it started (VM-1218).
   */
  private reveal(
    def: PipelineDefinition,
    name: string,
    redactor: RunRedactor,
    external: ReadonlyMap<string, string>,
  ): string {
    if (parseExternalSecretRef(name)) {
      const value = external.get(name);
      if (value === undefined)
        throw new Error(`secret ${name}: an external ref this run did not read before it started`);
      return value;
    }
    const vault = this.deps.secrets;
    if (!vault) throw new Error(`secret ${name}: no vault on this master`);
    const meta = vault.get(name);
    if (!meta) throw new Error(`secret ${name} not found`);
    if (meta.project_ids.length > 0 && (def.project_id === null || !meta.project_ids.includes(def.project_id))) {
      throw new Error(`secret ${name} is not allowed for ${def.project_id ? 'this project' : 'global pipelines'}`);
    }
    const value = vault.reveal(name);
    redactor.add(value);
    return value;
  }

  private async runSteps(ex: Execution, job: JobContext): Promise<{ status: PipelineRunStatus; error: string | null }> {
    const main = ex.def.steps;
    let failed: string | null = null;
    for (let i = 0; i < main.length; i++) {
      const rec = ex.steps.find((s) => s.phase === 'main' && s.name === main[i]!.name)!;
      if (rec.status !== 'pending') continue;
      if (ex.signal.aborted) return { status: 'cancelled', error: null };
      job.progress((i / main.length) * 100, `step ${rec.name}`);
      const ok = await this.runStep(ex, main[i]!, rec, {});
      if (ex.signal.aborted) return { status: 'cancelled', error: null };
      if (ok && ex.endRun) {
        // Nothing more to do (VM-1563): the later steps are skipped with the reason, the run succeeds.
        const why = `skipped: ${ex.redactor.redact(ex.endRun)}`;
        for (const s of ex.steps)
          if (s.phase === 'main' && s.status === 'pending') Object.assign(s, { status: 'skipped', error: why });
        this.runs.update(ex.run.id, { steps: ex.steps });
        return failed ? { status: 'failed', error: failed } : { status: 'succeeded', error: null };
      }
      if (ok) continue;
      const policy = main[i]!.on_failure ?? 'stop';
      failed ??= `step ${rec.name} failed${rec.error ? `: ${rec.error}` : ''}`;
      if (policy === 'continue') continue;
      if (policy === 'rollback') {
        await this.rollback(ex, rec.name);
      }
      return { status: 'failed', error: failed };
    }
    return failed ? { status: 'failed', error: failed } : { status: 'succeeded', error: null };
  }

  private async rollback(ex: Execution, failedStep: string): Promise<void> {
    for (const step of ex.def.rollback_steps) {
      const rec = ex.steps.find((s) => s.phase === 'rollback' && s.name === step.name)!;
      if (ex.signal.aborted) return;
      const ok = await this.runStep(ex, step, rec, { VIBEM_FAILED_STEP: failedStep });
      // A failed rollback step stops the rollback unless it says continue.
      if (!ok && (step.on_failure ?? 'stop') !== 'continue') return;
    }
  }

  /** One step with its retries; true when it succeeded. Updates `rec` and stores the run as it goes. */
  private async runStep(
    ex: Execution,
    step: PipelineStep,
    rec: PipelineRunStep,
    extraEnv: Record<string, string>,
  ): Promise<boolean> {
    const kind = pipelineTargetKind(step.target);
    const target = this.deps.targets[kind];
    const log = new StepLog(ex.redactor, (text) => this.runs.setLog(ex.run.id, rec.name, text), this.now);
    const save = () => this.runs.update(ex.run.id, { steps: ex.steps });
    const outputs = { ...ex.outputs };
    const env: Record<string, string> = { ...ex.env };
    for (const [name, values] of Object.entries(outputs)) {
      for (const [k, v] of Object.entries(values)) env[`VIBEM_STEP_${stepEnvName(name)}_${stepEnvName(k)}`] = v;
    }
    Object.assign(env, step.env ?? {}, extraEnv);
    // The pipeline's secrets win over a step env of the same name.
    for (const ref of ex.def.secrets) env[ref.env] = ex.env[ref.env]!;

    const maxAttempts = (step.retries ?? 0) + 1;
    const timeoutMs = (step.timeout_minutes ?? DEFAULT_TIMEOUT_MIN) * this.minuteMs;
    const started = this.now();
    rec.started_at = this.iso();
    rec.status = 'running';
    save();
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      rec.attempts = attempt;
      rec.exit_code = null;
      rec.error = null;
      save();
      log.note(`${rec.name}: attempt ${attempt}/${maxAttempts} on ${kind}`);
      let error: string | null = null;
      let skipped: string | null = null;
      if (!target) {
        error = `no ${kind} target on this master yet (VM-848 and later add them)`;
      } else {
        const ac = new AbortController();
        const onRunAbort = () => ac.abort(ex.signal.reason);
        ex.signal.addEventListener('abort', onRunAbort, { once: true });
        if (ex.signal.aborted) ac.abort(ex.signal.reason);
        const timer = setTimeout(() => ac.abort('timeout'), timeoutMs);
        let graceTimer: NodeJS.Timeout | undefined;
        const gaveUp = new Promise<'gave_up'>((resolve) => {
          const arm = () => {
            graceTimer = setTimeout(() => resolve('gave_up'), this.graceMs);
          };
          if (ac.signal.aborted) arm();
          else ac.signal.addEventListener('abort', arm, { once: true });
        });
        try {
          const res = await Promise.race([
            target.run({
              run: ex.run,
              pipeline: ex.def,
              step,
              phase: rec.phase,
              attempt,
              env,
              outputs,
              secret: (name) => this.reveal(ex.def, name, ex.redactor, ex.external),
              signal: ac.signal,
              log: (chunk) => log.write(chunk),
              redact: (text) => ex.redactor.redact(text),
            }),
            gaveUp,
          ]);
          if (res === 'gave_up') {
            error = `the ${kind} target did not stop within ${Math.round(this.graceMs / 1000)} s`;
          } else if (res.skipped) {
            skipped = res.skipped;
          } else {
            if (res.end_run && res.exit_code === 0) {
              ex.endRun = res.end_run;
              log.note(`${rec.name}: nothing more to do, the run ends here: ${res.end_run}`);
            }
            rec.exit_code = res.exit_code;
            if (res.exit_code !== 0) error = res.error ?? `exit code ${res.exit_code}`;
            if (res.output) {
              const parsed = parseOutputs(res.output, (t) => ex.redactor.redact(t));
              for (const p of parsed.problems) log.note(p);
              // Later steps of this run get the values as written; the run record keeps them redacted.
              ex.outputs[rec.name] = parsed.outputs;
              rec.outputs = Object.fromEntries(
                Object.entries(parsed.outputs).map(([k, v]) => [k, ex.redactor.redact(v)]),
              );
            }
          }
        } catch (err) {
          error = err instanceof Error ? err.message : String(err);
        } finally {
          clearTimeout(timer);
          if (graceTimer) clearTimeout(graceTimer);
          ex.signal.removeEventListener('abort', onRunAbort);
        }
        if (ac.signal.aborted) {
          const why: unknown = ac.signal.reason;
          error =
            why === 'timeout'
              ? `timed out after ${step.timeout_minutes ?? DEFAULT_TIMEOUT_MIN} min`
              : why === 'shutdown'
                ? 'interrupted by master shutdown'
                : 'cancelled';
        }
      }
      log.end();
      if (skipped && !error) {
        // The target decided not to run it (an agent step without enough token headroom, VM-1191): the run goes on.
        rec.error = `skipped: ${ex.redactor.redact(skipped)}`;
        log.note(`${rec.name}: ${rec.error}`);
        rec.ended_at = this.iso();
        rec.duration_ms = this.now() - started;
        rec.status = 'skipped';
        rec.outputs = {};
        delete ex.outputs[rec.name];
        log.flush();
        save();
        return true;
      }
      rec.error = error ? ex.redactor.redact(error) : null;
      log.note(
        error
          ? `${rec.name}: attempt ${attempt} failed (${rec.error})`
          : // An http step has no process exit code: its log already says the status (VM-1252).
            `${rec.name}: succeeded${rec.exit_code !== null && kind !== 'http' ? ` (exit code ${rec.exit_code})` : ''}`,
      );
      if (!error) break;
      if (ex.signal.aborted || !target) break;
      if (attempt < maxAttempts) {
        const delay = (step.retry_delay_seconds ?? DEFAULT_RETRY_DELAY_S) * 1000;
        log.note(`retry in ${Math.round(delay / 1000)} s`);
        await this.sleep(delay, ex.signal);
        if (ex.signal.aborted) break;
      }
    }
    rec.ended_at = this.iso();
    rec.duration_ms = this.now() - started;
    rec.status = rec.error === null ? 'succeeded' : ex.signal.aborted ? 'cancelled' : 'failed';
    if (rec.status !== 'succeeded') {
      rec.outputs = {};
      delete ex.outputs[rec.name];
    }
    log.flush();
    save();
    return rec.status === 'succeeded';
  }

  // ── results ────────────────────────────────────────────────────────────────

  private finished(run: PipelineRun): void {
    const type =
      run.status === 'succeeded'
        ? 'pipeline.succeeded'
        : run.status === 'cancelled'
          ? 'pipeline.cancelled'
          : 'pipeline.failed';
    this.publish(type, run, `pipeline ${run.pipeline_name} ${run.status}${run.error ? `: ${run.error}` : ''}`);
    const key = `pipeline-failed:${run.pipeline_id}`;
    if (run.status === 'succeeded') {
      this.health.resolve(key, `run ${run.id} succeeded`);
      return;
    }
    if (run.status !== 'failed') return;
    const failedStep = run.steps.find((s) => s.status === 'failed');
    const line = `Run ${run.id} failed${failedStep ? ` at step ${failedStep.name}` : ''}: ${run.error ?? 'unknown error'}. Logs: \`vibem pipeline logs ${run.id}\`; rerun: \`vibem pipeline rerun ${run.id}\`.`;
    const { item, created } = this.health.raise({
      key,
      title: `Pipeline ${run.pipeline_name} failed`,
      context: line,
      urgency: 'normal',
      project_id: run.project_id,
      by: `pipeline:${run.pipeline_id}`,
    });
    if (!created) {
      this.deps.repos.inbox.update(item.id, {
        context: `${item.context}\n\n${line}`.slice(-65_536),
      });
    }
  }

  private publish(type: string, run: PipelineRun, summary: string, actor = `pipeline:${run.pipeline_id}`): void {
    this.deps.events?.publish({
      type,
      actor,
      ...(run.project_id ? { project_id: run.project_id } : {}),
      summary,
      data: {
        id: run.id,
        pipeline_id: run.pipeline_id,
        pipeline: run.pipeline_name,
        version: run.pipeline_version,
        status: run.status,
        trigger: run.trigger.type,
        error: run.error,
        steps: run.steps.map((s) => ({ name: s.name, status: s.status, exit_code: s.exit_code })),
      } as unknown as JsonObject,
    });
  }
}
