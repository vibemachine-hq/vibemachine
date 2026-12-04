// `vibem usage` (SPEC §17.8, API.md "GET /usage"; task 157): normalised token usage and cost over time.
import type { UsageReport } from '@vibem/shared';
import { UsageError, type Command } from '../command.js';
import { line } from '../output.js';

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
    },
    async run(ctx) {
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
];
