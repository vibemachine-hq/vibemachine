// Jobs service (task 172, SPEC §17.20): progress, logs, cancel, retries with backoff, restart recovery, key dedupe.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Job } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMasterDatabase, type MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/index.js';
import { JOB_LOG_HEAD, JOB_LOG_LIMIT, JobDeferred, JobService, prefixedLogLines } from './service.js';

let t: number;
const clock = () => t;
let db: MasterDatabase;
let bus: EventBus;
let jobs: JobService;

const service = (database = db) =>
  new JobService({
    db: database,
    events: bus,
    now: clock,
    backoff: { base_ms: 2000, max_ms: 60_000 },
    redact: (s) => s.replaceAll('hunter2', '[REDACTED]'),
  });

beforeEach(() => {
  t = Date.parse('2026-11-25T10:00:00.000Z');
  db = createMasterDatabase({ path: ':memory:', clock });
  bus = new EventBus({ repos: db.repos, now: clock, transaction: db.transaction });
  jobs = service();
});
afterEach(async () => {
  await jobs.stop();
  db.close();
});

const enqueue = (kind = 'fake', extra: Partial<Parameters<JobService['enqueue']>[0]> = {}) =>
  jobs.enqueue({ kind, scope: 'global', created_by: 'owner', ...extra }).job;
const get = (id: string) => db.repos.jobs.get(id) as Job;
const events = (id: string) =>
  db.repos.events
    .list({ types: ['job'], limit: 500 })
    .filter((e) => (e.data as { job?: { id: string } }).job?.id === id)
    .map((e) => `${e.type}${(e.data as { change?: string }).change ? `:${(e.data as { change: string }).change}` : ''}`)
    .reverse();

/** A runner that waits until released or aborted. */
function gate() {
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  return { release, released };
}

