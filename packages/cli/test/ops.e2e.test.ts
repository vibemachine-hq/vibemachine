// CLI e2e (task 197): job, gc, activity and completion commands against a real test master.
import type { Job } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { main } from '../src/index.js';
import { fakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

let m: TestMaster;
let jobs: NonNullable<TestMaster['app']['jobs']>;
beforeEach(async () => {
  m = await startTestMaster();
  jobs = m.app.jobs!;
  // A job that fails, and one that runs until it is cancelled.
  jobs.register('boom', () => Promise.reject(new Error('kaput')));
  jobs.register('slow', ({ signal, progress }) => {
    progress(30, 'halfway');
    return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
  });
});
afterEach(async () => {
  await m.close();
});

async function vibem(argv: string[], opts: { env?: Record<string, string> } = {}) {
  const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner, ...opts.env } });
  const code = await main(argv, io);
  return { code, out: io.stdout, err: io.stderr, io };
}

/** Waits (real time, bounded) until the job reaches `status`. */
async function until(id: string, status: Job['status']): Promise<Job> {
  for (let i = 0; i < 500; i++) {
    const job = jobs.load(id);
    if (job.status === status) return job;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`job ${id} did not reach ${status}: ${jobs.load(id).status}`);
}

const enqueue = (kind: string) => jobs.enqueue({ kind, scope: 'global', max_attempts: 1, created_by: 'owner' }).job;

