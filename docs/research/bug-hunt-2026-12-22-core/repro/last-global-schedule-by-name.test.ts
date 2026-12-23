// VM-2222: `vibem schedule show|set|run|rm <name>` cannot find a global schedule by its name (cli by-name.ts idOrName):
// without a project it refuses ("give the project with -p <slug>"), and with any project the list holds only that
// project's schedules. Expected: DECISIONS 2026-11-29 (VM-103): names are unique per project / among global schedules
// "because the CLI addresses them by name"; `vibem schedule ls` prints global schedules with their names.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { main } from '../../../../packages/cli/src/index.js';
import { fakeIO } from '../../../../packages/cli/test/io.js';
import { startTestMaster, type TestMaster } from '../../../../packages/cli/test/master.js';

let m: TestMaster;
const vibem = async (...argv: string[]) => {
  const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner } });
  const code = await main(argv, io);
  return { code, out: io.stdout.join('\n'), err: io.stderr.join('\n') };
};
beforeAll(async () => {
  m = await startTestMaster();
  m.db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  const event = ['--cron', '@weekly', '--do', 'event'];
  expect((await vibem('schedule', 'add', 'deps', '-p', 'shop', ...event)).code).toBe(0);
  expect((await vibem('schedule', 'add', 'smoke', '--global', ...event)).code).toBe(0);
});
afterAll(async () => {
  await m.close();
});

describe('VM-2222 a global schedule by name', () => {
  it('control: a schedule of a project is found by its name, and ls prints the name of the global one', async () => {
    expect((await vibem('schedule', 'show', 'deps', '-p', 'shop')).code).toBe(0);
    expect((await vibem('schedule', 'ls')).out).toMatch(/smoke\s+global/);
  });

  it('a global schedule is found by its name without a project', async () => {
    const r = await vibem('schedule', 'show', 'smoke');
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
  });

  it('what the refusal advises works: the name with -p', async () => {
    const r = await vibem('schedule', 'show', 'smoke', '-p', 'shop');
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
  });
});
