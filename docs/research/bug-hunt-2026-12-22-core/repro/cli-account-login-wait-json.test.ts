// VM-2222: `vibem account login <account> --node <n> --wait --json` prints the login as JSON and then, once the login
// finished, the plain line "Logged in: <account> on <node>." on stdout too (accounts.ts, account login), so stdout is
// no JSON document. Same defect as VM-2007 (approve-request), a sibling path that fix did not cover.
// Expected: API.md "`--json` for full objects"; VM-2007 "stdout stays one JSON document".
import type { FetchLike } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { main } from '../../../../packages/cli/src/index.js';
import { fakeIO } from '../../../../packages/cli/test/io.js';

const NODE = '01MAAAAAAAAAAAAAAAAAAAAAAA';

const master = ((url: string, init?: { method?: string }) => {
  const body =
    init?.method === 'POST'
      ? {
          url: 'https://login.example.com/device',
          code: 'ABCD-1234',
          expires_at: new Date(Date.now() + 900_000).toISOString(),
          node_id: NODE,
          node_name: 'board',
        }
      : { id: 'codex', name: 'codex', nodes: [NODE], node_states: { [NODE]: { state: 'ok', last_login_at: new Date().toISOString() } } };
  void url;
  return Promise.resolve({
    ok: true,
    status: 200,
    statusText: '',
    headers: new Headers(),
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}) as unknown as FetchLike;
const env = { VIBEM_API: 'http://127.0.0.1:3119', VIBEM_TOKEN: 'fake' }; // secret-scan: allow (fake)

describe('VM-2222 account login --wait --json', () => {
  it('control: without --wait stdout is one JSON document', async () => {
    const io = fakeIO({ env, fetch: master });
    expect(await main(['account', 'login', 'codex', '--node', 'board', '--json'], io)).toBe(0);
    expect(() => JSON.parse(io.stdout.join('\n'))).not.toThrow();
  });
  it('with --wait stdout stays one JSON document once the login finished', async () => {
    const io = fakeIO({ env, fetch: master });
    expect(await main(['account', 'login', 'codex', '--node', 'board', '--wait', '--json'], io)).toBe(0);
    expect(() => JSON.parse(io.stdout.join('\n')), io.stdout.join('\n')).not.toThrow();
  });
});

describe('VM-2222 pkg pin without a revision', () => {
  it('the usage error goes to stderr, stdout stays empty for --json', async () => {
    // packages.ts, pkg pin: the hint is written with ctx.out (stdout); every other usage error goes to stderr.
    const io = fakeIO({ env, fetch: master });
    expect(await main(['pkg', 'pin', 'hello', '--json'], io)).toBe(2);
    expect(io.stdout.join('\n')).toBe('');
    expect(io.stderr.join('\n')).toContain('--unpin');
  });
});
