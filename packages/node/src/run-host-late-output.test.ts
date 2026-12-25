// VM-2459 (from the core bug hunt VM-2222): a host run that ends at once keeps its transcript, answer and provider error,
// however slowly the machine's Docker answers. Real RunExecutor and HostRuntime on the harness's fake systemd.
import { afterEach, beforeEach, expect, it } from 'vitest';
import { join } from 'node:path';
import { ClaudeCodeAdapter } from '@vibem/agent-adapters';
import { HostRuntime } from './host/runtime.js';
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

const say = (lines: string[]) => lines.map((l) => `printf '%s\\n' '${l.replaceAll("'", '')}'`).join('; ');

/** A host run of a CLI that answers and exits at once, on a node whose Docker never answers. */
async function quickRun(lines: string[], code = 0) {
  const argv = ['/bin/sh', '-c', `${say(lines)}; exit ${code}`];
  const rec = recorder();
  let asked = 0;
  const ex = w.executor(new Containers(), {
    hostRuntime: new HostRuntime({ stateDir: join(w.tmp, 'host'), commands: systemd.commands, pollMs: 10 }),
    adapters: { claude: Object.assign(new ClaudeCodeAdapter(), { command: () => ({ argv, env: {} }) }) } as never,
    imageInfo: () => {
      asked++;
      return new Promise<never>(() => undefined);
    },
  });
  ex.attach(rec.channel);
  await ex.start(run({ runtime: 'host' }));
  await until(() => rec.exits.length > 0, 10_000, 'run ended');
  return { lines: rec.lines.length, exit: rec.exits[0]!, asked };
}

it('the answer of a quick host run arrives; Docker is not asked about an image', async () => {
  const r = await quickRun([init(), text('The disk is full.'), result('The disk is full.')]);
  expect(r).toMatchObject({ lines: 3, asked: 0 });
});

it('a host run that ends at once with its provider error says so', async () => {
  const limit = { type: 'result', subtype: 'success', is_error: true, result: 'You hit your limit', session_id: 'S1' };
  const { exit } = await quickRun([init(), JSON.stringify(limit)], 1);
  expect(`${exit.outcome}: ${exit.reason}`).toMatch(/hit your limit/i);
});
