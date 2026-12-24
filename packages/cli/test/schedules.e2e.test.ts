// CLI schedule commands (task 104): add/ls/show/set/run/rm against a test master.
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

async function vibem(argv: string[], env: Record<string, string> = {}) {
  const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner, ...env } });
  const code = await main(argv, io);
  return { code, out: io.stdout, err: io.stderr };
}

describe('vibem schedule', () => {
  it('add, ls, show, set, run, rm', async () => {
    m.db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const bad = await vibem(['schedule', 'add', 'x', '-p', 'shop', '--cron', '0 3 * *', '--do', 'event']);
    expect(bad.code).not.toBe(0);
    expect(bad.err.join('\n')).toContain('5 fields');
    const add = await vibem([
      'schedule',
      'add',
      'deps',
      '-p',
      'shop',
      '--cron',
      '0 6 * * mon',
      '--do',
      'create_task',
      '--title',
      'Update dependencies',
    ]);
    expect(add.code, add.err.join('\n')).toBe(0);
    const id = /^added (\S+)/.exec(add.out[0]!)![1]!;
    expect(m.db.repos.schedules.get(id)!.action).toEqual({ kind: 'create_task', title: 'Update dependencies' });
    const global = await vibem([
      'schedule',
      'add',
      'review',
      '--global',
      '--cron',
      '@weekly',
      '--do',
      'inbox',
      '--title',
      'Weekly review',
    ]);
    expect(global.code, global.err.join('\n')).toBe(0);
    const ls = await vibem(['schedule', 'ls']);
    expect(ls.out).toHaveLength(2);
    expect(ls.out.join('\n')).toMatch(/deps {2}shop {2}0 6 \* \* mon {2}create task "Update dependencies" {2}next /);
    expect((await vibem(['schedule', 'ls', '-p', 'shop'])).out).toHaveLength(1);
    const show = await vibem(['schedule', 'show', id]);
    expect(show.out.join('\n')).toMatch(/last:\s+never/);
    const set = await vibem(['schedule', 'set', id, '--disable']);
    expect(set.out).toEqual(['deps: disabled']);
    // A rename (task VM-103): a taken name is refused; the old name still finds it, with a hint on stderr.
    const add2 = ['schedule', 'add', 'deps2', '-p', 'shop', '--cron', '@daily', '--do', 'event'];
    expect((await vibem(add2)).code).toBe(0);
    expect((await vibem(['schedule', 'set', 'deps', '-p', 'shop', '--name', 'deps2'])).err.join('\n')).toMatch(
      /already a schedule named deps2/,
    );
    expect((await vibem(['schedule', 'rm', 'deps2', '-p', 'shop'])).code).toBe(0);
    expect((await vibem(['schedule', 'set', 'deps', '-p', 'shop', '--name', 'dependencies'])).code).toBe(0);
    const old = await vibem(['schedule', 'show', 'deps', '-p', 'shop']);
    expect(old.code, old.err.join('\n')).toBe(0);
    expect(old.out.join('\n')).toContain(id);
    expect(old.err).toEqual([
      'note: schedule deps was renamed to dependencies; use the new name (the old one may stop working)',
    ]);
    expect((await vibem(['schedule', 'set', id, '--name', 'deps'])).code).toBe(0);
    const run = await vibem(['schedule', 'run', id]);
    expect(run.code, run.err.join('\n')).toBe(0);
    expect(run.out[0]).toBe('deps: succeeded');
    expect(m.db.repos.tasks.list(m.db.repos.projects.resolve('shop')!.id).map((t) => t.title)).toContain(
      'Update dependencies',
    );
    expect((await vibem(['schedule', 'rm', id])).code).toBe(0);
    expect((await vibem(['schedule', 'ls'])).out).toHaveLength(1);
  });
});

