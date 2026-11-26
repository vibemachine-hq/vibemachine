// Format-drift conformance after tool updates (task 217, SPEC §17.31). The runner is a fake returning the committed
// fixtures (with and without a simulated schema change) — tests never make a real provider call.
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeRuntime } from '@vibem/shared/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  checkToolConformance,
  CONFORMANCE_PROMPT,
  containerConformanceRunner,
  nodeLogins,
  type ConformanceCall,
  type ConformanceRunner,
} from './conformance.js';
import { AccountBusyError, AccountLocks, NodeDataDir } from './data-dir.js';
import { ToolManager, type ToolInstaller } from './tools.js';

const FIXTURES = join(import.meta.dirname, '..', '..', 'agent-adapters', 'test', 'fixtures');
const fixture = (provider: string, name: string) =>
  readFileSync(join(FIXTURES, provider, `${name}.jsonl`), 'utf8')
    .trim()
    .split('\n');
/** The recorded Codex call with `input_tokens` renamed — what a new CLI version with a changed format would print. */
const drifted = () => fixture('codex', 'recorded-resume').map((l) => l.replace('"input_tokens":', '"prompt_tokens":'));

let tmp: string;
let data: NodeDataDir;
beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-conformance-'));
  data = new NodeDataDir(join(tmp, 'node'), { homes: [join(tmp, 'home')] });
  await data.init();
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

async function login(account: string, provider: 'claude' | 'codex') {
  const dir = await data.providerDir(account, provider);
  await writeFile(join(dir, provider === 'codex' ? 'auth.json' : '.credentials.json'), '{}');
}

function fakeRunner(lines: string[] | ((call: ConformanceCall) => string[]), exitCode = 0) {
  const calls: ConformanceCall[] = [];
  const runner: ConformanceRunner = {
    run(call) {
      calls.push(call);
      return Promise.resolve({ lines: typeof lines === 'function' ? lines(call) : lines, exitCode });
    },
  };
  return { runner, calls };
}

describe('checkToolConformance', () => {
  it('no drift: ok with the account used; drift: the issues', async () => {
    await login('codex-pi', 'codex');
    const ok = fakeRunner(fixture('codex', 'recorded-resume'));
    expect(await checkToolConformance('codex', '0.172.0', { runner: ok.runner, accounts: nodeLogins(data) })).toEqual({
      status: 'ok',
      account: 'codex-pi',
      events: 4,
    });
    expect(ok.calls).toEqual([{ tool: 'codex', version: '0.172.0', account: 'codex-pi' }]);

    const bad = fakeRunner(drifted());
    expect(await checkToolConformance('codex', '0.180.0', { runner: bad.runner, accounts: nodeLogins(data) })).toEqual({
      status: 'drift',
      account: 'codex-pi',
      events: 4,
      drift: ['missing usage.input_tokens (number) in turn.completed (line 4)'],
    });
  });

  it('no login of the provider: skipped without a call; other tools: no check', async () => {
    await login('codex-pi', 'codex');
    await mkdir(join(data.path('accounts'), 'empty', 'claude'), { recursive: true }); // no credential file
    const { runner, calls } = fakeRunner([]);
    expect(await checkToolConformance('claude', '2.1.400', { runner, accounts: nodeLogins(data) })).toEqual({
      status: 'skipped',
      reason: 'no claude login on this node',
    });
    expect(await checkToolConformance('playwright', '1.60.0', { runner, accounts: nodeLogins(data) })).toBeNull();
    expect(calls).toEqual([]);
  });

  it('busy accounts are skipped (the next one runs); all busy: skipped', async () => {
    const tried: string[] = [];
    const runner: ConformanceRunner = {
      run({ account }) {
        tried.push(account);
        if (account === 'a1') return Promise.reject(new AccountBusyError('a1', 'run-1'));
        return Promise.resolve({ lines: fixture('claude', 'resume'), exitCode: 0 });
      },
    };
    const accounts = () => Promise.resolve(['a1', 'a2']);
    expect(await checkToolConformance('claude', '2.1.400', { runner, accounts })).toMatchObject({
      status: 'ok',
      account: 'a2',
    });
    expect(tried).toEqual(['a1', 'a2']);
    const allBusy = await checkToolConformance('claude', '2.1.400', {
      runner: { run: ({ account }) => Promise.reject(new AccountBusyError(account, 'run-1')) },
      accounts,
    });
    expect(allBusy).toEqual({ status: 'skipped', reason: 'every claude login on this node is in use by a session' });
  });

  it('a call that fails without drift (auth, no result, runner error) is inconclusive', async () => {
    const accounts = () => Promise.resolve(['acc']);
    const auth = await checkToolConformance('codex', '0.172.0', {
      runner: fakeRunner(fixture('codex', 'recorded-401'), 1).runner,
      accounts,
    });
    expect(auth).toMatchObject({
      status: 'failed',
      reason: expect.stringMatching(/^the call failed: unexpected status 401/),
    });
    const cut = await checkToolConformance('claude', '2.1.400', {
      runner: fakeRunner(fixture('claude', 'resume').slice(0, 2), 137).runner,
      accounts,
    });
    expect(cut).toEqual({ status: 'failed', account: 'acc', events: 2, reason: 'no result (exit 137)' });
    const broken = await checkToolConformance('claude', '2.1.400', {
      runner: { run: () => Promise.reject(new Error('image not found')) },
      accounts,
    });
    expect(broken).toEqual({ status: 'failed', account: 'acc', reason: 'image not found' });
  });
});

