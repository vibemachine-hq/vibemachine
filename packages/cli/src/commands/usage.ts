// `vibem usage` (SPEC §17.8, API.md "GET /usage"; task 157): normalised token usage and cost over time.
import type { UsageReport } from '@vibem/shared';
import { UsageError, type Command } from '../command.js';
import { line } from '../output.js';

const k = (n: number) => (n >= 10_000 ? `${Math.round(n / 1000)}k` : String(n));
const usd = (n: number) => `$${n.toFixed(n < 1 ? 4 : 2)}`;

export const usageCommands: Command[] = [
  {
    path: ['usage'],
    summary: 'token usage and cost per hour (or --by minute|day) with totals',
    options: {
      project: { type: 'string', value: '<slug>', description: 'only this project' },
      account: { type: 'string', value: '<name>', description: 'only this account' },
      provider: { type: 'string', value: '<provider>', description: 'claude|codex' },
      model: { type: 'string', value: '<model>', description: 'only this model' },
      since: { type: 'string', value: '<time>', description: 'ISO time or 90m/24h/7d back (default 24h)' },
      until: { type: 'string', value: '<time>', description: 'ISO time (default now)' },
      by: { type: 'string', value: '<size>', description: 'minute|hour|day (default hour)' },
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
      const r: UsageReport = await ctx.call('getUsage', { query: query as never });
      ctx.print(r, () => [
        ...r.series.map((p) =>
          line(
            p.bucket.slice(0, r.by === 'day' ? 10 : 16).replace('T', ' '),
            p.provider,
            p.model,
            `in ${k(p.input)}`,
            `out ${k(p.output)}`,
            `cache ${k(p.cache_read)}/${k(p.cache_write)}`,
            `req ${p.requests}`,
            usd(p.cost_usd),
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
          usd(r.totals.cost_usd),
        ),
      ]);
    },
  },
];
