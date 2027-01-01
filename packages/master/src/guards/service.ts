/**
 * Runaway guards and per-credential rate limits (SPEC §17.19). Checked by `registerRoute` before every handler:
 * - rate: a token bucket per credential (`per_minute` refill, `burst` capacity) → `429 rate_limited` + Retry-After;
 * - run guards: per run, counts of API calls and of creating actions (tasks, inbox items, prompt edits, memory
 *   entries) against the effective config → `429 guard_exceeded`. Over `api_calls` (a real runaway) the first excess
 *   stops the run (reason `guard`) and files a health item with the counts and the last requests. Over a creating
 *   guard only that call is refused and the run goes on (VM-1309): one low-urgency notice per run and guard counts the
 *   refused calls; `guards.stop_after_refusals` refused creating calls in a row (off by default) stop it as a loop.
 * - holds (VM-1763): a running run's first hit of a guard pauses it instead — `stamps.guard_hold`, calls of that kind
 *   (`api_calls`: every call) refused with `paused: true` — and asks its controller (owner-only guards: the owner, one
 *   health card) to raise the limit once, bounded by `guards.level`, or to end the run cleanly (a soft stop: handoff and
 *   push). Unanswered within {@link GUARD_HOLD_MS} it ends cleanly; the health card shows the outcome. A second hit of a
 *   decided guard falls back to the rules above. Creating calls refused while paused count toward
 *   `guards.stop_after_refusals`; the refusal that completes that loop stops the run instead (VM-1951).
 * Controller and chat sessions count against `guards.controller`, per {@link SESSION_WINDOW_MS}: they live for days
 * (VM-2481). A controller session is found by its token's name; a standing controller token only has the rate.
 * Counters are in memory: a master restart gives running runs a fresh allowance (acceptable; runs are bounded by
 * `max_run_minutes` too).
 */
import {
  DEFAULT_CONFIG,
  GUARD_OWNER_RAISE_FACTOR,
  NOTICE_TTL_DAYS,
  resolveConfig,
  type Config,
  type GuardDecideBody,
  type GuardDecideResult,
  type GuardRaiseResult,
  type JsonObject,
  type Run,
} from '@vibem/shared';
import type { Principal } from '../auth/routes.js';
import { sessionRunId } from '../auth/tokens.js';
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
const COUNTED: Record<string, (body: unknown, guards: GuardConfig) => Partial<Record<GuardKind, number>>> = {
  createTask: () => ({ tasks_created: 1 }),
  createRequest: () => ({ tasks_created: 1 }),
  addFollowup: () => ({ tasks_created: 1 }),
  bulkTasks: (body) => ({
    tasks_created: ((body as { ops?: { op?: string }[] } | undefined)?.ops ?? []).filter((o) => o?.op === 'create')
      .length,
  }),
  createInboxItem: () => ({ inbox_items: 1 }),
  addNotice: () => ({ inbox_items: 1 }),
  requestController: () => ({ inbox_items: 1 }),
  // Only an assumption that opens a card (`InboxService.recordAssumption`); recording one on the task stays free.
  addAssumption: (body, { assumption_cards }) => {
    const b = body as { risky?: unknown; risk?: unknown } | undefined;
    const risky = b?.risky === true || !!b?.risk;
    return assumption_cards === 'all' || (assumption_cards === 'risky_only' && risky) ? { inbox_items: 1 } : {};
  },
  createMemory: () => ({ memory_entries: 1 }),
  putPrompt: () => ({ prompt_edits: 1 }),
  putGlobalPrompt: () => ({ prompt_edits: 1 }),
  revertPrompt: () => ({ prompt_edits: 1 }),
};

const SAMPLES = 10;
/** How long the counts of a controller or chat session cover (VM-2481); a work run's cover the whole run. */
export const SESSION_WINDOW_MS = 24 * 60 * 60_000;
const isSession = (run: Run) => run.mode === 'controller' || run.mode === 'chat';
/**
 * Calls a tripped run may still make in its soft-stop window (VM-1656): enough for the handoffs, the task reviews and
 * the run summary. Creating calls stay refused.
 */
