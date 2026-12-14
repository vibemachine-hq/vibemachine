/**
 * Runaway guards and per-credential rate limits (SPEC §17.19). Checked by `registerRoute` before every handler:
 * - rate: a token bucket per credential (`per_minute` refill, `burst` capacity) → `429 rate_limited` + Retry-After;
 * - run guards: per run, counts of API calls and of creating actions (tasks, inbox items, prompt edits, memory
 *   entries) against the effective config → `429 guard_exceeded`. Over `api_calls` (a real runaway) the first excess
 *   stops the run (reason `guard`) and files a health item with the counts and the last requests. Over a creating
 *   guard only that call is refused and the run goes on (VM-1309): one low-urgency notice per run and guard counts the
 *   refused calls; `guards.stop_after_refusals` refused creating calls in a row (off by default) stop it as a loop.
 * Counters are in memory: a master restart gives running runs a fresh allowance (acceptable; runs are bounded by
 * `max_run_minutes` too).
 */
import {
  DEFAULT_CONFIG,
  NOTICE_TTL_DAYS,
  resolveConfig,
  type Config,
  type GuardRaiseResult,
  type JsonObject,
  type Run,
} from '@vibem/shared';
import type { Principal } from '../auth/routes.js';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import { HealthItems } from '../inbox/health.js';
import { NOTICE_OK } from '../inbox/notice.js';
import { runSideRules } from '../runs/side-modes.js';

export const GUARD_KINDS = ['api_calls', 'tasks_created', 'inbox_items', 'prompt_edits', 'memory_entries'] as const;
export type GuardKind = (typeof GUARD_KINDS)[number];
/** Guards on creating actions (VM-1309): over the limit the call is refused, the run goes on. */
export type CreatingGuard = Exclude<GuardKind, 'api_calls'>;

/** `dedup_key` of the notice that a run reached a creating guard (VM-1309), one per run and guard. */
export const guardNoticeKey = (runId: string, guard: GuardKind) => `guard-limit:${runId}:${guard}`;

/** Which operations count against which guard (besides `api_calls`, which counts every request). */
const COUNTED: Record<string, (body: unknown) => Partial<Record<GuardKind, number>>> = {
  createTask: () => ({ tasks_created: 1 }),
  createRequest: () => ({ tasks_created: 1 }),
  bulkTasks: (body) => ({
    tasks_created: ((body as { ops?: { op?: string }[] } | undefined)?.ops ?? []).filter((o) => o?.op === 'create')
      .length,
  }),
  createInboxItem: () => ({ inbox_items: 1 }),
  createMemory: () => ({ memory_entries: 1 }),
  putPrompt: () => ({ prompt_edits: 1 }),
  putGlobalPrompt: () => ({ prompt_edits: 1 }),
  revertPrompt: () => ({ prompt_edits: 1 }),
};

const SAMPLES = 10;
/**
 * Calls a tripped run may still make in its soft-stop window (VM-1656): enough for the handoffs, the task reviews and
 * the run summary. Creating calls stay refused.
 */
export const WIND_DOWN_CALLS = 30;

interface RunCounters {
  counts: Record<GuardKind, number>;
  samples: string[];
  tripped: boolean;
  /** Calls refused per creating guard (VM-1309: the notice's count). */
  refused: Partial<Record<CreatingGuard, number>>;
  /** The notice item per creating guard, once filed. */
  notices: Partial<Record<CreatingGuard, string>>;
  /** Refused creating calls in a row (`guards.stop_after_refusals`). */
  streak: number;
  /** Calls let through after a trip, while the run winds down in its soft-stop window (VM-1656). */
  windDown: number;
}

interface Bucket {
  tokens: number;
  at: number;
  /** When it is full again with no more requests (a full bucket is dropped, VM-688). */
  full_at: number;
}

export interface GuardServiceOptions {
  repos: Pick<Repositories, 'runs' | 'projects' | 'config' | 'inbox'> & Partial<Pick<Repositories, 'tasks'>>;
  events?: EventBus;
  transaction?: <T>(fn: () => T) => T;
  now?: () => number;
}

/** How often idle buckets are swept (VM-688). */
const BUCKET_SWEEP_MS = 60_000;

