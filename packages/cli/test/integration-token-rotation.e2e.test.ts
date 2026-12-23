// VM-2382 (found by VM-2222): `vibem integration set <name> --token -` ("a new value rotates
// its secret and re-tests") sent `auth.method: "token"` whatever the integration's method is: rotating the password of a `basic` integration made it a
// token one (a bearer token where the service wants user + password), and a provider that takes only `basic` answers 400.
// Expected: the method stays unless --auth names one, as `--extra-secret` alone keeps it (VM-1208).
import { FakeIntegrationAdapter } from '@vibem/shared/testing';
import type { IntegrationAuthMethod } from '@vibem/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { main } from '../src/index.js';
import { fakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

const withMethods = (name: string, methods: IntegrationAuthMethod[]) =>
  Object.assign(new FakeIntegrationAdapter(name, ['tracker']), { authMethods: methods });

let m: TestMaster;
beforeAll(async () => {
  m = await startTestMaster({
    adapters: [
      withMethods('fakejira', ['token', 'basic']),
      withMethods('fakesmtp', ['basic', 'none']),
      withMethods('fakefree', ['token', 'none']),
    ],
  });
});
afterAll(async () => {
  await m.close();
});

async function vibem(argv: string[], stdin?: string) {
  const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner }, ...(stdin ? { stdin } : {}) });
  const code = await main(argv, io);
  return { code, out: io.stdout.join('\n'), err: io.stderr.join('\n') };
}
const auth = async (name: string) =>
  (JSON.parse((await vibem(['integration', 'show', name, '--json'])).out) as { auth: Record<string, unknown> }).auth;

async function add(name: string, provider: string, method: string) {
  const r = await vibem(
    ['integration', 'add', name, '--provider', provider, '--auth', method, '--username', 'bot', '--token', '-'],
    'first-password-value-1111\n', // secret-scan: allow (fake)
  );
  expect(r.code, r.err).toBe(0);
  expect(await auth(name)).toMatchObject({ method, username: 'bot' });
}

describe('vibem integration set --token -', () => {
  it('control: a token integration stays one', async () => {
    await add('tok', 'fakejira', 'token');
    const r = await vibem(['integration', 'set', 'tok', '--token', '-'], 'second-token-value-2222\n'); // secret-scan: allow (fake)
    expect(r.code, r.err).toBe(0);
    expect(await auth('tok')).toMatchObject({ method: 'token', username: 'bot' });
  });

  it('rotating the password of a basic integration keeps it basic', async () => {
    await add('jira', 'fakejira', 'basic');
    const r = await vibem(['integration', 'set', 'jira', '--token', '-'], 'second-password-value-2222\n'); // secret-scan: allow (fake)
    expect(r.code, r.err).toBe(0);
    expect(await auth('jira')).toMatchObject({ method: 'basic', username: 'bot' });
  });

  it('rotating the password of a provider that takes only basic works', async () => {
    await add('mail', 'fakesmtp', 'basic');
    const r = await vibem(['integration', 'set', 'mail', '--token', '-'], 'second-password-value-3333\n'); // secret-scan: allow (fake)
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
  });

  it('--username alone keeps the method and the credential; without a login it is a usage error', async () => {
    await add('user', 'fakejira', 'basic');
    const before = await auth('user');
    const r = await vibem(['integration', 'set', 'user', '--username', 'bot2']);
    expect(r.code, r.err).toBe(0);
    expect(await auth('user')).toEqual({ ...before, username: 'bot2' });
    expect((await vibem(['integration', 'add', 'open', '--provider', 'fakesmtp'])).code).toBe(0);
    expect((await vibem(['integration', 'set', 'open', '--username', 'bot'])).code).toBe(2);
  });

  it('--auth changes the method, and a first credential makes a login without one a token', async () => {
    await add('both', 'fakejira', 'basic');
    const r = await vibem(['integration', 'set', 'both', '--auth', 'token', '--token', '-'], 'token-value-44444\n'); // secret-scan: allow (fake)
    expect(r.code, r.err).toBe(0);
    expect(await auth('both')).toMatchObject({ method: 'token' });
    expect((await vibem(['integration', 'add', 'bare', '--provider', 'fakefree'])).code).toBe(0);
    expect(await auth('bare')).toMatchObject({ method: 'none' });
    const first = await vibem(['integration', 'set', 'bare', '--token', '-'], 'token-value-55555\n'); // secret-scan: allow (fake)
    expect(first.code, first.err).toBe(0);
    expect(await auth('bare')).toMatchObject({ method: 'token' });
  });
});