/** Fake npm: `bin/VERSION` holds the version the smoke test prints. */
const installer: ToolInstaller = {
  async install(_pkg, version, dir) {
    await mkdir(join(dir, 'bin'), { recursive: true });
    await writeFile(join(dir, 'bin', 'VERSION'), version);
  },
  async smoke(dir) {
    return readFileSync(join(dir, 'bin', 'VERSION'), 'utf8');
  },
};

describe('ToolManager.update with conformance (task 217)', () => {
  function manager(runner: ConformanceRunner, latest: { v: string }) {
    return new ToolManager({
      dataDir: data,
      registry: { latest: () => Promise.resolve(latest.v) },
      installer,
      conformance: (name, version) => checkToolConformance(name, version, { runner, accounts: nodeLogins(data) }),
    });
  }

  it('runs the check of the new version only when asked, and reports drift in the change', async () => {
    await login('codex-pi', 'codex');
    const latest = { v: '0.172.0' };
    let lines = fixture('codex', 'recorded-tool-call');
    const { runner, calls } = fakeRunner(() => lines);
    const tools = manager(runner, latest);
    // Not asked (older master, `tools.conformance: off`): no call, no field.
    expect(await tools.update('codex')).not.toHaveProperty('conformance');
    expect(calls).toEqual([]);
    latest.v = '0.173.0';
    expect((await tools.update('codex', undefined, [], { conformance: true })).conformance).toEqual({
      status: 'ok',
      account: 'codex-pi',
      events: 6,
    });
    expect(calls.map((c) => c.version)).toEqual(['0.173.0']);
    // A new version whose output changed: drift, and the version stays current (the update itself succeeded).
    latest.v = '0.180.0';
    lines = drifted();
    const change = await tools.update('codex', undefined, [], { conformance: true });
    expect(change).toMatchObject({
      current: '0.180.0',
      action: 'installed',
      conformance: { status: 'drift', drift: ['missing usage.input_tokens (number) in turn.completed (line 4)'] },
    });
    expect(await data.currentTool('codex')).toBe('0.180.0');
    // Unchanged: nothing to check.
    expect(await tools.update('codex', undefined, [], { conformance: true })).not.toHaveProperty('conformance');
    expect(calls).toHaveLength(2);
  });

  it('tools without a check (playwright) get no conformance field', async () => {
    const { runner, calls } = fakeRunner([]);
    const change = await manager(runner, { v: '1.60.0' }).update('playwright', undefined, [], { conformance: true });
    expect(change).not.toHaveProperty('conformance');
    expect(calls).toEqual([]);
  });
});

describe('containerConformanceRunner', () => {
  it('runs the pinned version with the adapter argv, the account mounted under its lock, memory-capped', async () => {
    await login('codex-pi', 'codex');
    await mkdir(join(data.path('tools'), 'codex', '0.180.0', 'bin'), { recursive: true });
    const runtime = new FakeRuntime().script({
      output: ['WARNING: x', ...fixture('codex', 'recorded-resume')],
      exitCode: 0,
    });
    const locks = new AccountLocks(data.path('locks'));
    const runner = containerConformanceRunner({
      runtime,
      image: 'vibemachine-run:dev',
      dataDir: data,
      locks,
      user: '1001:1002',
      nodeId: 'NODE1',
      now: () => 1_000,
    });
    const out = await runner.run({ tool: 'codex', version: '0.180.0', account: 'codex-pi' });
    expect(out.exitCode).toBe(0);
    expect(out.lines[0]).toBe('WARNING: x');
    const spec = runtime.started[0]!;
    expect(spec.argv.slice(0, 2)).toEqual(['codex', 'exec']);
    expect(spec.argv).toEqual(expect.arrayContaining(['--json', '-m', 'gpt-6-luna', 'model_reasoning_effort="low"']));
    expect(spec.stdin).toBe(CONFORMANCE_PROMPT);
    expect(spec.env.CODEX_HOME).toBe('/vibem/account/codex');
    expect(spec.env.PATH!.split(':')[0]).toBe('/vibem/tools/codex/0.180.0/bin');
    expect(spec.mounts).toEqual(
      expect.arrayContaining([{ source: data.accountDir('codex-pi'), target: '/vibem/account', readonly: false }]),
    );
    expect(spec.limits?.memoryMb).toBe(1024);
    expect(spec.user).toBe('1001:1002');
    expect(spec.labels?.['vibem.node']).toBe('NODE1');
    // Released afterwards.
    expect(await locks.holder('codex-pi')).toBeUndefined();
  });

  it('an account held by a session is not waited for', async () => {
    await login('acc', 'claude');
    const locks = new AccountLocks(data.path('locks'));
    expect(await locks.tryAcquire('acc', 'run-1')).toBe(true);
    const runtime = new FakeRuntime();
    const runner = containerConformanceRunner({ runtime, image: 'img', dataDir: data, locks });
    await expect(runner.run({ tool: 'claude', version: '2.1.400', account: 'acc' })).rejects.toBeInstanceOf(
      AccountBusyError,
    );
    expect(runtime.started).toEqual([]);
  });
});
