// VM-2222 (core bug hunt 2026-12-22): on a Mac a host session never ends while something it started in the background
// still has its output open. DarwinHostRuntime waits for the child's `close` event, which comes only when every holder of
// the pipes is gone, and kills the leftovers only after it. Expected: "What the session left running in its group goes
// with it, as with a unit's cgroup" (host/darwin.ts), as on Linux, where the end of the main process ends the unit.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { DarwinHostRuntime } from '../../../../packages/node/src/host/darwin.js';
import { HostSetups } from '../../../../packages/node/src/host/setup.js';

let dir: string;
let rt: DarwinHostRuntime;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-nodb-'));
  rt = new DarwinHostRuntime({ stateDir: dir, root: false, sandbox: false, sudoersDir: join(dir, 'sudoers.d') });
});
afterEach(async () => {
  await rt.reapOrphans(new Set());
  rmSync(dir, { recursive: true, force: true });
});

const within = <T>(p: Promise<T>, ms = 3000) =>
  Promise.race([p, new Promise<string>((r) => setTimeout(() => r(`not ended after ${ms} ms`), ms))]);
const spec = { runId: 'R1', image: 'host', env: {}, cwd: '/' };

it('control: a background process with its output elsewhere does not hold the session', async () => {
  const h = await rt.start({ ...spec, argv: ['sh', '-c', 'sleep 20 >/dev/null 2>&1 & echo ready'] });
  expect(await within(h.wait())).toMatchObject({ exitCode: 0 });
});

it('the session ends with its main process', async () => {
  const h = await rt.start({ ...spec, argv: ['sh', '-c', 'sleep 20 & echo ready'] });
  expect(await within(h.wait())).toMatchObject({ exitCode: 0 });
});

it("a project's setup script that starts a server does not block its runs", async () => {
  const setups = new HostSetups(join(dir, 'setups'));
  const script = { script: 'sleep 20 &\necho server started\n', sha256: 'ab'.repeat(32) };
  const base = { ...spec, argv: ['true'] };
  expect(await within(setups.ensure('P1', script, rt, base, 'config'))).toMatchObject({ ran: true, ok: true });
});
