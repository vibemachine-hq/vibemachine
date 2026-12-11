// CLI e2e (task VM-122): `vibem doctor` against a real test master — runs the self-test, prints fixes, exit codes.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { main } from '../src/index.js';
import { fakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

// A fresh master per test: the checks count what exists (VM-1528).
let m: TestMaster;
beforeEach(async () => {
  m = await startTestMaster();
});
afterEach(async () => {
  await m.close();
});

async function vibem(argv: string[]) {
  const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner } });
  const code = await main(argv, io);
  return { code, out: io.stdout, err: io.stderr };
}

describe('vibem doctor', () => {
  it('--last before any run says so; a run prints every check and the summary', async () => {
    const none = await vibem(['doctor', '--last']);
    expect(none.out).toEqual(['no self-test report yet: run `vibem doctor`']);
    expect(none.code).toBe(0);
    const run = await vibem(['doctor']);
    expect(run.out.some((l) => /^ok {4}Database and migrations: integrity ok/.test(l))).toBe(true);
    expect(run.out.at(-1)).toMatch(/^self-test (passed|passed with warnings|FAILED): \d+ failing/);
    expect(run.code).toBe(run.out.some((l) => l.startsWith('FAIL')) ? 1 : 0);
  });

  it('a failing check prints its fix and exits 1; --problems hides ok checks; --json is the report', async () => {
    m.db.repos.accounts.create({ provider: 'claude', name: 'broken', kind: 'subscription', state: 'invalid' });
    const run = await vibem(['doctor', '--problems']);
    expect(run.code).toBe(1);
    const i = run.out.findIndex((l) => l.startsWith('FAIL  Account broken (claude)'));
    expect(i).toBeGreaterThanOrEqual(0);
    expect(run.out[i + 1]).toMatch(/^ {6}fix: Log in again/);
    expect(run.out.some((l) => l.startsWith('ok  '))).toBe(false);
    const json = await vibem(['doctor', '--last', '--json']);
    const state = JSON.parse(json.out.join('\n')) as { report: { status: string; checks: unknown[] } };
    expect(state.report.status).toBe('fail');
    expect(json.code).toBe(1);
    // An unknown node is an error (task VM-131), not an empty list with the global summary.
    const nope = await vibem(['doctor', '--last', '--node', 'nope']);
    expect(nope.code).toBe(2);
    expect(nope.err.join('\n')).toContain('unknown node nope');
    expect(nope.out).toEqual([]);
    // A known node without failing checks: its own summary and exit 0, although the report as a whole fails.
    m.db.repos.nodes.create({ name: 'pi-quiet', arch: 'arm64' } as never);
    const quiet = await vibem(['doctor', '--last', '--node', 'pi-quiet']);
    expect(quiet.code).toBe(0);
    expect(quiet.out[0]).toBe('(no checks for node pi-quiet)');
    expect(quiet.out.at(-1)).toMatch(/^self-test passed: 0 failing, 0 warnings, 0 ok \(.*\) — node pi-quiet$/);
    const scopedJson = JSON.parse(
      (await vibem(['doctor', '--last', '--node', 'pi-quiet', '--json'])).out.join('\n'),
    ) as {
      report: { status: string; counts: unknown };
    };
    expect(scopedJson.report).toMatchObject({ status: 'ok', counts: { ok: 0, warn: 0, fail: 0 } });
  });
});

describe('vibem diagnose / diag (task VM-30)', () => {
  it('validates usage and passes the plan to the master (no probe here: the master says how to get one)', async () => {
    const node = m.db.repos.nodes.create({ name: 'pi-diag', arch: 'arm64' });
    expect((await vibem(['diagnose', 'thing', 'x'])).code).toBe(2);
    const missing = await vibem(['diagnose', 'check', 'no.such.check']);
    expect(missing.code).not.toBe(0);
    expect(missing.err.join('\n')).toMatch(/no self-test result no\.such\.check/);

    expect((await vibem(['diag', 'inspect', '--', 'id'])).code).toBe(2);
    const inspect = await vibem(['diag', 'inspect', '--node', node.name, '--', 'journalctl', '-u', 'docker']);
    expect(inspect.code).not.toBe(0);
    // An offline node without a probe: nothing reaches the machine (a connected one is read through the node, VM-136).
    expect(inspect.err.join('\n')).toMatch(/pi-diag is not connected and its machine has no connected probe/);
    expect((await vibem(['diag', 'inspect', '--node', node.name, '--via', 'ssh', '--', 'id'])).code).toBe(2);
    const forced = await vibem(['diag', 'inspect', '--node', node.name, '--via', 'probe', '--', 'id']);
    expect(forced.err.join('\n')).toMatch(/no connected probe on pi-diag's machine.*read-only via the node/);
    const change = await vibem(['diag', 'inspect', '--node', node.name, '--', 'systemctl restart docker']);
    expect(change.err.join('\n')).toMatch(/only reading commands run without approval/);

    expect((await vibem(['diag', 'fix', '--node', node.name, '--step', 'a=true'])).code).toBe(2);
    expect((await vibem(['diag', 'fix', '--node', node.name, '--reason', 'r', '--step', 'no-equals'])).code).toBe(2);
    const bundled = await vibem([
      'diag',
      'fix',
      '--node',
      node.name,
      '--reason',
      'r',
      '--step',
      'Restart=systemctl restart docker',
      '--step',
      'SSH=sed -i s/yes/no/ /etc/ssh/sshd_config',
    ]);
    expect(bundled.err.join('\n')).toMatch(/step 2 \("SSH"\) changes network/);
  });
});
