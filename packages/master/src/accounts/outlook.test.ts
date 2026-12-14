// Limit pacing, part 1 (task VM-1808): the 5-hour room check reserves what runs in flight on an account are still
// expected to spend, and each subscription window gets an outlook — room after the runs in flight, the expected cost
// of the ready queue by task size, runs left and whether the queue fits before the reset. A simulated window on fakes.
import { randomBytes } from 'node:crypto';
import type { Project, Run, TaskSize } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { SecretVault } from '../secrets/vault.js';
import { AccountHistory, windowOutlook } from './history.js';
import { AccountService } from './service.js';

const NOW = Date.parse('2026-12-10T16:00:00.000Z');
const H = 3_600_000;
const iso = (t: number) => new Date(t).toISOString();
let mdb: MasterDatabase;
let vault: SecretVault;
let svc: AccountService;
let project: Project;

beforeEach(() => {
  mdb = memoryDb();
  vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  svc = new AccountService({ db: mdb, repos: mdb.repos, vault, events, now: () => NOW });
  project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
});
afterEach(() => mdb.close());

function account(name: string) {
  const secret = `TOKEN_${name.toUpperCase().replace(/-/g, '_')}`;
  vault.put({ name: secret, value: 'sk-ant-oat01-abcdef' }); // secret-scan: allow (fake)
  return svc.create({ provider: 'claude', name, kind: 'subscription', secret }, 'owner');
}

/** The account's 5 h window at `utilization` with $`spent` counted in it: capacity = spent / utilization. */
function window(id: string, utilization: number, spent: number) {
  const a = svc.load(id);
  mdb.repos.accounts.update(id, {
    provider_limits: {
      windows: [{ name: 'five_hour', utilization, resets_at: iso(NOW + H), status: null, window_minutes: null }],
      updated_at: iso(NOW),
    },
    usage_windows: {
      ...a.usage_windows,
      five_hour: { ...a.usage_windows.five_hour, window_start: iso(NOW - 4 * H), cost_usd: spent },
    },
  });
}

function run(accountId: string | null, status: Run['status'] = 'running', cost = 0, taskId?: string): Run {
  const r = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status,
    ...(accountId ? { account_id: accountId } : {}),
    ...(taskId ? { task_ids: [taskId] } : {}),
  } as never);
  if (cost || status === 'succeeded') {
    mdb.repos.runs.update(r.id, {
      ...(status === 'succeeded' ? { ended_at: iso(NOW - H) } : {}),
      usage: { ...r.usage, cost_usd: cost },
    } as never);
  }
  return mdb.repos.runs.get(r.id) as Run;
}

const task = (size: TaskSize, status: 'ready' | 'done' = 'ready') =>
  mdb.repos.tasks.create({ project_id: project.id, title: `${size} task`, size, status });

const q = () => ({ provider: 'claude' as const, projectId: project.id, nodeId: 'n1', mode: 'dev' as const });

/** Past dev runs of about $3 (median). */
function history() {
  for (const cost of [2.5, 3, 3.5]) run(null, 'succeeded', cost);
}

describe('the room check reserves runs in flight (VM-1808)', () => {
  it('a window with room for one run does not take a third while two are running on it', () => {
    const acc = account('claude-a');
    window(acc.id, 0.5, 5); // capacity $10, $5 left
    history();
    expect(svc.select(q())?.id).toBe(acc.id); // the first run fits
    run(acc.id); // started, nothing spent yet: $3 reserved, $2 left
    expect(svc.select(q())).toBeUndefined();
    expect(svc.inFlightUsd(acc.id)).toBe(3);
  });

  it('what a run has spent comes off its reservation; sleeping and ended runs reserve nothing', () => {
    const acc = account('claude-a');
    window(acc.id, 0.5, 5);
    history();
    run(acc.id, 'running', 2.5); // $0.50 still to come
    run(acc.id, 'idle');
    run(acc.id, 'succeeded', 3); // ended (it also joins the cost history: median still $3)
    expect(svc.inFlightUsd(acc.id)).toBeCloseTo(0.5);
    expect(svc.select(q())?.id).toBe(acc.id); // $4.50 left ≥ $3
  });

  it('a second account takes the run the first one has no room for', () => {
    const a = account('claude-a');
    const b = account('claude-b');
    window(a.id, 0.5, 5);
    window(b.id, 0.1, 1); // capacity $10, $9 left
    history();
    run(a.id);
    expect(svc.select(q())?.id).toBe(b.id);
  });
});

