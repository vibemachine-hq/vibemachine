// A run kept on a usage limit takes its turn for a free slot (VM-2357, found by bug hunt VM-2222). Since VM-2035 it
// resumes only when cluster.max_parallel_runs leaves room, asked once a minute, while the scheduler fills a free slot
// 1 to 5 s after a run ended: it waited for hours, often until its 36 h were over. SPEC §7: slots go by priority, then
// to the project that ran least recently; the kept run goes before its own project's new runs.
import { randomBytes } from 'node:crypto';
import { resolveConfig, type Account, type ConfigOverrides, type Project, type Run } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { AccountService } from '../accounts/index.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { LaneService } from '../lanes/index.js';
import { LIMIT_KEEP_MAX_MS, LimitedSessions } from '../runs/limit-resume.js';
import { selectMode } from '../runs/mode.js';
import { RunService } from '../runs/service.js';
import { Scheduler, streakMs } from './service.js';
import { SecretVault } from '../secrets/vault.js';
import { TaskService } from '../tasks/index.js';
import { memoryDb } from '../../test/db.js';

const T0 = Date.parse('2026-12-22T08:00:00.000Z');
const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
/** The five-hour window of the only account resets here, two hours after the start. */
const RESET = T0 + 2 * HOUR + 30 * SEC;

let mdb: MasterDatabase;
let runs: RunService;
let accounts: AccountService;
let account: Account;
let scheduler: Scheduler;
let limited: LimitedSessions;
let now: number;
const iso = () => new Date(now).toISOString();
const get = (id: string) => mdb.repos.runs.get(id) as Run;

beforeEach(() => {
  now = T0;
  mdb = memoryDb(T0);
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction, now: () => now });
  const vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  vault.put({ name: 'CLAUDE_SETUP_TOKEN', value: 'sk-ant-oat01-abcdef' }); // secret-scan: allow (fake)
  accounts = new AccountService({ db: mdb, repos: mdb.repos, vault, events, now: () => now });
  account = accounts.create({ provider: 'claude', name: 'c', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' }, 'o');
  const n = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
  mdb.repos.nodes.update(n.id, { status: 'ready', capacity: { ...n.capacity, max_runs: 8 } } as never);
  const configOf = (p: Project) =>
    resolveConfig({
      global: (mdb.repos.config.get()?.data ?? {}) as ConfigOverrides,
      project: (mdb.repos.projects.get(p.id)?.config_overrides ?? {}) as ConfigOverrides,
    }).config;
  const lanes = new LaneService({ db: mdb, events, config: configOf });
  const laneScope = (projectId: string, l: string | null) => lanes.scope(projectId, l);
  const tasks = () => new TaskService({ db: mdb, laneScope });
  const choose = (p: Project, config: never) =>
    selectMode({ repos: mdb.repos, tasks: tasks() }, p.id, config, null, now);
  runs = new RunService({
    db: mdb,
    repos: mdb.repos,
    accounts,
    events,
    now: () => now,
    connectedNodes: () => mdb.repos.nodes.list(),
    selectMode: choose as never,
  });
  runs.setDispatcher({
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(true),
    resume: () => Promise.resolve(),
  } as never);
  scheduler = new Scheduler({
    repos: mdb.repos,
    runs,
    selectMode: choose as never,
    lanes: {
      open: (id) => lanes.openLanes(id),
      hasDevWork: (id, l) => tasks().next(id, 'dev', { lane: l }).task !== null,
    },
    kept: { due: () => limited.due(), resume: (run) => limited.resume(run) },
    now: () => now,
  });
  // As app.ts wires it.
  const query = (run: Run) => ({
    provider: run.provider,
    projectId: run.project_id,
    nodeId: run.node_id ?? '',
    mode: run.mode,
  });
  limited = new LimitedSessions({
    idle: () => mdb.repos.runs.list({ status: 'idle' }) as Run[],
    account: (id) => mdb.repos.accounts.get(id),
    usable: (a, run) => accounts.usable(a, query(run) as never),
    another: (run) => accounts.select(query(run) as never) ?? null,
    held: (run) => runs.resumeHold(run),
    connected: () => true,
    resume: async (run, message, moveTo) => void (await runs.resumeLimited(run, message, 'system', moveTo)),
    expire: async (run, reason) => void (await runs.endLimitKept(run, reason, 'system')),
    now: () => now,
  });
});
afterEach(() => mdb.close());

const project = (slug: string, workflow: object = {}) => {
  const p = mdb.repos.projects.create({ slug, name: slug, config_overrides: { workflow } } as never) as Project;
  for (let i = 0; i < 30; i++)
    mdb.repos.tasks.create({ project_id: p.id, title: `work ${i}`, status: 'ready' } as never);
  return p;
};

