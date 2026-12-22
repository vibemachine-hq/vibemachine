// VM-2222 (core bug hunt 2026-12-22): while a host run's setup script runs (host_setup, host_root_setup or the repo's
// .vibemachine/setup.sh) the run cannot be stopped, and the script has no time limit: RunExecutor awaits
// HostSetups.ensure() without the run's abort signal, RunExecutor.stop() finds no handle to stop, and the run's time
// limit is armed only after the session has started. A script that hangs holds its run, and every other host run that
// shares the script, for good. Expected: "Stops a run's session: before its container started the run is abandoned"
// (runs.ts stop()), as a stop during the clone or the image build does.
import { afterEach, beforeEach, expect, it } from 'vitest';
import { join } from 'node:path';
import { ClaudeCodeAdapter } from '../../../../packages/agent-adapters/src/index.js';
import { HostRuntime, type HostCommands } from '../../../../packages/node/src/host/runtime.js';
import { HostSetups } from '../../../../packages/node/src/host/setup.js';
import { Containers, fakeSystemd, recorder, run, RUN, until, within, world, type World } from './node-harness.js';

let w: World;
let systemd: ReturnType<typeof fakeSystemd>;
beforeEach(async () => {
  w = await world();
  systemd = fakeSystemd();
});
afterEach(async () => {
  systemd.killAll();
  await w.close();
});

/** The fake systemd with the unit's read-only file binds: a staged file's path in the command becomes its source. */
const withBinds = (commands: HostCommands): HostCommands => ({
  spawn: (argv) => commands.spawn(argv),
  run: (argv) => {
    if (argv[0] !== 'systemd-run') return commands.run(argv);
    const binds = new Map(
      argv
        .filter((a) => a.startsWith('BindReadOnlyPaths='))
        .map((a) => a.slice('BindReadOnlyPaths='.length).split(':') as [string, string])
        .map(([source, target]) => [target, source]),
    );
    return commands.run(argv.map((a) => binds.get(a) ?? a));
  },
});

async function stopDuring(host_setup: string) {
  const rec = recorder();
  const adapter = Object.assign(new ClaudeCodeAdapter(), {
    command: () => ({ argv: ['/bin/sh', '-c', 'exec sleep 600'], env: {} }),
  });
  const ex = w.executor(new Containers(), {
    hostRuntime: new HostRuntime({ stateDir: join(w.tmp, 'host'), commands: withBinds(systemd.commands), pollMs: 10 }),
    hostSetups: new HostSetups(join(w.tmp, 'setups')),
    adapters: { claude: adapter } as never,
  });
  ex.attach(rec.channel);
  await ex.start(run({ runtime: 'host', host_setup: { script: host_setup, sha256: 'ab'.repeat(32) } }));
  const unit = host_setup.startsWith('sleep') ? `vibem-run-${RUN.toLowerCase()}-setup` : `vibem-run-${RUN.toLowerCase()}`;
  await until(() => systemd.units.has(unit), 8000, `${unit} started`);
  if (!unit.endsWith('-setup')) await until(() => rec.statuses.length > 0, 8000, 'the session runs');
  await ex.stop(RUN, 'stopped by the owner');
  await within(() => rec.exits.length > 0, 3000);
  return rec.exits.map((e) => e.outcome);
}

it('control: a stop after the setup script ends the run', async () => {
  expect(await stopDuring('true')).toEqual(['stopped']);
});

it('a stop while the setup script hangs ends the run', async () => {
  expect(await stopDuring('sleep 600')).toEqual(['stopped']);
});
