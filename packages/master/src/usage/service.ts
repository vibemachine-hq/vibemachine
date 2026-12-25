/**
 * Normalised usage (SPEC §17.8, task 157). Every `usage` event of a run transcript (adapter output, same shape for
 * Claude and Codex) is added to the run's cumulative `usage` and to the 1-minute time series per
 * project/account/provider/model. A provider that reports no cost gets an estimate from the versioned price table
 * (`cost_estimated`); usage of unknown models has no cost: it counts as `unpriced` (task 223) and the run's usage
 * gets `cost_unknown`. Codex names no model in its stream (`model: ''`): the run's model is
 * used. Codex also reports the running total of its conversation, not a turn: only what a total adds is counted
 * (VM-2252, {@link UsageService.record}). `GET /usage` reads the series grouped by minute, hour or day.
 */
import { ClaudeCodeAdapter, CodexAdapter, estimateCostUsd } from '@vibem/agent-adapters';
import type { AgentUsage, ProviderAdapter, Run, Usage, UsageQuery, UsageReport } from '@vibem/shared';
import type { AccountService } from '../accounts/index.js';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';

export interface UsageServiceOptions {
  repos: Pick<Repositories, 'usage' | 'runs' | 'projects' | 'accounts'>;
  /** Rolling usage windows of the run's account (task 50). */
  accounts?: Pick<AccountService, 'recordUsage'>;
  /** Called after a usage event was added to the run (budget checks, task 55); errors are ignored. */
  afterRecord?: (run: Run) => void;
  now?: () => number;
}

const DURATION = /^(\d+)\s*(m|h|d)$/;

interface Counters {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  reasoning: number;
  requests: number;
  cost_usd: number;
}
const COUNTER_KEYS = ['input', 'output', 'cache_read', 'cache_write', 'reasoning', 'requests', 'cost_usd'] as const;
const ZERO: Counters = { input: 0, output: 0, cache_read: 0, cache_write: 0, reasoning: 0, requests: 0, cost_usd: 0 };

/** Providers whose `usage` events are running totals of the conversation (VM-2252). */
const TOTALS_PROVIDERS: ReadonlySet<string> = new Set(
  ([new ClaudeCodeAdapter(), new CodexAdapter()] as ProviderAdapter[])
    .filter((a) => a.capabilities.usageTotals)
    .map((a) => a.name),
);
const THREAD_KEYS = ['input', 'output', 'cache_read', 'cache_write', 'reasoning'] as const;
type Thread = NonNullable<Usage['thread']>;

const pos = (v: number | undefined) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
const round = (v: number) => Math.round(v * 1e8) / 1e8;
const plus = (a: Counters, b: Counters): Counters =>
  Object.fromEntries(COUNTER_KEYS.map((k) => [k, a[k] + b[k]])) as unknown as Counters;
const minus = (a: Counters, b: Counters): Counters =>
  Object.fromEntries(COUNTER_KEYS.map((k) => [k, a[k] - b[k]])) as unknown as Counters;

/** The run's counters plus `c`, never below zero (a provisional part larger than the exact figures). */
function sum(prev: Usage, c: Counters) {
  return {
    input: Math.max(0, prev.input + c.input),
    output: Math.max(0, prev.output + c.output),
    cache_read: Math.max(0, prev.cache_read + c.cache_read),
    cache_write: Math.max(0, prev.cache_write + c.cache_write),
    cost_usd: Math.max(0, round(prev.cost_usd + c.cost_usd)),
    reasoning: Math.max(0, (prev.reasoning ?? 0) + c.reasoning),
    requests: Math.max(0, (prev.requests ?? 0) + c.requests),
  };
}

/** A reported total as the counted part of its conversation. */
function threadOf(id: string, u: AgentUsage): Thread {
  return { id, ...Object.fromEntries(THREAD_KEYS.map((k) => [k, pos(u[k])])) } as Thread;
}

