// VM-2222: a host run that ends before the node reads its output loses all of it: no transcript, no answer, no error.
// RunExecutor awaits the version stamps (`imageInfo`, a question to Docker of up to 15 s) between the start of the unit
// and the first read of `handle.output()`; HostRuntime closes and deletes the output files when the unit has ended and
// nobody reads yet (`if (readers === 0) await closeFiles()`), and output() then returns nothing.
// Expected: the comment of output() "the command never waits for it (its output goes to the files)": every line of a run
// reaches the transcript, however late the reader comes.
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { ClaudeCodeAdapter } from '../../../../packages/agent-adapters/src/index.js';
import { HostRuntime } from '../../../../packages/node/src/host/runtime.js';
import {
  Containers,
  fakeSystemd,
  init,
  recorder,
  result,
  run,
  text,
  until,
  world,
  type World,
} from './node-harness.js';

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

const say = (lines: string[]) => lines.map((l) => `printf '%s\\n' '${l.replaceAll("'", '')}'`).join('; ');

/** A host run of a CLI that answers and exits at once, on a node whose Docker answers after `dockerMs`. */
async function quickRun(dockerMs: number, lines: string[], code = 0) {
  const argv = ['/bin/sh', '-c', `${say(lines)}; exit ${code}`];
  const rec = recorder();
  const ex = w.executor(new Containers(), {
    hostRuntime: new HostRuntime({ stateDir: join(w.tmp, 'host'), commands: systemd.commands, pollMs: 10 }),
    adapters: { claude: Object.assign(new ClaudeCodeAdapter(), { command: () => ({ argv, env: {} }) }) } as never,
    imageInfo: () => new Promise((r) => setTimeout(() => r({ digest: null, labels: {} }), dockerMs)),
  });
  ex.attach(rec.channel);
  await ex.start(run({ runtime: 'host' }));
  await until(() => rec.exits.length > 0, 10_000, 'run ended');
  return { lines: rec.lines.length, exit: rec.exits[0]! };
}

const answer = [init(), text('The disk is full: 2 GB of old logs.'), result('The disk is full: 2 GB of old logs.')];

it('control: the answer of a quick host run arrives when Docker answers at once', async () => {
  expect((await quickRun(0, answer)).lines).toBe(3);
});

it('the answer of a quick host run arrives when Docker takes 1 s to answer', async () => {
  expect((await quickRun(1000, answer)).lines).toBe(3);
});

const limit = [
  init(),
  JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: "You've hit your limit", session_id: 'S1' }),
];

it.each([
  ['control: Docker answers at once', 0],
  ['Docker takes 1 s to answer', 1000],
])('a run that ends at once with its provider error says so: %s', async (_name, dockerMs) => {
  const { exit } = await quickRun(dockerMs, limit, 1);
  expect(`${exit.outcome}: ${exit.reason}`).toMatch(/hit your limit/i);
});

it('HostRuntime alone: output() read after the end of the unit still gives its lines', async () => {
  const rt = new HostRuntime({ stateDir: join(w.tmp, 'host'), commands: systemd.commands, pollMs: 10 });
  const argv = ['sh', '-c', 'echo "login expired"; exit 1'];
  const h = await rt.start({ runId: 'R1', image: 'host', argv, env: {}, cwd: '/' });
  expect((await h.wait()).exitCode).toBe(1);
  const got: string[] = [];
  for await (const l of h.output()) got.push(l);
  expect(got).toEqual(['login expired']);
});