describe('a fake long job', () => {
  it('reports progress and logs, succeeds with its result, and announces each step', async () => {
    const g = gate();
    jobs.register('fake', async ({ progress, log, params }) => {
      log(`building ${String(params.what)} with password hunter2`);
      progress(30, 'step 1');
      t += 1500;
      progress(60, 'step 2');
      progress(61, 'step 2b'); // within a second: not persisted until the end
      await g.released;
      return { size: 42 };
    });
    const job = enqueue('fake', { params: { what: 'image' }, project_id: null });
    expect(job.status).toBe('queued');
    expect(jobs.tick()).toEqual([job.id]);
    expect(get(job.id)).toMatchObject({ status: 'running', attempts: 1, progress: { percent: 60, message: 'step 2' } });
    g.release();
    await jobs.idle();
    const done = get(job.id);
    expect(done).toMatchObject({ status: 'succeeded', result: { size: 42 }, error: null, attempts: 1 });
    expect(done.progress.percent).toBe(100);
    expect(done.ended_at).not.toBeNull();
    const lines = db.repos.jobs.logs(job.id).map((l) => l.line);
    expect(lines).toEqual(['attempt 1/3 started', 'building image with password [REDACTED]', 'attempt 1 succeeded']);
    expect(events(job.id)).toEqual([
      'job.created',
      'job.updated:started',
      'job.updated:progress',
      'job.updated:progress',
      'job.updated:progress',
      'job.finished',
    ]);
  });

  it('writes a throttled progress update when the interval ends, without another call from the runner (VM-976)', async () => {
    const pending: { fn: () => void; ms: number }[] = [];
    await jobs.stop();
    jobs = new JobService({
      db,
      events: bus,
      now: clock,
      timers: { set: (fn, ms) => pending.push({ fn, ms }) - 1, clear: (h) => (pending[h as number]!.fn = () => {}) },
    });
    const g = gate();
    jobs.register('fake', async ({ progress }) => {
      progress(5, 'checking');
      t += 10;
      progress(40, 'replacing'); // within a second, then a long wait
      await g.released;
      return {};
    });
    const job = enqueue();
    jobs.tick();
    expect(get(job.id).progress).toEqual({ percent: 5, message: 'checking' });
    const trailing = pending.find((p) => p.ms === 990);
    expect(trailing).toBeDefined();
    t += 990;
    trailing!.fn();
    expect(get(job.id).progress).toEqual({ percent: 40, message: 'replacing' });
    g.release();
    await jobs.idle();
    expect(get(job.id).status).toBe('succeeded');
  });

  it('can be cancelled while running (runner sees the abort) and while queued', async () => {
    jobs.register(
      'fake',
      ({ signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))),
    );
    const running = enqueue();
    const queued = enqueue();
    jobs.tick(); // concurrency 1: only the first starts
    expect(get(queued.id).status).toBe('queued');
    expect(jobs.cancel(get(queued.id), 'owner').status).toBe('cancelled');
    const requested = jobs.cancel(get(running.id), 'owner');
    expect(requested).toMatchObject({ status: 'running', cancel_requested: true });
    await jobs.idle();
    expect(get(running.id)).toMatchObject({ status: 'cancelled', attempts: 1 });
    expect(get(running.id).ended_at).not.toBeNull();
    expect(() => jobs.cancel(get(running.id), 'owner')).toThrow(/cannot cancel a job that is cancelled/);
    expect(events(running.id).at(-1)).toBe('job.finished');
  });

  it('is retried on failure with exponential backoff and succeeds on the third attempt', async () => {
    let calls = 0;
    jobs.register('fake', () => {
      calls++;
      return calls < 3 ? Promise.reject(new Error(`boom ${calls}`)) : Promise.resolve({ ok: true });
    });
    const job = enqueue();
    jobs.tick();
    await jobs.idle();
    expect(get(job.id)).toMatchObject({ status: 'queued', attempts: 1, error: 'boom 1' });
    expect(get(job.id).next_attempt_at).toBe(new Date(t + 2000).toISOString());
    expect(jobs.tick()).toEqual([]); // backoff not elapsed
    t += 2000;
    expect(jobs.tick()).toEqual([job.id]);
    await jobs.idle();
    expect(get(job.id).next_attempt_at).toBe(new Date(t + 4000).toISOString()); // doubled
    t += 3999;
    expect(jobs.tick()).toEqual([]);
    t += 1;
    jobs.tick();
    await jobs.idle();
    // The errors of the failed attempts are over; they stay readable in the log (VM-2432).
    expect(get(job.id)).toMatchObject({ status: 'succeeded', attempts: 3, result: { ok: true }, error: null });
    expect(db.repos.jobs.logs(job.id).map((l) => l.line)).toContain('attempt 2 failed: boom 2; retry in 4 s');
    expect(events(job.id).filter((e) => e === 'job.updated:retry_scheduled')).toHaveLength(2);
  });

  it('fails after max_attempts; a manual retry queues it with a fresh budget', async () => {
    let fail = true;
    jobs.register('fake', () => (fail ? Promise.reject(new Error('nope')) : Promise.resolve()));
    const job = enqueue('fake', { max_attempts: 2 });
    jobs.tick();
    await jobs.idle();
    t += 2000;
    jobs.tick();
    await jobs.idle();
    expect(get(job.id)).toMatchObject({ status: 'failed', attempts: 2, error: 'nope' });
    fail = false;
    const again = jobs.retry(get(job.id), 'owner');
    expect(again).toMatchObject({ status: 'queued', attempts: 0, error: null, ended_at: null });
    await jobs.drain();
    expect(get(job.id)).toMatchObject({ status: 'succeeded', attempts: 1 });
    expect(() => jobs.retry(get(job.id), 'owner')).toThrow(/cannot retry a job that is succeeded/);
  });

  it('an error marked permanent fails at once with its result, attempts left or not (VM-869)', async () => {
    jobs.register('fake', () =>
      Promise.reject(Object.assign(new Error('blocked by scan'), { permanent: true, result: { status: 'blocked' } })),
    );
    const job = enqueue('fake', { max_attempts: 3 });
    jobs.tick();
    await jobs.idle();
    expect(get(job.id)).toMatchObject({ status: 'failed', attempts: 1, result: { status: 'blocked' } });
  });

  it('a kind without a runner fails at once without retries', async () => {
    const job = enqueue('unknown_kind');
    await jobs.drain();
    expect(get(job.id)).toMatchObject({ status: 'failed', attempts: 1 });
    expect(get(job.id).error).toMatch(/no runner for job kind unknown_kind/);
  });

  it('node jobs stay queued on the master (dispatched by the node channel)', async () => {
    jobs.register('fake', () => Promise.resolve());
    const job = enqueue('fake', { runs_on: 'node', scope: 'node' });
    await jobs.drain();
    expect(get(job.id).status).toBe('queued');
  });

  describe('a long log (VM-2907)', () => {
    const LEFT_OUT = /^… (\d+) lines left out here/;
    const logOf = (id: string) => {
      const lines = db.repos.jobs.logs(id);
      const markers = lines.filter((l) => l.attempt === 0 && LEFT_OUT.test(l.line));
      return { lines, markers, leftOut: Number(LEFT_OUT.exec(markers[0]?.line ?? '')?.[1] ?? 0) };
    };

    it('keeps its first and its newest lines and says how many are missing between them', async () => {
      jobs.register('fake', ({ log }) => {
        for (let i = 0; i < 3000; i++) log(`line ${i}`);
        return Promise.reject(new Error('boom'));
      });
      const job = enqueue('fake', { max_attempts: 1 });
      await jobs.drain();
      const { lines, markers, leftOut } = logOf(job.id);
      expect(lines.length).toBeLessThanOrEqual(JOB_LOG_LIMIT + 1);
      expect(lines[1]!.line).toBe('line 0');
      expect(lines.at(-2)!.line).toBe('line 2999');
      expect(lines.at(-1)!.line).toContain('boom');
      expect(markers).toHaveLength(1);
      expect(lines.indexOf(markers[0]!)).toBe(JOB_LOG_HEAD);
      // Every line is there or counted, and the tail has no hole.
      const kept = lines.flatMap((l) => (/^line \d+$/.test(l.line) ? [Number(l.line.slice(5))] : []));
      expect(kept.length + leftOut).toBe(3000);
      const tail = kept.slice(JOB_LOG_HEAD - 1);
      expect(tail).toEqual(tail.map((_, i) => 3000 - tail.length + i));
    });

    it('a log of exactly the limit loses nothing', async () => {
      jobs.register('fake', ({ log }) => {
        for (let i = 0; i < JOB_LOG_LIMIT - 1; i++) log(`line ${i}`); // + 'attempt 1/1 started'
        return Promise.resolve();
      });
      const job = enqueue('fake', { max_attempts: 1 });
      await jobs.drain();
      expect(logOf(job.id).markers).toEqual([]);
      expect(logOf(job.id).lines).toHaveLength(JOB_LOG_LIMIT + 1);
    });

    it('a second attempt logs its own lines; output that looks like the note is not taken for it', async () => {
      jobs.register('fake', ({ log, attempt }) => {
        for (let i = 0; i < 2500; i++) log(attempt === 1 ? '… 9999 lines left out here' : `second ${i}`);
        return attempt === 1 ? Promise.reject(new Error('boom')) : Promise.resolve();
      });
      const job = enqueue('fake', { max_attempts: 2 });
      await jobs.drain();
      t += 5000;
      await jobs.drain();
      const { lines, markers, leftOut } = logOf(job.id);
      expect(lines.at(-1)!.line).toBe('attempt 2 succeeded');
      expect(lines.at(-2)).toMatchObject({ attempt: 2, line: 'second 2499' });
      expect(lines.length).toBeLessThanOrEqual(JOB_LOG_LIMIT + 1);
      expect(markers).toHaveLength(1);
      // 5000 lines of output, two starts, one failure and the end.
      expect(lines.length - 1 + leftOut).toBe(5004);
    });

    it('a follower reading `seq > last` gets each line once; one that fell behind reads what it missed', async () => {
      const quick: string[] = [];
      const slow: string[] = [];
      jobs.register('fake', ({ log, job }) => {
        const follow = (seen: string[]) => {
          let last = 0;
          return () => {
            for (const l of db.repos.jobs.logs(job.id).filter((x) => x.seq > last)) {
              last = l.seq;
              seen.push(l.line);
            }
          };
        };
        const [readQuick, readSlow] = [follow(quick), follow(slow)];
        for (let i = 0; i < 6000; i++) {
          log(`line ${i}`);
          if (i % 50 === 49) readQuick();
          if (i % 3000 === 2999) readSlow();
        }
        return Promise.resolve();
      });
      enqueue();
      await jobs.drain();
      expect(quick.slice(1)).toEqual(Array.from({ length: 6000 }, (_, i) => `line ${i}`));
      expect(new Set(slow).size).toBe(slow.length);
      expect(slow.filter((l) => LEFT_OUT.test(l))).toHaveLength(2);
      expect(slow.at(-1)).toBe('line 5999');
    });
  });
});