describe('vibem gc', () => {
  it('queues a gc job; --wait follows it to the end with progress lines', async () => {
    const queued = await vibem(['gc', '--json']);
    expect(queued.code).toBe(0);
    const accepted = JSON.parse(queued.out.join('\n')) as { job_id: string; job: Job };
    expect(accepted.job.kind).toBe('gc');
    await until(accepted.job_id, 'succeeded');

    const waited = await vibem(['gc', '--wait']);
    expect(waited.code).toBe(0);
    const last = waited.out.at(-1)!;
    expect(last).toMatch(/^[0-9A-Z]{26} {2}gc {2}succeeded {2}100% {2}attempt 1\/3 {2}done$/);
    expect(waited.out.length).toBeGreaterThanOrEqual(2);
    expect(new Set(waited.out).size).toBe(waited.out.length); // only changes are printed
    // From 1 s, ×1.5 up to 5 s (VM-1562: no polling every half second).
    expect(waited.io.clock.slept.every((ms) => ms >= 1000 && ms <= 5000)).toBe(true);
    expect(waited.io.clock.slept[0]).toBe(1000);
    const id = last.split('  ')[0]!;

    const json = await vibem(['gc', '-w', '--json']);
    expect(json.code).toBe(0);
    expect((JSON.parse(json.out.join('\n')) as Job).status).toBe('succeeded');
    expect(json.err.length).toBeGreaterThan(0); // progress goes to stderr with --json

    const show = await vibem(['job', 'show', id]);
    expect(show.out).toContain(`job: gc ${id}`);
    expect(show.out).toContain('status: succeeded');
    expect(show.out).toContain('progress: 100%  done');
    expect(show.out.some((l) => l.startsWith('result: {"idempotency_keys_purged":'))).toBe(true);
    const logs = await vibem(['job', 'logs', id]);
    expect(logs.out[0]).toMatch(/ {2}\[1\] {2}attempt 1\/3 started$/);
    expect(logs.out.some((l) => l.endsWith('expired idempotency keys removed: 0'))).toBe(true);
    const logsJson = await vibem(['job', 'logs', id, '--json', '-n', '1']);
    const page = JSON.parse(logsJson.out.join('\n')) as { items: { seq: number }[]; next_cursor: string | null };
    expect(page.items).toHaveLength(1);
    expect(page.next_cursor).not.toBeNull();
  });

  it('--wait gives up after --timeout (bounded, fake clock) while another job holds the runner', async () => {
    const slow = enqueue('slow');
    await until(slow.id, 'running');
    const res = await vibem(['gc', '--wait', '--timeout', '2', '--key', 'timeout-test']);
    expect(res.code).toBe(1);
    expect(res.out[0]).toMatch(/ {2}gc {2}queued {2}0%/);
    expect(res.err[0]).toMatch(/is still queued after 2s \(vibem job show /);
    expect(res.io.clock.slept).toEqual([1000, 1500]);
    // The same key returns the same job; cancelling the slow job lets it run.
    const again = await vibem(['gc', '--key', 'timeout-test', '--json']);
    const gcId = (JSON.parse(again.out.join('\n')) as { job_id: string }).job_id;
    expect(res.out[0]!.startsWith(gcId)).toBe(true);
    expect((await vibem(['job', 'cancel', slow.id])).code).toBe(0);
    await until(slow.id, 'cancelled');
    await until(gcId, 'succeeded');
  });

  it('usage errors exit 2', async () => {
    expect((await vibem(['gc', '--timeout', '5'])).code).toBe(2);
    expect((await vibem(['gc', '--wait', '--timeout', '0'])).code).toBe(2);
    expect((await vibem(['gc', 'extra'])).code).toBe(2);
  });
});

describe('vibem backup (task VM-6)', () => {
  it('queues a backup job; --wait prints the backup; backup ls lists it with the settings', async () => {
    const empty = await vibem(['backup', 'ls']);
    expect(empty.code).toBe(0);
    expect(empty.out[0]).toMatch(/backups \(every 24 h, newest 7 kept\)$/);
    expect(empty.out).toContain('no backups yet (vibem backup)');

    const waited = await vibem(['backup', '--wait']);
    expect(waited.code, waited.err.join('\n')).toBe(0);
    expect(waited.out.at(-1)).toMatch(/^backup \/.*\/backups\/vibem-backup-\d{8}T\d{9}Z \(\d+ (B|KB|MB)\): database/);

    const list = await vibem(['backup', 'ls', '--json']);
    const parsed = JSON.parse(list.out.join('\n')) as { items: { name: string; trigger: string }[] };
    expect(parsed.items).toHaveLength(1);
    expect(parsed.items[0]).toMatchObject({ trigger: 'manual' });
    const lines = await vibem(['backup', 'ls']);
    expect(lines.out[1]).toMatch(/^vibem-backup-\S+ {2}\S+ {2}\d+ (B|KB|MB) {2}manual {2}\d+ migrations {2}\S+/);
  });

  it('--only/--skip pick parts; estimate, download and rm (VM-1530)', async () => {
    const estimate = await vibem(['backup', 'estimate']);
    expect(estimate.code, estimate.err.join('\n')).toBe(0);
    expect(estimate.out[0]).toMatch(/^database {2}\d+ (B|KB|MB) {2}1 files {2}scheduled$/);

    const only = await vibem(['backup', '--only', 'db', '--wait']);
    expect(only.code, only.err.join('\n')).toBe(0);
    expect(only.out.at(-1)).toMatch(/\): database$/);
    const [newest] = (
      JSON.parse((await vibem(['backup', 'ls', '--json'])).out.join('\n')) as {
        items: { name: string; parts: string[] }[];
      }
    ).items;
    expect(newest!.parts).toEqual(['database']);

    const skipped = await vibem(['backup', '--skip', 'repos,node', '--wait', '--json']);
    expect(skipped.code, skipped.err.join('\n')).toBe(0);
    const job = JSON.parse(skipped.out.join('\n')) as Job;
    expect((job.result as { parts: string[] }).parts).toContain('database');
    // Skipping what is all there is leaves nothing: the job fails and says so.
    const nothing = await vibem(['backup', '--skip', 'db,node', '--wait']);
    expect(nothing.code).toBe(1);
    expect(nothing.err.join('\n')).toMatch(/nothing to back up/);

    expect((await vibem(['backup', '--only', 'db', '--skip', 'tls'])).code).toBe(2);
    const unknown = await vibem(['backup', '--only', 'dbx']);
    expect(unknown.code).toBe(2);
    expect(unknown.err.join('\n')).toMatch(/unknown backup part dbx/);

    const got = await vibem(['backup', 'download', newest!.name]);
    expect(got.code, got.err.join('\n')).toBe(0);
    const tar = got.io.bytes.get(`${newest!.name}.tar`)!;
    // A ustar archive: the magic at offset 257, the backup dir first.
    expect(Buffer.from(tar.subarray(257, 262)).toString()).toBe('ustar');
    expect(Buffer.from(tar.subarray(0, newest!.name.length)).toString()).toBe(newest!.name);
    expect(got.out[0]).toMatch(new RegExp(`^saved ${newest!.name}\\.tar`));
    expect((await vibem(['backup', 'download', 'nope'])).code).toBe(2);

    const removed = await vibem(['backup', 'rm', newest!.name]);
    expect(removed.code, removed.err.join('\n')).toBe(0);
    expect(removed.out).toEqual([`deleted ${newest!.name}`]);
    expect((await vibem(['backup', 'rm', newest!.name])).code).not.toBe(0);
  });
});

