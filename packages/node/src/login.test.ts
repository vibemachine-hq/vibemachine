import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeRuntime } from '@vibem/shared/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AccountLocks, NodeDataDir } from './data-dir.js';
import { AccountLogin, parseLoginPrompt, type LoginOutcome } from './login.js';

const PROMPT = [
  'Welcome to Codex [v0.172.0]',
  '1. Open this link in your browser and sign in to your account',
  '   \u001b[94mhttps://auth.openai.com/codex/device\u001b[0m',
  '2. Enter this one-time code \u001b[90m(expires in 15 minutes)\u001b[0m',
  '   \u001b[94mQX7P-4F2K9\u001b[0m',
];

let tmp: string;
let data: NodeDataDir;
let locks: AccountLocks;
beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-login-'));
  data = new NodeDataDir(join(tmp, 'node'), { homes: [join(tmp, 'home')] });
  await data.init();
  locks = new AccountLocks(data.path('locks'));
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('AccountLogin (task 281)', () => {
  it('parses URL and code out of coloured output', () => {
    expect(parseLoginPrompt(PROMPT)).toEqual({ url: 'https://auth.openai.com/codex/device', code: 'QX7P-4F2K9' });
    expect(parseLoginPrompt(PROMPT.slice(0, 3))).toBeUndefined();
  });

  it('runs codex login --device-auth with the account mounted, relays the prompt, reports the outcome, unlocks', async () => {
    const runtime = new FakeRuntime().script({ output: [...PROMPT, 'Successfully logged in'], exitCode: 0 });
    const login = new AccountLogin({
      runtime,
      dataDir: data,
      locks,
      image: 'vibemachine-run:dev',
      user: '1001:1002',
      nodeId: 'NODE1',
    });
    const outcomes: LoginOutcome[] = [];
    const prompt = await login.start('ACC1', 'codex', (o) => outcomes.push(o));
    expect(prompt).toMatchObject({ url: 'https://auth.openai.com/codex/device', code: 'QX7P-4F2K9' });
    const spec = runtime.started[0]!;
    expect(spec.argv).toEqual(['codex', 'login', '--device-auth']);
    expect(spec.env.CODEX_HOME).toBe('/vibem/account/codex');
    expect(spec.user).toBe('1001:1002');
    // A restarted node reaps its own leftover login containers (task 285).
    expect(spec.labels).toMatchObject({ 'vibem.kind': 'job', 'vibem.node': 'NODE1' });
    expect(spec.mounts).toContainEqual({ source: data.accountDir('ACC1'), target: '/vibem/account', readonly: false });
    await until(() => outcomes.length > 0);
    expect(outcomes).toEqual([{ ok: true }]);
    // The single-writer lock is free again.
    (await locks.acquire('ACC1', 'next', { timeoutMs: 100 })).release();
  });

  it('reports a failed login after the prompt; refuses Claude, a busy account and a CLI without a prompt', async () => {
    const runtime = new FakeRuntime()
      .script({ output: [...PROMPT, 'Error logging in with device code: device code expired'], exitCode: 1 })
      .script({ output: ['error: unexpected argument'], exitCode: 2 });
    const login = new AccountLogin({ runtime, dataDir: data, locks, image: 'img' });
    const outcomes: LoginOutcome[] = [];
    await login.start('ACC1', 'codex', (o) => outcomes.push(o));
    await until(() => outcomes.length > 0);
    expect(outcomes[0]).toMatchObject({ ok: false, error: expect.stringContaining('device code expired') });
    await expect(login.start('ACC1', 'codex', () => undefined)).rejects.toMatchObject({ code: 'failed' });
    await expect(login.start('ACC1', 'claude', () => undefined)).rejects.toMatchObject({
      code: 'unsupported_provider',
    });
    const held = await locks.acquire('ACC2', 'run-1', { timeoutMs: 100 });
    await expect(login.start('ACC2', 'codex', () => undefined)).rejects.toMatchObject({ code: 'busy' });
    held.release();
  }, 15_000);
});
