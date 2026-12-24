// Edges of what the CLI reads and prints (VM-2293): one JSON document with --json, blank numbers, --note of a milestone
// check, the words of `provision exec`, a repeated --filter.
import type { FetchLike } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { fakeIO } from '../../test/io.js';
import { main } from '../index.js';

const ID = '01MAAAAAAAAAAAAAAAAAAAAAAA';
const env = { VIBEM_API: 'http://127.0.0.1:3119', VIBEM_TOKEN: 'fake', VIBEM_PROJECT: 'shop' }; // secret-scan: allow (fake)

/** Runs one command against a master that answers every call with `answer`. */
async function run(argv: string[], answer: (method: string) => object = () => ({ id: ID, items: [] })) {
  const urls: string[] = [];
  const bodies: unknown[] = [];
  const fetch = ((url: string, init?: { method?: string; body?: string }) => {
    urls.push(decodeURIComponent(url));
    if (init?.method && init.method !== 'GET') bodies.push(init.body ? JSON.parse(init.body) : undefined);
    return Promise.resolve({
      ok: true,
      status: 200,
      statusText: '',
      headers: new Headers(),
      text: () => Promise.resolve(JSON.stringify(answer(init?.method ?? 'GET'))),
    });
  }) as unknown as FetchLike;
  const io = fakeIO({ env, fetch });
  const code = await main(argv, io);
  return { code, urls, bodies, out: io.stdout.join('\n'), err: io.stderr.join('\n') };
}

describe('--json prints one document', () => {
  const login = (method: string) =>
    method === 'POST'
      ? {
          url: 'https://login.example.com/device',
          code: 'ABCD-1234',
          expires_at: new Date(Date.now() + 900_000).toISOString(),
          node_id: ID,
          node_name: 'board',
        }
      : { id: 'codex', name: 'codex', node_states: { [ID]: { state: 'ok', last_login_at: new Date().toISOString() } } };

  it('account login --wait tells the end on stderr with --json, on stdout without', async () => {
    const argv = ['account', 'login', 'codex', '--node', 'board', '--wait'];
    const r = await run([...argv, '--json'], login);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ code: 'ABCD-1234' });
    expect(r.err).toContain('Logged in: codex on board.');
    expect((await run(argv, login)).out).toContain('Logged in: codex on board.');
  });

  it('pkg pin without a revision is a usage error on stderr', async () => {
    const r = await run(['pkg', 'pin', 'hello', '--json']);
    expect(r).toMatchObject({ code: 2, out: '', bodies: [] });
    expect(r.err).toContain('--unpin');
  });
});

describe('an empty number is a usage error, never 0', () => {
  const cases: [string[], string][] = [
    [['task', 'set', 'SHO-1', '-m', 'reset the count', '--attempts'], '1'],
    [['node', 'set', 'board', '--max-runs'], '3'],
    [['node', 'set', 'board', '--allocatable'], 'memory_mb=4096'],
    [['node', 'gc', 'board', '--apply', '--target-mb'], '5000'],
    [['registry', 'cleanup', '--yes', '--keep'], '2'],
    [['runbook', 'set', ID, '--reserve-memory'], '512'],
    [['account', 'set', 'codex', '--priority'], '3'],
    [['account', 'setup-token', 'finish', ID, '--code', 'c', '--name', 'n', '--priority'], '3'],
  ];
  it.each(cases)('%j', async (argv, good) => {
    const control = await run([...argv, good, '--json']);
    expect(control.code, control.err).toBe(0);
    expect(control.bodies).toHaveLength(1);
    for (const blank of ['', ' ']) {
      const r = await run([...argv, good.includes('=') ? good.replace(/=.*/, `=${blank}`) : blank, '--json']);
      expect(r).toMatchObject({ code: 2, bodies: [] });
    }
  });
});

describe('options do what their help says', () => {
  it('milestone check --note is the same as -m; both are refused', async () => {
    const check = ['milestone', 'check', 'M1', '--failed', '--json'];
    const body = { passed: false, note: 'login broken' };
    expect((await run([...check, '-m', 'login broken'])).bodies).toEqual([body]);
    expect((await run([...check, '--note', 'login broken'])).bodies).toEqual([body]);
    expect(await run([...check, '--note', 'a', '-m', 'b'])).toMatchObject({ code: 2, bodies: [] });
  });

  it('controller chat ls refuses the list options it cannot apply', async () => {
    const r = await run(['controller', 'chat', 'ls', '--limit', '1'], () => ({ items: [], limit: 5 }));
    expect(r).toMatchObject({ code: 2, out: '' });
    expect((await run(['controller', 'chat', 'ls', '--json'], () => ({ items: [], limit: 5 }))).code).toBe(0);
  });
});

describe('provision exec keeps the words of a command apart', () => {
  const script = async (...words: string[]) => {
    const answer = { ok: true, exit_code: 0, stdout: '', stderr: '', error: null, timed_out: false, truncated: false };
    const r = await run(['provision', 'exec', ID, '--', ...words], () => answer);
    expect(r.code, r.err).toBe(0);
    return (r.bodies[0] as { command: { script: string } }).command.script;
  };
  it('one word is a script as typed, several are quoted', async () => {
    expect(await script('cat /etc/os-release | head -3')).toBe('cat /etc/os-release | head -3');
    expect(await script('rm', '-rf', '/opt/old data')).toBe("rm -rf '/opt/old data'");
    expect(await script('bash', '-lc', 'apt-get update && apt-get install -y jq')).toBe(
      "bash -lc 'apt-get update && apt-get install -y jq'",
    );
  });
});

describe('a repeated --filter', () => {
  /** The list request itself: `task ls` reads the open lanes first. */
  const ls = async (...filters: string[]) => {
    const r = await run(['task', 'ls', ...filters.flatMap((f) => ['--filter', f])]);
    return { ...r, urls: r.urls.filter((u) => u.includes('/tasks')) };
  };
  it('of one field and operator is refused and names the comma form', async () => {
    const r = await ls('status=ready', 'status=backlog');
    expect(r).toMatchObject({ code: 2, urls: [] });
    expect(r.err).toContain('--filter status=ready,backlog');
    expect(await ls('status=ready', 'status[eq]=backlog')).toMatchObject({ code: 2, urls: [] });
    expect(await ls('updated_at[gt]=2026-01-01', 'updated_at[gt]=2026-02-01')).toMatchObject({ code: 2, urls: [] });
  });
  it('of two operators (a range), or the same value again, works', async () => {
    const range = await ls('updated_at[gte]=2026-01-01', 'updated_at[lt]=2026-02-01', 'status=ready', 'status=ready');
    expect(range.code, range.err).toBe(0);
    expect(range.urls[0]).toContain('filter[updated_at][gte]=2026-01-01');
    expect(range.urls[0]).toContain('filter[updated_at][lt]=2026-02-01');
  });
});
