// VM-2381 (found by VM-2222): the waiting commands of the CLI ended with exit 1 as soon as the master was away for a
// moment (a restart, an update), with most of their time left. The wait goes on until its own deadline.
import { describe, expect, it } from 'vitest';
import { ApiError, type FetchLike } from '@vibem/shared';
import { main } from './index.js';
import { FOLLOW_AWAY_MS, masterAway, outlast } from './outlast.js';
import { fakeIO, type FakeIO } from '../test/io.js';

const RUN = '01JZZZZZZZZZZZZZZZZZZZZZZ1';
const ITEM = '01JZZZZZZZZZZZZZZZZZZZZZZ2';

/** A master that is away while the fake clock is in `away`; everything is settled after a minute. */
function world(away: [number, number] | null, gateway = false): FakeIO {
  const io: FakeIO = fakeIO({
    env: { VIBEM_API: 'http://127.0.0.1:3119', VIBEM_TOKEN: 'fake', VIBEM_PROJECT: 'shop', VIBEM_RUN_ID: RUN }, // secret-scan: allow (fake)
    fetch: ((url: string, init?: { method?: string }) => {
      const now = io.clock.now;
      if (away && now >= away[0] && now < away[1]) {
        if (!gateway) return Promise.reject(new TypeError('fetch failed: ECONNREFUSED'));
        const text = () => Promise.resolve('upstream error: ECONNREFUSED');
        return Promise.resolve({ ok: false, status: 502, statusText: 'Bad Gateway', headers: new Headers(), text });
      }
      const key = `${init?.method ?? 'GET'} ${new URL(url).pathname.replace('/api/v1', '')}`;
      const settled = now >= 60_000;
      const item = {
        id: ITEM,
        type: 'approval',
        status: settled ? 'answered' : 'open',
        title: 'Deploy to production',
        gate: 'deploy',
        options: [],
        task_ids: [],
        version: 1,
        answer: settled ? { option: 'approve', by: 'owner', at: '2026-12-22T00:01:00.000Z' } : null,
      };
      const pkg = { state: settled ? 'installed' : 'installing', missing: settled ? [] : ['jq'], error: null };
      const job = {
        id: RUN,
        kind: 'images.build',
        status: settled ? 'succeeded' : 'running',
        error: null,
        attempts: 1,
        progress: { percent: 0, message: null },
      };
      const routes: [RegExp, unknown][] = [
        [/^GET \/projects\/[^/]+$/, { id: RUN, slug: 'shop', name: 'Shop' }],
        [/^GET \/jobs\/[^/]+$/, job],
        [/^GET \/runs\/[^/]+\/log$/, { run_id: RUN, items: [] }],
        [/^GET \/nodes\/[^/]+$|^POST \/nodes\/[^/]+\/drain$/, { name: 'pi', status: settled ? 'drained' : 'draining' }],
        [
          /^GET \/chat-requests\/[^/]+$/,
          { id: ITEM, state: settled ? 'answered' : 'pending', answer: { text: 'yes' } },
        ],
        [/^POST \/runs\/[^/]+\/chat-requests$/, { id: ITEM, kind: 'text', state: 'pending', spec: {} }],
        [/^GET \/runs\/[^/]+$/, { id: RUN, status: settled ? 'succeeded' : 'running', mode: 'dev' }],
        [/^POST \/inbox$/, item],
        [/^GET \/inbox\/[^/]+$/, item],
        [
          /^POST \/packages\/request$|^POST \/.*tools.*$|^POST \/.*packages.*$/,
          { status: 'installing', project: 'shop', approval_id: null },
        ],
        [/^GET \/.*(packages|tools).*$/, pkg],
      ];
      const hit = routes.find(([re]) => re.test(key));
      const body = hit ? hit[1] : { error: { code: 'not_found', message: `no route ${key}` } };
      return Promise.resolve({
        ok: !!hit,
        status: hit ? 200 : 404,
        statusText: '',
        headers: new Headers(),
        text: () => Promise.resolve(JSON.stringify(body)),
      });
    }) as unknown as FetchLike,
  });
  return io;
}

const COMMANDS: [string, string[]][] = [
  ['run wait', ['run', 'wait', RUN, '--timeout', '3600']],
  ['approve-request', ['approve-request', 'deploy', 'Deploy to production', '--timeout', '3600']],
  ['inbox wait', ['inbox', 'wait', ITEM, '--timeout', '3600']],
  ['job wait', ['job', 'wait', RUN, '--timeout', '3600']],
  ['tool add', ['tool', 'add', 'nixpkgs#jq', '--timeout', '1800']],
  ['chat request --wait', ['chat', 'request', 'text', '{"title":"Name?"}', '--wait', '--timeout', '3600']],
  ['node drain --wait', ['node', 'drain', 'pi', '--wait', '3600']],
  ['run log --system -f', ['run', 'log', RUN, '--system', '-f']],
];

