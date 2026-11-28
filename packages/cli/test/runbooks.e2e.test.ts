// CLI runbook commands (task 456): add/ls/show/set/run/rm against a test master.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { main } from '../src/index.js';
import { fakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

let m: TestMaster;
beforeAll(async () => {
  m = await startTestMaster();
});
afterAll(async () => {
  await m.close();
});

async function vibem(argv: string[], env: Record<string, string> = {}) {
  const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner, ...env } });
  const code = await main(argv, io);
  return { code, out: io.stdout, err: io.stderr };
}

describe('vibem runbook', () => {
  it('add, ls, show, set, run (input check), rm', async () => {
    m.db.repos.projects.create({ slug: 'tv', name: 'TV' });
    const add = await vibem([
      'runbook',
      'add',
      'Debloat TV',
      '-p',
      'tv',
      '--steps',
      'adb connect {{ip}}; uninstall {{packages}}',
      '--input',
      'ip:address of the TV',
      '--input',
      'packages=com.tcl.ads',
      '--tool',
      'adb',
      '--expect',
      'no ad apps',
    ]);
    expect(add.code, add.err.join('\n')).toBe(0);
    const id = /^saved (\S+)/.exec(add.out[0]!)![1]!;
    expect(m.db.repos.runbooks.get(id)).toMatchObject({
      inputs: [
        { name: 'ip', description: 'address of the TV' },
        { name: 'packages', default: 'com.tcl.ads' },
      ],
      requires: { tools: ['adb'], devices: [] },
      expected_result: 'no ad apps',
    });
    const ls = await vibem(['runbook', 'ls', '-p', 'tv']);
    expect(ls.out).toEqual([`${id}  Debloat TV  inputs ip,packages  ask  never run`]);
    const show = await vibem(['runbook', 'show', id]);
    expect(show.out.join('\n')).toContain('adb connect {{ip}}');
    expect(show.out).toEqual(
      expect.arrayContaining(['Inputs:', '  ip        required — address of the TV', '  packages  = com.tcl.ads']),
    );
    expect((await vibem(['runbook', 'set', id, '--policy', 'auto'])).out).toEqual(['Debloat TV: version 2']);
    const run = await vibem(['runbook', 'run', id]);
    expect(run.code).not.toBe(0);
    expect(run.err.join('\n')).toContain('input ip is required');
    expect((await vibem(['runbook', 'rm', id])).code).toBe(0);
    expect((await vibem(['runbook', 'ls', '-p', 'tv'])).out).toEqual([]);
  });
});
