// VM-1993: a node account lock is judged live by its pid alone (AccountLocks.alive = kill(pid, 0)). In the node and
// master+node containers the agent always gets the same pid (tini → entrypoint → `exec node …`), so after a crash or
// kill (OOM, docker kill, host reboot) the restarted agent sees its predecessor's lock as its own live one: a leaked
// device-login lock blocks every session of the account on that node (each run waits 60 s, fails "in use"), leaked
// session leases block every device login — for ever, until someone deletes the files. Expected (SPEC §17.30
// data dir): "a lock of a dead node process is stale and taken over".
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { AccountLocks } from '../../../../packages/node/src/data-dir.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-hunt-locks-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// The agent's pid inside its container: the same after every restart. The old process is dead, the new one has it.
const PID = 7;
const alive = (pid: number) => pid === PID;

it('a device-login lock left by a crashed agent does not block sessions after a restart with the same pid', async () => {
  const before = new AccountLocks(dir, { pid: PID, isAlive: alive, pollMs: 5 });
  await before.acquire('01ACCOUNT0000000000000000', 'login-01DEVICE', { mode: 'exclusive' });
  // The agent is killed during the device login (no release); the container restarts, the new agent has pid 7 again.
  const after = new AccountLocks(dir, { pid: PID, isAlive: alive, pollMs: 5 });
  const lease = await after
    .acquire('01ACCOUNT0000000000000000', '01RUN000000000000000000000', { mode: 'session', timeoutMs: 50 })
    .then(
      () => 'leased',
      (err: Error) => err.message,
    );
  expect(lease).toBe('leased');
});

it('session leases left by a crashed agent do not block a device login after a restart with the same pid', async () => {
  const before = new AccountLocks(dir, { pid: PID, isAlive: alive, pollMs: 5 });
  await before.acquire('01ACCOUNT0000000000000000', '01RUNA00000000000000000000', { mode: 'session' });
  const after = new AccountLocks(dir, { pid: PID, isAlive: alive, pollMs: 5 });
  const login = await after
    .acquire('01ACCOUNT0000000000000000', 'login-01DEVICE', { mode: 'exclusive', timeoutMs: 50 })
    .then(
      () => 'locked',
      (err: Error) => err.message,
    );
  expect(login).toBe('locked');
});