/** The settled part of a run's usage (without the running turn's `live`) as counted for conversation `id`. */
function settledThread(id: string, u: Usage): Thread {
  const live: Partial<Counters> = u.live ?? {};
  const counted = THREAD_KEYS.map((k) => [k, Math.max(0, (u[k] ?? 0) - (live[k] ?? 0))]);
  return { id, ...Object.fromEntries(counted) } as Thread;
}

/**
 * What the total `u` of conversation `id` adds to what the run counted of it. A run without a ledger (its first turn,
 * or usage from before VM-2252) counted this conversation in its settled usage; another conversation starts at zero. A
 * total below the counted part adds nothing: it never makes earlier turns count twice.
 */
function sinceCounted(prev: Usage, id: string, u: AgentUsage): AgentUsage {
  const base = prev.thread ? (prev.thread.id === id ? prev.thread : undefined) : settledThread(id, prev);
  const added = THREAD_KEYS.map((k) => [k, Math.max(0, pos(u[k]) - (base?.[k] ?? 0))]);
  return { ...u, ...Object.fromEntries(added) } as AgentUsage;
}

export class UsageService {
  private readonly now: () => number;
  constructor(private readonly opts: UsageServiceOptions) {
    this.now = opts.now ?? Date.now;
  }

  /**
   * Records one usage event of a run at `at` (the transcript entry time): a turn's exact figures. The provisional
   * usage of that turn (`usage_live`, task VM-938) is taken back first, so the totals end up as if only the exact
   * figures had been recorded. A provider that reports running totals (Codex) adds only what the total of `thread`
   * (its conversation) exceeds the part counted before (VM-2252).
   */
  record(
    run: Run,
    at: string,
    event: { model?: string; usage: AgentUsage },
    thread: string | null = run.session_ref,
  ): void {
    const model = event.model || run.model;
    let prev: Usage = this.opts.repos.runs.get(run.id)?.usage ?? run.usage;
    const totals = TOTALS_PROVIDERS.has(run.provider);
    const u = totals ? sinceCounted(prev, thread ?? '', event.usage) : event.usage;
    const reported = typeof u.cost_usd === 'number' && Number.isFinite(u.cost_usd);
    const estimate = reported ? undefined : estimateCostUsd(model, u);
    const unpriced = !reported && estimate === undefined;
    const cost = reported ? pos(u.cost_usd) : (estimate ?? 0);
    const counters: Counters = {
      input: pos(u.input),
      output: pos(u.output),
      cache_read: pos(u.cache_read),
      cache_write: pos(u.cache_write),
      reasoning: pos(u.reasoning),
      requests: pos(u.requests),
      cost_usd: cost,
    };
    let windows = counters;
    if (prev.live) {
      const live: Counters = { ...ZERO, ...prev.live };
      prev = this.takeBackLive(run, at, prev, live);
      // One net change of the account windows: they round every change.
      windows = minus(counters, live);
    }
    this.addToSeries(run, at, model, counters, unpriced, false);
    this.addToWindows(run, at, windows);
    const next: Usage = {
      ...sum(prev, counters),
      ...(prev.cost_estimated || estimate !== undefined ? { cost_estimated: true } : {}),
      // Always present once usage was recorded, so Claude and Codex runs have the same shape.
      cost_unknown: (prev.cost_unknown ?? false) || unpriced,
      ...(prev.window_ids ? { window_ids: prev.window_ids } : {}),
      ...(totals ? { thread: threadOf(thread ?? '', event.usage) } : {}),
    };
    this.save(run, next);
  }

