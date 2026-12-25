// The 36 h end of a session kept on a usage limit (VM-1677) is timed from the keep stored on the run, not from when a
// master process first saw it, and a session whose resumes keep failing ends too (VM-2030, found by bug hunt VM-1993).
// SPEC §6.4: "A failed resume is retried after 5 min; a run no account could resume within 36 h ends `limited` as
// before (its tasks back to the queue)", so a long (weekly) limit does not hold them for days.
import type { Account, Project, Run } from '@vibem/shared';
import { Redactor } from '@vibem/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { NodeRunDispatcher } from './dispatch.js';
import { LIMIT_KEEP_MAX_MS, LIMIT_RESUME_RETRY_MS, LimitedSessions } from './limit-resume.js';
import { RunService } from './service.js';

const HOUR = 3600_000;

function keptRun(extra: Partial<Run> = {}): Run {
  return {
    id: 'r1',
    mode: 'dev',
    status: 'idle',
    takeover: false,
    provider: 'claude',
    project_id: 'P',
    node_id: 'N',
    session_ref: 'S1',
    account_id: 'a',
    stamps: {},
    ...extra,
  } as unknown as Run;
}

const weekly = { id: 'a', name: 'claude-a', state: 'limited', limited_until: '2026-12-20T10:00:00Z' } as Account;

describe('LimitedSessions: the keep is timed from the run (VM-2030)', () => {
  it('a session kept for more than 36 h ends although the master restarted meanwhile', async () => {
    const keptAt = Date.parse('2026-12-15T10:00:00Z');
    let now = keptAt;
    const run = keptRun({ stamps: { limit_kept_at: new Date(keptAt).toISOString() } } as Partial<Run>);
    const expired: string[] = [];
    const master = () =>
      new LimitedSessions({
        idle: () => (expired.length ? [] : [run]),
        account: () => weekly,
        usable: () => false,
        another: () => null,
        connected: () => true,
        resume: () => Promise.resolve(),
        expire: (r) => void expired.push(r.id),
        now: () => now,
      });
    await master().tick();
    // Master updates 20 h and 35 h after the keep: neither starts the clock again.
    now += 20 * HOUR;
    await master().tick();
    now = keptAt + 35 * HOUR;
    const last = master();
    await last.tick();
    expect(expired).toEqual([]);
    now = keptAt + LIMIT_KEEP_MAX_MS + 60_000;
    await last.tick();
    expect(expired).toEqual(['r1']);
  });

  it('a run kept before the stamp existed is timed from when this master saw it (never early)', async () => {
    let now = Date.parse('2026-12-15T10:00:00Z');
    const expired: string[] = [];
    const sessions = new LimitedSessions({
      idle: () => (expired.length ? [] : [keptRun()]),
      account: () => weekly,
      usable: () => false,
      another: () => null,
      connected: () => true,
      resume: () => Promise.resolve(),
      expire: (r) => void expired.push(r.id),
      now: () => now,
    });
    await sessions.tick();
    now += LIMIT_KEEP_MAX_MS - 60_000;
    await sessions.tick();
    expect(expired).toEqual([]);
    now += 60_000;
    await sessions.tick();
    expect(expired).toEqual(['r1']);
  });

  it('a session whose every resume fails ends after 36 h instead of being retried for ever', async () => {
    let now = Date.parse('2026-12-15T10:00:00Z');
    const run = keptRun({ stamps: { limit_kept_at: new Date(now).toISOString() } } as Partial<Run>);
    const account = { id: 'a', name: 'claude-a', state: 'ok', limited_until: null } as Account;
    const expired: { id: string; reason: string }[] = [];
    let tries = 0;
    const sessions = new LimitedSessions({
      idle: () => (expired.length ? [] : [run]),
      account: () => account,
      usable: () => true,
      another: () => null,
      connected: () => true,
      resume: () => {
        tries++;
        return Promise.reject(new Error('node refused the start: no kept session dir for run r1'));
      },
      expire: (r, reason) => void expired.push({ id: r.id, reason }),
      now: () => now,
    });
    // 40 h of ticks every 5 minutes (the retry interval).
    for (let t = 0; t <= 40 * HOUR; t += LIMIT_RESUME_RETRY_MS) {
      await sessions.tick();
      now += LIMIT_RESUME_RETRY_MS;
    }
    expect(tries).toBeGreaterThan(LIMIT_KEEP_MAX_MS / LIMIT_RESUME_RETRY_MS);
    expect(tries).toBeLessThanOrEqual(LIMIT_KEEP_MAX_MS / LIMIT_RESUME_RETRY_MS + 1);
    expect(expired.map((e) => e.id)).toEqual(['r1']);
    expect(expired[0]!.reason).toContain('could not be resumed within 36 h');
  });
});

