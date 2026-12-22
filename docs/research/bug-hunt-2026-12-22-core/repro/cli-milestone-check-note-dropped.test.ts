// VM-2222: `vibem milestone check M1 --failed --note "<why>"` accepts --note ("same as -m") and drops it: only
// ctx.str('message') is read (tasks.ts, milestone check), so the check is recorded without its reason and nobody is told.
// Expected: the option's own description "same as -m" (added by VM-807 for what controllers guess), as in `task done`.
import type { FetchLike } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { main } from '../../../../packages/cli/src/index.js';
import { fakeIO } from '../../../../packages/cli/test/io.js';

const env = { VIBEM_API: 'http://127.0.0.1:3119', VIBEM_TOKEN: 'fake', VIBEM_PROJECT: 'shop' }; // secret-scan: allow (fake)

async function sent(argv: string[]): Promise<unknown> {
  let body: unknown;
  const fetch = ((_url: string, init?: { body?: string }) => {
    if (init?.body) body = JSON.parse(init.body);
    const m = { id: '01MAAAAAAAAAAAAAAAAAAAAAAA', key: 'M1', title: 'Beta', status: 'active', progress: {} };
    return Promise.resolve({
      ok: true,
      status: 200,
      statusText: '',
      headers: new Headers(),
      text: () => Promise.resolve(JSON.stringify(m)),
    });
  }) as unknown as FetchLike;
  await main([...argv, '--json'], fakeIO({ env, fetch }));
  return body;
}

describe('VM-2222 milestone check --note', () => {
  it('control: -m is sent as the note', async () => {
    expect(await sent(['milestone', 'check', 'M1', '--failed', '-m', 'login broken'])).toEqual({
      passed: false,
      note: 'login broken',
    });
  });
  it('--note is sent as the note', async () => {
    expect(await sent(['milestone', 'check', 'M1', '--failed', '--note', 'login broken'])).toEqual({
      passed: false,
      note: 'login broken',
    });
  });
});
