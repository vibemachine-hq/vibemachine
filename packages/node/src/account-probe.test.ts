// Account limits refresh (task 541): one cheap call with an account on the node; windows from the provider's output
// (Claude) or the session rollout (Codex). Fake runtime only — never a real provider.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeRuntime } from '@vibem/shared/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { probeAccount, summarise } from './account-probe.js';
import { CONFORMANCE_PROMPT } from './conformance.js';
import { AccountLocks, NodeDataDir } from './data-dir.js';

const ACC = { id: '01ACCOUNT0000000000000000A', name: 'claude-main' };
const PROBE = '01PROBE00000000000000000PB';

const claudeLines = (opts: { utilization?: number; ok?: boolean } = {}) => [
  JSON.stringify({ type: 'system', subtype: 'init', session_id: 's-1', model: 'claude-haiku-5-5' }),
  JSON.stringify({
    type: 'rate_limit_event',
    rate_limit_info: {
      status: 'allowed',
      unifiedWindows: {
        five_hour: { utilization: opts.utilization ?? 0.16, resetsAt: 1795620871, status: 'allowed' },
        seven_day: { utilization: 0.24, resetsAt: 1795907388, status: 'allowed' },
      },
    },
  }),
  JSON.stringify({
    type: 'result',
    subtype: opts.ok === false ? 'error_during_execution' : 'success',
    is_error: opts.ok === false,
    result: opts.ok === false ? 'Invalid API key · Please run /login' : 'OK',
    session_id: 's-1',
  }),
];

let tmp: string;
let data: NodeDataDir;
let locks: AccountLocks;
beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-probe-'));
  data = new NodeDataDir(join(tmp, 'node'), { homes: [join(tmp, 'home')] });
  await data.init();
  locks = new AccountLocks(data.path('locks'));
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

const noSecrets = () => Promise.reject(new Error('no secrets expected'));

