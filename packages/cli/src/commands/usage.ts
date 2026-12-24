// `vibem usage` (SPEC §17.8, API.md "GET /usage"; task 157): normalised token usage and cost over time; grouped
// breakdowns, `top` and `efficiency` (SPEC §17.8.1, task VM-1007).
import type { AccountUsageReport, UsageBreakdown, UsageEfficiency, UsageReport } from '@vibem/shared';
import { USAGE_GROUPS } from '@vibem/shared/light';
import type { Context } from '../context.js';
import { UsageError, type Command } from '../command.js';
import { line } from '../output.js';
import { limitedRunLines } from './cycle.js';
import { refuseOptions } from './given-options.js';

const k = (n: number) => (n >= 10_000 ? `${Math.round(n / 1000)}k` : String(n));
const usd = (n: number) => `$${n.toFixed(n < 1 ? 4 : 2)}`;
/** Cost with unknown parts made explicit (task 223): `cost n/a` when nothing is priced, else `$x (excl. N unpriced)`. */
export const formatCost = (c: { cost_usd: number; unpriced: number }) =>
  c.unpriced === 0
    ? usd(c.cost_usd)
    : c.cost_usd === 0
      ? 'cost n/a'
      : `${usd(c.cost_usd)} (excl. ${c.unpriced} unpriced)`;

export const usageCommands: Command[] = [
  {
    path: ['usage'],
    summary: 'token usage and cost per hour (or --by minute|day) with totals',
    options: {
      project: { type: 'string', short: 'p', value: '<slug>', description: 'only this project' },
      account: { type: 'string', value: '<name>', description: 'only this account' },
      provider: { type: 'string', value: '<provider>', description: 'claude|codex' },
      model: { type: 'string', value: '<model>', description: 'only this model' },
      since: { type: 'string', value: '<time>', description: 'ISO time or 90m/24h/7d back (default 24h)' },
      until: { type: 'string', value: '<time>', description: 'ISO time (default now)' },
      by: { type: 'string', value: '<size>', description: 'minute|hour|day (default hour)' },
      'by-account': { type: 'boolean', description: 'one line per account too (VM-740)' },
      'group-by': {
        type: 'string',
        value: '<group>',
        description: `totals per ${USAGE_GROUPS.join('|')} instead of the series (VM-1007)`,
      },
      kind: { type: 'string', value: '<kind>', description: 'with --group-by: all|work|sessions (default all)' },
      limit: { type: 'string', value: '<n>', description: 'with --group-by: most expensive groups shown (default 50)' },
    },
    async run(ctx) {
      if (ctx.str('group-by') !== undefined) {
        const series = ['account', 'provider', 'model', 'by', 'by-account'];
        refuseOptions(ctx, series, 'not with --group-by (its totals are not filtered by it)');
        return breakdown(ctx, ctx.str('group-by')!, ctx.str('limit'));
      }
      refuseOptions(ctx, ['kind', 'limit'], 'only with --group-by');
      const by = ctx.str('by');
      if (by !== undefined && !['minute', 'hour', 'day'].includes(by)) {
        throw new UsageError('--by must be minute, hour or day', ctx.command);
      }
      const provider = ctx.str('provider');
      if (provider !== undefined && provider !== 'claude' && provider !== 'codex') {
        throw new UsageError('--provider must be claude or codex', ctx.command);
      }
      const query: Record<string, string> = {};
      for (const key of ['project', 'account', 'provider', 'model', 'since', 'until', 'by']) {
        const v = ctx.str(key);
        if (v !== undefined) query[key] = v;
      }
      const byAccount = ctx.flag('by-account');
      if (byAccount) query.group = 'account';
      const r: UsageReport = await ctx.call('getUsage', { query: query as never });
      // Account names for the per-account lines; a deleted account shows as such.
      const names = new Map<string, string>();
      if (byAccount) {
        const accounts = (await ctx.call('listAccounts', { query: { limit: 500 } as never })) as {
          items: { id: string; name: string }[];
        };
        for (const a of accounts.items) names.set(a.id, a.name);
      }
      const who = (id: string | null | undefined) => (id ? (names.get(id) ?? 'deleted account') : 'no account');
      ctx.print(r, () => [
        ...r.series.map((p) =>
          line(
            p.bucket.slice(0, r.by === 'day' ? 10 : 16).replace('T', ' '),
            ...(byAccount ? [who(p.account_id)] : []),
            p.provider,
            p.model,
            `in ${k(p.input)}`,
            `out ${k(p.output)}`,
            `cache ${k(p.cache_read)}/${k(p.cache_write)}`,
            `req ${p.requests}`,
            formatCost(p),
          ),
        ),
        ...(r.series.length === 0 ? ['(no usage in this period)'] : []),
        line(
          'total',
          `in ${k(r.totals.input)}`,
          `out ${k(r.totals.output)}`,
          `cache ${k(r.totals.cache_read)}/${k(r.totals.cache_write)}`,
          `reasoning ${k(r.totals.reasoning)}`,
          `req ${r.totals.requests}`,
          formatCost(r.totals),
        ),
      ]);
    },
  },
  {
    path: ['usage', 'top'],
    summary: 'the most expensive tasks (or --group-by …) of a period, work and sessions apart (VM-1007)',
    options: {
      project: { type: 'string', short: 'p', value: '<slug>', description: 'only this project' },
      since: { type: 'string', value: '<time>', description: 'ISO time or 90m/24h/7d back (default 24h)' },
      until: { type: 'string', value: '<time>', description: 'ISO time (default now)' },
      'group-by': { type: 'string', value: '<group>', description: `${USAGE_GROUPS.join('|')} (default task)` },
      kind: { type: 'string', value: '<kind>', description: 'all|work|sessions (default all)' },
      limit: { type: 'string', value: '<n>', description: 'groups shown (default 10)' },
    },
    async run(ctx) {
      return breakdown(ctx, ctx.str('group-by') ?? 'task', ctx.str('limit') ?? '10');
    },
  },
  {
    path: ['usage', 'limits'],
    summary:
      'per account: work runs that ended limited (per day and week), the time kept sessions waited on a limit and the minutes at the limit, every project (VM-1811)',
    options: {
      range: { type: 'string', value: '<range>', description: '24h|7d|30d (default 7d)' },
      since: { type: 'string', value: '<iso-time>', description: 'a custom period instead of the range' },
      until: { type: 'string', value: '<iso-time>', description: 'end of the custom period (default now)' },
    },
    async run(ctx) {
      const query: Record<string, string> = {};
      for (const key of ['range', 'since', 'until']) {
        const v = ctx.str(key);
        if (v !== undefined) query[key] = v;
      }
      const r: AccountUsageReport = await ctx.call('getAccountUsage', {
        ...(Object.keys(query).length ? { query: query as never } : {}),
      });
      ctx.print(r, () => [
        `period: ${r.since} → ${r.until} (${r.range})`,
        ...(r.accounts.length ? [] : ['no accounts']),
        ...r.accounts.flatMap((a) => [
          `${a.name} (${a.provider}): at the limit ${a.limited_min} min`,
          ...(a.limited_runs ? limitedRunLines(a.limited_runs).map((l) => `  ${l}`) : []),
        ]),
      ]);
    },
  },
  {
    path: ['usage', 'efficiency'],
    summary: 'wasted spend, cost per finished task, cache savings and daily throughput of a period (VM-1007)',
    options: {
      project: { type: 'string', short: 'p', value: '<slug>', description: 'only this project' },
      since: { type: 'string', value: '<time>', description: 'ISO time or 90m/24h/7d back (default 24h)' },
      until: { type: 'string', value: '<time>', description: 'ISO time (default now)' },
    },
    async run(ctx) {
      const r: UsageEfficiency = await ctx.call('getUsageEfficiency', { query: period(ctx) as never });
      const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
      const f = r.finished_tasks;
      ctx.print(r, () => [
        line('spend', `work ${usd(r.cost.work_usd)}`, `sessions ${usd(r.cost.sessions_usd)}`),
        line(
          'wasted',
          `${usd(r.wasted.cost_usd)} (${pct(r.wasted.share)} of work)`,
          `failed/stopped ${r.wasted.failed.runs} runs ${usd(r.wasted.failed.cost_usd)}`,
          `returned ${r.wasted.returned.runs} runs ${usd(r.wasted.returned.cost_usd)}`,
        ),
        line(
          'finished tasks',
          String(f.count),
          `mean ${usd(f.mean_usd)}`,
          `median ${usd(f.median_usd)}`,
          `total ${usd(f.total_usd)}`,
        ),
        ...f.by_type.map((t) =>
          line(`  ${t.type}`, String(t.count), `mean ${usd(t.mean_usd)}`, `median ${usd(t.median_usd)}`),
        ),
        line(
          'cache savings',
          usd(r.cache.savings_usd),
          `cache reads ${k(r.cache.cache_read)}`,
          ...(r.cache.unpriced_models.length ? [`unpriced: ${r.cache.unpriced_models.join(', ')}`] : []),
        ),
        'throughput (UTC day: done / verified / merged)',
        ...r.throughput.map((d) => line(`  ${d.day}`, String(d.done), String(d.verified), String(d.merged))),
      ]);
    },
  },
];

