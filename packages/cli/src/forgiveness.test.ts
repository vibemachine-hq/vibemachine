// CLI forgiveness (VM-1768): the commands, options and fields agents guessed in controller and run transcripts
// either work or answer with the right command. Table-driven over the real commands with a recording fake fetch:
// the first request shows what the line did; the fake stops the command there.
import { ApiError } from '@vibem/shared/light';
import { describe, expect, it } from 'vitest';
import { fakeIO } from '../test/io.js';
import { main } from './index.js';

interface Seen {
  method: string;
  path: string;
  query: URLSearchParams;
  body: unknown;
}

async function vibem(argv: string[]): Promise<{ code: number; reqs: Seen[]; err: string[] }> {
  const reqs: Seen[] = [];
  const io = fakeIO({
    env: { VIBEM_API: 'http://127.0.0.1:3199', VIBEM_TOKEN: 'test' }, // secret-scan: allow (fake)
    fetch: (url, init) => {
      const u = new URL(String(url));
      reqs.push({
        method: init?.method ?? 'GET',
        path: u.pathname.replace(/^\/api\/v1/, ''),
        query: u.searchParams,
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      });
      // Lookups (project lanes, slugs) get empty pages; any other call stops the command (an ApiError from fetch is
      // never retried).
      if ((init?.method ?? 'GET') === 'GET' && /\/(lanes|projects)$/.test(u.pathname)) {
        return Promise.resolve(
          new Response(JSON.stringify({ items: [], next_cursor: null }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        );
      }
      return Promise.reject(new ApiError(418, 'stop', 'stopped by the test'));
    },
  });
  const code = await main(argv, io);
  return { code, reqs, err: io.stderr };
}

/** Lines that work: the request they make, and the note when an option is accepted but not used. */
const WORKS: {
  line: string;
  method: string;
  path: string;
  query?: Record<string, string>;
  body?: Record<string, unknown>;
  note?: RegExp;
}[] = [
  { line: 'scheduler status', method: 'GET', path: '/scheduler' },
  { line: 'run scheduler -p vm', method: 'GET', path: '/scheduler', note: /-p\/--project ignored/ },
  { line: 'task ls --search clone -p vm', method: 'GET', path: '/projects/vm/tasks', query: { q: 'clone' } },
  { line: 'account limits', method: 'GET', path: '/usage/accounts' },
  { line: 'task edit VM-1 --title New', method: 'PATCH', path: '/tasks/VM-1', body: { title: 'New' } },
  { line: 'task update VM-1 --title New', method: 'PATCH', path: '/tasks/VM-1', body: { title: 'New' } },
  { line: 'task search clone -p vm', method: 'GET', path: '/search', query: { q: 'clone', types: 'task' } },
  {
    line: 'milestone set M2 --title T -p vm -m because',
    method: 'PATCH',
    path: '/projects/vm/milestones/M2',
    body: { title: 'T' },
    note: /-m\/--reason ignored: vibem milestone set keeps no reason/,
  },
  {
    line: 'memory add Title -k fact -d text -p vm',
    method: 'POST',
    path: '/projects/vm/memory',
    body: { kind: 'fact', title: 'Title', body: 'text' },
  },
  {
    line: 'memory add Title -k fact -b text --labels a,b -p vm',
    method: 'POST',
    path: '/projects/vm/memory',
    body: { tags: ['a', 'b'] },
  },
  { line: 'lane set L1 --name N -p vm -m reason', method: 'PATCH', path: '/projects/vm/lanes/L1' },
  {
    line: 'inbox resolve 01M9RSF0HN68FDFFHEY6JD3VCB -m done',
    method: 'POST',
    path: '/inbox/bulk',
    body: { action: 'resolve', ids: ['01M9RSF0HN68FDFFHEY6JD3VCB'], reason: 'done' },
  },
  { line: 'pipeline ls --global', method: 'GET', path: '/pipelines', note: /--global ignored/ },
  {
    line: 'inbox show 01M9RSF0HN68FDFFHEY6JD3VCB --global',
    method: 'GET',
    path: '/inbox/01M9RSF0HN68FDFFHEY6JD3VCB',
    note: /--global ignored: vibem inbox show is not per project/,
  },
  {
    line: 'run ls --fields id,task_key -p vm',
    method: 'GET',
    path: '/runs',
    query: { fields: 'id,task_key' }, // the master answers with did-you-mean and the valid fields
  },
  {
    line: 'lane close L1 --reason done -p vm',
    method: 'POST',
    path: '/projects/vm/lanes/L1/close',
    body: { reason: 'done' },
  },
];

/** Lines that cannot work: the usage error names the right command or option. */
const ANSWERS: { line: string; err: RegExp }[] = [
  { line: 'milestone set VM-1 M2 -p vm', err: /vibem task set VM-1 --milestone M2/ },
  { line: 'lane set VM-1 L1 -p vm', err: /vibem lane set L1 --add-task VM-1/ },
  { line: 'task ls --statuss ready -p vm', err: /did you mean --status\?/ },
  { line: 'memory add T -k fact -b x --body y -p vm', err: /--body given twice/ },
  { line: 'memory add T -k fact -b x -d y -p vm', err: /--description is --body: give one of them/ },
];

describe('CLI forgiveness (VM-1768)', () => {
  it.each(WORKS)('$line', async ({ line, method, path, query, body, note }) => {
    const r = await vibem(line.split(' '));
    const req = r.reqs.at(-1);
    expect(req, r.err.join('\n')).toBeDefined();
    expect(`${req!.method} ${req!.path}`).toBe(`${method} ${path}`);
    for (const [k, v] of Object.entries(query ?? {})) expect(req!.query.get(k)).toBe(v);
    if (body) expect(req!.body).toMatchObject(body);
    if (note) expect(r.err.join('\n')).toMatch(note);
    else expect(r.err.join('\n')).not.toMatch(/ignored/);
  });

  it.each(ANSWERS)('$line', async ({ line, err }) => {
    const r = await vibem(line.split(' '));
    expect(r.code).toBe(2);
    expect(r.reqs).toEqual([]);
    expect(r.err.join('\n')).toMatch(err);
  });

  it('hides the aliases from help', async () => {
    const io = fakeIO();
    expect(await main(['memory', 'add', '--help'], io)).toBe(0);
    const help = io.stdout.join('\n');
    expect(help).toContain('--body');
    expect(help).not.toMatch(/--description|--labels|--global|same as/);
  });
});

describe('--all backs off on 429 (VM-1768)', () => {
  function pages(failures: number, retryAfter?: number) {
    let calls = 0;
    const cursors: (string | null)[] = [];
    const fetch = (url: string | URL) => {
      calls++;
      const cursor = new URL(String(url)).searchParams.get('cursor');
      // The second page is refused `failures` times, then served.
      if (cursor === 'p2' && failures-- > 0) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              error: {
                code: 'rate_limited',
                message: 'rate limit: 300 requests/minute',
                details: retryAfter === undefined ? {} : { retry_after_s: retryAfter },
              },
            }),
            { status: 429, headers: { 'content-type': 'application/json' } },
          ),
        );
      }
      cursors.push(cursor);
      const body = cursor
        ? { items: [{ id: 'b', name: 'b' }], next_cursor: null }
        : { items: [{ id: 'a', name: 'a' }], next_cursor: 'p2' };
      return Promise.resolve(
        new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }),
      );
    };
    return { fetch, calls: () => calls, cursors };
  }
  const env = { VIBEM_API: 'http://127.0.0.1:3199', VIBEM_TOKEN: 'test' }; // secret-scan: allow (fake)

  it('waits Retry-After (at least 2^n s) and goes on with the same cursor', async () => {
    const p = pages(2, 5);
    const io = fakeIO({ env, fetch: p.fetch });
    expect(await main(['pipeline', 'ls', '--all', '--json'], io), io.stderr.join('\n')).toBe(0);
    expect(JSON.parse(io.stdout.join('\n')).items.map((i: { id: string }) => i.id)).toEqual(['a', 'b']);
    expect(io.clock.slept).toEqual([5000, 5000]);
    expect(io.stderr[0]).toMatch(/rate limited after 1 item; waiting 5s \(try 1 of 6\)/);
    expect(p.cursors).toEqual([null, 'p2']);
  });

  it('grows the wait without Retry-After and gives up after 6 tries', async () => {
    const p = pages(100);
    const io = fakeIO({ env, fetch: p.fetch });
    expect(await main(['pipeline', 'ls', '--all', '--json'], io)).toBe(1);
    expect(io.clock.slept).toEqual([1000, 2000, 4000, 8000, 16000, 32000]);
    expect(io.stderr.at(-1)).toMatch(/rate_limited/);
  });
});
