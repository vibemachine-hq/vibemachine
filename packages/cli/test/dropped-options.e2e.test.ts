// Small CLI defects of VM-2385: an option that has no effect in this combination is refused (exit 2, nothing changed), a
// runbook keeps the list that was not given, a flaky test is found by a file and name with commas.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { main } from '../src/index.js';
import { fakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

let m: TestMaster;
beforeAll(async () => {
  m = await startTestMaster();
  m.db.repos.projects.create({ slug: 'shop', name: 'Shop' });
});
afterAll(async () => {
  await m.close();
});

async function vibem(...argv: string[]) {
  const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner, VIBEM_PROJECT: 'shop' } });
  const code = await main(argv, io);
  return { code, out: io.stdout.join('\n'), err: io.stderr.join('\n') };
}
const refused = async (argv: string[], message: string) => {
  const r = await vibem(...argv);
  expect(r.code, r.out).toBe(2);
  expect(r.err).toContain(message);
};

describe('options without effect are refused', () => {
  it('usage: series filters with --group-by, --kind and --limit without it', async () => {
    for (const o of [
      ['--account', 'work'],
      ['--provider', 'codex'],
      ['--model', 'opus'],
      ['--by', 'day'],
    ]) {
      await refused(['usage', '--group-by', 'project', ...o], `${o[0]}: not with --group-by`);
    }
    await refused(['usage', '--group-by', 'project', '--by-account'], '--by-account: not with --group-by');
    await refused(['usage', '--kind', 'work', '--limit', '3'], '--kind, --limit: only with --group-by');
    expect(
      (await vibem('usage', '--group-by', 'project', '--kind', 'work', '--limit', '3', '--since', '7d')).code,
    ).toBe(0);
    expect((await vibem('usage', '--provider', 'codex', '--by', 'day', '--by-account')).code).toBe(0);
  });

  it('schedule: action options without --do, or of another action', async () => {
    const add = (name: string, ...rest: string[]) => ['schedule', 'add', name, '--cron', '0 3 * * *', ...rest];
    await refused(
      add('reminder', '--do', 'inbox', '--title', 'Look', '--priority', '1'),
      '--priority: not used by --do inbox (it takes --title, --text)',
    );
    await refused(add('ping', '--do', 'event', '--title', 'x'), '--title: not used by --do event');
    expect(m.db.repos.schedules.list()).toEqual([]);

    expect((await vibem(...add('nightly', '--do', 'create_task', '--title', 'Old', '--priority', '1'))).code).toBe(0);
    await refused(['schedule', 'set', 'nightly', '--cron', '0 4 * * *', '--title', 'New'], '--title: only with --do');
    await refused(['schedule', 'set', 'nightly', '--disable', '--input', 'a=b'], '--input: only with --do');
    expect(m.db.repos.schedules.list()[0]).toMatchObject({
      cron: '0 3 * * *',
      enabled: true,
      action: { title: 'Old' },
    });
    const set = await vibem('schedule', 'set', 'nightly', '--do', 'create_task', '--title', 'New', '--text', 'Why');
    expect(set.code, set.err).toBe(0);
    expect(m.db.repos.schedules.list()[0]!.action).toEqual({ kind: 'create_task', title: 'New', description: 'Why' });
  });

  it('automation: the same; trigger options need no --do', async () => {
    const add = ['automation', 'add', 'follow', '--on', 'task.done', '--do', 'create_task', '--title', 'Old'];
    await refused([...add, '--url', 'https://example.com'], '--url: not used by --do create_task');
    const id = (JSON.parse((await vibem(...add, '--json')).out) as { id: string }).id;
    await refused(['automation', 'set', id, '--name', 'follow 2', '--title', 'New'], '--title: only with --do');
    expect(m.db.repos.automations.get(id)).toMatchObject({ name: 'follow', then: { title: 'Old' } });
    const set = await vibem('automation', 'set', id, '--on', 'run.ended', '--if', 'data.x=1', '--max-per-hour', '5');
    expect(set.code, set.err).toBe(0);
  });
});

it('runbook set --tool / --device replaces that list only', async () => {
  const add = await vibem('runbook', 'add', 'Reboot', '--steps', 'adb reboot', '--tool', 'adb', '--device', 'TCL TV');
  const id = /^saved (\S+)/.exec(add.out)![1]!;
  const requires = () => m.db.repos.runbooks.get(id)!.requires;
  expect((await vibem('runbook', 'set', id, '--tool', 'adb', '--tool', 'scrcpy')).code).toBe(0);
  expect(requires()).toEqual({ tools: ['adb', 'scrcpy'], devices: ['TCL TV'] });
  expect((await vibem('runbook', 'set', id, '--device', 'Bedroom TV')).code).toBe(0);
  expect(requires()).toEqual({ tools: ['adb', 'scrcpy'], devices: ['Bedroom TV'] });
});

it('test quarantine finds a file and name with commas, also to lift it', async () => {
  const test = ['packages/web/src/a,b.test.ts', 'cart > adds, changes and removes an item'];
  expect((await vibem('test', 'flaky', test[0]!, `${test[1]} twice`)).code).toBe(0);
  await refused(['test', 'quarantine', ...test], 'no flaky test');
  expect((await vibem('test', 'flaky', ...test)).code).toBe(0);
  const on = await vibem('test', 'quarantine', ...test);
  expect(on.err).toBe('');
  expect(on.out).toMatch(/quarantined .*removes an item$/);
  const off = await vibem('test', 'quarantine', ...test, '--off');
  expect(off.code, off.err).toBe(0);
  expect(off.out).not.toContain('quarantined');
});
