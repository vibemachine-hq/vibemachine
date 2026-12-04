/**
 * Normalised usage (SPEC §17.8, task 157). Every `usage` event of a run transcript (adapter output, same shape for
 * Claude and Codex) is added to the run's cumulative `usage` and to the 1-minute time series per
 * project/account/provider/model. A provider that reports no cost gets an estimate from the versioned price table
 * (`cost_estimated`); usage of unknown models has no cost: it counts as `unpriced` (task 223) and the run's usage
 * gets `cost_unknown`. Codex names no model in its stream (`model: ''`): the run's model is
 * used. `GET /usage` reads the series grouped by minute, hour or day.
 */
import { estimateCostUsd } from '@vibem/agent-adapters';
import type { AgentUsage, Run, Usage, UsageQuery, UsageReport } from '@vibem/shared';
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

export class UsageService {
  private readonly now: () => number;
  constructor(private readonly opts: UsageServiceOptions) {
    this.now = opts.now ?? Date.now;
  }

  /** Records one usage event of a run at `at` (the transcript entry time). */
  record(run: Run, at: string, event: { model?: string; usage: AgentUsage }): void {
    const model = event.model || run.model;
    const u = event.usage;
    const n = (v: number | undefined) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
    const reported = typeof u.cost_usd === 'number' && Number.isFinite(u.cost_usd);
    const estimate = reported ? undefined : estimateCostUsd(model, u);
    const unpriced = !reported && estimate === undefined;
    const cost = reported ? n(u.cost_usd) : (estimate ?? 0);
    const counters = {
      input: n(u.input),
      output: n(u.output),
      cache_read: n(u.cache_read),
      cache_write: n(u.cache_write),
      reasoning: n(u.reasoning),
      requests: n(u.requests),
    };
    this.opts.repos.usage.add({
      at,
      project_id: run.project_id,
      account_id: run.account_id,
      provider: run.provider,
      model,
      ...counters,
      cost_usd: cost,
      unpriced: unpriced ? 1 : 0,
    });
    if (run.account_id) {
      const { input, output, cache_read, cache_write } = counters;
      this.opts.accounts?.recordUsage(run.account_id, at, { input, output, cache_read, cache_write, cost_usd: cost });
    }
    const prev: Usage = this.opts.repos.runs.get(run.id)?.usage ?? run.usage;
    const next: Usage = {
      input: prev.input + counters.input,
      output: prev.output + counters.output,
      cache_read: prev.cache_read + counters.cache_read,
      cache_write: prev.cache_write + counters.cache_write,
      cost_usd: Math.round((prev.cost_usd + cost) * 1e8) / 1e8,
      reasoning: (prev.reasoning ?? 0) + counters.reasoning,
      requests: (prev.requests ?? 0) + counters.requests,
      ...(prev.cost_estimated || estimate !== undefined ? { cost_estimated: true } : {}),
      // Always present once usage was recorded, so Claude and Codex runs have the same shape.
      cost_unknown: (prev.cost_unknown ?? false) || unpriced,
      ...(prev.window_ids ? { window_ids: prev.window_ids } : {}),
    };
    this.opts.repos.runs.update(run.id, { usage: next });
    try {
      this.opts.afterRecord?.(run);
    } catch {
      // A failing budget check must not lose usage.
    }
  }

  report(q: UsageQuery): UsageReport {
    const until = q.until ? this.time(q.until, 'until') : new Date(this.now()).toISOString();
    const since = this.time(q.since ?? '24h', 'since');
    if (since >= until) throw HttpError.badRequest('since must be before until');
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