/** A pass; every run it started (or a resume) is at work on a task of its own at once. */
async function pass() {
  await scheduler.tick();
  atWork();
}
function atWork() {
  for (const status of ['queued', 'starting'] as const) {
    for (const r of mdb.repos.runs.list({ status }) as Run[]) {
      let ids = r.task_ids;
      if (!ids.length) {
        const t = mdb.repos.tasks.list(r.project_id, { status: 'ready' })[0]!;
        mdb.repos.tasks.update(t.id, { status: 'in_progress' });
        ids = [t.id];
      }
      mdb.repos.runs.update(r.id, {
        status: 'running',
        started_at: iso(),
        session_ref: `s-${r.id}`,
        task_ids: ids,
      } as never);
    }
  }
}

/** The runs at work hit the usage limit after 20 min; their sessions are kept on the node (VM-1677). */
async function hitLimit(): Promise<Run[]> {
  await pass();
  now += 15 * SEC;
  await pass();
  const working = mdb.repos.runs.list({ status: 'running' }) as Run[];
  expect(working).toHaveLength(2);
  now += 20 * MIN;
  mdb.repos.accounts.update(account.id, { state: 'limited', limited_until: new Date(RESET).toISOString() } as never);
  for (const r of working) runs.idle(r, 'usage limit (five_hour) — the session is kept', 'node', { limitKept: true });
  now = RESET;
  return working.map((r) => get(r.id));
}

/**
 * The hours after the reset as the app runs them: the scheduler's ticks at :15 and one second after a run's end, the kept
 * sessions' tick every full minute; a run works 4 h (shorter
 * runs give the same result, only more ticks). Minutes in which nothing can change (no run started or ended for
 * two minutes, none due, the kept sessions' 36 h not over) are left out. Returns when each kept session went on (hours
 * after the reset; null = not within 37 h).
 */
async function afterReset(kept: Run[]) {
  const back = new Map<string, number>();
  const seen = () => {
    for (const k of kept) if (!back.has(k.id) && get(k.id).status === 'running') back.set(k.id, (now - RESET) / HOUR);
  };
  const running = () => mdb.repos.runs.list({ status: 'running' }) as Run[];
  const due = (r: Run) => Date.parse(r.started_at!) + 4 * HOUR;
  const keptUntil = Math.min(...kept.map((k) => Date.parse(k.stamps!.limit_kept_at!))) + LIMIT_KEEP_MAX_MS;
  let last = '';
  let quiet = 0;
  for (let minute = 0; minute < 37 * 60 && back.size < kept.length; minute++) {
    now = RESET + minute * MIN + 15 * SEC; // :45
    await pass();
    now += 15 * SEC; // :00
    await limited.tick();
    atWork();
    seen();
    now += 25 * SEC; // :25
    for (const r of running()) {
      if (now < due(r)) continue;
      for (const id of r.task_ids) mdb.repos.tasks.update(id, { status: 'done' });
      runs.end(r, 'succeeded', 'done', 'node');
      now += SEC;
      await pass();
    }
    const active = running();
    const ids = active.map((r) => r.id).join();
    quiet = ids === last ? quiet + 1 : 0;
    last = ids;
    if (quiet < 2) continue;
    const next = Math.min(...active.map(due), keptUntil > now ? keptUntil : Infinity);
    minute = Math.max(minute, Math.floor((next - RESET) / MIN) - 2);
  }
  return kept.map((k) => ({ run: get(k.id), hours: back.get(k.id) ?? null }));
}
const story = (r: { run: Run; hours: number | null }) =>
  `${mdb.repos.projects.get(r.run.project_id)!.slug}: ${r.run.status}${r.run.reason ? ` (${r.run.reason})` : ''}, waited ${r.hours ?? '> 36'} h; ` +
  `runs since the reset: ${mdb.repos.projects
    .list()
    .map(
      (p) =>
        `${p.slug} ${mdb.repos.runs.list({ project_id: p.id }).filter((x) => Date.parse(x.started_at!) >= RESET).length}`,
    )
    .join(', ')}`;

it('three projects, two slots (direct mode, defaults): both kept sessions go on soon after the reset', async () => {
  for (const slug of ['a', 'b', 'c']) project(slug);
  const kept = await hitLimit();
  for (const r of await afterReset(kept)) expect(r.hours ?? 99, story(r)).toBeLessThan(6);
});

it('one project in parallel mode, two slots: its own new runs do not keep its kept session waiting', async () => {
  project('a', { mode: 'parallel' });
  const kept = await hitLimit();
  for (const r of await afterReset(kept)) expect(r.hours ?? 99, story(r)).toBeLessThan(6);
});