export const WIND_DOWN_CALLS = 30;

/** How long a run paused at a guard waits for its decision before it ends cleanly (VM-1763). */
export const GUARD_HOLD_MS = 15 * 60_000;

/** `dedup_key` of the health card of a run paused at a guard (VM-1763). */
export const guardHoldKey = (runId: string) => `guard-hold:${runId}`;

/** Options of that card: the owner decides there too. */
export const GUARD_HOLD_OPTIONS = { raise: 'raise', end: 'end' } as const;

type GuardHold = NonNullable<Run['stamps']['guard_hold']>;
type GuardDecision = NonNullable<Run['stamps']['guard_decisions']>[number];

/**
 * The highest limit a hold may be raised to (VM-1763): the controller twice the limit (`guards.level: loose` four
 * times), the owner ten times; under `strict` only the owner decides.
 */
export function guardRaiseMax(limit: number, level: Config['guards']['level'], who: 'controller' | 'owner'): number {
  const factor = who === 'owner' ? GUARD_OWNER_RAISE_FACTOR : level === 'loose' ? 4 : 2;
  return limit * factor;
}

const hhmm = (iso: string) => `${iso.slice(11, 16)} UTC`;

interface RunCounters {
  /** Start of the counted time (sessions: {@link SESSION_WINDOW_MS}). */
  since: number;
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

/** The guard config of a project: `guards`, the task types' guards (VM-1840) and which assumptions open a card. */
type GuardConfig = Config['guards'] & {
  task_types: Config['task_types'];
  assumption_cards: Config['inbox']['assumption_cards'];
};
const guardConfig = (c: Config): GuardConfig => ({
  ...c.guards,
  task_types: c.task_types,
  assumption_cards: c.inbox.assumption_cards,
});
type RunGuardLimits = Config['guards']['run']['dev'];

export class GuardService {
  private readonly runs = new Map<string, RunCounters>();
  private readonly buckets = new Map<string, Bucket>();
  private swept = 0;
  private readonly now: () => number;
  /** Soft-stops a tripped run (VM-1656; the run service is created after this one). Without it a trip ends the run. */
  private stopper: ((run: Run, why: string) => Promise<unknown>) | undefined;
  /** Sends a message to the run's project controller (VM-1763); without it holds go to the owner. */
  private asker: ((run: Run, text: string, itemId: string) => Promise<unknown>) | undefined;
  /** Steers a message into the run's session (VM-1763). */
  private notifier: ((run: Run, text: string) => Promise<unknown>) | undefined;

  constructor(private readonly opts: GuardServiceOptions) {
    this.now = opts.now ?? Date.now;
  }

  /** Wires the soft stop of a tripped run (VM-1656). */
  setStopper(stopper: (run: Run, why: string) => Promise<unknown>): void {
    this.stopper = stopper;
  }

  /** Wires the controller question and the session messages of guard holds (VM-1763). */
  setHoldHooks(hooks: {
    ask?: (run: Run, text: string, itemId: string) => Promise<unknown>;
    tell?: (run: Run, text: string) => Promise<unknown>;
  }): void {
    this.asker = hooks.ask;
    this.notifier = hooks.tell;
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
      guards = guardConfig(config);
    } catch {
      // An invalid stored layer must not open the floodgates nor lock everyone out: fall back to the defaults.
      guards = guardConfig(DEFAULT_CONFIG);
    }
    if (this.resolved.size > 1000) this.resolved.clear();
    this.resolved.set(projectId ?? '', { key, guards });
    return guards;
  }

