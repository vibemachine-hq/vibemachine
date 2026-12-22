// VM-2222: `vibem runbook set <id> --tool x` sends `requires: { tools, devices: [] }` and so wipes the runbook's list of
// devices (and `--device x` wipes the tools). Expected: only the list that was given is replaced — docs/API.md
// (`PATCH /runbooks/:id`: "a patch keeps the `requires` keys it leaves out") and the command's own summary
// ("--input/--tool/--device replace their lists").
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { main } from '../../../../packages/cli/src/index.js';
import { fakeIO } from '../../../../packages/cli/test/io.js';
import { startTestMaster, type TestMaster } from '../../../../packages/cli/test/master.js';

let m: TestMaster;
beforeAll(async () => {
  m = await startTestMaster();
  m.db.repos.projects.create({ slug: 'tv', name: 'TV' });
});
afterAll(async () => {
  await m.close();
});

async function vibem(argv: string[]) {
  const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner, VIBEM_PROJECT: 'tv' } });
  const code = await main(argv, io);
  return { code, out: io.stdout, err: io.stderr };
}

async function runbook(name: string): Promise<string> {
  const add = await vibem(['runbook', 'add', name, '--steps', 'adb reboot', '--tool', 'adb', '--device', 'TCL TV']);
  expect(add.code, add.err.join('\n')).toBe(0);
  const id = /^saved (\S+)/.exec(add.out[0]!)![1]!;
  expect(m.db.repos.runbooks.get(id)!.requires).toEqual({ tools: ['adb'], devices: ['TCL TV'] });
  return id;
}

describe('vibem runbook set --tool / --device', () => {
  it('control: another field leaves both lists alone', async () => {
    const id = await runbook('Reboot 1');
    expect((await vibem(['runbook', 'set', id, '--policy', 'auto'])).code).toBe(0);
    expect(m.db.repos.runbooks.get(id)!.requires).toEqual({ tools: ['adb'], devices: ['TCL TV'] });
  });

  it('--tool replaces the tools and keeps the devices', async () => {
    const id = await runbook('Reboot 2');
    expect((await vibem(['runbook', 'set', id, '--tool', 'adb', '--tool', 'scrcpy'])).code).toBe(0);
    expect(m.db.repos.runbooks.get(id)!.requires).toEqual({ tools: ['adb', 'scrcpy'], devices: ['TCL TV'] });
  });

  it('--device replaces the devices and keeps the tools', async () => {
    const id = await runbook('Reboot 3');
    expect((await vibem(['runbook', 'set', id, '--device', 'Bedroom TV'])).code).toBe(0);
    expect(m.db.repos.runbooks.get(id)!.requires).toEqual({ tools: ['adb'], devices: ['Bedroom TV'] });
  });
});
