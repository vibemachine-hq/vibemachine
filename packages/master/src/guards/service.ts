/**
 * Runaway guards and per-credential rate limits (SPEC §17.19). Checked by `registerRoute` before every handler:
 * - rate: a token bucket per credential (`per_minute` refill, `burst` capacity) → `429 rate_limited` + Retry-After;
 * - run guards: per run, counts of API calls and of creating actions (tasks, inbox items, prompt edits, memory
 *   entries) against the effective config → `429 guard_exceeded`; the first excess stops the run (reason `guard`)
 *   and files a `blocked` inbox item with the counts and the last requests.
 * Counters are in memory: a master restart gives running runs a fresh allowance (acceptable; runs are bounded by
 * `max_run_minutes` too).
 */
import {
  DEFAULT_CONFIG,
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

export const GUARD_KINDS = ['api_calls', 'tasks_created', 'inbox_items', 'prompt_edits', 'memory_entries'] as const;
export type GuardKind = (typeof GUARD_KINDS)[number];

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

interface RunCounters {
  counts: Record<GuardKind, number>;
  samples: string[];
  tripped: boolean;
}

interface Bucket {
  tokens: number;
  at: number;
  /** When it is full again with no more requests (a full bucket is dropped, VM-688). */
  full_at: number;
}

export interface GuardServiceOptions {
  repos: Pick<Repositories, 'runs' | 'projects' | 'config' | 'inbox'>;
  events?: EventBus;
  transaction?: <T>(fn: () => T) => T;
  now?: () => number;
}

/** How often idle buckets are swept (VM-688). */
const BUCKET_SWEEP_MS = 60_000;

export class GuardService {
  private readonly runs = new Map<string, RunCounters>();
  private readonly buckets = new Map<string, Bucket>();
  private swept = 0;
  private readonly now: () => number;

  constructor(private readonly opts: GuardServiceOptions) {
    this.now = opts.now ?? Date.now;
  }

  /**
   * Resolved guard configs by project ('' = global only), re-resolved when the global config or the project changes
   * version (task 340: resolving per request cost ~1 ms of every API call).
   */
  private readonly resolved = new Map<string, { key: string; guards: Config['guards'] }>();

  /** Effective guard config for a project (defaults → global → project layer). */
  private config(projectId?: string): Config['guards'] {
    const projectRow = projectId ? this.opts.repos.projects.get(projectId) : undefined;
    const key = `${this.opts.repos.config.version() ?? 0}:${projectRow?.version ?? 0}`;
    const hit = this.resolved.get(projectId ?? '');
    if (hit && hit.key === key) return hit.guards;
    let guards: Config['guards'];
    try {
      const global = this.opts.repos.config.get()?.data;
      const project = projectRow?.config_overrides;
      guards = resolveConfig({
        ...(global ? { global } : {}),
        ...(project ? { project: project as JsonObject } : {}),
      }).config.guards;
    } catch {
      // An invalid stored layer must not open the floodgates nor lock everyone out: fall back to the defaults.
      guards = DEFAULT_CONFIG.guards;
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
    guards: Config['guards'],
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
      };
      this.runs.set(runId, c);
    }
    const add: Partial<Record<GuardKind, number>> = {
      api_calls: 1,
      ...(replay ? {} : (COUNTED[operationId]?.(body) ?? {})),
    };
    c.samples.push(`${new Date(this.now()).toISOString()} ${sample}`);
    if (c.samples.length > SAMPLES) c.samples.shift();
    const over = GUARD_KINDS.find((k) => c.counts[k] + (add[k] ?? 0) > limits[k]);
    if (over) {
      if (!c.tripped) {
        c.tripped = true;
        this.trip(runId, projectId, over, limits[over], c);
      }
      throw new HttpError(429, 'guard_exceeded', `run guard ${over} exceeded (limit ${limits[over]})`, {
        guard: over,
        limit: limits[over],
        count: c.counts[over],
      });
    }
    for (const k of GUARD_KINDS) c.counts[k] += add[k] ?? 0;
  }

  /** A run's limits: its mode's, with its own raise applied (VM-445: afterwards exactly `to`). */
  private limitsOf(run: Run, guards: Config['guards']): Record<GuardKind, number> {
    const base = run.mode === 'controller' || run.mode === 'chat' ? guards.controller : guards.run[run.mode];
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
    const max = guards.run[run.mode].self_raise_max;
    if (max === null) throw conflict(`${run.mode} runs cannot raise their ${key} limit`);
    const from = this.limitsOf(run, guards)[key];
    if (to <= from) throw conflict(`raise above the current limit ${from}`, { limit: from });
    if (to > max) throw conflict(`at most ${max} (guards.run.${run.mode}.self_raise_max)`, { max });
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

  /** Stops the run (reason `guard`) and explains it in the inbox, atomically with the events. */
  private trip(runId: string, projectId: string, guard: GuardKind, limit: number, c: RunCounters): void {
    const work = () => {
      const run = this.opts.repos.runs.update(runId, {
        status: 'stopped',
        reason: 'guard',
        ended_at: new Date(this.now()).toISOString(),
      });
      const counts = GUARD_KINDS.map((k) => `${k}: ${c.counts[k]}`).join(', ');
      this.opts.events?.publish({
        type: 'run.ended',
        project_id: projectId,
        actor: 'system',
        summary: `run stopped: ${guard} guard exceeded (limit ${limit})`,
        run_id: runId,
        data: { run: run ?? null, reason: 'guard', guard, limit, counts: { ...c.counts } } as unknown as JsonObject,
      });
      // A health item (task VM-166): raised by code, one per stopped run.
      new HealthItems({ repos: this.opts.repos, events: this.opts.events, now: () => this.now() }).raise({
        key: `guard:${runId}`,
        project_id: projectId,
        run_id: runId,
        title: `Run stopped by the ${guard} guard (limit ${limit})`,
        context: `The run exceeded its ${guard} guard and was stopped.\n\nCounts: ${counts}\n\nLast requests:\n${c.samples.join('\n')}`,
        // Nothing ever "recovers" a stopped run (task VM-447): it expires after a week unless acknowledged sooner.
        oneShot: true,
      });
    };
    const tx = this.opts.transaction;
    const atomic = () => (tx ? tx(work) : work());
    if (this.opts.events) this.opts.events.atomic(atomic);
    else atomic();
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