/** The guard config of a project: `guards` and the task types' guards (VM-1840). */
type GuardConfig = Config['guards'] & { task_types: Config['task_types'] };
type RunGuardLimits = Config['guards']['run']['dev'];

export class GuardService {
  private readonly runs = new Map<string, RunCounters>();
  private readonly buckets = new Map<string, Bucket>();
  private swept = 0;
  private readonly now: () => number;
  /** Soft-stops a tripped run (VM-1656; the run service is created after this one). Without it a trip ends the run. */
  private stopper: ((run: Run, why: string) => Promise<unknown>) | undefined;

  constructor(private readonly opts: GuardServiceOptions) {
    this.now = opts.now ?? Date.now;
  }

  /** Wires the soft stop of a tripped run (VM-1656). */
  setStopper(stopper: (run: Run, why: string) => Promise<unknown>): void {
    this.stopper = stopper;
  }

  /**
   * Resolved guard configs by project ('' = global only), re-resolved when the global config or the project changes
   * version (task 340: resolving per request cost ~1 ms of every API call).
   */
  private readonly resolved = new Map<string, { key: string; guards: GuardConfig }>();

  /** The kind of a dev run that holds tasks (VM-1839), fixed once known: its guards are that kind's. Bounded. */
  private readonly kinds = new Map<string, 'dev' | 'research' | 'design'>();

  /**
   * The rules a run counts against: its mode's; a dev run of research or design work (VM-1839) — and a research or
   * design run recorded before it — that kind's (`task_types.<kind>.guards`, VM-1840).
   */
  private ruleMode(run: Run): keyof Config['guards']['run'] | 'research' | 'design' {
    const mode = run.mode;
    // Sessions count against `guards.controller`; their callers never ask.
    if (mode === 'controller' || mode === 'chat') return 'dev';
    if (mode === 'dev' && run.pipeline_step?.kind) return run.pipeline_step.kind; // a research step (VM-1905)
    if (mode !== 'dev' || run.task_ids.length === 0 || !this.opts.repos.tasks) return mode;
    let kind = this.kinds.get(run.id);
    if (!kind) {
      kind = runSideRules({ ...this.opts.repos, tasks: this.opts.repos.tasks }, run) ?? 'dev';
      this.kinds.set(run.id, kind);
      if (this.kinds.size > 500) this.kinds.delete(this.kinds.keys().next().value!);
    }
    return kind;
  }

  /** A run's guard limits and the config path they come from (`guards.run.<mode>` or `task_types.<kind>.guards`). */
  private rulesOf(run: Run, guards: GuardConfig): { limits: RunGuardLimits; path: string } {
    const kind = this.ruleMode(run);
    if (kind === 'research' || kind === 'design') {
      return { limits: guards.task_types[kind].guards, path: `task_types.${kind}.guards` };
    }
    return { limits: guards.run[kind], path: `guards.run.${kind}` };
  }

  /** Effective guard config for a project (defaults → global → project layer). */
  private config(projectId?: string): GuardConfig {
    const projectRow = projectId ? this.opts.repos.projects.get(projectId) : undefined;
    const key = `${this.opts.repos.config.version() ?? 0}:${projectRow?.version ?? 0}`;
    const hit = this.resolved.get(projectId ?? '');
    if (hit && hit.key === key) return hit.guards;
    let guards: GuardConfig;
    try {
      const global = this.opts.repos.config.get()?.data;
      const project = projectRow?.config_overrides;
      const config = resolveConfig({
        ...(global ? { global } : {}),
        ...(project ? { project: project as JsonObject } : {}),
      }).config;
      guards = { ...config.guards, task_types: config.task_types };
    } catch {
      // An invalid stored layer must not open the floodgates nor lock everyone out: fall back to the defaults.
      guards = { ...DEFAULT_CONFIG.guards, task_types: DEFAULT_CONFIG.task_types };
    }
    if (this.resolved.size > 1000) this.resolved.clear();
    this.resolved.set(projectId ?? '', { key, guards });
    return guards;
  }