describe('window outlook (VM-1808)', () => {
  it('prices the ready queue by task size: past runs per size, else the run median × S ½ / M 1 / L 2', () => {
    const acc = account('claude-a');
    history();
    task('S');
    task('M');
    task('L');
    expect(svc.outlookInputs(acc)).toEqual({ in_flight_usd: 0, queue_usd: 1.5 + 3 + 6, queue_tasks: 3, run_usd: 3 });
    // Three past L runs of $9 price L tasks by themselves.
    for (let i = 0; i < 3; i++) run(null, 'succeeded', 9, task('L', 'done').id);
    expect(svc.expectedTaskCost(project.id, 'L')).toBe(9);
    // Paused projects wait: their queue does not count.
    mdb.repos.projects.update(project.id, { status: 'paused' } as never);
    expect(svc.outlookInputs(acc)).toMatchObject({ queue_usd: 0, queue_tasks: 0 });
  });

  it('room after runs in flight, runs left, and whether the queue fits before the reset', () => {
    const inputs = { in_flight_usd: 3, queue_usd: 6, queue_tasks: 2, run_usd: 3 };
    expect(windowOutlook(10, 0.5, inputs)).toEqual({
      room_usd: 2,
      in_flight_usd: 3,
      queue_usd: 6,
      queue_tasks: 2,
      runs_left: 0,
      queue_fits: false,
    });
    expect(windowOutlook(100, 0.2, inputs)).toMatchObject({ room_usd: 77, runs_left: 25, queue_fits: true });
    // Over the limit: no room, never negative.
    expect(windowOutlook(10, 1.2, inputs)).toMatchObject({ room_usd: 0, runs_left: 0 });
    // Nothing known yet.
    expect(windowOutlook(null, 0.5, inputs)).toBeNull();
    expect(windowOutlook(10, null, inputs)).toBeNull();
    expect(windowOutlook(10, 0.5, { ...inputs, queue_usd: null, run_usd: null })).toMatchObject({
      queue_fits: null,
      runs_left: null,
    });
  });

  it('GET /usage/accounts windows carry the outlook of subscription accounts', () => {
    const acc = account('claude-a');
    window(acc.id, 0.5, 5);
    history();
    run(acc.id);
    task('M');
    const report = new AccountHistory({
      repos: mdb.repos,
      now: () => NOW,
      outlook: (a) => svc.outlookInputs(a),
    }).report();
    const five = report.accounts[0]!.windows.find((w) => w.key === 'five_hour')!;
    expect(five.capacity_usd).toBe(10);
    expect(five.outlook).toEqual({
      room_usd: 2,
      in_flight_usd: 3,
      queue_usd: 3,
      queue_tasks: 1,
      runs_left: 0,
      queue_fits: false,
    });
    // Without the dependency (or a capacity) there is no outlook.
    const plain = new AccountHistory({ repos: mdb.repos, now: () => NOW }).report();
    expect(plain.accounts[0]!.windows[0]).not.toHaveProperty('outlook');
  });
});

describe('limit pacing: which windows are tight (VM-1809)', () => {
  it('a window forecast to run out before its reset paces the project; one with room to last does not', () => {
    const a = account('claude-a');
    window(a.id, 0.5, 5); // 4 h in at 50 %: runs out in 4 h, the reset is in 1 h
    expect(svc.pacing(project.id)).toBeNull();
    window(a.id, 0.9, 9); // 4 h in at 90 %: runs out in about 27 minutes
    const p = svc.pacing(project.id)!;
    expect(p).toMatchObject({ account: 'claude-a', window: 'five_hour', resets_at: iso(NOW + H) });
    expect(Date.parse(p.exhaust_at)).toBeCloseTo(NOW + (0.1 * 4 * H) / 0.9, -4);
    expect(p.reason).toBe(
      'limit pacing: claude-a 5h window runs out about 2026-12-10 16:26Z, before its reset at 2026-12-10 17:00Z',
    );
  });

  it('paces only while every usable account is tight: a second account with room, or an API key, lifts it', () => {
    const a = account('claude-a');
    window(a.id, 0.9, 9);
    const b = account('claude-b');
    window(b.id, 0.2, 2);
    expect(svc.pacing(project.id)).toBeNull();
    window(b.id, 0.95, 9.5);
    expect(svc.pacing(project.id)?.account).toBe('claude-a');
    // An account at its limit is the limit policy's, not pacing's: the other one decides.
    mdb.repos.accounts.update(a.id, { state: 'limited', limited_until: iso(NOW + H) } as never);
    expect(svc.pacing(project.id)?.account).toBe('claude-b');
    // Switched off by the owner: not counted.
    svc.update(svc.load(b.id), { enabled: false }, 'owner');
    expect(svc.pacing(project.id)).toBeNull();
    vault.put({ name: 'ANTHROPIC_KEY', value: 'sk-ant-api03-abcdef' }); // secret-scan: allow (fake)
    svc.update(svc.load(b.id), { enabled: true }, 'owner');
    svc.create({ provider: 'claude', name: 'claude-api', kind: 'api_key', secret: 'ANTHROPIC_KEY' }, 'owner');
    expect(svc.pacing(project.id)).toBeNull();
  });
});