describe('vibem schedule with a runbook action (task 465)', () => {
  it('ls and show name the runbook; run and show accept -p', async () => {
    m.db.repos.projects.create({ slug: 'tv2', name: 'TV2' });
    const rb = await vibem(['runbook', 'add', 'Debloat TV', '-p', 'tv2', '--steps', 'remove ad apps']);
    expect(rb.code, rb.err.join('\n')).toBe(0);
    const runbookId = /^saved (\S+)/.exec(rb.out[0]!)![1]!;
    const add = await vibem([
      'schedule',
      'add',
      'monthly',
      '-p',
      'tv2',
      '--cron',
      '0 9 1 * *',
      '--do',
      'runbook',
      '--runbook',
      runbookId,
    ]);
    expect(add.code, add.err.join('\n')).toBe(0);
    const id = /^added (\S+)/.exec(add.out[0]!)![1]!;
    expect((await vibem(['schedule', 'ls', '-p', 'tv2'])).out.join('\n')).toContain('runbook "Debloat TV"');
    const show = await vibem(['schedule', 'show', 'monthly', '-p', 'tv2']); // by name (task 473)
    expect(show.code, show.err.join('\n')).toBe(0);
    expect(show.out.join('\n')).toMatch(/action:\s+runbook "Debloat TV"/);
    expect(show.out.join('\n')).toContain(id);
  });
});

describe('a global schedule by name (VM-2501)', () => {
  const event = ['--cron', '@weekly', '--do', 'event'];
  const idOf = (r: { out: string[] }) => /^added (\S+)/.exec(r.out[0]!)![1]!;

  it('show, set, run and rm find it without a project and with one', async () => {
    m.db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const id = idOf(await vibem(['schedule', 'add', 'smoke', '--global', ...event]));
    for (const p of [[], ['-p', 'shop']]) {
      const show = await vibem(['schedule', 'show', 'smoke', ...p]);
      expect(show.err).toEqual([]);
      expect(show.out.join('\n')).toContain(id);
    }
    expect((await vibem(['schedule', 'run', 'smoke'])).out).toEqual(['smoke: succeeded']);
    expect((await vibem(['schedule', 'set', 'smoke', '--name', 'nightly'])).code).toBe(0);
    for (const p of [[], ['-p', 'shop']]) {
      const old = await vibem(['schedule', 'show', 'smoke', ...p]);
      expect(old.out.join('\n')).toContain(id);
      expect(old.err.join('\n')).toContain('schedule smoke was renamed to nightly');
    }
    expect((await vibem(['schedule', 'rm', 'nightly'])).code).toBe(0);
    expect(m.db.repos.schedules.get(id)).toBeUndefined();
  });

  it("the project's schedule comes first; without a project its name is refused", async () => {
    m.db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const own = idOf(await vibem(['schedule', 'add', 'smoke', '-p', 'shop', ...event]));
    const refused = await vibem(['schedule', 'show', 'smoke']);
    expect(refused.code).not.toBe(0);
    expect(refused.err.join('\n')).toContain('give the project with -p <slug>');
    const global = idOf(await vibem(['schedule', 'add', 'smoke', '--global', ...event]));
    const show = async () => (await vibem(['schedule', 'show', 'smoke', '-p', 'shop'])).out.join('\n');
    expect(await show()).toContain(own);
    expect((await vibem(['schedule', 'show', 'smoke'])).out.join('\n')).toContain(global);
    // Renamed away in the project: the global one has the name now. A project's rename says nothing without -p.
    expect((await vibem(['schedule', 'set', own, '--name', 'other'])).code).toBe(0);
    expect(await show()).toContain(global);
    expect((await vibem(['schedule', 'rm', global])).code).toBe(0);
    expect(await show()).toContain(own);
    expect((await vibem(['schedule', 'show', 'smoke'])).code).not.toBe(0);
    expect((await vibem(['schedule', 'show', 'nope', '-p', 'shop'])).err.join('\n')).toContain('not found in shop');
  });
});