  /**
   * Throws 429 when the caller is over its rate or (for runs) over a guard. A `replay` (idempotent replay, or a
   * request rejected by its Idempotency-Key) creates nothing: it counts as an API call only.
   */
  check(
    principal: Principal | null,
    operationId: string,
    method: string,
    route: string,
    body: unknown,
    opts: { replay?: boolean } = {},
  ): void {
    if (!principal) return;
    const grant = principal.grant;
    const guards = this.config(grant.kind === 'run' ? grant.project : undefined);
    const cls = grant.kind === 'run' ? 'run' : grant.kind === 'controller' ? 'controller' : 'owner';
    if (grant.kind === 'run' || grant.kind === 'controller' || grant.kind === 'owner') {
      this.rate(principal.via === 'token' ? `token:${principal.token.id}` : 'owner', guards.rate[cls]);
    }
    if (grant.kind === 'run') {
      this.runGuard(
        grant.run,
        grant.project,
        guards,
        operationId,
        `${method} ${route}`,
        opts.replay ? undefined : body,
        opts.replay,
      );
    }
  }

  private rate(key: string, { per_minute, burst }: { per_minute: number; burst: number }): void {
    const now = this.now();
    this.sweepBuckets(now);
    const b = this.buckets.get(key) ?? { tokens: burst, at: now, full_at: now };
    b.tokens = Math.min(burst, b.tokens + ((now - b.at) / 60_000) * per_minute);
    b.at = now;
    this.buckets.set(key, b);
    if (b.tokens < 1) {
      const retry = Math.max(1, Math.ceil(((1 - b.tokens) / per_minute) * 60));
      throw new HttpError(429, 'rate_limited', `rate limit: ${per_minute} requests/minute (burst ${burst})`, {
        retry_after_s: retry,
      });
    }
    b.tokens -= 1;
    b.full_at = now + ((burst - b.tokens) / per_minute) * 60_000;
  }

  private runGuard(
    runId: string,
    projectId: string,
    guards: GuardConfig,
    operationId: string,
    sample: string,
    body: unknown,
    replay = false,
  ): void {
    const run = this.opts.repos.runs.get(runId);
    if (!run) return;
    const limits = this.limitsOf(run, guards);
    let c = this.runs.get(runId);
    if (!c) {
      c = {
        counts: { api_calls: 0, tasks_created: 0, inbox_items: 0, prompt_edits: 0, memory_entries: 0 },
        samples: [],
        tripped: false,
        refused: {},
        notices: {},
        streak: 0,
        windDown: 0,
      };
      this.runs.set(runId, c);
    }
    const add: Partial<Record<GuardKind, number>> = {
      api_calls: 1,
      ...(replay ? {} : (COUNTED[operationId]?.(body) ?? {})),
    };
    c.samples.push(`${new Date(this.now()).toISOString()} ${sample}`);
    if (c.samples.length > SAMPLES) c.samples.shift();
    if (c.tripped && this.stopper) {
      // A tripped run winds down in its soft-stop window (VM-1656): a few plain calls for the handoff and summary pass,
      // creating calls and anything past the allowance are refused.
      const creating = GUARD_KINDS.some((k) => k !== 'api_calls' && (add[k] ?? 0) > 0);
      if (!creating && c.windDown < WIND_DOWN_CALLS) {
        c.windDown += 1;
        c.counts.api_calls += 1;
        return;
      }
      throw new HttpError(
        429,
        'guard_exceeded',
        'a run guard stopped this run: commit, write the handoff and the run summary, then end',
        { guard: 'api_calls', limit: limits.api_calls, count: c.counts.api_calls, stopped: true },
      );
    }
    const over = GUARD_KINDS.find((k) => c.counts[k] + (add[k] ?? 0) > limits[k]);
    if (over === 'api_calls') {
      // A real runaway: the first excess stops the run.
      if (!c.tripped) {
        c.tripped = true;
        this.trip(runId, projectId, over, limits[over], c);
      }
      throw new HttpError(
        429,
        'guard_exceeded',
        `run guard ${over} exceeded (limit ${limits[over]}); the run is stopped`,
        {
          guard: over,
          limit: limits[over],
          count: c.counts[over],
          stopped: true,
        },
      );
    }
    if (over) {
      // A creating guard (VM-1309): only this call is refused. It still was an API call.
      c.counts.api_calls += 1;
      const refused = (c.refused[over] ?? 0) + 1;
      c.refused[over] = refused;
      c.streak += 1;
      const stopAfter = guards.stop_after_refusals;
      const loop = stopAfter !== null && c.streak >= stopAfter;
      if (loop && !c.tripped) {
        c.tripped = true;
        this.trip(runId, projectId, over, limits[over], c, c.streak);
      } else if (!loop) {
        this.notice(run, over, limits[over], refused, c);
      }
      throw new HttpError(
        429,
        'guard_exceeded',
        loop
          ? `run guard ${over} exceeded (limit ${limits[over]}); ${c.streak} refused calls in a row stopped the run`
          : `run guard ${over} reached (limit ${limits[over]}): this call was refused, the run goes on`,
        {
          guard: over,
          limit: limits[over],
          count: c.counts[over],
          refused,
          stopped: loop,
          hint: this.hint(run, over, guards),
        },
      );
    }
    for (const k of GUARD_KINDS) c.counts[k] += add[k] ?? 0;
    if (GUARD_KINDS.some((k) => k !== 'api_calls' && (add[k] ?? 0) > 0)) c.streak = 0;
  }