describe('idempotency', () => {
  it('the same kind + key returns the existing job unless it failed or was cancelled', async () => {
    jobs.register('fake', () => Promise.resolve());
    const first = jobs.enqueue({ kind: 'fake', scope: 'global', key: 'k1', created_by: 'owner' });
    const second = jobs.enqueue({ kind: 'fake', scope: 'global', key: 'k1', created_by: 'owner' });
    expect(first.created).toBe(true);
    expect(second).toEqual({ job: first.job, created: false });
    await jobs.drain();
    expect(jobs.enqueue({ kind: 'fake', scope: 'global', key: 'k1', created_by: 'owner' }).job.id).toBe(first.job.id);
    jobs.cancel(enqueue('fake', { key: 'k2' }), 'owner');
    expect(jobs.enqueue({ kind: 'fake', scope: 'global', key: 'k2', created_by: 'owner' }).created).toBe(true);
  });

  it('reuseActive returns the queued job of the same kind and scope', () => {
    const a = jobs.enqueue({ kind: 'gc', scope: 'global', created_by: 'owner' }, { reuseActive: true });
    const b = jobs.enqueue({ kind: 'gc', scope: 'global', created_by: 'owner' }, { reuseActive: true });
    expect(b.job.id).toBe(a.job.id);
    expect(b.created).toBe(false);
  });
});

