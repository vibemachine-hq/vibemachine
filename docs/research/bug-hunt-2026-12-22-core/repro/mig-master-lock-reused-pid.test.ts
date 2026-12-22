// VM-2222: the single-master lock of the same host is judged by its pid alone (lock.ts `deadReason`): after a power cut or
// a crash the file stays, and when any other process or thread has that pid number after the boot, the master refuses to
// start ("another master is using this data") on every systemd restart, although the lock has had no heartbeat for hours.
// Expected: SPEC §17.27 the lock keeps two masters apart; a holder touches the file every 10 s, so a lock without a heartbeat
// for longer than the stale time has no holder. The node's account locks have the same gap for a pid other than its own
// (packages/node/src/data-dir.ts `live`; VM-2034 closed it for its own pid only).
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LOCK_STALE_MS, MasterLock, MasterLockError } from '../../../../packages/master/src/lock.js';
import { AccountLocks } from '../../../../packages/node/src/data-dir.js';

let dir: string;
let other: ChildProcess;
const locks: MasterLock[] = [];
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mig-lock-'));
  // Some unrelated daemon that has the old master's pid after the reboot.
  other = spawn('sleep', ['60'], { stdio: 'ignore' });
});
afterEach(async () => {
  for (const l of locks.splice(0)) l.release();
  other.kill('SIGKILL');
  await rm(dir, { recursive: true, force: true });
});

/** A master start; its clock runs through the 35 s wait without sleeping. */
function start(): Promise<void> {
  let waited = 0;
  const lock = new MasterLock({
    file: join(dir, 'master.lock'),
    now: () => Date.now() + waited,
    sleep: async (ms) => void (waited += ms),
  });
  locks.push(lock);
  return lock.acquire();
}
async function leftBehind(ageMs: number) {
  const file = join(dir, 'master.lock');
  const at = new Date(Date.now() - ageMs);
  await writeFile(file, JSON.stringify({ pid: other.pid, host: hostname(), started_at: at.toISOString() }));
  await utimes(file, at, at);
}

describe('a lock left by a power cut whose pid another process has now', () => {
  it('is taken over: no heartbeat for two hours', async () => {
    await leftBehind(2 * 3_600_000);
    expect(2 * 3_600_000).toBeGreaterThan(LOCK_STALE_MS);
    await expect(start().then(() => 'started', (e: Error) => e.message)).resolves.toBe('started');
  });

  it('control: the same lock from another host is taken over by its age', async () => {
    const file = join(dir, 'master.lock');
    const at = new Date(Date.now() - 2 * 3_600_000);
    await writeFile(file, JSON.stringify({ pid: other.pid, host: 'other-host', started_at: at.toISOString() }));
    await utimes(file, at, at);
    await expect(start()).resolves.toBeUndefined();
  });

  it('control: a lock whose holder still beats is refused', async () => {
    const file = join(dir, 'master.lock');
    await leftBehind(0);
    let waited = 0;
    const lock = new MasterLock({
      file,
      now: () => Date.now() + waited,
      sleep: async (ms) => {
        waited += ms;
        const t = new Date(Date.now() + waited);
        await utimes(file, t, t); // the live master's heartbeat
      },
    });
    locks.push(lock);
    await expect(lock.acquire()).rejects.toBeInstanceOf(MasterLockError);
  });
});

describe('the account locks of a native node after a power cut, a session was running', () => {
  /** The session lease the old node process wrote two hours ago; the machine has booted since. */
  async function lease(pid: number) {
    await mkdir(join(dir, 'acc1.shared'), { recursive: true });
    const at = new Date(Date.now() - 2 * 3_600_000).toISOString();
    const info = { holder: 'run1', pid, at, incarnation: 'the-process-before-the-boot' };
    await writeFile(join(dir, 'acc1.shared', 'run1.json'), JSON.stringify(info));
    return new AccountLocks(dir);
  }

  it('a device login gets the account although another process has the old pid', async () => {
    expect(await (await lease(other.pid!)).tryAcquire('acc1', 'login-1')).toBe(true);
  });

  it('control: it gets it when nobody has the old pid', async () => {
    expect(await (await lease(2 ** 30)).tryAcquire('acc1', 'login-1')).toBe(true);
  });
});