  /** What a run should do after a refused creating call (VM-1309). */
  private hint(run: Run, guard: CreatingGuard, guards: GuardConfig): string {
    const rest = 'put the rest in your report or handoff and go on with your work';
    if (guard !== 'tasks_created' || run.mode === 'controller' || run.mode === 'chat') return `Stop filing: ${rest}.`;
    const max = this.rulesOf(run, guards).limits.self_raise_max;
    if (max === null || run.stamps?.guard_raise) return `Stop filing: ${rest}.`;
    return (
      `Raise the limit once with raise_run_guard (\`vibem guard raise tasks_created <n> -m "<why>"\`, at most ${max}) ` +
      `if you have that many findings; else ${rest}.`
    );
  }

  /**
   * The owner's low-urgency notice that a run reached a creating guard (VM-1309): one per run and guard, updated in
   * place with the number of refused calls.
   */
  private notice(run: Run, guard: CreatingGuard, limit: number, refused: number, c: RunCounters): void {
    const mode = `${run.mode[0]!.toUpperCase()}${run.mode.slice(1)}`;
    const calls = `${refused} further call${refused === 1 ? '' : 's'} refused`;
    const title = `${mode} run ${run.id} reached its ${guard} limit ${limit}; ${calls}`.slice(0, 200);
    const path =
      run.mode === 'controller' || run.mode === 'chat'
        ? 'guards.controller'
        : this.rulesOf(run, this.config(run.project_id)).path;
    const at = new Date(this.now()).toISOString();
    const context =
      `Run ${run.id} (${run.mode}) reached its ${guard} guard (limit ${limit}, \`${path}.${guard}\`). ` +
      `${calls[0]!.toUpperCase()}${calls.slice(1)} (last at ${at}); the run was not stopped.\n\n` +
      `Counts: ${GUARD_KINDS.map((k) => `${k}: ${c.counts[k]}`).join(', ')}`;
    const work = () => {
      const known = c.notices[guard] ? this.opts.repos.inbox.get(c.notices[guard]) : undefined;
      const key = guardNoticeKey(run.id, guard);
      const existing =
        known ??
        this.opts.repos.inbox.list({ project_id: run.project_id, type: 'notice' }).find((i) => i.dedup_key === key);
      if (existing) {
        const item = this.opts.repos.inbox.update(existing.id, { title, context }) ?? existing;
        c.notices[guard] = item.id;
        this.opts.events?.publish({
          type: 'inbox.updated',
          project_id: run.project_id,
          actor: 'system',
          summary: item.title,
          run_id: run.id,
          data: item as unknown as JsonObject,
        });
        return;
      }
      const item = this.opts.repos.inbox.create({
        project_id: run.project_id,
        type: 'notice',
        urgency: 'low',
        blocking: false,
        title,
        context,
        options: [{ key: NOTICE_OK, label: 'OK' }],
        default_option: NOTICE_OK,
        run_id: run.id,
        dedup_key: key,
        auto_resolve_at: new Date(this.now() + NOTICE_TTL_DAYS * 86_400_000).toISOString(),
        created_by: 'system',
      });
      c.notices[guard] = item.id;
      this.opts.events?.publish({
        type: 'inbox.created',
        project_id: run.project_id,
        actor: 'system',
        summary: item.title,
        run_id: run.id,
        data: item as unknown as JsonObject,
      });
    };
    const tx = this.opts.transaction;
    const atomic = () => (tx ? tx(work) : work());
    if (this.opts.events) this.opts.events.atomic(atomic);
    else atomic();
  }

