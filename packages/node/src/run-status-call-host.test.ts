// VM-2418 (from the core bug hunt VM-2222): what the node agent makes of one failed `systemctl show` during a host run:
// nothing. A failed call says nothing about the unit (VM-1673); it must not report the run as succeeded, push its branch
// or release its session folder while the agent works on, and a stop must still end the agent.
// Real RunExecutor and HostRuntime on the harness's fake systemd.
import { afterEach, beforeEach, expect, it } from 'vitest';
import { join } from 'node:path';
import { ClaudeCodeAdapter } from '@vibem/agent-adapters';
import { HostRuntime, type HostCommands } from './host/runtime.js';
import {
  branch,
  Containers,
  fakeSystemd,
  init,
  recorder,
  repo,
  run,
  RUN,
  text,
  until,
  within,
  world,
  type World,
} from '../test/run-harness.js';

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

/** A stand-in CLI that has said two things and works on until it is killed: no result. */
function working() {
  const say = (l: string) => `printf '%s\\n' '${l.replaceAll("'", '')}'`;
  const script = `${[init(), text('half of the work is committed')].map(say).join('; ')}; exec sleep 600`;
  return Object.assign(new ClaudeCodeAdapter(), { command: () => ({ argv: ['/bin/sh', '-c', script], env: {} }) });
}

async function runWith(failures: number) {
  let left = 0;
  let shows = 0;
  const commands: HostCommands = {
    spawn: (argv) => systemd.commands.spawn(argv),
    run: (argv) => {
      if (argv[1] === 'show') {
        shows++;
        if (left > 0) {
          left--;
          return Promise.resolve({ code: 1, stdout: '', stderr: 'Failed to get properties: Connection timed out\n' });
        }
      }
      return systemd.commands.run(argv);
    },
  };
  const rec = recorder();
  const ex = w.executor(new Containers(), {
    hostRuntime: new HostRuntime({ stateDir: join(w.tmp, 'host'), commands, pollMs: 10 }),
    adapters: { claude: working() } as never,
  });
  ex.attach(rec.channel);
  await ex.start(run({ runtime: 'host', repos: [repo] as never }));
  await until(() => rec.lines.length >= 2, 8000, 'the session works');
  const before = shows;
  left = failures;
  await until(() => shows >= before + 5 || rec.exits.length > 0, 8000, 'more status calls');
  await within(() => rec.exits.length > 0, 300);
  const seen = {
    exits: rec.exits.map((e) => `${e.outcome}: ${e.reason}`),
    workspace: [...w.order],
    agentAlive: [...systemd.units.values()].every((u) => !u.exit),
  };
  const stopTaken = await ex.stop(RUN, 'stopped by the owner');
  await within(() => [...systemd.units.values()].every((u) => u.exit), 1000);
  return { ...seen, stopTaken, aliveAfterStop: [...systemd.units.values()].some((u) => !u.exit) };
}

const untouched = { exits: [], workspace: [], agentAlive: true, stopTaken: true, aliveAfterStop: false };

it('control: the run goes on until it is stopped', async () => {
  expect(await runWith(0)).toEqual(untouched);
});

it(`one failed status call does not report the run, push ${branch} or release its folder`, async () => {
  expect(await runWith(1)).toEqual(untouched);
});
