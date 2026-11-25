// Run commands (API.md "Runs"). Task 39: `vibem run log` prints a run's transcript; task 183: `vibem run top`; the
// rest arrives with task 42.
import type { RunMonitor, RunTranscript } from '@vibem/shared';
import type { Command } from '../command.js';
import { oneLine } from '../output.js';

type Item = RunTranscript['items'][number];
type Ev = { kind: string; [k: string]: unknown };

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** One normalised event as a readable line (text messages keep their line breaks). */
export function eventLine(seq: number, ev: Ev): string {
  const s = (k: string) => (typeof ev[k] === 'string' ? (ev[k] as string) : '');
  switch (ev.kind) {
    case 'session':
      return `#${seq} session ${s('sessionId')}`;
    case 'text':
      return `#${seq} ${s('text')}`;
    case 'tool':
      return `#${seq} → ${s('name')} ${cut(oneLine(JSON.stringify(ev.input ?? {})), 160)}`;
    case 'usage': {
      const u = (ev.usage ?? {}) as Record<string, number>;
      return `#${seq} usage ${s('model') || '(run model)'}: in ${u.input ?? 0}, out ${u.output ?? 0}, cache read ${u.cache_read ?? 0}, write ${u.cache_write ?? 0}`;
    }
    case 'limit':
      return `#${seq} limit (${s('reason') || 'usage'})${s('resetAt') ? `, resets ${s('resetAt')}` : ''}: ${oneLine(s('message'))}`;
    case 'result':
      return `#${seq} result ${ev.ok === true ? 'ok' : 'failed'}${s('summary') ? `: ${cut(oneLine(s('summary')), 200)}` : ''}`;
    case 'error':
      return `#${seq} error: ${oneLine(s('message'))}`;
    default:
      return `#${seq} ${ev.kind} ${cut(oneLine(JSON.stringify(ev)), 160)}`;
  }
}

/** `1h02m`, `3m05s`, `42s`. */
function duration(s: number): string {
  if (s >= 3600) return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`;
  if (s >= 60) return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`;
  return `${s}s`;
}

/** `vibem run top` text: header, agent line, process table (background jobs marked), ports, child containers. */
export function monitorLines(m: RunMonitor, now = Date.now()): string[] {
  const c = m.container;
  const out = [
    `run ${m.run_id} on ${m.node_name}  ${m.status}` +
      (c
        ? `  container ${c.state}${c.memory_mb !== null ? `, ${c.memory_mb}${c.memory_limit_mb ? `/${c.memory_limit_mb}` : ''} MB` : ''}${c.pids !== null ? `, ${c.pids} pids` : ''}`
        : ''),
  ];
  const tool = m.agent.last_tool;
  out.push(
    `agent: ${tool ? `last tool ${tool.name} (${duration(Math.max(0, Math.round((now - Date.parse(tool.at)) / 1000)))} ago)` : 'no tool calls yet'}` +
      (m.agent.subagent_calls ? `, ${m.agent.subagent_calls} subagent calls` : ''),
  );
  if (m.error) out.push(`error: ${m.error}`);
  if (m.processes.length) {
    out.push('PID     PPID    CPU%   RSS MB  TIME     CMD');
    for (const p of m.processes) {
      out.push(
        `${String(p.pid).padEnd(8)}${String(p.ppid).padEnd(8)}${String(p.cpu_pct).padEnd(7)}${String(p.rss_mb).padEnd(8)}${duration(p.elapsed_s).padEnd(9)}${p.background ? '[bg] ' : ''}${cut(oneLine(p.cmd), 120)}`,
      );
    }
  }
  const preview = new Map(m.previews.map((p) => [p.port, p.path]));
  for (const p of m.ports) {
    out.push(
      `port ${p.port} on ${p.address}${p.pid !== null ? ` (pid ${p.pid})` : ''}${preview.has(p.port) ? `  preview ${preview.get(p.port)}` : ''}`,
    );
  }
  for (const ch of m.children) out.push(`child ${ch.name}  ${ch.image}  ${ch.state}${ch.kind ? `  ${ch.kind}` : ''}`);
  return out;
}

export const runCommands: Command[] = [
  {
    path: ['run', 'top'],
    summary: 'what an active run is doing now: processes, background jobs, ports (preview links), child containers',
    args: [{ name: 'id', required: true }],
    async run(ctx) {
      const m = await ctx.call('getRunMonitor', { params: { id: ctx.arg('id') as string } });
      ctx.print(m, () => monitorLines(m));
    },
  },
  {
    path: ['run', 'log'],
    summary: 'print the transcript of a run (normalised events; --raw for the provider output lines)',
    args: [{ name: 'id', required: true }],
    options: {
      raw: { type: 'boolean', description: 'provider output lines instead of normalised events' },
      after: { type: 'string', value: '<seq>', description: 'only entries after this seq' },
    },
    async run(ctx) {
      const id = ctx.arg('id') as string;
      const format = ctx.flag('raw') ? 'raw' : 'normalized';
      let after: number | null = ctx.int('after', { min: 0 }) ?? 0;
      const items: Item[] = [];
      let last = 0;
      while (after !== null) {
        const page: RunTranscript = await ctx.call('getRunTranscript', {
          params: { id },
          query: { format, after_seq: after, limit: 1000 },
        });
        items.push(...page.items);
        last = page.last_seq;
        after = page.next_after_seq;
      }
      ctx.print({ run_id: id, format, items, last_seq: last }, () =>
        items.flatMap((item) =>
          'line' in item ? [`#${item.seq} ${item.line}`] : item.events.map((ev) => eventLine(item.seq, ev)),
        ),
      );
    },
  },
];
