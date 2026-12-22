// VM-2222 (core bug hunt 2026-12-22): on systemd older than 252 (Ubuntu 22.04: 249, Debian 11: 247) a host run cannot
// be stopped. HostRuntime.stop() calls `systemctl kill --kill-whom=all`, an option those versions do not have (it was
// `--kill-who` before 252: src/systemctl/systemctl.c of v249); systemctl refuses the command, nobody looks at its exit
// code, neither SIGINT nor SIGKILL is sent and stop() waits for ever. Expected: "Stop = SIGINT to the whole cgroup,
// SIGKILL after the grace" (SPEC §3.4, task 466), which names Ubuntu 22.04 as supported (VM-714).
import { mkdtempSync, rmSync } from 'node:fs';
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

/** systemctl of the given version: getopt refuses the option name the version does not know. */
function systemctlOf(version: number) {
  const fake = fakeSystemd(() => ({}), `systemd ${version} (${version}.11-0ubuntu3)\n`);
  kill = fake.killAll;
  const commands: HostCommands = {
    spawn: (argv) => fake.commands.spawn(argv),
    run: (argv) => {
      const bad = version < 252 ? argv.find((a) => a.startsWith('--kill-whom')) : undefined;
      if (argv[1] === 'kill' && bad)
        return Promise.resolve({ code: 1, stdout: '', stderr: `systemctl: unrecognized option '${bad}'\n` });
      return fake.commands.run(argv);
    },
  };
  return { commands, units: fake.units };
}

async function stopRun(version: number) {
  const { commands, units } = systemctlOf(version);
  const rt = new HostRuntime({ stateDir: dir, commands, pollMs: 10 });
  const h = await rt.start({ runId: 'R1', image: 'host', argv: ['sleep', '60'], env: {}, cwd: '/' });
  const stopped = await Promise.race([
    h.stop(100).then(() => 'stopped'),
    new Promise<string>((r) => setTimeout(() => r('still running 2 s after a stop with 0.1 s of grace'), 2000)),
  ]);
  return { stopped, processAlive: ![...units.values()].some((u) => u.exit) && units.size > 0 };
}

it('control: systemd 252 stops the run', async () => {
  expect(await stopRun(252)).toEqual({ stopped: 'stopped', processAlive: false });
});

it('systemd 249 (Ubuntu 22.04) stops the run', async () => {
  expect(await stopRun(249)).toEqual({ stopped: 'stopped', processAlive: false });
});