describe('probeAccount (task 541)', () => {
  it('vault account: the credential from secrets.request, the cheap call, the windows from stdout', async () => {
    const runtime = new FakeRuntime().script({ output: claudeLines(), exitCode: 0 });
    let asked = 0;
    const out = await probeAccount(
      { probeId: PROBE, account: { ...ACC, node_login: false }, provider: 'claude' },
      () => {
        asked++;
        return Promise.resolve({ CLAUDE_CODE_OAUTH_TOKEN: 'tok-xyz' });
      },
      { runtime, image: 'vibemachine-run:dev', dataDir: data, locks, nodeId: 'NODE1', user: '1001:1002' },
    );
    expect(asked).toBe(1);
    expect(out.status).toBe('ok');
    expect(out.windows.map((w) => [w.name, w.utilization])).toEqual([
      ['five_hour', 0.16],
      ['seven_day', 0.24],
    ]);
    const spec = runtime.started[0]!;
    expect(spec.env.CLAUDE_CODE_OAUTH_TOKEN).toBe('tok-xyz');
    expect(spec.env.HOME).toBe('/tmp');
    expect(spec.argv).toEqual(expect.arrayContaining(['--model', 'haiku']));
    expect(spec.stdin ?? spec.argv.join(' ')).toContain(CONFORMANCE_PROMPT);
    expect(spec.limits?.memoryMb).toBe(1024);
    expect(spec.labels?.['vibem.node']).toBe('NODE1');
    // No account directory is mounted for a vault account.
    expect((spec.mounts ?? []).some((m) => m.target === '/vibem/account')).toBe(false);
  });

  it('node login: the account dir (id or hand-made name) under its lock, released afterwards', async () => {
    await data.providerDir(ACC.name, 'claude');
    const runtime = new FakeRuntime().script({ output: claudeLines({ utilization: 0.5 }), exitCode: 0 });
    const out = await probeAccount(
      { probeId: PROBE, account: { ...ACC, node_login: true }, provider: 'claude' },
      noSecrets,
      { runtime, image: 'img', dataDir: data, locks },
    );
    expect(out).toMatchObject({ status: 'ok' });
    expect(out.windows[0]).toMatchObject({ name: 'five_hour', utilization: 0.5 });
    const spec = runtime.started[0]!;
    expect(spec.mounts).toEqual(
      expect.arrayContaining([{ source: data.accountDir(ACC.name), target: '/vibem/account', readonly: false }]),
    );
    expect(spec.env.CLAUDE_CONFIG_DIR).toBe('/vibem/account/claude');
    expect(await locks.holder(ACC.name)).toBeUndefined();
  });

  it('a login in use by a session is not waited for (busy); a missing login is no_login', async () => {
    await data.providerDir(ACC.id, 'claude');
    expect(await locks.tryAcquire(ACC.id, 'run-1')).toBe(true);
    const runtime = new FakeRuntime();
    const input = { probeId: PROBE, account: { ...ACC, node_login: true }, provider: 'claude' as const };
    await expect(probeAccount(input, noSecrets, { runtime, image: 'img', dataDir: data, locks })).rejects.toMatchObject(
      {
        code: 'busy',
      },
    );
    await expect(
      probeAccount({ ...input, provider: 'codex' }, noSecrets, { runtime, image: 'img', dataDir: data, locks }),
    ).rejects.toMatchObject({ code: 'no_login' });
    expect(runtime.started).toEqual([]);
  });

  it('Codex: the windows from the thread rollout under the account CODEX_HOME (task 540)', async () => {
    const dir = await data.providerDir(ACC.id, 'codex');
    const thread = '019a8c3e-5b21-7f40-9c11-2d3e4f5a6b70';
    const day = join(dir, 'sessions', '2026', '11', '29');
    await mkdir(day, { recursive: true });
    await writeFile(
      join(day, `rollout-2026-11-29T04-00-00-${thread}.jsonl`),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          rate_limits: {
            primary: { used_percent: 12, window_minutes: 300, resets_at: 1795620871 },
            secondary: { used_percent: 40, window_minutes: 10080, resets_at: 1795907388 },
          },
        },
      }) + '\n',
    );
    const runtime = new FakeRuntime().script({
      output: [
        JSON.stringify({ type: 'thread.started', thread_id: thread }),
        JSON.stringify({ type: 'turn.started' }),
        JSON.stringify({ type: 'item.completed', item: { id: 'i0', type: 'agent_message', text: 'OK' } }),
        JSON.stringify({
          type: 'turn.completed',
          usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 2 },
        }),
      ],
      exitCode: 0,
    });
    const out = await probeAccount(
      { probeId: PROBE, account: { ...ACC, node_login: true }, provider: 'codex' },
      noSecrets,
      { runtime, image: 'img', dataDir: data, locks },
    );
    expect(out.status).toBe('ok');
    expect(out.windows).toEqual([
      expect.objectContaining({ name: 'primary', utilization: 0.12, windowMinutes: 300 }),
      expect.objectContaining({ name: 'secondary', utilization: 0.4, windowMinutes: 10080 }),
    ]);
  });

  it('a refused credential is failed with auth_failed; windows reported before are kept', async () => {
    const runtime = new FakeRuntime().script({ output: claudeLines({ ok: false }), exitCode: 1 });
    const out = await probeAccount(
      { probeId: PROBE, account: { ...ACC, node_login: false }, provider: 'claude' },
      () => Promise.resolve({ CLAUDE_CODE_OAUTH_TOKEN: 'stale' }),
      { runtime, image: 'img', dataDir: data, locks },
    );
    expect(out).toMatchObject({ status: 'failed', auth_failed: true });
    expect(out.windows).toHaveLength(2);
  });
});

describe('summarise', () => {
  it('ok with a successful result; no result → failed with the exit; a limit hit with windows is ok', () => {
    expect(summarise([{ kind: 'result', ok: true }], 0)).toEqual({ status: 'ok', windows: [] });
    expect(summarise([], 3)).toEqual({
      status: 'failed',
      reason: 'the call ended without a result (exit 3)',
      windows: [],
    });
    expect(summarise([], null, true).reason).toBe('the call timed out');
    expect(
      summarise(
        [
          { kind: 'rate_windows', windows: [{ name: 'five_hour', utilization: 1 }] },
          { kind: 'limit', message: 'limit reached' },
        ],
        1,
      ),
    ).toEqual({ status: 'ok', reason: 'limit reached', windows: [{ name: 'five_hour', utilization: 1 }] });
  });
});
