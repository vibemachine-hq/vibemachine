// Run commands (API.md "Runs"). Task 39: `vibem run log` prints a run's transcript; the rest arrives with task 42.
import type { RunTranscript } from '@vibem/shared';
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

export const runCommands: Command[] = [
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
