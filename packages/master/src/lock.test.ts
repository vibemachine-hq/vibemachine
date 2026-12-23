import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MasterLock, MasterLockError } from './lock.js';

let dir: string;
const locks: MasterLock[] = [];
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'vibem-lock-'));
});
afterEach(async () => {
  for (const l of locks.splice(0)) l.release();
  await rm(dir, { recursive: true, force: true });
});

function lock(opts: Partial<ConstructorParameters<typeof MasterLock>[0]> = {}): MasterLock {
  const l = new MasterLock({ file: join(dir, 'master.lock'), waitMs: 50, sleep: async () => undefined, ...opts });
  locks.push(l);
  return l;
}

async function writeLock(info: object, ageMs = 0) {
  const file = join(dir, 'master.lock');
  await writeFile(file, JSON.stringify(info));
  const t = new Date(Date.now() - ageMs);
  await utimes(file, t, t);
}

describe('single-master lock (task 179)', () => {
  it('writes {pid, host, started_at} 0600, refuses a second holder, and frees the file on release', async () => {
    const a = lock({ host: 'h1' });
    await a.acquire();
    const file = join(dir, 'master.lock');
    expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({ pid: process.pid, host: 'h1' });
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    // Same process, same host (two masters in one test process): still excluded.
    const b = lock({ host: 'h1' });
    await expect(b.acquire()).rejects.toBeInstanceOf(MasterLockError);
    // Another container (other host) with a fresh heartbeat: excluded too, the message names the holder.
    await expect(lock({ host: 'h2', pid: 1 }).acquire()).rejects.toThrow(/held by pid \d+ on h1/);
    a.release();
    await expect(stat(file)).rejects.toThrow();
    await b.acquire();
  });

  it('takes over a lock whose pid is gone on this host, or our own pid from an earlier start (container restart)', async () => {
    await writeLock({ pid: 999_999, host: 'h1', started_at: 'x' });
    const logs: string[] = [];
    await lock({ host: 'h1', isAlive: () => false, log: (m) => logs.push(m) }).acquire();
    expect(logs.join()).toMatch(/pid 999999 is not running/);
    locks.splice(0).forEach((l) => l.release());

    await writeLock({ pid: 1, host: 'container-a', started_at: 'x' });
    await lock({ host: 'container-a', pid: 1 }).acquire();
  });

  it('waits for a live holder on this host, then refuses', async () => {
    await writeLock({ pid: 4242, host: 'h1', started_at: 'x' });
    let clock = 0;
    const l = lock({
      host: 'h1',
      isAlive: () => true,
      waitMs: 35_000,
      now: () => clock,
      sleep: async (ms) => void (clock += ms),
    });
    await expect(l.acquire()).rejects.toBeInstanceOf(MasterLockError);
    expect(clock).toBeGreaterThanOrEqual(35_000);
  });

  it('a foreign lock is stale only after 30 s without heartbeat; the holder touches it', async () => {
    await writeLock({ pid: 1, host: 'other' }, 10_000);
    await expect(lock({ host: 'me' }).acquire()).rejects.toBeInstanceOf(MasterLockError);
    await writeLock({ pid: 1, host: 'other' }, 31_000);
    const l = lock({ host: 'me' });
    await l.acquire();
    const file = join(dir, 'master.lock');
    const old = new Date(Date.now() - 20_000);
    await utimes(file, old, old);
    l.touch();
    expect(Date.now() - (await stat(file)).mtimeMs).toBeLessThan(5_000);
  });

  it('an unreadable lock file is judged by its age', async () => {
    await writeFile(join(dir, 'master.lock'), 'garbage');
    await expect(lock({ host: 'me' }).acquire()).rejects.toThrow(/unknown holder/);
    const t = new Date(Date.now() - 60_000);
    await utimes(join(dir, 'master.lock'), t, t);
    await lock({ host: 'me' }).acquire();
  });
});

// VM-2383 (found by VM-2222): after a power cut the lock stays, and when another process or thread has the old pid after
// the boot, the master refused to start on every systemd restart although the lock had had no heartbeat for hours.
describe('a lock left by a power cut whose pid another process has now (VM-2383)', () => {
  /** Some unrelated daemon that has the old master's pid after the reboot. */
  let other: ChildProcess;
  beforeEach(() => {
    other = spawn('sleep', ['60'], { stdio: 'ignore' });
  });
  afterEach(() => {
    other.kill('SIGKILL');
  });
  const file = () => join(dir, 'master.lock');
  /** A master start; its clock runs through the 35 s wait without sleeping. `beats`: the holder touches the lock. */
  async function start(opts: { beats?: boolean; bootId?: string } = {}) {
    let waited = 0;
    const l = new MasterLock({
      file: file(),
      now: () => Date.now() + waited,
      sleep: async (ms) => {
        waited += ms;
        const t = new Date(Date.now() + waited);
        if (opts.beats) await utimes(file(), t, t);
      },
      ...(opts.bootId ? { bootId: opts.bootId } : {}),
    });
    locks.push(l);
    return l.acquire().then(
      () => 'started',
      (e: Error) => e.message,
    );
  }
  const left = (ageMs: number, more: object = {}) =>
    writeLock({ pid: other.pid, host: hostname(), started_at: 'x', ...more }, ageMs);

  it('is taken over: no heartbeat for two hours', async () => {
    await left(2 * 3_600_000);
    expect(await start()).toBe('started');
  });

  it('is taken over when it is from another boot, also by a wrong clock (a lock from the future)', async () => {
    await left(-3_600_000, { boot_id: 'before' });
    expect(await start({ bootId: 'after' })).toBe('started');
    expect(JSON.parse(await readFile(file(), 'utf8'))).toMatchObject({ pid: process.pid, boot_id: 'after' });
  });

  it('a holder that beats is refused, whatever the first look says (a machine that just woke up)', async () => {
    await left(0);
    expect(await start({ beats: true })).toMatch(/another master is using this data/);
    await left(2 * 3_600_000, { boot_id: 'before' });
    expect(await start({ beats: true, bootId: 'after' })).toMatch(/another master is using this data/);
  });

  it('a holder of this boot that missed some beats is refused', async () => {
    await left(120_000, { boot_id: 'now' });
    expect(await start({ bootId: 'now' })).toMatch(/another master is using this data/);
  });
});