describe('vibem job', () => {
  it('ls with filters and --json, show of a failed job, retry --wait exits 1', async () => {
    const failed = enqueue('boom');
    await until(failed.id, 'failed');
    const ls = await vibem(['job', 'ls', '--kind', 'boom']);
    expect(ls.code).toBe(0);
    expect(ls.out).toEqual([`${failed.id}  boom  failed  0%  attempt 1/1  kaput`]);
    const byStatus = await vibem(['job', 'ls', '--status', 'failed', '--json']);
    const items = (JSON.parse(byStatus.out.join('\n')) as { items: Job[] }).items;
    expect(items.map((j) => j.id)).toContain(failed.id);
    expect(items.every((j) => j.status === 'failed')).toBe(true);
    // Two gc jobs, so one page of one has a next page.
    for (let i = 0; i < 2; i++) expect((await vibem(['gc', '--wait'])).code).toBe(0);
    const filtered = await vibem(['job', 'ls', '--filter', 'kind=gc', '-n', '1']);
    expect(filtered.out).toHaveLength(1);
    expect(filtered.out[0]).toMatch(/ {2}gc {2}/);
    expect(filtered.err[0]).toMatch(/^more: --cursor /);

    const show = await vibem(['job', 'show', failed.id]);
    expect(show.out).toContain('status: failed');
    expect(show.out).toContain('error: kaput');
    expect(show.out).toContain('attempts: 1/1');

    const retry = await vibem(['job', 'retry', failed.id, '--wait']);
    expect(retry.code).toBe(1);
    expect(retry.out[0]).toMatch(new RegExp(`^${failed.id} {2}boom {2}(queued|running|failed)`));
    expect(retry.err.at(-1)).toBe(`vibem: job boom ${failed.id} failed: kaput`);

    const plain = await vibem(['job', 'retry', failed.id, '--json']);
    expect(plain.code).toBe(0);
    expect((JSON.parse(plain.out.join('\n')) as { job_id: string }).job_id).toBe(failed.id);
    await until(failed.id, 'failed');
    // Retrying a job that did not fail or get cancelled is a conflict.
    const gc = await vibem(['gc', '--wait', '--json']);
    const gcJob = JSON.parse(gc.out.join('\n')) as Job;
    const conflict = await vibem(['job', 'retry', gcJob.id]);
    expect(conflict.code).toBe(1);
    expect(conflict.err[0]).toMatch(/^error: invalid_transition|^error: conflict/);
  });

  it('cancel: running → cancel requested → cancelled, queued → cancelled at once, finished → 409, --if-version', async () => {
    const running = enqueue('slow');
    await until(running.id, 'running');
    const queued = enqueue('slow');
    const q = await vibem(['job', 'cancel', queued.id]);
    expect(q.code).toBe(0);
    expect(q.out[0]).toMatch(new RegExp(`^${queued.id} {2}slow {2}cancelled`));

    const stale = await vibem(['job', 'cancel', running.id, '--if-version', '1']);
    expect(stale.code).toBe(1);
    expect(stale.err.join('\n')).toMatch(/version_conflict[\s\S]*current version: \d+/);
    const c = await vibem(['job', 'cancel', running.id, '--json']);
    expect(c.code).toBe(0);
    const cancelled = JSON.parse(c.out.join('\n')) as Job;
    expect(cancelled.cancel_requested || cancelled.status === 'cancelled').toBe(true);
    await until(running.id, 'cancelled');
    const again = await vibem(['job', 'cancel', running.id]);
    expect(again.code).toBe(1);
    expect(again.err[0]).toMatch(/invalid_transition/);
    // A cancelled job can be retried; it is cancelled again so the runner is free for other tests.
    const retried = await vibem(['job', 'retry', running.id]);
    expect(retried.code).toBe(0);
    expect((await vibem(['job', 'cancel', running.id])).code).toBe(0);
    await until(running.id, 'cancelled');
  });

  it('missing ids and unknown jobs', async () => {
    for (const sub of ['show', 'logs', 'cancel', 'retry']) {
      const res = await vibem(['job', sub]);
      expect(res.code).toBe(2);
      expect(res.err[1]).toBe(`usage: vibem job ${sub} <id> [options]`);
    }
    const missing = await vibem(['job', 'show', '01ARZ3NDEKTSV4RRFFQ69G5FAV']);
    expect(missing.code).toBe(1);
    expect(missing.err[0]).toMatch(/not_found/);
    expect((await vibem(['job', 'ls', '--limit', '0'])).code).toBe(2);
    // A bare group lists its commands (task VM-807).
    const group = await vibem(['job']);
    expect(group.code).toBe(0);
    expect(group.out[0]).toMatch(/^usage: vibem job <command>/);
  });
});