  /** A run's limits: its mode's, with its own raise applied (VM-445: afterwards exactly `to`). */
  private limitsOf(run: Run, guards: GuardConfig): Record<GuardKind, number> {
    const base =
      run.mode === 'controller' || run.mode === 'chat' ? guards.controller : this.rulesOf(run, guards).limits;
    const raise = run.stamps?.guard_raise;
    return raise ? { ...base, [raise.key]: raise.to } : base;
  }

  /**
   * A run raises its own guard once (VM-445): `tasks_created` to `to`, above its current limit and at most the mode's
   * `self_raise_max`. Stamped on the run (so a master restart keeps it), a `run.guard_raised` event and a low-urgency
   * info item for the owner. 409 for a second raise, a mode without self-raise, or `to` out of range.
   */
  raise(runId: string, key: 'tasks_created', to: number, reason: string): GuardRaiseResult {
    const run = this.opts.repos.runs.get(runId);
    if (!run) throw HttpError.notFound('run not found');
    const conflict = (message: string, details: Record<string, unknown> = {}) =>
      new HttpError(409, 'conflict', message, { key, ...details });
    if (run.status !== 'running' && run.status !== 'starting' && run.status !== 'idle') {
      throw conflict(`the run is ${run.status}`);
    }
    if (run.stamps?.guard_raise) {
      throw conflict(`the run already raised its ${key} limit to ${run.stamps.guard_raise.to} (once per run)`, {
        to: run.stamps.guard_raise.to,
      });
    }
    if (run.mode === 'controller' || run.mode === 'chat') throw conflict(`${run.mode} sessions cannot raise a guard`);
    const guards = this.config(run.project_id);
    const rules = this.rulesOf(run, guards);
    const max = rules.limits.self_raise_max;
    if (max === null) throw conflict(`${run.mode} runs cannot raise their ${key} limit`);
    const from = this.limitsOf(run, guards)[key];
    if (to <= from) throw conflict(`raise above the current limit ${from}`, { limit: from });
    if (to > max) throw conflict(`at most ${max} (${rules.path}.self_raise_max)`, { max });
    const at = new Date(this.now()).toISOString();
    const work = () => {
      this.opts.repos.runs.update(run.id, {
        stamps: { ...run.stamps, guard_raise: { key, from, to, reason, at } },
      });
      const summary = `${run.mode} run raised its task limit ${from} → ${to}: ${reason}`;
      this.opts.events?.publish({
        type: 'run.guard_raised',
        project_id: run.project_id,
        actor: `run:${run.id}`,
        summary,
        run_id: run.id,
        data: { key, from, to, reason },
      });
      const item = this.opts.repos.inbox.create({
        project_id: run.project_id,
        type: 'proposal',
        urgency: 'low',
        title: `${run.mode[0]!.toUpperCase()}${run.mode.slice(1)} run raised its task limit to ${to}`.slice(0, 200),
        context: `Run ${run.id} raised its ${key} guard ${from} → ${to} (once per run, at most ${max}).\n\nReason: ${reason}`,
        options: [{ key: 'ok', label: 'OK' }],
        default_option: 'ok',
        blocking: false,
        run_id: run.id,
        created_by: 'system',
      });
      this.opts.events?.publish({
        type: 'inbox.created',
        project_id: run.project_id,
        actor: 'system',
        summary: item.title,
        run_id: run.id,
        data: item as unknown as JsonObject,
      });
    };
    const tx = this.opts.transaction;
    const atomic = () => (tx ? tx(work) : work());
    if (this.opts.events) this.opts.events.atomic(atomic);
    else atomic();
    return { run_id: run.id, key, from, to };
  }

