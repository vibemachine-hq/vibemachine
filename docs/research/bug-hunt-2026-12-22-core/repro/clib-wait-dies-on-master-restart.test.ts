// VM-2222: the waiting commands of the CLI end with exit 1 as soon as the master is away for a moment (a restart, an
// update): a call is tried three times without any pause between the tries, and no wait loop goes on after the error.
// `run wait` says it exits 1 "on timeout …, or when the step failed", `approve-request` 1 = "rejected, dismissed or still
// open at the timeout"; both had most of their time left. Expected: the wait goes on until its own deadline, as other
// states of the wait do (SPEC 17: "exit 1 on timeout or when it can no longer be reached").
import { describe, expect, it } from 'vitest';
import { main } from '../../../../packages/cli/src/index.js';
import { fakeIO, type FakeIO } from '../../../../packages/cli/test/io.js';
import type { FetchLike } from '../../../../packages/shared/src/index.js';

const RUN = '01JZZZZZZZZZZZZZZZZZZZZZZ1';
const ITEM = '01JZZZZZZZZZZZZZZZZZZZZZZ2';

/** A master that is away while the fake clock is in `away`; everything is settled after a minute. */
function world(away: [number, number] | null): FakeIO {
  const io: FakeIO = fakeIO({
    env: { VIBEM_API: 'http://127.0.0.1:3119', VIBEM_TOKEN: 'fake', VIBEM_PROJECT: 'shop', VIBEM_RUN_ID: RUN }, // secret-scan: allow (fake)
    fetch: ((url: string, init?: { method?: string }) => {
      const now = io.clock.now;
      if (away && now >= away[0] && now < away[1]) return Promise.reject(new TypeError('fetch failed: ECONNREFUSED'));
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
      const job = { id: RUN, kind: 'images.build', status: settled ? 'succeeded' : 'running', error: null, attempts: 1, progress: { percent: 0, message: null } };
      const routes: [RegExp, unknown][] = [
        [/^GET \/projects\/[^/]+$/, { id: RUN, slug: 'shop', name: 'Shop' }],
        [/^GET \/jobs\/[^/]+$/, job],
        [/^GET \/runs\/[^/]+$/, { id: RUN, status: settled ? 'succeeded' : 'running', mode: 'dev' }],
        [/^POST \/inbox$/, item],
        [/^GET \/inbox\/[^/]+$/, item],
        [/^POST \/packages\/request$|^POST \/.*tools.*$|^POST \/.*packages.*$/, { status: 'installing', project: 'shop', approval_id: null }],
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
});