describe('the 36 h end names what the run waited for (VM-2357)', () => {
  const end = async (opts: { held?: string; connected?: boolean }) => {
    const now = Date.parse('2026-12-17T10:00:00Z');
    const reasons: string[] = [];
    const sessions = new LimitedSessions({
      idle: () => [keptRun({ stamps: { limit_kept_at: new Date(now - LIMIT_KEEP_MAX_MS).toISOString() } } as never)],
      account: () => ({ id: 'a', name: 'claude-a', state: 'ok', limited_until: null }) as Account,
      usable: () => true,
      another: () => null,
      held: () => opts.held ?? null,
      connected: () => opts.connected ?? true,
      resume: () => Promise.resolve(),
      expire: (_r, reason) => void reasons.push(reason),
      now: () => now,
    });
    await sessions.tick();
    return reasons;
  };

  it('no free slot', async () => {
    const held = 'the cluster runs 2 work runs (cluster.max_parallel_runs 2)';
    expect(await end({ held })).toEqual([`usage limit: the kept session could not resume within 36 h: ${held}`]);
  });

  it('a node that is not connected', async () => {
    expect(await end({ connected: false })).toEqual([
      'usage limit: the kept session could not resume within 36 h: its node is not connected',
    ]);
  });
});

it('the tick and a scheduler pass never both resume one run (VM-2357)', async () => {
  let done = () => {};
  let calls = 0;
  const run = keptRun();
  const sessions = new LimitedSessions({
    idle: () => [run],
    account: () => ({ id: 'a', name: 'claude-a', state: 'ok', limited_until: null }) as Account,
    usable: () => true,
    another: () => null,
    connected: () => true,
    resume: () => {
      calls++;
      return new Promise<void>((resolve) => (done = resolve));
    },
    expire: () => undefined,
  });
  const pass = sessions.resume(run);
  expect(sessions.due()).toEqual([]);
  expect(await sessions.tick()).toEqual([]);
  expect(await sessions.resume(run)).toBe(false);
  done();
  expect(await pass).toBe(true);
  expect(calls).toBe(1);
});

describe('the keep is stored on the run (VM-2030)', () => {
  let mdb: MasterDatabase;
  afterEach(() => mdb.close());

  it('a limit keep stamps limit_kept_at; a refused resume leaves it', async () => {
    mdb = memoryDb();
    let now = Date.parse('2026-12-12T11:00:00Z');
    const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
    const project: Project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
    mdb.repos.repos.create({
      provider_access: true,
      project_id: project.id,
      name: 'workspace',
      role: 'workspace',
      remote: 'http://git/a.git',
    } as never);
    const nodeId = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never).id;
    let refuse = false;
    const runs = new RunService({ db: mdb, repos: mdb.repos, events, now: () => now });
    const dispatcher = new NodeRunDispatcher({
      repos: mdb.repos,
      nodes: {
        startRun: () => (refuse ? Promise.reject(new Error('node refused the start')) : Promise.resolve()),
        stopRun: () => Promise.resolve(true),
      },
      runs,
      tokens: new TokenService({ repos: mdb.repos }),
      events,
      redactor: new Redactor(),
    });
    runs.setDispatcher(dispatcher);
    const created = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'claude-opus-5-5',
      effort: 'medium',
      node_id: nodeId,
    } as never) as Run;
    await dispatcher.start(created);
    mdb.repos.runs.update(created.id, {
      status: 'running',
      started_at: '2026-12-12T10:00:00.000Z',
      session_ref: 'S1',
    } as never);
    dispatcher.onExit(nodeId, {
      type: 'run.exit',
      run_id: created.id,
      outcome: 'limited',
      reason: 'usage limit reached (seven_day)',
      exit_code: 1,
      oom: false,
      killed: false,
      at: '2026-12-12T11:00:00.000Z',
      session_kept: true,
    } as never);
    const kept = mdb.repos.runs.get(created.id)! as Run;
    expect(kept.status).toBe('idle');
    expect(kept.stamps.limit_kept_at).toBe('2026-12-12T11:00:00.000Z');

    now += 2 * HOUR;
    refuse = true;
    await expect(runs.resumeLimited(kept, 'The usage limit reset; continue.', 'system')).rejects.toThrow();
    const after = mdb.repos.runs.get(created.id)! as Run;
    expect(after.status).toBe('idle');
    expect(after.stamps.limit_kept_at).toBe('2026-12-12T11:00:00.000Z');
  });
});
