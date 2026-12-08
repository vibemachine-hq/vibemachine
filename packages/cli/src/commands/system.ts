// The master's own health for the owner and the global controller (task VM-892): its memory, event-loop and handle
// history (`GET /system/history`) and its recent log (`GET /system/logs`), instead of sampling /proc over node exec.
import type { MasterHistory, MasterLogs, NodeLogLine } from '@vibem/shared';
import { formatNodeLogLine, MASTER_LOG_KEEP_LINES, NODE_LOG_LEVELS } from '@vibem/shared/light';
import { UsageError, type Command } from '../command.js';
import type { Context } from '../context.js';
import { raw } from '../raw.js';
import { timeArg } from './tasks.js';

const num = (v: number | null, digits = 0) => (v === null ? '-' : v.toFixed(digits));

/** `vibem system history` rows: one per bucket, oldest first. */
export function masterHistoryLines(h: MasterHistory): string[] {
  if (h.samples.length === 0) return [`no history since ${h.since} (by ${h.by})`];
  const rows = h.samples.map((s) => [
    s.at.slice(0, 16).replace('T', ' '),
    `${num(s.rss_mb)}/${num(s.rss_max_mb)}`,
    `${num(s.heap_used_mb)}/${num(s.heap_limit_mb)}`,
    num(s.heap_live_mb),
    s.used_mb === null ? '-' : `${num(s.used_mb)}${s.limit_mb === null ? '' : `/${num(s.limit_mb)}`}`,
    num(s.file_mb),
    `${num(s.loop_p50_ms, 1)}/${num(s.loop_p99_ms, 1)}/${num(s.loop_p99_max_ms, 1)}`,
    `${num(s.handles)}/${s.handles_max ?? '-'}`,
  ]);
  const head = [
    'time',
    'RSS avg/max MB',
    'heap/limit MB',
    'live heap MB',
    'working set MB',
    'file MB',
    'loop p50/p99/max ms',
    'handles avg/max',
  ];
  const width = head.map((t, i) => Math.max(t.length, ...rows.map((r) => r[i]!.length)));
  const fmt = (r: string[]) =>
    r
      .map((c, i) => c.padEnd(width[i]!))
      .join('  ')
      .trimEnd();
  const node = h.samples.at(-1)?.with_node ? ' (with the in-process node)' : '';
  return [`master by ${h.by} since ${h.since}${node}`, fmt(head), ...rows.map(fmt)];
}

async function systemLogs(ctx: Context): Promise<void> {
  const tail = ctx.int('tail', { min: 1, max: MASTER_LOG_KEEP_LINES });
  const level = ctx.str('level');
  if (level !== undefined && !(NODE_LOG_LEVELS as readonly string[]).includes(level)) {
    throw new UsageError(`--level must be one of ${NODE_LOG_LEVELS.join(', ')}`, ctx.command);
  }
  const query = { ...(tail !== undefined ? { tail: String(tail) } : {}), ...(level ? { level } : {}) };
  if (!ctx.flag('follow')) {
    const r = (await ctx.call('getSystemLogs', { query: query as never })) as MasterLogs;
    if (ctx.json) ctx.io.out(JSON.stringify(r, null, 2));
    else for (const l of r.lines) ctx.io.out(formatNodeLogLine(l));
    if (!ctx.json && r.lines.length === 0) ctx.io.err(level ? 'no lines of that level' : 'no log lines yet');
    return;
  }
  if (ctx.json) throw new UsageError('--follow prints lines as they come; drop --json', ctx.command);
  const res = await raw(ctx, 'GET', `/system/logs?${new URLSearchParams({ ...query, follow: 'true' }).toString()}`);
  if (!res.body) return;
  const dec = new TextDecoder();
  let rest = '';
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    const parts = (rest + dec.decode(chunk, { stream: true })).split('\n');
    rest = parts.pop() ?? '';
    for (const p of parts) {
      if (!p.trim()) continue;
      try {
        ctx.io.out(formatNodeLogLine(JSON.parse(p) as NodeLogLine));
      } catch {
        ctx.io.out(p);
      }
    }
  }
  ctx.io.err('the follow ended (the master restarted)');
}

export const systemCommands: readonly Command[] = [
  {
    path: ['system', 'history'],
    summary:
      "the master's own history per bucket, oldest first: RSS, V8 heap, live heap, working set, file cache, event-loop delay and handles (task VM-892)",
    options: {
      since: { type: 'string', value: '<iso|10m|2h|1d>', description: 'start of the range (default 24 h ago)' },
      by: { type: 'string', value: '<1m|15m>', description: 'bucket size (default 1m within 24 h, else 15m)' },
    },
    async run(ctx) {
      const by = ctx.str('by');
      if (by !== undefined && by !== '1m' && by !== '15m') throw new UsageError('--by must be 1m or 15m', ctx.command);
      const since = timeArg(ctx, 'since');
      const h = await ctx.call('getMasterHistory', { query: { ...(since ? { since } : {}), ...(by ? { by } : {}) } });
      ctx.print(h, () => masterHistoryLines(h));
    },
  },
  {
    path: ['system', 'logs'],
    summary:
      "the master's own recent log (last 200 lines, redacted, kept since its start); -f follows it live (task VM-892)",
    options: {
      tail: {
        type: 'string',
        short: 'n',
        value: '<n>',
        description: `last n lines (default 200, max ${MASTER_LOG_KEEP_LINES})`,
      },
      level: {
        type: 'string',
        value: '<level>',
        description: `only lines of this level or worse: ${NODE_LOG_LEVELS.join(', ')}`,
      },
      follow: { type: 'boolean', short: 'f', description: 'keep printing new lines (Ctrl-C ends)' },
    },
    run: systemLogs,
  },
];