  /**
   * Records the provisional usage of one model call while its turn runs (task VM-938): added to the run's totals
   * (marked `live`), the time series and the account windows at once, so running runs show what they spend. A later
   * report of the same call replaces the earlier one; the turn's {@link record} replaces them all.
   */
  recordLive(run: Run, at: string, event: { model?: string; id: string; stream?: string; usage: AgentUsage }): void {
    const model = event.model || run.model;
    const u = event.usage;
    const c: Counters = {
      input: pos(u.input),
      output: pos(u.output),
      cache_read: pos(u.cache_read),
      cache_write: pos(u.cache_write),
      reasoning: 0,
      requests: 1,
      cost_usd: 0,
    };
    c.cost_usd = estimateCostUsd(model, c) ?? 0;
    const state = this.liveState(run.id);
    const stream = event.stream ?? '';
    const before = state.calls.get(stream);
    const delta = before && before.id === event.id && before.model === model ? minus(c, before.counters) : c;
    state.calls.set(stream, { id: event.id, model, counters: c });
    if (COUNTER_KEYS.every((k) => delta[k] === 0)) return;
    state.models.set(model, plus(state.models.get(model) ?? ZERO, delta));
    this.addToSeries(run, at, model, delta, false);
    const prev: Usage = this.opts.repos.runs.get(run.id)?.usage ?? run.usage;
    const live = plus(prev.live ? { ...ZERO, ...prev.live } : ZERO, delta);
    this.save(run, {
      ...prev,
      ...sum(prev, delta),
      live: {
        input: Math.max(0, live.input),
        output: Math.max(0, live.output),
        cache_read: Math.max(0, live.cache_read),
        cache_write: Math.max(0, live.cache_write),
        cost_usd: Math.max(0, round(live.cost_usd)),
        requests: Math.max(0, live.requests),
      },
    });
  }

  /**
   * The provider reported its session. Claude does so at the start of every turn, and what a background subagent spent
   * since the last result is part of the next one (VM-2329): only a new process (the node's mark) settles the
   * provisional usage. Codex starts a process per turn.
   */
  sessionReported(run: Run, thread: string | null, newProcess: boolean): void {
    if (newProcess || TOTALS_PROVIDERS.has(run.provider)) this.settleLive(run, thread);
  }

  /**
   * A new provider process started (task VM-938): provisional usage of a turn that never got its result
   * (a killed or failed process) stays as the best figure there is; it is no longer replaced by a later result.
   * `thread` = the conversation up to now: for a provider with running totals (VM-2252) that usage is counted as part
   * of it, since the conversation's next total contains it.
   */
  settleLive(run: Run, thread: string | null = run.session_ref): void {
    this.live.delete(run.id);
    const prev = this.opts.repos.runs.get(run.id)?.usage;
    if (!prev) return;
    const { live, ...rest } = prev;
    if (thread !== null && TOTALS_PROVIDERS.has(run.provider)) {
      const had = prev.thread;
      if (had && !live) return;
      if (!had) rest.thread = settledThread(thread, rest);
      else if (live) {
        const added = THREAD_KEYS.map((k) => [k, had[k] + (k === 'reasoning' ? 0 : live[k])]);
        rest.thread = { id: had.id, ...Object.fromEntries(added) } as Thread;
      }
    } else if (!live) return;
    this.opts.repos.runs.update(run.id, { usage: rest });
  }

  /** Provisional usage per run: per model (to take it back from the series) and the last call per stream. */
  private readonly live = new Map<
    string,
    { models: Map<string, Counters>; calls: Map<string, { id: string; model: string; counters: Counters }> }
  >();

  private liveState(runId: string) {
    let s = this.live.get(runId);
    if (!s) {
      s = { models: new Map(), calls: new Map() };
      this.live.set(runId, s);
    }
    return s;
  }

  /**
   * Takes a turn's provisional usage back from the series and the run's totals (returned without `live`); the caller
   * nets it against the account windows. Exactly the persisted `live` goes back (VM-1291): per model as far as this
   * process saw the calls, the rest — reported before a master restart, whose per-model split is gone — from the
   * run's model.
   */
  private takeBackLive(run: Run, at: string, prev: Usage, live: Counters): Usage {
    const state = this.live.get(run.id);
    this.live.delete(run.id);
    const models = new Map(state?.models ?? []);
    const seen = [...models.values()].reduce(plus, ZERO);
    const unseen = minus(live, seen);
    if (COUNTER_KEYS.some((k) => unseen[k] !== 0)) models.set(run.model, plus(models.get(run.model) ?? ZERO, unseen));
    for (const [model, c] of models) this.addToSeries(run, at, model, minus(ZERO, c), false, false);
    const { live: _drop, ...rest } = prev;
    return { ...rest, ...sum(prev, minus(ZERO, live)) };
  }

