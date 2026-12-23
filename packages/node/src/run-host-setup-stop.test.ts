// VM-2417 (from the core bug hunt VM-2222): a stop while a host run's setup script hangs ends the run and the script, like
// a stop during the clone does. Real RunExecutor, HostRuntime and HostSetups on the harness's fake systemd.
import { afterEach, beforeEach, expect, it } from 'vitest';
import { join } from 'node:path';
import { ClaudeCodeAdapter } from '@vibem/agent-adapters';
import { HostRuntime, type HostCommands } from './host/runtime.js';
import { HostSetups } from './host/setup.js';
import { Containers, fakeSystemd, recorder, run, RUN, until, within, world, type World } from '../test/run-harness.js';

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

async function stopDuring(host_setup: string, kill = false) {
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
  const unit = host_setup !== 'true' ? `vibem-run-${RUN.toLowerCase()}-setup` : `vibem-run-${RUN.toLowerCase()}`;
  await until(() => systemd.units.has(unit), 8000, `${unit} started`);
  if (!unit.endsWith('-setup')) await until(() => rec.statuses.length > 0, 8000, 'the session runs');
  await ex.stop(RUN, 'stopped by the owner', kill);
  await within(() => rec.exits.length > 0, 3000);
  const alive = [...systemd.units].filter(([, u]) => !u.exit).map(([name]) => name);
  return { exits: rec.exits.map((e) => `${e.outcome}: ${e.reason}`), alive };
}

const stopped = { exits: ['stopped: stopped by the owner'], alive: [] };

it('control: a stop after the setup script ends the run', async () => {
  expect(await stopDuring('true')).toEqual(stopped);
});

it('a stop while the setup script hangs ends the run and the script', async () => {
  expect(await stopDuring('sleep 600')).toEqual(stopped);
});

it('a kill does not wait for a script that ignores the interrupt', async () => {
  expect(await stopDuring("trap '' INT; sleep 600", true)).toEqual(stopped);
});
