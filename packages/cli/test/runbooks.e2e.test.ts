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
      '--input',
      'url=http://10.0.0.5:8080: where the TV app listens',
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
        { name: 'url', default: 'http://10.0.0.5:8080', description: 'where the TV app listens' },
      ],
      requires: { tools: ['adb'], devices: [] },
      expected_result: 'no ad apps',
    });
    const ls = await vibem(['runbook', 'ls', '-p', 'tv']);
    expect(ls.out).toEqual([`${id}  Debloat TV  inputs ip,packages,url  ask  never run`]);
    const show = await vibem(['runbook', 'show', id, '-p', 'tv']);
    expect(show.out.join('\n')).toContain('adb connect {{ip}}');
    expect(show.out).toEqual(
      expect.arrayContaining(['Inputs:', '  ip        required — address of the TV', '  packages  = com.tcl.ads']),
    );
    // By name (task 473): with the project; without one, or an unknown name, a clear hint.
    const byName = await vibem(['runbook', 'show', 'debloat tv', '-p', 'tv']);
    expect(byName.code, byName.err.join('\n')).toBe(0);
    expect(byName.out.join('\n')).toContain(id);
    const noProject = await vibem(['runbook', 'show', 'Debloat TV']);
    expect(noProject.err.join('\n')).toContain('give the project with -p <slug>');
    const unknown = await vibem(['runbook', 'show', 'nope', '-p', 'tv']);
    expect(unknown.err.join('\n')).toContain('runbook nope not found in tv');
    expect((await vibem(['runbook', 'set', id, '--policy', 'auto'])).out).toEqual(['Debloat TV: version 2']);
    // A rename (task VM-103): the old name still finds it, with a hint on stderr.
    expect((await vibem(['runbook', 'set', 'Debloat TV', '-p', 'tv', '--name', 'TV cleanup'])).code).toBe(0);
    const old = await vibem(['runbook', 'show', 'Debloat TV', '-p', 'tv']);
    expect(old.code, old.err.join('\n')).toBe(0);
    expect(old.out.join('\n')).toContain(id);
    expect(old.err).toEqual([
      'note: runbook Debloat TV was renamed to TV cleanup; use the new name (the old one may stop working)',
    ]);
    expect((await vibem(['runbook', 'set', 'TV cleanup', '-p', 'tv', '--name', 'Debloat TV'])).code).toBe(0);
    const run = await vibem(['runbook', 'run', id]);
    expect(run.code).not.toBe(0);
    expect(run.err.join('\n')).toContain('input ip is required');
    expect((await vibem(['runbook', 'rm', id])).code).toBe(0);
    expect((await vibem(['runbook', 'ls', '-p', 'tv'])).out).toEqual([]);
  });
});

describe('vibem runbook --on-device (task VM-31)', () => {
  it('saves, shows and removes a device trigger', async () => {
    m.db.repos.projects.create({ slug: 'tv2', name: 'TV 2' });
    const add = await vibem([
      'runbook',
      'add',
      'Reboot TV',
      '-p',
      'tv2',
      '--steps',
      'adb reboot',
      '--on-device',
      'TCL TV',
    ]);
    expect(add.code, add.err.join('\n')).toBe(0);
    const id = /^saved (\S+)/.exec(add.out[0]!)![1]!;
    expect(m.db.repos.runbooks.get(id)!.trigger).toEqual({ kind: 'device_online', device: 'TCL TV' });
    expect((await vibem(['runbook', 'ls', '-p', 'tv2'])).out).toEqual([
      `${id}  Reboot TV  no inputs  ask  when TCL TV comes online  never run`,
    ]);
    expect((await vibem(['runbook', 'show', id])).out).toContain('trigger: when TCL TV comes online');
    const both = await vibem(['runbook', 'set', id, '--on-device', 'x', '--no-trigger']);
    expect(both.code).not.toBe(0);
    expect((await vibem(['runbook', 'set', id, '--no-trigger'])).code).toBe(0);
    expect(m.db.repos.runbooks.get(id)!.trigger).toBeNull();
    // A trigger needs a default for every input: nobody is there to give it.
    const bad = await vibem([
      'runbook',
      'add',
      'Bad',
      '-p',
      'tv2',
      '--steps',
      'ping {{ip}}',
      '--input',
      'ip',
      '--on-device',
      'tv',
    ]);
    expect(bad.code).not.toBe(0);
    expect(bad.err.join('\n')).toContain('needs a default for every input (ip)');
  });
});

describe('runbook test-service reservation (VM-860)', () => {
  it('add, show, set and drop --reserve-memory/--reserve-pids; tools stay', async () => {
    m.db.repos.projects.create({ slug: 'heavy', name: 'Heavy' });
    const add = await vibem([
      'runbook',
      'add',
      'Heavy suites',
      '-p',
      'heavy',
      '--steps',
      'node scripts/it-services.mjs run gitlab --heavy -- pnpm vitest run x',
      '--tool',
      'docker',
      '--reserve-memory',
      '6144',
      '--reserve-pids',
      '4096',
    ]);
    expect(add.code, add.err.join('\n')).toBe(0);
    const id = /^saved (\S+)/.exec(add.out[0]!)![1]!;
    expect(m.db.repos.runbooks.get(id)!.requires).toEqual({
      tools: ['docker'],
      devices: [],
      resources: { memory_mb: 6144, pids: 4096 },
    });
    expect((await vibem(['runbook', 'show', id])).out).toContain('reserves: 6144 MB, 4096 pids');
    expect((await vibem(['runbook', 'set', id, '--reserve-cpus', '2'])).code).toBe(0);
    expect(m.db.repos.runbooks.get(id)!.requires).toEqual({ tools: ['docker'], devices: [], resources: { cpus: 2 } });
    const bad = await vibem(['runbook', 'set', id, '--reserve-pids', 'lots']);
    expect(bad.err.join('\n')).toContain('--reserve-pids: expected a whole number, got lots');
    expect((await vibem(['runbook', 'set', id, '--reserve-pids', '1', '--no-reserve'])).code).not.toBe(0);
    expect((await vibem(['runbook', 'set', id, '--no-reserve'])).code).toBe(0);
    expect(m.db.repos.runbooks.get(id)!.requires).toEqual({ tools: ['docker'], devices: [] });
    expect((await vibem(['runbook', 'show', id])).out).toContain('reserves: —');
  });
});

describe('runbook --input parsing (task 465)', () => {
  it('keeps colons in defaults unless a space follows', async () => {
    const { parseRunbookInput } = await import('../src/commands/runbooks.js');
    expect(parseRunbookInput('url=http://10.0.0.5:8080')).toEqual({ name: 'url', default: 'http://10.0.0.5:8080' });
    expect(parseRunbookInput('host=10.0.0.5:5555: adb address')).toEqual({
      name: 'host',
      default: '10.0.0.5:5555',
      description: 'adb address',
    });
    expect(parseRunbookInput('ip:the device')).toEqual({ name: 'ip', description: 'the device' });
    expect(parseRunbookInput('flag=')).toEqual({ name: 'flag', default: '' });
    expect(parseRunbookInput('Bad')).toBeNull();
    expect(parseRunbookInput('ip x')).toBeNull();
  });
});