  private addToSeries(run: Run, at: string, model: string, c: Counters, unpriced: boolean, windows = true): void {
    this.opts.repos.usage.add({
      at,
      run_id: run.id,
      project_id: run.project_id,
      account_id: run.account_id,
      provider: run.provider,
      model,
      input: c.input,
      output: c.output,
      cache_read: c.cache_read,
      cache_write: c.cache_write,
      reasoning: c.reasoning,
      requests: c.requests,
      cost_usd: c.cost_usd,
      unpriced: unpriced ? 1 : 0,
    });
    if (windows) this.addToWindows(run, at, c);
  }

  private addToWindows(run: Run, at: string, c: Counters): void {
    if (run.account_id) {
      const { input, output, cache_read, cache_write, cost_usd } = c;
      this.opts.accounts?.recordUsage(run.account_id, at, { input, output, cache_read, cache_write, cost_usd });
    }
  }

  private save(run: Run, next: Usage): void {
    this.opts.repos.runs.update(run.id, { usage: next });
    try {
      this.opts.afterRecord?.(run);
    } catch {
      // A failing budget check must not lose usage.
    }
  }

  report(q: UsageQuery): UsageReport {
    const { since, until } = this.period(q);
    const by = q.by ?? 'hour';
    let projectId: string | undefined;
    if (q.project) {
      projectId = this.opts.repos.projects.resolve(q.project)?.id;
      if (!projectId) throw HttpError.notFound('project not found');
    }
    let accountId: string | undefined;
    if (q.account) {
      const acc = this.opts.repos.accounts.get(q.account) ?? this.opts.repos.accounts.getByName(q.account);
      if (!acc) throw HttpError.notFound('account not found');
      accountId = acc.id;
    }
    const series = this.opts.repos.usage.series({
      since,
      until,
      by,
      ...(projectId ? { project_id: projectId } : {}),
      ...(accountId ? { account_id: accountId } : {}),
      ...(q.provider ? { provider: q.provider } : {}),
      ...(q.model ? { model: q.model } : {}),
      ...(q.group === 'account' ? { byAccount: true } : {}),
    });
    const totals = {
      input: 0,
      output: 0,
      cache_read: 0,
      cache_write: 0,
      reasoning: 0,
      requests: 0,
      cost_usd: 0,
      unpriced: 0,
    };
    for (const p of series) for (const k of Object.keys(totals) as (keyof typeof totals)[]) totals[k] += p[k];
    totals.cost_usd = Math.round(totals.cost_usd * 1e6) / 1e6;
    return { since, until, by, series, totals };
  }

  /** The period of a usage query: `since` default 24h back, `until` default now. */
  period(q: { since?: string | undefined; until?: string | undefined }): { since: string; until: string } {
    const until = q.until ? this.time(q.until, 'until') : new Date(this.now()).toISOString();
    const since = this.time(q.since ?? '24h', 'since');
    if (since >= until) throw HttpError.badRequest('since must be before until');
    return { since, until };
  }

  /** ISO time, or a duration back from now (`90m`, `24h`, `7d`). */
  private time(v: string, what: string): string {
    const d = DURATION.exec(v.trim());
    if (d) {
      const ms = Number(d[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[d[2] as 'm' | 'h' | 'd'];
      return new Date(this.now() - ms).toISOString();
    }
    const t = Date.parse(v);
    if (Number.isNaN(t)) throw HttpError.badRequest(`${what}: expected an ISO time or a duration like 24h, 7d, 90m`);
    return new Date(t).toISOString();
  }
}
