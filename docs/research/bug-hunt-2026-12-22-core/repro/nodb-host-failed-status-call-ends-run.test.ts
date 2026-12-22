// VM-2222 (core bug hunt 2026-12-22): one failed `systemctl show` ends a host run as finished with exit code 0 while
// the agent works on. HostRuntime.attach() polls every 500 ms and never looks at the exit code of the call: an empty
// answer reads as "unit gone", which counts as exit 0; the unit's state file is deleted, so nothing ever stops it.
// Expected: the exit code is the unit's own ("exit from systemd", VM-1673); a call that failed says nothing about it.
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { HostRuntime, type HostCommands } from '../../../../packages/node/src/host/runtime.js';
import { fakeSystemd } from './node-harness.js';

let dir: string;
let kill = () => {};
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'vibem-nodb-'))));
afterEach(() => {
  kill();
  rmSync(dir, { recursive: true, force: true });
});

async function runWith(failures: number) {
  const fake = fakeSystemd();
  kill = fake.killAll;
  let left = 0;
  const commands: HostCommands = {
    spawn: (argv) => fake.commands.spawn(argv),
    run: (argv) => {
      if (argv[1] === 'show' && left > 0) {
        left--;
        // What systemctl prints while systemd re-executes itself (a systemd package update) or answers too late.
        return Promise.resolve({ code: 1, stdout: '', stderr: 'Failed to get properties: Connection timed out\n' });
      }
      return fake.commands.run(argv);
    },
  };
  const rt = new HostRuntime({ stateDir: dir, commands, pollMs: 10 });
  const gate = join(dir, 'go');
  const h = await rt.start({
    runId: 'R1',
    image: 'host',
    argv: ['sh', '-c', `until [ -e ${gate} ]; do sleep 0.05; done; exit 3`],
    env: {},
    cwd: '/',
  });
  left = failures;
  let ended = false;
  void h.wait().then(() => (ended = true));
  await new Promise((r) => setTimeout(r, 300));
  const whileAlive = {
    unitAlive: ![...fake.units.values()].some((u) => u.exit),
    reportedAsEnded: ended,
    stateKept: existsSync(join(dir, 'units', 'vibem-run-r1.json')),
  };
  await import('node:fs/promises').then((fs) => fs.writeFile(gate, ''));
  return { ...whileAlive, exitCode: (await h.wait()).exitCode };
}

it('control: the run ends with its own exit code', async () => {
  expect(await runWith(0)).toEqual({ unitAlive: true, reportedAsEnded: false, stateKept: true, exitCode: 3 });
});

it('one failed status call does not end the run', async () => {
  expect(await runWith(1)).toEqual({ unitAlive: true, reportedAsEnded: false, stateKept: true, exitCode: 3 });
});
