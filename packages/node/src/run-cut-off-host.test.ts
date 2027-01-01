// VM-2285 (from the core bug hunt VM-2222): after a reboot of the node's machine the transient systemd unit of a host run
// is gone, the node's state file is not. Without the exit code its command writes at its end the run was cut off: it is
// not re-adopted but salvaged (SPEC §6.1 step 4, VM-1673), never a success whose half-done branch is merged.
// Real RunExecutor and HostRuntime on the harness's fake systemd.
import { afterEach, beforeEach, expect, it } from 'vitest';
import { join } from 'node:path';
import { ClaudeCodeAdapter } from '@vibem/agent-adapters';
import { HostRuntime } from './host/runtime.js';
import {
  Containers,
  die,
  fakeSystemd,
  freshCreds,
  init,
  mortal,
  recorder,
  repo,
  result,
  run,
  salvageCreds,
  text,
  until,
  world,
  type World,
} from '../test/run-harness.js';

let w: World;
let systemd: ReturnType<typeof fakeSystemd>;
/** Ends what is left of the test's dead agent: it would poll its run's output for ever (VM-3172). */
let bury: (() => Promise<void>) | undefined;
beforeEach(async () => {
  w = await world();
  systemd = fakeSystemd();
});
afterEach(async () => {
  systemd.killAll();
  await bury?.();
  bury = undefined;
  await w.close();
});

/** A stand-in CLI: prints its first lines, then works until it is killed; with `ends` it finishes with a result. */
function cli(ends: boolean) {
  const adapter = new ClaudeCodeAdapter();
  const say = (l: string) => `printf '%s\\n' '${l.replaceAll("'", '')}'`;
  const lines = [init(), text('half of the work is committed'), ...(ends ? [result('done')] : [])];
  const script = `${lines.map(say).join('; ')}; ${ends ? 'exit 0' : 'exec sleep 600'}`;
  return Object.assign(adapter, { command: () => ({ argv: ['/bin/sh', '-c', script], env: {} }) });
}

/** A host run whose agent process dies; `reboot` = the machine goes down with it while the session still works. */
async function hostRun(how: 'finished meanwhile' | 'reboot') {
  const boxes = new Containers();
  const node = (commands = systemd.commands) => {
    const rec = recorder({
      requestSecrets: (_id, o) => Promise.resolve(back && !o?.adopt ? salvageCreds : freshCreds),
    });
    const ex = w.executor(boxes, {
      hostRuntime: new HostRuntime({ stateDir: join(w.tmp, 'host'), commands, pollMs: 10 }),
      adapters: { claude: cli(how === 'finished meanwhile') } as never,
    });
    ex.attach(rec.channel);
    return { ex, rec };
  };
  let back = false;
  const process1 = mortal(systemd.commands);
  const one = node(process1.commands);
  await one.ex.start(run({ runtime: 'host', repos: [repo] as never }));
  await until(() => systemd.units.size === 1 || one.rec.exits.length > 0, 8000, 'unit started');
  expect(one.rec.exits).toEqual([]);
  if (how === 'reboot') await until(() => (w.adoptState()?.lines as number) >= 2, 8000, 'adoption state');
  else await until(() => w.adoptState() !== undefined, 8000, 'adoption state');
  process1.die();
  bury = async () => {
    process1.bury();
    await until(() => one.rec.exits.length > 0, 8000, 'the dead agent is done');
  };
  die(one.ex, boxes);
  if (how === 'reboot') {
    systemd.killAll();
    await until(() => [...systemd.units.values()].every((u) => u.exit), 5000, 'processes gone');
    systemd.units.clear(); // transient units live in /run
  } else await until(() => [...systemd.units.values()].every((u) => u.exit), 5000, 'session finished');
  back = true;
  // The start of the node agent (main.ts): re-adopt, then reap and salvage the rest.
  const two = node();
  await two.ex.adoptRuns();
  await two.ex.reapOrphans();
  await until(() => two.rec.exits.length + two.rec.salvaged.length > 0, 8000, 'the run is finished or salvaged');
  const exit = two.rec.exits[0];
  return exit ? `${exit.outcome}: ${exit.reason}` : 'salvaged';
}

it('control: a host run that finished while the agent was down succeeded', async () => {
  expect(await hostRun('finished meanwhile')).toBe('succeeded: agent finished');
});

it('a host run cut off by a reboot is salvaged, not a success', async () => {
  expect(await hostRun('reboot')).toBe('salvaged');
});
