// What controllers guess (task VM-807): group help, did-you-mean, aliases and `vibem node history`.
import type { FetchLike } from '@vibem/shared/light';
import { describe, expect, it } from 'vitest';
import { COMMANDS } from './commands/index.js';
import { main } from './index.js';
import { closest, resolveCommand } from './resolve.js';
import { fakeIO } from '../test/io.js';

async function vibem(argv: string[], fetch?: FetchLike) {
  const io = fakeIO({ env: { VIBEM_API: 'http://master.test', VIBEM_TOKEN: 't' }, ...(fetch ? { fetch } : {}) });
  const code = await main(argv, io);
  return { code, out: io.stdout, err: io.stderr };
}
const resolved = (line: string) => {
  const r = resolveCommand(COMMANDS, line.split(' '));
  const rest = r.argv.slice(r.command?.path.length ?? 0).join(' ');
  return r.command ? `${r.command.path.join(' ')}${rest ? ` | ${rest}` : ''}` : null;
};

describe('group help (task VM-807)', () => {
  it('vibem <group>, vibem <group> --help and vibem help <group> list the group and exit 0', async () => {
    for (const argv of [['lane'], ['lane', '--help'], ['help', 'lane'], ['lane', '-h']]) {
      const r = await vibem(argv);
      expect(r.code, argv.join(' ')).toBe(0);
      expect(r.out[0]).toBe('usage: vibem lane <command> [options]   (vibem lane <command> --help for details)');
      expect(r.out.join('\n')).toMatch(/\n {2}lane ls +/);
      expect(r.err).toEqual([]);
    }
    // Nested groups and groups reached through an alias.
    const nested = await vibem(['node', 'token']);
    expect(nested.code).toBe(0);
    expect(nested.out[0]).toMatch(/^usage: vibem node token <command>/);
    expect(nested.out.join('\n')).toMatch(/node token ls/);
    const viaAlias = await vibem(['help', 'nodes']);
    expect(viaAlias.out[0]).toMatch(/^usage: vibem node <command>/);
    // A command that is also a group shows its subcommands under its help.
    const history = await vibem(['history', '--help']);
    expect(history.code).toBe(0);
    expect(history.out.join('\n')).toMatch(/commands:\n(.|\n)*history revert/);
  });

  it('a group with options but no subcommand, or an unknown subcommand, exits 2 with the list on stderr', async () => {
    const missing = await vibem(['lane', '-p', 'x']);
    expect(missing.code).toBe(2);
    expect(missing.err[0]).toBe('vibem lane: missing subcommand');
    const typo = await vibem(['lane', 'shw']);
    expect(typo.code).toBe(2);
    expect(typo.err[0]).toBe('vibem lane: unknown subcommand shw — did you mean show?');
    expect(typo.err.join('\n')).toMatch(/lane ls/);
  });
});

describe('did-you-mean (task VM-807)', () => {
  it('names the closest command, subcommand or option; exit code stays 2', async () => {
    const cmd = await vibem(['tsak', 'ls']);
    expect(cmd.code).toBe(2);
    expect(cmd.err[0]).toBe('vibem: unknown command tsak — did you mean task? (vibem help lists the commands)');
    expect((await vibem(['zzzzzz'])).err[0]).toBe('vibem: unknown command zzzzzz (vibem help lists the commands)');
    const opt = await vibem(['task', 'ls', '-p', 'x', '--stauts', 'ready']);
    expect(opt.code).toBe(2);
    expect(opt.err[0]).toMatch(/^vibem: Unknown option '--stauts' — did you mean --status\?$/);
    expect(closest('lable', ['label', 'labels', 'table', 'mode'])).toEqual(['label', 'table']);
    expect(closest('lab', ['label', 'labels', 'mode'])).toEqual(['label', 'labels']);
    expect(closest('x', ['label'])).toEqual([]);
  });
});