it('control: with a third slot both kept sessions go on within two minutes of the reset', async () => {
  for (const slug of ['a', 'b', 'c']) project(slug);
  const kept = await hitLimit();
  mdb.repos.config.put({ cluster: { max_parallel_runs: 3 } } as never);
  for (const r of await afterReset(kept)) expect(r.hours ?? 99, story(r)).toBeLessThan(2 / 60);
});

it('while the account is still limited its kept runs hold no slot', async () => {
  for (const slug of ['a', 'b']) project(slug);
  await hitLimit();
  now = RESET - HOUR;
  accounts.create({ provider: 'codex', name: 'x', kind: 'api_key', secret: 'CLAUDE_SETUP_TOKEN' }, 'o');
  const other = { limits: { on_limit: 'fallback' } };
  const c = mdb.repos.projects.create({ slug: 'c', name: 'c', config_overrides: other } as never) as Project;
  mdb.repos.tasks.create({ project_id: c.id, title: 'work', status: 'ready' } as never);
  expect(limited.due()).toEqual([]);
  const pass = await scheduler.tick();
  expect(pass.resumed).toBeUndefined();
  expect(
    pass.started.map((s) => s.project),
    JSON.stringify(pass),
  ).toEqual(['c']);
});

it('one free slot: the better project priority goes first, then the kept run', async () => {
  for (const slug of ['a', 'b']) project(slug);
  const kept = await hitLimit();
  const first = project('c');
  mdb.repos.projects.update(first.id, { priority: 0 } as never);
  for (const k of kept) mdb.repos.projects.update(k.project_id, { priority: 1 } as never);
  mdb.repos.config.put({ cluster: { max_parallel_runs: 1 } } as never);
  const pass = await scheduler.tick();
  expect(pass.started.map((s) => s.project)).toEqual(['c']);
  expect(pass.resumed).toBeUndefined();
  runs.end(get(pass.started[0]!.run), 'succeeded', 'done', 'node');
  mdb.repos.projects.update(first.id, { priority: 2 } as never);
  const next = await scheduler.tick();
  expect(next.started).toEqual([]);
  expect(next.resumed).toHaveLength(1);
  expect(kept.map((k) => k.id)).toContain(next.resumed![0]!.run);
});

it.each(['idle', 'running'])(
  'waits while the owner has another run of its project taken over (%s), and goes on after the release (VM-2952)',
  async (status) => {
    const p = project('a', { mode: 'parallel', max_dev_runs: 2 });
    const [taken, kept] = (await hitLimit()) as [Run, Run];
    mdb.repos.accounts.update(account.id, { state: 'ok', limited_until: null } as never);
    mdb.repos.runs.update(taken.id, { takeover: true, status } as never);
    expect(limited.due().map((r) => r.id)).toEqual([kept.id]);
    expect(await scheduler.tick()).toMatchObject({ started: [] });
    expect(await limited.tick()).toEqual([]);
    expect(get(kept.id).status).toBe('idle');
    expect(runs.resumeHold(kept)).toMatch(/the owner took over dev run/);
    await expect(runs.resumeLimited(kept, 'go on', 'system')).rejects.toMatchObject({ statusCode: 409 });
    // A pipeline agent step's run is no run of the loop.
    expect(runs.resumeHold({ ...kept, pipeline_step: {} as never })).toBeNull();
    const line = scheduler.status().projects.find((x) => x.project_id === p.id)!.reason;
    expect(line).toContain('the owner took over a run');
    expect(line).toContain('waits to resume after its usage limit');
    runs.end(get(taken.id), 'stopped', 'released', 'owner');
    expect((await scheduler.tick()).resumed?.map((r) => r.run)).toEqual([kept.id]);
  },
);

it('the 36 h go on during a takeover: the kept run ends with it as the reason (VM-2952)', async () => {
  project('a', { mode: 'parallel', max_dev_runs: 2 });
  const [taken, kept] = (await hitLimit()) as [Run, Run];
  mdb.repos.runs.update(taken.id, { takeover: true } as never);
  now = Date.parse(kept.stamps!.limit_kept_at!) + LIMIT_KEEP_MAX_MS;
  await limited.tick();
  expect(get(kept.id)).toMatchObject({ status: 'limited', reason: expect.stringContaining('the owner took over') });
  expect(get(taken.id).status).toBe('idle');
});

it('a kept run uses up no slice while it waits', () => {
  const at = (h: number) => new Date(T0 + h * HOUR).toISOString();
  const run = {
    started_at: at(0),
    created_at: at(0),
    ended_at: null,
    status: 'idle',
    stamps: { limit_kept_at: at(1) },
  };
  expect(streakMs([run as never], T0 + 5 * HOUR)).toBe(0);
  expect(streakMs([{ ...run, status: 'running' } as never], T0 + 5 * HOUR)).toBe(5 * HOUR);
});