  /**
   * Throws 429 when the caller is over its rate or (for runs and controller sessions) over a guard. A `replay`
   * (idempotent replay, or a request rejected by its Idempotency-Key) creates nothing: it counts as an API call only.
   * An `approved` call, which the master makes once the owner approved it, was counted when the session asked for it.
   */
  check(
    principal: Principal | null,
    operationId: string,
    method: string,
    route: string,
    body: unknown,
    opts: { replay?: boolean; approved?: boolean } = {},
  ): void {
    if (!principal) return;
    const grant = principal.grant;
    const guards = this.config(grant.kind === 'run' ? grant.project : undefined);
    const cls = grant.kind === 'run' ? 'run' : grant.kind === 'controller' ? 'controller' : 'owner';
    if (grant.kind === 'run' || grant.kind === 'controller' || grant.kind === 'owner') {
      this.rate(principal.via === 'token' ? `token:${principal.token.id}` : 'owner', guards.rate[cls]);
    }
    const runId = opts.approved ? undefined : sessionRunId(principal);
    const run = runId ? this.opts.repos.runs.get(runId) : undefined;
    if (run) {
      this.runGuard(
        run,
        grant.kind === 'run' ? guards : this.config(run.project_id),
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
    run: Run,
    guards: GuardConfig,
    operationId: string,
    sample: string,
    body: unknown,
    replay = false,
  ): void {
    const { id: runId, project_id: projectId } = run;
    const limits = this.limitsOf(run, guards);
    const now = this.now();
    let c = this.runs.get(runId);
    if (!c) {
      c = {
        since: now,
        counts: { api_calls: 0, tasks_created: 0, inbox_items: 0, prompt_edits: 0, memory_entries: 0 },
        samples: [],
        tripped: false,
        refused: {},
        notices: {},
        streak: 0,
        windDown: 0,
      };
      this.runs.set(runId, c);
    } else if (isSession(run) && now - c.since >= SESSION_WINDOW_MS && !c.tripped && !run.stamps?.guard_hold) {
      c.since = now;
      for (const k of GUARD_KINDS) c.counts[k] = 0;
      c.streak = 0;
    }
    const add: Partial<Record<GuardKind, number>> = {
      api_calls: 1,
      ...(replay ? {} : (COUNTED[operationId]?.(body, guards) ?? {})),
    };
    c.samples.push(`${new Date(now).toISOString()} ${sample}`);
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
    const held = run.stamps?.guard_hold;
    // Paused at a guard and soft-stopped meanwhile (a budget or owner stop, VM-1970): the run winds down like a tripped
    // one, its plain calls for the handoff and summary pass within the allowance; creating calls still wait.
    if (held && run.stamps?.soft_stop && c.windDown < WIND_DOWN_CALLS) {
      const creating = GUARD_KINDS.some((k) => k !== 'api_calls' && (add[k] ?? 0) > 0);
      if (!creating) {
        c.windDown += 1;
        c.counts.api_calls += 1;
        return;
      }
    }
    if (held && (held.guard === 'api_calls' || (add[held.guard] ?? 0) > 0)) {
      // Paused at a guard (VM-1763): calls of that kind wait for the decision.
      if (held.guard !== 'api_calls') {
        c.counts.api_calls += 1;
        // A creating call refused while paused still counts toward the refusal loop (VM-1951, VM-1309).
        if (this.refusedInLoop(held.guard, c, guards)) {
          this.settle(
            run,
            held,
            'end',
            null,
            'system',
            `${c.streak} refused calls in a row (guards.stop_after_refusals)`,
            {
              stop: false,
            },
          );
          c.tripped = true;
          this.trip(runId, projectId, held.guard, held.limit, c, c.streak);
          throw this.loopError(held.guard, held.limit, c);
        }
      }
      throw this.pausedError(held);
    }
    const over = GUARD_KINDS.find((k) => c.counts[k] + (add[k] ?? 0) > limits[k]);
    // A refusal that completes a loop of `guards.stop_after_refusals` stops the run rather than pausing it (VM-1951).
    const loopNow =
      over !== undefined &&
      over !== 'api_calls' &&
      guards.stop_after_refusals !== null &&
      c.streak + 1 >= guards.stop_after_refusals;
    if (over && !loopNow && this.canPause(run, over, guards, c)) {
      if (over !== 'api_calls') {
        c.counts.api_calls += 1;
        // The call that pauses the run is the first refused one of a possible loop (VM-1951).
        c.refused[over] = (c.refused[over] ?? 0) + 1;
        c.streak += 1;
      }
      throw this.pausedError(this.pause(run, over, limits[over], c, guards));
    }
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

  /**
   * Counts a creating call refused while the run is paused at that guard (VM-1951): true when it completes a loop of
   * `guards.stop_after_refusals` refused calls in a row (off by default), the rule that stops a looping session.
   */
  private refusedInLoop(guard: CreatingGuard, c: RunCounters, guards: GuardConfig): boolean {
    c.refused[guard] = (c.refused[guard] ?? 0) + 1;
    c.streak += 1;
    return !c.tripped && guards.stop_after_refusals !== null && c.streak >= guards.stop_after_refusals;
  }

  /** The 429 of the refused call that stopped a run as a loop (VM-1309). */
  private loopError(guard: GuardKind, limit: number, c: RunCounters): HttpError {
    return new HttpError(
      429,
      'guard_exceeded',
      `run guard ${guard} exceeded (limit ${limit}); ${c.streak} refused calls in a row stopped the run`,
      { guard, limit, count: c.counts[guard], refused: c.refused[guard as CreatingGuard] ?? 0, stopped: true },
    );
  }

  /** What a run should do after a refused creating call (VM-1309). */
  private hint(run: Run, guard: CreatingGuard, guards: GuardConfig): string {
    const rest = 'put the rest in your report or handoff and go on with your work';
    if (guard !== 'tasks_created' || isSession(run)) return `Stop filing: ${rest}.`;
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
    const path = isSession(run) ? 'guards.controller' : this.rulesOf(run, this.config(run.project_id)).path;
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
    const base = isSession(run) ? guards.controller : this.rulesOf(run, guards).limits;
    const raise = run.stamps?.guard_raise;
    const out: Record<GuardKind, number> = raise ? { ...base, [raise.key]: raise.to } : { ...base };
    // Raises its controller or the owner decided at a guard hold (VM-1763).
    for (const d of run.stamps?.guard_decisions ?? []) if (d.decision === 'raise' && d.to !== null) out[d.guard] = d.to;
    return out;
  }

  /**
   * Whether a guard hit pauses the run (VM-1763): a running session on a node, not winding down or paused already,
   * whose guard was not decided before; a creating guard the run may raise itself keeps its hint (VM-445).
   */
  private canPause(run: Run, guard: GuardKind, guards: GuardConfig, c: RunCounters): boolean {
    if (!this.stopper || c.tripped) return false;
    if (run.status !== 'running' || !run.node_id) return false;
    if (run.stamps?.soft_stop || run.stamps?.guard_hold) return false;
    if ((run.stamps?.guard_decisions ?? []).some((d) => d.guard === guard)) return false;
    if (guard === 'tasks_created' && !isSession(run)) {
      const max = this.rulesOf(run, guards).limits.self_raise_max;
      if (max !== null && !run.stamps?.guard_raise) return false;
    }
    return true;
  }

  /** The 429 of a call refused while the run is paused at a guard (VM-1763). */
  private pausedError(hold: GuardHold): HttpError {
    const decider = hold.who === 'owner' ? 'the owner' : 'your controller';
    const what = hold.guard === 'api_calls' ? 'every API call' : `${hold.guard} calls`;
    return new HttpError(
      429,
      'guard_exceeded',
      `run paused at its ${hold.guard} guard (limit ${hold.limit}): ${what} wait until ${decider} raises the limit or ` +
        `ends the run (by ${hhmm(hold.until)}, else it ends cleanly)`,
      {
        guard: hold.guard,
        limit: hold.limit,
        count: hold.count,
        stopped: false,
        paused: true,
        until: hold.until,
        hint:
          hold.guard === 'api_calls'
            ? 'Go on with work that needs no vibem calls (code, tests, commits); the decision arrives as a message.'
            : `Make no more ${hold.guard} calls; go on with your work, the decision arrives as a message.`,
      },
    );
  }

  /**
   * Pauses the run at a guard (VM-1763): the hold stamp, a `run.guard_paused` event, the health card (with Raise / End
   * for the owner), the controller's question and a message to the session. Owner-only: a controller or chat session,
   * `guards.level: strict`, or no controller to ask.
   */
  private pause(run: Run, guard: GuardKind, limit: number, c: RunCounters, guards: GuardConfig): GuardHold {
    const ownerOnly = isSession(run) || guards.level === 'strict' || !this.asker;
    const who = ownerOnly ? 'owner' : 'controller';
    const now = this.now();
    const hold: GuardHold = {
      guard,
      limit,
      count: c.counts[guard],
      max: guardRaiseMax(limit, guards.level, who),
      who,
      at: new Date(now).toISOString(),
      until: new Date(now + GUARD_HOLD_MS).toISOString(),
    };
    const counts = GUARD_KINDS.map((k) => `${k}: ${c.counts[k]}`).join(', ');
    const twice = Math.min(hold.max, limit * 2);
    const decide = (n: number | string) =>
      `\`vibem guard decide ${run.id} raise ${n} -m "<why>"\` (at most ${hold.max}) or ` +
      `\`vibem guard decide ${run.id} end -m "<why>"\``;
    let itemId = '';
    const work = () => {
      this.opts.repos.runs.update(run.id, { stamps: { guard_hold: hold } });
      this.opts.events?.publish({
        type: 'run.guard_paused',
        project_id: run.project_id,
        actor: 'system',
        summary: `${run.mode} run paused at its ${guard} guard (limit ${limit}); ${who === 'owner' ? 'the owner' : 'its controller'} decides`,
        run_id: run.id,
        data: hold as unknown as JsonObject,
      });
      const { item } = new HealthItems({
        repos: this.opts.repos,
        events: this.opts.events,
        now: () => this.now(),
      }).raise({
        key: guardHoldKey(run.id),
        project_id: run.project_id,
        run_id: run.id,
        urgency: who === 'owner' ? 'normal' : 'low',
        title: `Run paused at its ${guard} guard (limit ${limit}): ${who === 'owner' ? 'raise or end?' : 'its Controller decides'}`,
        context:
          `Run ${run.id} (${run.mode}) reached its ${guard} guard (limit ${limit}) and is paused: further ` +
          `${guard === 'api_calls' ? 'API calls' : `${guard} calls`} are refused until ` +
          `${who === 'owner' ? 'you decide' : 'the project Controller decides (you may decide here too)'}. ` +
          `Raise = the limit goes to ${twice} once (any other number up to ${hold.max}: ${decide('<n>')}); ` +
          `End = the run commits, writes its handoff and pushes. Unanswered by ${hhmm(hold.until)} it ends cleanly.` +
          `\n\nCounts: ${counts}\n\nLast requests:\n${c.samples.join('\n')}`,
        oneShot: true,
        // Pushes nothing while the controller decides (VM-3159).
        ...(who === 'controller' ? { handled_by: `controller:${run.project_id}` } : {}),
        options: [
          {
            key: GUARD_HOLD_OPTIONS.raise,
            label: `Raise to ${twice}`,
            description: `The ${guard} limit goes to ${twice} once.`,
          },
          {
            key: GUARD_HOLD_OPTIONS.end,
            label: 'End the run',
            description: 'It commits, writes its handoff and pushes.',
          },
        ],
      });
      itemId = item.id;
    };
    const tx = this.opts.transaction;
    const atomic = () => (tx ? tx(work) : work());
    if (this.opts.events) this.opts.events.atomic(atomic);
    else atomic();
    const task = run.task_ids.length ? ` (tasks ${run.task_ids.join(', ')})` : '';
    if (who === 'controller' && this.asker) {
      const text =
        `[guard hold] ${run.mode} run ${run.id}${task} reached its ${guard} guard (limit ${limit}) and is paused. ` +
        `Decide by ${hhmm(hold.until)}: raise the limit once if the run is doing useful work at that rate, else end it ` +
        `cleanly — ${decide('<n>')}. Unanswered it ends cleanly. Counts: ${counts}. Last requests:\n${c.samples.join('\n')}`;
      void this.asker(run, text, itemId).catch((err: unknown) => this.askFailed(run.id, err));
    }
    void this.notifier?.(
      run,
      `Your ${guard} guard (limit ${limit}) is reached: the run is paused for ${guard === 'api_calls' ? 'every vibem call' : `${guard} calls`} ` +
        `until ${who === 'owner' ? 'the owner' : 'your controller'} raises the limit or ends the run (by ${hhmm(hold.until)}). ` +
        `Go on with work that needs none of them; commit what you have.`,
    )?.catch(() => undefined);
    return hold;
  }

  /** The controller could not take a hold's question (VM-1763): it goes to the owner. */
  private askFailed(runId: string, err: unknown): void {
    const run = this.opts.repos.runs.get(runId);
    const hold = run?.stamps?.guard_hold;
    if (!run || !hold || hold.who === 'owner') return;
    const why = err instanceof Error ? err.message : String(err);
    const guards = this.config(run.project_id);
    const owner: GuardHold = { ...hold, who: 'owner', max: guardRaiseMax(hold.limit, guards.level, 'owner') };
    this.opts.repos.runs.update(run.id, { stamps: { guard_hold: owner } });
    const item = this.opts.repos.inbox.byDedupKey(guardHoldKey(run.id));
    if (item && item.status === 'open') {
      const updated =
        this.opts.repos.inbox.update(item.id, {
          urgency: 'normal',
          handled_by: null,
          handled_at: null,
          title: item.title.replace('its Controller decides', 'raise or end?'),
          context: `${item.context}\n\nThe Controller could not take it (${why.slice(0, 300)}): you decide.`,
        }) ?? item;
      this.opts.events?.publish({
        type: 'inbox.created',
        project_id: run.project_id,
        actor: 'system',
        summary: updated.title,
        run_id: run.id,
        data: updated as unknown as JsonObject,
      });
    }
  }

  /**
   * Decides a run paused at a guard (VM-1763): `raise` its limit once to `to` (above the limit, at most the hold's
   * `max`) or `end` it cleanly (a soft stop). The controller of its project or the owner; an owner-only hold only the
   * owner (403). 409 without a pending hold or with `to` out of range.
   */
  decide(
    runId: string,
    body: Pick<GuardDecideBody, 'decision' | 'to' | 'reason'>,
    actor: string,
    who: 'owner' | 'controller',
  ): GuardDecideResult {
    const run = this.opts.repos.runs.get(runId);
    if (!run) throw HttpError.notFound('run not found');
    const hold = run.stamps?.guard_hold;
    if (!hold) throw new HttpError(409, 'conflict', 'the run is not paused at a guard');
    if (run.status !== 'running' && run.status !== 'starting' && run.status !== 'idle') {
      throw new HttpError(409, 'conflict', `the run is ${run.status}`);
    }
    if (who === 'controller' && hold.who === 'owner') {
      throw new HttpError(403, 'forbidden', `only the owner decides this hold (${hold.guard}, owner-only)`);
    }
    if (run.stamps?.soft_stop || this.runs.get(run.id)?.tripped) {
      // The run is winding down already (another guard, the owner, VM-1969): the hold ends with it, nothing to raise.
      this.endHold(run, hold, 'the run was stopped before a decision');
      throw new HttpError(409, 'conflict', 'the run is stopping: its guard hold ended');
    }
    let to: number | null = null;
    if (body.decision === 'raise') {
      if (body.to === undefined) throw HttpError.badRequest('raise needs `to`: the new limit');
      // The owner may go past the controller's bound up to their own.
      const max = who === 'owner' ? guardRaiseMax(hold.limit, this.config(run.project_id).level, 'owner') : hold.max;
      if (body.to <= hold.limit) {
        throw new HttpError(409, 'conflict', `raise above the current limit ${hold.limit}`, { limit: hold.limit });
      }
      if (body.to > max) throw new HttpError(409, 'conflict', `at most ${max} (guards.level)`, { max });
      to = body.to;
    }
    this.settle(run, hold, body.decision, to, actor, body.reason.trim());
    return { run_id: run.id, guard: hold.guard, decision: body.decision, from: hold.limit, to };
  }

  /** Records a hold's outcome and acts on it: raise → the run goes on; end / timeout → a clean end (VM-1763). */
  private settle(
    run: Run,
    hold: GuardHold,
    decision: GuardDecision['decision'],
    to: number | null,
    actor: string,
    reason: string,
    { stop = true }: { stop?: boolean } = {},
  ): void {
    const at = new Date(this.now()).toISOString();
    const entry: GuardDecision = { guard: hold.guard, decision, from: hold.limit, to, by: actor, reason, at };
    const by = actor === 'owner' ? 'the owner' : actor.startsWith('controller:') ? 'the Controller' : actor;
    const outcome =
      decision === 'raise'
        ? `raised ${hold.limit} → ${to} by ${by}: ${reason}`
        : decision === 'end'
          ? `ended cleanly by ${by}: ${reason}`
          : `ended cleanly: ${reason}`;
    const work = () => {
      const fresh = this.opts.repos.runs.get(run.id) ?? run;
      this.opts.repos.runs.update(run.id, {
        stamps: { guard_decisions: [...(fresh.stamps.guard_decisions ?? []), entry] },
        unstamp: ['guard_hold'],
      });
      this.opts.events?.publish({
        type: 'run.guard_decided',
        project_id: run.project_id,
        actor,
        summary: `${run.mode} run's ${hold.guard} guard: ${outcome}`,
        run_id: run.id,
        data: entry as unknown as JsonObject,
      });
      this.holdOutcome(run, hold, outcome);
    };
    const tx = this.opts.transaction;
    const atomic = () => (tx ? tx(work) : work());
    if (this.opts.events) this.opts.events.atomic(atomic);
    else atomic();
    if (decision === 'raise') {
      void this.notifier?.(
        run,
        `Your ${hold.guard} limit was raised ${hold.limit} → ${to} by ${by}: go on (no further raise this run).`,
      )?.catch(() => undefined);
      return;
    }
    // `stop: false`: the caller stops the run itself (a refusal loop while paused, VM-1951).
    if (!stop) return;
    const c = this.runs.get(run.id);
    if (c) c.tripped = true;
    const why = `${hold.guard} guard (limit ${hold.limit}): ${outcome}`;
    const latest = this.opts.repos.runs.get(run.id) ?? run;
    if (this.stopper) void this.stopper(latest, why).catch(() => undefined);
  }

  /**
   * Ends a pending hold of a run that is being stopped anyway (VM-1969): recorded and its card resolved like a clean
   * end, but nothing stops the run again and the session gets no message (the stop tells it to wind down).
   */
  private endHold(run: Run, hold: GuardHold, reason: string): void {
    const fresh = this.opts.repos.runs.get(run.id);
    if (!fresh?.stamps?.guard_hold) return;
    this.settle(fresh, hold, 'end', null, 'system', reason, { stop: false });
  }

  /** The hold's health card shows its outcome (VM-1763) and is resolved, unless the owner answered it already. */
  private holdOutcome(run: Run, hold: GuardHold, outcome: string): void {
    const item = this.opts.repos.inbox.byDedupKey(guardHoldKey(run.id));
    if (!item || item.type !== 'health') return;
    const title = `Run's ${hold.guard} guard (limit ${hold.limit}): ${outcome}`.slice(0, 200);
    const context = `${item.context}\n\nOutcome: ${outcome}.`;
    const open = item.status === 'open';
    const updated =
      this.opts.repos.inbox.update(item.id, { title, context, ...(open ? { status: 'resolved' as const } : {}) }) ??
      item;
    this.opts.events?.publish({
      type: open ? 'inbox.resolved' : 'inbox.updated',
      project_id: run.project_id,
      actor: 'system',
      summary: updated.title,
      run_id: run.id,
      data: updated as unknown as JsonObject,
    });
  }

  /**
   * The owner answered a hold's health card (VM-1763): Raise = twice the limit (at most the hold's bound), End = a
   * clean end. A card whose hold is gone (decided, the run ended) changes nothing.
   */
  ownerAnswered(item: {
    dedup_key?: string | null;
    run_id?: string | null;
    answer?: { option?: string | null; text?: string | null } | null;
  }): void {
    if (!item.dedup_key?.startsWith('guard-hold:') || !item.run_id) return;
    const option = item.answer?.option;
    if (option !== GUARD_HOLD_OPTIONS.raise && option !== GUARD_HOLD_OPTIONS.end) return;
    const run = this.opts.repos.runs.get(item.run_id);
    const hold = run?.stamps?.guard_hold;
    if (!run || !hold) return;
    const reason = item.answer?.text?.trim() || 'answered in the inbox';
    try {
      this.decide(
        run.id,
        {
          decision: option,
          ...(option === 'raise' ? { to: Math.min(hold.max, hold.limit * 2) } : {}),
          reason: reason.length >= 3 ? reason : 'answered in the inbox',
        },
        'owner',
        'owner',
      );
    } catch {
      // Decided or ended in the meantime.
    }
  }

  /** Holds nobody answered within {@link GUARD_HOLD_MS} end cleanly (VM-1763; the master's wake-up tick). */
  expireHolds(): number {
    const now = this.now();
    let n = 0;
    for (const run of this.opts.repos.runs.list({ status: 'running' })) {
      const hold = run.stamps?.guard_hold;
      if (!hold) continue;
      if (run.stamps?.soft_stop || this.runs.get(run.id)?.tripped) {
        // Stopping anyway (VM-1969): the hold ends now, without a second stop.
        this.endHold(run, hold, 'the run was stopped before a decision');
        n++;
        continue;
      }
      if (Date.parse(hold.until) > now) continue;
      const decider = hold.who === 'owner' ? 'the owner' : 'its Controller';
      this.settle(
        run,
        hold,
        'timeout',
        null,
        'system',
        `no answer from ${decider} within ${GUARD_HOLD_MS / 60_000} min`,
      );
      n++;
    }
    return n;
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
    if (isSession(run)) throw conflict(`${run.mode} sessions cannot raise a guard`);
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
    // A hold of another guard still pending (VM-1969) ends with the run: its card closes and a late raise is refused.
    const pending = this.opts.repos.runs.get(runId);
    const held = pending?.stamps?.guard_hold;
    if (pending && held) this.endHold(pending, held, `the run was stopped: ${why}`);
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
    if (!runId) return;
    this.forget(runId);
    // A run that ended while paused (VM-1763): its card says so.
    const run = this.opts.repos.runs.get(runId);
    const hold = run?.stamps?.guard_hold;
    if (run && hold) {
      this.opts.repos.runs.update(run.id, { unstamp: ['guard_hold'] });
      this.holdOutcome(run, hold, `the run ended (${run.status}) before a decision`);
    }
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