describe('restarts', () => {
  it('a job running during a crash is queued again on start (attempt counted), then completes', async () => {
    jobs.register('fake', () => new Promise(() => {})); // hangs: the "crash" happens mid-attempt
    const job = enqueue();
    jobs.tick();
    expect(get(job.id).status).toBe('running');
    // A new master process on the same database (the old one is gone without stop()).
    const next = service();
    next.register('fake', () => Promise.resolve({ recovered: true }));
    next.start();
    expect(get(job.id)).toMatchObject({ status: 'queued', attempts: 1 });
    await next.drain();
    expect(get(job.id)).toMatchObject({ status: 'succeeded', attempts: 2, result: { recovered: true } });
    await next.stop();
  });

  it('stop() aborts running attempts and queues them again without counting the attempt', async () => {
    jobs.register(
      'fake',
      ({ signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('stop')))),
    );
    const job = enqueue();
    jobs.start();
    jobs.tick();
    await jobs.stop();
    expect(get(job.id)).toMatchObject({ status: 'queued', attempts: 0 });
  });

  it('queued jobs survive a restart of a file database', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vibem-jobs-'));
    try {
      const path = join(dir, 'master.db');
      let fileDb = createMasterDatabase({ path, clock });
      const id = service(fileDb).enqueue({ kind: 'fake', scope: 'global', created_by: 'owner' }).job.id;
      fileDb.close();
      fileDb = createMasterDatabase({ path, clock });
      expect(fileDb.repos.jobs.get(id)?.status).toBe('queued');
      const svc = service(fileDb);
      svc.register('fake', () => Promise.resolve());
      await svc.drain();
      expect(fileDb.repos.jobs.get(id)?.status).toBe('succeeded');
      fileDb.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('worker timers', () => {
  it('start() runs queued work by itself and wakes up when a backoff expires', async () => {
    const timers: { fn: () => void; ms: number }[] = [];
    const svc = new JobService({
      db,
      now: clock,
      backoff: { base_ms: 2000, max_ms: 60_000 },
      timers: { set: (fn, ms) => timers.push({ fn, ms }), clear: () => {} },
    });
    let calls = 0;
    svc.register('fake', () => (++calls === 1 ? Promise.reject(new Error('x')) : Promise.resolve()));
    const job = svc.enqueue({ kind: 'fake', scope: 'global', created_by: 'owner' }).job;
    svc.start();
    expect(timers.at(-1)?.ms).toBe(0);
    timers.at(-1)?.fn();
    await svc.idle();
    expect(get(job.id).status).toBe('queued');
    expect(timers.at(-1)?.ms).toBe(2000);
    t += 2000;
    timers.at(-1)?.fn();
    await svc.idle();
    expect(get(job.id).status).toBe('succeeded');
    await svc.stop();
  });

  it('sleeps while the only slot is taken, also once the retry time of another job has passed (VM-2420)', async () => {
    let armed: { fn: () => void; at: number } | undefined;
    const svc = new JobService({
      db,
      now: clock,
      backoff: { base_ms: 2000, max_ms: 60_000 },
      timers: {
        set: (fn, ms) => (armed = { fn, at: t + ms }),
        clear: (h) => {
          if (armed === h) armed = undefined;
        },
      },
    });
    /** Moves the clock and fires the due timer; returns how often it fired (at most 1000). */
    const advance = (ms: number) => {
      t += ms;
      let fired = 0;
      while (armed && armed.at <= t && fired < 1000) {
        const { fn } = armed;
        armed = undefined;
        fn();
        fired++;
      }
      return fired;
    };
    const g = gate();
    let tries = 0;
    svc.register('flaky', () => (++tries === 1 ? Promise.reject(new Error('x')) : Promise.resolve()));
    svc.register('long', () => g.released);
    svc.start();
    const flaky = svc.enqueue({ kind: 'flaky', scope: 'global', created_by: 'owner' }).job;
    advance(0);
    await svc.idle(); // the first attempt failed: retry in 2 s
    const long = svc.enqueue({ kind: 'long', scope: 'global', created_by: 'owner' }).job;
    advance(0);
    expect(get(long.id).status).toBe('running');
    expect(advance(3000)).toBe(0);
    expect(get(flaky.id).status).toBe('queued');
    // The end of the long job arms the timer again: the overdue retry starts at once.
    g.release();
    await svc.idle();
    expect(advance(0)).toBe(1);
    await svc.idle();
    expect(get(flaky.id).status).toBe('succeeded');
    await svc.stop();
  });
});

describe('activity summaries', () => {
  it('mark a dry-run job as a preview (task 355)', async () => {
    jobs.register('fake', async () => ({}));
    const preview = enqueue('fake', { params: { dry_run: true } });
    const real = enqueue('fake', { params: { dry_run: false } });
    for (let i = 0; i < 2; i++) {
      jobs.tick();
      await jobs.idle();
    }
    const summaries = (id: string) =>
      db.repos.events
        .list({ types: ['job'], limit: 500 })
        .filter((e) => (e.data as { job?: { id: string } }).job?.id === id && e.type === 'job.finished')
        .map((e) => e.summary);
    expect(summaries(preview.id)).toEqual(['job fake (preview) succeeded']);
    expect(summaries(real.id)).toEqual(['job fake succeeded']);
  });
});

describe('startNow (task VM-347)', () => {
  it('runs at once beside a busy slot, keeps a failed runner result and is never queued again by a shutdown', async () => {
    jobs.start();
    const busy = gate();
    jobs.register('slow', async ({ signal }) => {
      await Promise.race([busy.released, new Promise((r) => signal.addEventListener('abort', r))]);
    });
    const slow = enqueue('slow');
    jobs.tick();
    expect(get(slow.id).status).toBe('running');
    // Concurrency 1 is taken: an immediate job still starts, and takes no slot.
    const now1 = jobs.startNow(
      { kind: 'cmd', scope: 'global', created_by: 'owner', max_attempts: 1 },
      async ({ log }) => {
        log('out| hunter2');
        throw Object.assign(new Error('exit 3'), { result: { exit_code: 3 } });
      },
    );
    expect(now1.status).toBe('running');
    await jobs.settled(now1.id);
    expect(get(now1.id)).toMatchObject({ status: 'failed', error: 'exit 3', result: { exit_code: 3 } });
    expect(db.repos.jobs.logs(now1.id).map((l) => l.line)).toContain('out| [REDACTED]');
    expect(jobs.running('slow', 'x')).toBe(0);

    const hang = gate();
    const now2 = jobs.startNow(
      { kind: 'cmd', scope: 'global', created_by: 'owner', max_attempts: 1 },
      async ({ signal }) => {
        await Promise.race([hang.released, new Promise((r) => signal.addEventListener('abort', r))]);
      },
    );
    await jobs.stop();
    // The slot job goes back to the queue; the immediate one fails (it must not repeat on its own).
    expect(get(slow.id).status).toBe('queued');
    expect(get(now2.id)).toMatchObject({ status: 'failed', error: 'interrupted by master shutdown' });
    busy.release();
    hang.release();
  });
});

describe('a queue of its own for node updates (task VM-1130)', () => {
  it('a node.update waiting for its node takes no slot of the main queue: image builds and gc still start', async () => {
    const mainTimers: (() => void)[] = [];
    const peerTimers: (() => void)[] = [];
    const main = new JobService({
      db,
      now: clock,
      kinds: { except: ['node.update'] },
      timers: { set: (fn) => mainTimers.push(fn), clear: () => {} },
    });
    const updates = new JobService({
      db,
      now: clock,
      kinds: { only: ['node.update'] },
      timers: { set: (fn) => peerTimers.push(fn), clear: () => {} },
    });
    main.addPeer(updates);
    // The node never picks up its offer: the update waits until aborted.
    const offer = gate();
    let waiting = false;
    main.register('node.update', async ({ signal }) => {
      waiting = true;
      await Promise.race([offer.released, new Promise((r) => signal.addEventListener('abort', r))]);
    });
    const ran: string[] = [];
    main.register('node.image_build', async () => void ran.push('node.image_build'));
    main.register('gc', async () => void ran.push('gc'));
    expect(main.kinds()).toEqual(['node.image_build', 'gc']);
    expect(updates.kinds()).toEqual(['node.update']);
    main.start();
    updates.start();

    // Queued through the main queue (as the node routes do): the update queue wakes up and runs it.
    const update = main.enqueue({ kind: 'node.update', scope: 'node', created_by: 'owner' }).job;
    expect(peerTimers).toHaveLength(1);
    peerTimers.at(-1)!();
    expect(get(update.id).status).toBe('running');
    expect(waiting).toBe(true);
    expect(main.tick()).toEqual([]);

    const build = main.enqueue({ kind: 'node.image_build', scope: 'node', created_by: 'owner' }).job;
    mainTimers.at(-1)!();
    await main.idle();
    const gc = main.enqueue({ kind: 'gc', scope: 'global', created_by: 'system' }).job;
    mainTimers.at(-1)!();
    await main.idle();
    expect(ran).toEqual(['node.image_build', 'gc']);
    expect(get(build.id).status).toBe('succeeded');
    expect(get(gc.id).status).toBe('succeeded');
    expect(get(update.id).status).toBe('running');

    // Cancel through the main queue reaches the update queue's running attempt.
    main.cancel(get(update.id), 'owner');
    await updates.idle();
    expect(get(update.id).status).toBe('cancelled');
    await main.stop();
    await updates.stop();
  });
});

describe('prefixedLogLines (VM-1398)', () => {
  it('splits a prefixed line so every piece fits the job log line, nothing lost', () => {
    const line = 'x'.repeat(3995) + 'abcdefghij';
    const lines = prefixedLogLines('out| ', line);
    expect(lines.map((l) => l.length)).toEqual([4000, 15]);
    expect(lines.map((l) => l.slice(5)).join('')).toBe(line);
    expect(prefixedLogLines('err| ', 'short')).toEqual(['err| short']);
    expect(prefixedLogLines('out| ', '')).toEqual(['out| ']);
    // A surrogate pair at the cut stays whole.
    const emoji = `${'y'.repeat(3994)}😀z`;
    const parts = prefixedLogLines('out| ', emoji);
    expect(parts.map((l) => l.slice(5)).join('')).toBe(emoji);
    expect(parts[0]!.endsWith('y')).toBe(true);
  });
});

describe('deferred jobs (VM-1851)', () => {
  it('a deferral queues the job again without counting the attempt; wake runs it before its time', async () => {
    let ready = false;
    jobs.register('wait', async () => {
      if (!ready) throw new JobDeferred('nothing to work on yet', 30_000, { seen: 1 });
      return { done: true };
    });
    const job = enqueue('wait', { max_attempts: 1 });
    jobs.tick();
    await jobs.idle();
    expect(get(job.id)).toMatchObject({
      status: 'queued',
      attempts: 0,
      result: { seen: 1 },
      progress: { message: 'deferred: nothing to work on yet' },
      next_attempt_at: new Date(t + 30_000).toISOString(),
    });
    expect(events(job.id)).toContain('job.updated:deferred');
    expect(db.repos.jobs.logs(job.id).map((l) => l.line)).toContain(
      'attempt 1 deferred: nothing to work on yet; next try in 30 s',
    );
    expect(jobs.tick()).toEqual([]);
    // Enqueueing it again with wake makes the same job runnable now.
    const again = jobs.enqueue(
      { kind: 'wait', scope: 'global', created_by: 'owner' },
      { reuseQueued: true, wake: true },
    );
    expect(again).toMatchObject({ created: false, job: { id: job.id, next_attempt_at: null } });
    ready = true;
    expect(jobs.tick()).toEqual([job.id]);
    await jobs.idle();
    expect(get(job.id)).toMatchObject({ status: 'succeeded', attempts: 1, result: { done: true } });
  });
});