describe('vibem activity', () => {
  it('lists newest first with project and type filters, --json and paging', async () => {
    await vibem(['project', 'new', 'Act One']);
    await vibem(['project', 'new', 'Act Two']);
    await vibem(['project', 'set', 'act-two', '--priority', '2']);
    const all = await vibem(['activity', '--type', 'project']);
    expect(all.code).toBe(0);
    expect(all.out[0]).toMatch(/^#\d+ {2}\S+ {2}project\.updated {2}owner {2}/);
    const seqs = all.out.map((l) => Number(/^#(\d+)/.exec(l)![1]));
    expect([...seqs].sort((a, b) => b - a)).toEqual(seqs);

    const one = await vibem(['activity', '-p', 'act-one', '--json']);
    const items = (JSON.parse(one.out.join('\n')) as { items: { type: string; project_id: string | null }[] }).items;
    expect(items.map((e) => e.type)).toEqual(['project.created']);
    // The project filter defaults to $VIBEM_PROJECT (as inside a run).
    const env = await vibem(['activity', '-t', 'project.created'], { env: { VIBEM_PROJECT: 'act-two' } });
    expect(env.out).toHaveLength(1);
    expect(env.out[0]).toMatch(/project\.created {2}owner/);

    const paged = await vibem(['activity', '-n', '1', '--type', 'project']);
    expect(paged.out).toHaveLength(1);
    const cursor = paged.err[0]!.split(' ')[2]!;
    const next = await vibem(['activity', '-n', '1', '--type', 'project', '--cursor', cursor]);
    expect(next.out[0]).toBe(all.out[1]);

    const future = await vibem(['activity', '--since', '2999-01-01T00:00:00Z']);
    expect(future.out).toEqual([]);
    expect((await vibem(['gc', '--wait'])).code).toBe(0);
    const jobEvents = await vibem(['activity', '--type', 'job']);
    expect(jobEvents.out.some((l) => /job\.(created|updated|finished)/.test(l))).toBe(true);
  });

  it('rejects --filter (the log takes shorthands only) and bad values', async () => {
    expect((await vibem(['activity', '--filter', 'type=x'])).code).toBe(2);
    const bad = await vibem(['activity', '--since', 'yesterday']);
    expect(bad.code).toBe(1);
    expect(bad.err[0]).toMatch(/validation_failed/);
  });
});

describe('vibem completion', () => {
  it('prints scripts generated from the registry; unknown shells are usage errors', async () => {
    const bash = await vibem(['completion', 'bash']);
    expect(bash.code).toBe(0);
    const script = bash.out.join('\n');
    for (const path of ['job ls', 'gc', 'activity', 'project new', 'completion']) {
      expect(script).toContain(`'${path}|`);
    }
    expect(script).toContain('complete -o default -F _vibem vibem');
    const zsh = await vibem(['completion', 'zsh']);
    expect(zsh.out.join('\n')).toMatch(/^#compdef vibem/);
    expect((await vibem(['completion', 'fish'])).code).toBe(2);
    expect((await vibem(['completion'])).code).toBe(2);
  });
});