describe('aliases (task VM-807)', () => {
  it('maps the guessed commands to the real ones without shadowing real commands', () => {
    expect(resolved('task list -p x')).toBe('task ls | -p x');
    expect(resolved('run list')).toBe('run ls');
    expect(resolved('node token list')).toBe('node token ls');
    expect(resolved('scheduler status')).toBe('run scheduler');
    expect(resolved('scheduler')).toBe('run scheduler');
    expect(resolved('nodes ls')).toBe('node ls');
    expect(resolved('pause ls')).toBe('pause-point ls');
    expect(resolved('revert task VM-1 3')).toBe('history revert | task VM-1 3');
    expect(resolved('run transcript R1')).toBe('run log | R1');
    expect(resolved('health')).toBe('status');
    expect(resolved('tasks ls')).toBe('task ls');
    // Real commands win: `history` takes `list` as its entity argument, not an alias.
    expect(resolved('history list x')).toBe('history | list x');
    expect(resolved('project pause p')).toBe('project pause | p');
  });

  it('task ls --search is -q and task actions take --note as -m', async () => {
    const seen: string[] = [];
    const fetch: FetchLike = (url, init) => {
      seen.push(`${init.method} ${decodeURIComponent(url)}${init.body ? ` ${init.body}` : ''}`);
      return Promise.resolve({
        status: 200,
        ok: true,
        statusText: 'OK',
        text: () =>
          Promise.resolve(
            url.includes('/tasks/VM-1/')
              ? JSON.stringify({ key: 'VM-1', status: 'ready', priority: 2, type: 'bug', title: 't', labels: [] })
              : JSON.stringify({ items: [], next_cursor: null }),
          ),
      });
    };
    expect((await vibem(['task', 'ls', '-p', 'x', '--search', 'login'], fetch)).code).toBe(0);
    expect(seen.at(-1)).toMatch(/\/projects\/x\/tasks\?.*q=login/);
    expect((await vibem(['task', 'ls', '-p', 'x', '--search', 'a', '-q', 'b'], fetch)).code).toBe(2);
    expect((await vibem(['task', 'reject', 'VM-1', '--note', 'fails on phone'], fetch)).code).toBe(0);
    expect(seen.at(-1)).toBe('POST http://master.test/api/v1/tasks/VM-1/reject {"note":"fails on phone"}');
  });
});

describe('vibem node history (task VM-807)', () => {
  it('prints the buckets as a table and passes --since/--by; --json prints the response', async () => {
    const history = {
      node_id: '01HZZZZZZZZZZZZZZZZZZZZZZZ',
      by: '15m',
      step_s: 900,
      since: '2026-12-05T06:00:00.000Z',
      samples: [
        {
          at: '2026-12-05T06:00:00.000Z',
          heartbeats: 30,
          cpu_pct: 12.4,
          cpu_max_pct: 40,
          load1: 0.52,
          memory_used_mb: 3100,
          memory_max_mb: 3300,
          memory_total_mb: 7900,
          disk_used_mb: 40960,
          disk_total_mb: 122880,
          temperature_max: 51,
          agent_rss_mb: 210,
          agent_rss_max_mb: 230,
          agent_heap_used_mb: null,
          agent_heap_max_mb: null,
          agent_heap_limit_mb: null,
          agent_heap_live_mb: null,
          agent_used_mb: null,
          agent_used_max_mb: null,
          agent_file_mb: null,
          agent_limit_mb: null,
          agent_with_master: false,
        },
        {
          at: '2026-12-05T06:15:00.000Z',
          heartbeats: 2,
          cpu_pct: null,
          cpu_max_pct: null,
          load1: null,
          memory_used_mb: null,
          memory_max_mb: null,
          memory_total_mb: null,
          disk_used_mb: null,
          disk_total_mb: null,
          temperature_max: null,
          agent_rss_mb: null,
          agent_rss_max_mb: null,
          agent_heap_used_mb: null,
          agent_heap_max_mb: null,
          agent_heap_limit_mb: null,
          agent_heap_live_mb: null,
          agent_used_mb: null,
          agent_used_max_mb: null,
          agent_file_mb: null,
          agent_limit_mb: null,
          agent_with_master: false,
        },
      ],
    };
    const urls: string[] = [];
    const fetch: FetchLike = (url) => {
      urls.push(decodeURIComponent(url));
      return Promise.resolve({
        status: 200,
        ok: true,
        statusText: 'OK',
        text: () => Promise.resolve(JSON.stringify(history)),
      });
    };
    const r = await vibem(['node', 'history', 'pi', '--since', '2026-12-05T06:00:00Z', '--by', '15m'], fetch);
    expect(r.code, r.err.join('\n')).toBe(0);
    expect(urls[0]).toBe('http://master.test/api/v1/nodes/pi/history?since=2026-12-05T06:00:00.000Z&by=15m');
    expect(r.out).toEqual([
      'by 15m since 2026-12-05T06:00:00.000Z',
      'time              cpu %  load  memory MB  disk GB     temp °C  agent RSS MB',
      '2026-12-05 06:00  12     0.52  3100/7900  40.0/120.0  51       210',
      '2026-12-05 06:15  -      -     -          -           -        -',
    ]);
    const j = await vibem(['node', 'history', 'pi', '--json'], fetch);
    expect(JSON.parse(j.out.join('\n'))).toEqual(history);
    expect((await vibem(['node', 'history', 'pi', '--by', '5m'], fetch)).code).toBe(2);
    expect((await vibem(['node', 'history', 'pi', '--since', '2h'], fetch)).code).toBe(0);
    expect(urls.at(-1)).toMatch(/history\?since=\d{4}-\d{2}-\d{2}T/);
  });
});