function period(ctx: Context): Record<string, string> {
  const query: Record<string, string> = {};
  for (const key of ['project', 'since', 'until']) {
    const v = ctx.str(key);
    if (v !== undefined) query[key] = v;
  }
  return query;
}

async function breakdown(ctx: Context, groupBy: string, limit: string | undefined): Promise<void> {
  if (!(USAGE_GROUPS as readonly string[]).includes(groupBy)) {
    throw new UsageError(`--group-by must be one of ${USAGE_GROUPS.join(', ')}`, ctx.command);
  }
  const kind = ctx.str('kind');
  if (kind !== undefined && !['all', 'work', 'sessions'].includes(kind)) {
    throw new UsageError('--kind must be all, work or sessions', ctx.command);
  }
  if (limit !== undefined && !/^[1-9][0-9]*$/.test(limit))
    throw new UsageError('--limit must be a number', ctx.command);
  const query = { ...period(ctx), group_by: groupBy, ...(kind ? { kind } : {}), ...(limit ? { limit } : {}) };
  const r: UsageBreakdown = await ctx.call('getUsageBreakdown', { query: query as never });
  const sub = (name: string, c: { cost_usd: number; unpriced: number; requests: number }) =>
    line(name, `req ${c.requests}`, formatCost(c));
  ctx.print(r, () => [
    ...r.groups.map((g) =>
      line(
        g.label,
        `runs ${g.runs}`,
        `in ${k(g.input)}`,
        `out ${k(g.output)}`,
        `cache ${k(g.cache_read)}/${k(g.cache_write)}`,
        formatCost(g),
        `${(g.share * 100).toFixed(1)}%`,
      ),
    ),
    ...(r.groups.length === 0 ? ['(no usage in this period)'] : []),
    ...(r.rest ? [line(`(${r.rest.groups} more)`, formatCost(r.rest))] : []),
    sub('work', r.work),
    sub('sessions (controller, chat)', r.sessions),
    sub('total', r.totals),
  ]);
}