describe('a wait of the CLI while the master restarts', () => {
  it.each(COMMANDS)('control: %s succeeds after a minute without a restart', async (_name, argv) => {
    const io = world(null);
    const code = await main(argv, io);
    expect(code, [...io.stdout, ...io.stderr].join('\n')).toBe(0);
    expect(io.clock.now).toBeGreaterThanOrEqual(60_000);
  });

  it.each(COMMANDS)('%s outlasts a master that is away for 15 seconds', async (_name, argv) => {
    const io = world([10_000, 25_000]);
    const code = await main(argv, io);
    const said = [...io.stdout, ...io.stderr].at(-1);
    expect(code, `ended after ${Math.floor(io.clock.now / 1000)} s, last line: ${said}`).toBe(0);
  });

  it.each(COMMANDS)('%s outlasts the 502 of a proxy whose master is away', async (_name, argv) => {
    const io = world([10_000, 25_000], true);
    expect(await main(argv, io), io.stderr.join('\n')).toBe(0);
    expect(io.stderr.filter((l) => l.includes('does not answer'))).toHaveLength(1);
  });

  it('ends with the connection error at its own deadline when the master stays away', async () => {
    const io = world([10_000, Infinity]);
    expect(await main(['approve-request', 'deploy', 'Deploy to production', '--timeout', '120'], io)).toBe(1);
    expect(io.clock.now).toBe(120_000);
    expect(io.stderr.join('\n')).toContain('network_error');
  });

  it('run wait --timeout 0 checks once', async () => {
    const io = world([0, Infinity]);
    expect(await main(['run', 'wait', RUN, '--timeout', '0'], io)).toBe(1);
    expect(io.clock.slept).toEqual([]);
  });

  it('job wait has one timeout, also when the master is away at the start', async () => {
    const io = world([0, 25_000]);
    expect(await main(['job', 'wait', RUN, '--timeout', '40'], io)).toBe(1);
    expect(io.clock.now).toBeGreaterThanOrEqual(40_000);
    expect(io.clock.now).toBeLessThan(46_000);
  });
});

describe('a call that waits for the owner while the master restarts', () => {
  /** The master is away from the first look at the confirmation until `back`; its long-polls take no fake time. */
  function approval(back: number) {
    const io: FakeIO = fakeIO({
      env: { VIBEM_API: 'http://127.0.0.1:3119', VIBEM_TOKEN: 'fake', VIBEM_APPROVAL_WAIT: '120' }, // secret-scan: allow (fake)
      fetch: ((url: string) => {
        const confirmation = url.includes('/confirmations/');
        if (confirmation && io.clock.now < back) return Promise.reject(new TypeError('ECONNREFUSED'));
        const details = { inbox_item_id: ITEM, executes_on_approval: true, actor: 'controller:x' };
        const body = confirmation
          ? { state: 'done', result: { status: 200, body: { name: 'pi', status: 'cordoned' } } }
          : { error: { code: 'confirmation_required', message: 'needs approval', details } };
        const status = confirmation ? 200 : 409;
        const text = () => Promise.resolve(JSON.stringify(body));
        return Promise.resolve({ ok: confirmation, status, statusText: '', text });
      }) as unknown as FetchLike,
    });
    return io;
  }

  it('returns the executed call once the master is back', async () => {
    const io = approval(15_000);
    expect(await main(['node', 'drain', 'pi'], io), io.stderr.join('\n')).toBe(0);
    expect(io.stdout.join('\n')).toContain('pi: cordoned');
  });

  it('gives up after the approval wait', async () => {
    const io = approval(Infinity);
    expect(await main(['node', 'drain', 'pi'], io)).toBe(1);
    expect(io.clock.now).toBe(120_000);
  });
});

describe('outlast', () => {
  it('takes no answer and a gateway error as away, an error of the master itself as an answer', () => {
    expect(masterAway(new ApiError(0, 'network_error', 'x'))).toBe(true);
    expect(masterAway(new ApiError(502, 'http_502', 'x'))).toBe(true);
    expect(masterAway(new ApiError(503, 'unavailable', 'x'))).toBe(true);
    expect(masterAway(new ApiError(502, 'unavailable', 'x', { reason: 'integration_failed' }))).toBe(false);
    expect(masterAway(new ApiError(0, 'bad_request', 'x'))).toBe(false);
    expect(masterAway(new ApiError(500, 'internal', 'x'))).toBe(false);
    expect(masterAway(new ApiError(404, 'not_found', 'x'))).toBe(false);
    expect(masterAway(new Error('x'))).toBe(false);
  });

  it('without a deadline gives up some minutes after the master went away', async () => {
    const io = fakeIO();
    io.clock.now = 5_000;
    const gone = () => Promise.reject(new ApiError(0, 'network_error', 'refused'));
    await expect(outlast(io)(gone)).rejects.toThrow('refused');
    expect(io.clock.now).toBe(5_000 + FOLLOW_AWAY_MS);
  });
});