  /**
   * Stops the run (reason `guard`) and explains it in the inbox, atomically with the events. `streak`: stopped as a
   * loop of that many refused creating calls in a row (VM-1309), not by the first excess.
   */
  private trip(
    runId: string,
    projectId: string,
    guard: GuardKind,
    limit: number,
    c: RunCounters,
    streak?: number,
  ): void {
    const why =
      streak === undefined
        ? `${guard} guard exceeded (limit ${limit})`
        : `${streak} refused calls in a row past the ${guard} guard (limit ${limit}, guards.stop_after_refusals)`;
    const stopper = this.stopper;
    if (stopper) {
      // A soft stop (VM-1656): the run gets its window to commit and hand off, then the node stops it and pushes
      // what was committed. The health item is raised now; `run.ended` comes with the real exit.
      const run = this.opts.repos.runs.get(runId);
      // Only a session running on a node can be steered; anything else ends at once, as before.
      if (run?.status === 'running' && run.node_id) {
        this.guardItem(runId, projectId, guard, limit, c, why, streak, true);
        void stopper(run, why).catch(() => undefined);
        return;
      }
    }
    const work = () => {
      const run = this.opts.repos.runs.update(runId, {
        status: 'stopped',
        reason: 'guard',
        ended_at: new Date(this.now()).toISOString(),
      });
      this.opts.events?.publish({
        type: 'run.ended',
        project_id: projectId,
        actor: 'system',
        summary: `run stopped: ${why}`,
        run_id: runId,
        data: {
          run: run ?? null,
          reason: 'guard',
          guard,
          limit,
          counts: { ...c.counts },
          ...(streak === undefined ? {} : { refused_in_a_row: streak }),
        } as unknown as JsonObject,
      });
      this.guardItem(runId, projectId, guard, limit, c, why, streak, false);
    };
    const tx = this.opts.transaction;
    const atomic = () => (tx ? tx(work) : work());
    if (this.opts.events) this.opts.events.atomic(atomic);
    else atomic();
  }

  /** The health item of a stopped run (task VM-166): raised by code, one per stopped run. */
  private guardItem(
    runId: string,
    projectId: string,
    guard: GuardKind,
    limit: number,
    c: RunCounters,
    why: string,
    streak: number | undefined,
    soft: boolean,
  ): void {
    const counts = GUARD_KINDS.map((k) => `${k}: ${c.counts[k]}`).join(', ');
    const window = soft
      ? ' It was asked to commit and write its handoff first; what it committed in the next 2 minutes is pushed.'
      : '';
    new HealthItems({ repos: this.opts.repos, events: this.opts.events, now: () => this.now() }).raise({
      key: `guard:${runId}`,
      project_id: projectId,
      run_id: runId,
      title:
        streak === undefined
          ? `Run stopped by the ${guard} guard (limit ${limit})`
          : `Run stopped after ${streak} refused ${guard} calls in a row (limit ${limit})`,
      context: `The run was stopped: ${why}.${window}\n\nCounts: ${counts}\n\nLast requests:\n${c.samples.join('\n')}`,
      // Nothing ever "recovers" a stopped run (task VM-447): it expires after a week unless acknowledged sooner.
      oneShot: true,
    });
  }

  /** Current counts of a run (tests, run page). */
  counts(runId: string): Record<GuardKind, number> | undefined {
    const c = this.runs.get(runId);
    return c && { ...c.counts };
  }

  /** Drops a finished run's counters. */
  forget(runId: string): void {
    this.runs.delete(runId);
  }

  /** Bus listener: an ended run's counters go (VM-688: `forget` had no caller, one entry per run stayed). */
  onEvent(event: { type: string; data?: unknown }): void {
    if (event.type !== 'run.ended') return;
    // A typed envelope carries the run in its payload, an activity envelope the event row (with run_id).
    const data = (event.data ?? {}) as { run?: { id?: string }; run_id?: string | null };
    const runId = data.run?.id ?? data.run_id;
    if (runId) this.forget(runId);
  }

  /** Runs with counters (tests). */
  get trackedRuns(): number {
    return this.runs.size;
  }

  /** Token buckets held (tests). */
  get bucketCount(): number {
    return this.buckets.size;
  }

  /**
   * Drops buckets that have refilled (VM-688): keyed by token, and every run gets a fresh token, so they piled up one
   * per run. A full bucket is the same as a new one. At most one sweep a minute.
   */
  private sweepBuckets(now: number): void {
    if (now - this.swept < BUCKET_SWEEP_MS) return;
    this.swept = now;
    for (const [key, b] of this.buckets) if (now >= b.full_at) this.buckets.delete(key);
  }
}
