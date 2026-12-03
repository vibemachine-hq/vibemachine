import { Account, Device, InboxItem, Memory, Node, Run } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../../test/db.js';
import { freeAccountColor } from './accounts.js';
import type { MasterDatabase, ProjectRecord } from '../index.js';

let mdb: MasterDatabase;
let project: ProjectRecord;
beforeEach(() => {
  mdb = memoryDb();
  project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
});
afterEach(() => mdb.close());

describe('inbox', () => {
  it('creates, lists, answers and deletes items; JSON fields round-trip', () => {
    const { inbox, tasks } = mdb.repos;
    const task = tasks.create({ project_id: project.id, title: 'T' });
    const item = inbox.create({
      project_id: project.id,
      type: 'question',
      title: 'Which DB?',
      options: [
        { key: 'a', label: 'SQLite', description: 'embedded' },
        { key: 'b', label: 'Postgres' },
      ],
      default_option: 'a',
      blocking: true,
      task_ids: [task.id],
      created_by: 'run:x',
    });
    expect(InboxItem.parse(item)).toEqual(item);
    expect(item).toMatchObject({ status: 'open', urgency: 'normal', answer: null, thread: [], gate: null });
    const global = inbox.create({ type: 'node', title: 'Node down', urgency: 'urgent' });
    expect(global.project_id).toBeNull();

    expect(inbox.list().map((i) => i.id)).toEqual([global.id, item.id]);
    expect(inbox.list({ project_id: null }).map((i) => i.id)).toEqual([global.id]);
    expect(inbox.list({ project_id: project.id }).map((i) => i.id)).toEqual([item.id]);
    expect(inbox.list({ urgency: 'urgent', type: 'node' })).toHaveLength(1);
    expect(inbox.list({ created_by: 'run:x' })).toHaveLength(1);

    const answer = { option: 'a', text: 'go', by: 'owner', at: '2026-11-24T12:00:00.000Z' };
    const thread = [{ by: 'owner', text: 'why?', at: '2026-11-24T11:00:00.000Z' }];
    expect(inbox.update(item.id, { status: 'answered', answer, thread })).toMatchObject({ answer, thread });
    expect(inbox.get(item.id)?.answer).toEqual(answer);
    expect(inbox.list({ status: 'open' }).map((i) => i.id)).toEqual([global.id]);
    expect(inbox.delete(item.id)).toBe(true);
    expect(inbox.get(item.id)).toBeUndefined();
  });

  it('keeps the item when its run is deleted', () => {
    const run = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'e',
    });
    const item = mdb.repos.inbox.create({ project_id: project.id, type: 'limit', title: 'Limited', run_id: run.id });
    mdb.repos.runs.delete(run.id);
    expect(mdb.repos.inbox.get(item.id)?.run_id).toBeNull();
  });
});

describe('runs', () => {
  it('creates queued runs and round-trips usage, branches and commits', () => {
    const { runs } = mdb.repos;
    const run = runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'opus',
      effort: 'medium',
    });
    expect(Run.parse(run)).toBeTruthy();
    expect(run).toMatchObject({
      status: 'queued',
      usage: { input: 0, output: 0, cache_read: 0, cache_write: 0, cost_usd: 0 },
      branches: {},
      commits: [],
      progress: false,
      takeover: false,
      task_ids: [],
    });
    const patch = {
      status: 'succeeded' as const,
      usage: { input: 10, output: 20, cache_read: 3, cache_write: 4, cost_usd: 0.125 },
      branches: { repo: 'vibem/run-1' },
      commits: [{ repo: 'repo', sha: 'abc123', message: 'feat: x' }],
      progress: true,
      ended_at: '2026-11-24T13:00:00.000Z',
    };
    expect(runs.update(run.id, patch)).toMatchObject(patch);
    expect(runs.get(run.id)).toMatchObject(patch);

    const test = runs.create({ project_id: project.id, mode: 'test', provider: 'codex', model: 'gpt', effort: 'low' });
    expect(runs.list().map((r) => r.id)).toEqual([test.id, run.id]);
    expect(runs.list({ mode: 'test' }).map((r) => r.id)).toEqual([test.id]);
    expect(runs.list({ status: 'succeeded' }).map((r) => r.id)).toEqual([run.id]);
    expect(runs.list({ since: test.created_at }).map((r) => r.id)).toEqual([test.id]);
    expect(runs.list({ limit: 1 })).toHaveLength(1);
    expect(runs.delete(run.id)).toBe(true);
  });

  it('nulls node/account references when they are deleted', () => {
    const { runs, nodes, accounts } = mdb.repos;
    const node = nodes.create({ name: 'pi', arch: 'arm64' });
    const account = accounts.create({ provider: 'claude', name: 'claude-main', kind: 'subscription' });
    const run = runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'e',
      node_id: node.id,
      account_id: account.id,
    });
    nodes.delete(node.id);
    accounts.delete(account.id);
    expect(runs.get(run.id)).toMatchObject({ node_id: null, account_id: null });
  });
});

describe('nodes and devices', () => {
  it('CRUD with capacity defaults, JSON fields and devices', () => {
    const { nodes, devices } = mdb.repos;
    const node = nodes.create({ name: 'pi5', arch: 'arm64', labels: { gpu: 'none' }, capacity: { max_runs: 2 } });
    expect(Node.parse(node)).toEqual(node);
    expect(node.capacity).toEqual({ max_runs: 2, min_free_ram_mb: 1024, max_temp_c: 80 });
    // Rows from before task VM-187 still store the legacy cpu_limit / mem_limit_mb: they are not shown any more.
    nodes.update(node.id, { capacity: { ...node.capacity, cpu_limit: 2, mem_limit_mb: 3072 } as never });
    expect(nodes.get(node.id)!.capacity).toEqual({ max_runs: 2, min_free_ram_mb: 1024, max_temp_c: 80 });
    expect(nodes.list()[0]!.capacity).not.toHaveProperty('cpu_limit');
    expect(node).toMatchObject({ status: 'ready', devices: [], last_heartbeat: null, taints: [] });

    const heartbeat = { at: '2026-11-24T10:00:00.000Z', cpu: 12.5, load: [0.1, 0.2, 0.3], extra: { x: 1 } };
    expect(nodes.update(node.id, { last_heartbeat: heartbeat, taints: ['gpu=no:NoSchedule'] })).toMatchObject({
      last_heartbeat: heartbeat,
      taints: ['gpu=no:NoSchedule'],
    });

    const dev = devices.create({
      node_id: node.id,
      kind: 'usb',
      match: { vendor: '0781', product: '5583', serial: 'X1' },
      label: 'sd-reader',
    });
    expect(Device.parse(dev)).toEqual(dev);
    expect(dev).toMatchObject({ connected: false, expose: false, protect: 'none', lock_run_id: null });
    expect(devices.update(dev.id, { expose: true, protect: 'no-format', connected: true })).toMatchObject({
      expose: true,
      protect: 'no-format',
      connected: true,
    });
    expect(nodes.get(node.id)?.devices.map((d) => d.label)).toEqual(['sd-reader']);
    expect(nodes.getByName('pi5')?.id).toBe(node.id);
    const other = nodes.create({ name: 'x86', arch: 'amd64' });
    expect(nodes.list().map((n) => [n.name, n.devices.length])).toEqual([
      ['pi5', 1],
      ['x86', 0],
    ]);
    expect(devices.list(node.id)).toHaveLength(1);
    expect(() => nodes.create({ name: 'pi5', arch: 'arm64' })).toThrow(/UNIQUE/);

    // A device lock on a run is released when the run disappears.
    const run = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'e',
    });
    devices.update(dev.id, { lock_run_id: run.id });
    mdb.repos.runs.delete(run.id);
    expect(devices.get(dev.id)?.lock_run_id).toBeNull();

    // Deleting the node removes its devices.
    expect(nodes.delete(node.id)).toBe(true);
    expect(devices.get(dev.id)).toBeUndefined();
    expect(devices.delete(dev.id)).toBe(false);
    expect(nodes.list().map((n) => n.id)).toEqual([other.id]);
  });
});

describe('accounts', () => {
  it('a new account takes the first unused colour; all taken = the least used (task VM-348)', () => {
    const { accounts } = mdb.repos;
    const a = accounts.create({ provider: 'claude', name: 'a', kind: 'subscription' });
    const b = accounts.create({ provider: 'claude', name: 'b', kind: 'subscription' });
    expect([a.color, b.color]).toEqual([0, 1]);
    accounts.delete(a.id);
    expect(accounts.create({ provider: 'claude', name: 'c', kind: 'subscription' }).color).toBe(0);
    expect(accounts.create({ provider: 'claude', name: 'd', kind: 'subscription', color: 40 }).color).toBe(40);
    expect(accounts.create({ provider: 'claude', name: 'e', kind: 'subscription' }).color).toBe(2);
    expect(accounts.update(b.id, { color: 7 })?.color).toBe(7);
    expect(freeAccountColor(Array.from({ length: 64 }, (_, i) => i))).toBe(0);
    expect(freeAccountColor([...Array.from({ length: 64 }, (_, i) => i), 0, 1, 2])).toBe(3);
  });

  it('CRUD with usage windows and JSON arrays', () => {
    const { accounts } = mdb.repos;
    const a = accounts.create({ provider: 'claude', name: 'claude-main', kind: 'subscription', priority: 1 });
    expect(Account.parse(a)).toEqual(a);
    expect(a).toMatchObject({ state: 'ok', nodes: [], allowed_projects: [], limited_until: null });
    expect(a.usage_windows.five_hour).toMatchObject({ runs: 0, window_start: null });
    const b = accounts.create({ provider: 'codex', name: 'codex-main', kind: 'api_key' });
    expect(accounts.list().map((x) => x.name)).toEqual(['codex-main', 'claude-main']);
    expect(accounts.list({ provider: 'claude' })).toHaveLength(1);
    const windows = {
      five_hour: {
        window_start: '2026-11-24T10:00:00.000Z',
        input: 1,
        output: 2,
        cache_read: 0,
        cache_write: 0,
        cost_usd: 0.5,
        runs: 1,
      },
      weekly: a.usage_windows.weekly,
    };
    expect(
      accounts.update(a.id, {
        state: 'limited',
        limited_until: '2026-11-24T15:00:00.000Z',
        nodes: ['n1'],
        allowed_projects: [project.id],
        usage_windows: windows,
      }),
    ).toMatchObject({ state: 'limited', nodes: ['n1'], allowed_projects: [project.id], usage_windows: windows });
    expect(accounts.getByName('codex-main')).toEqual(b);
    expect(() => accounts.create({ provider: 'codex', name: 'codex-main', kind: 'api_key' })).toThrow(/UNIQUE/);
    expect(accounts.delete(b.id)).toBe(true);
    expect(accounts.get(b.id)).toBeUndefined();
  });
});

describe('memory', () => {
  it('CRUD, tag filter, supersede chain', () => {
    const { memory } = mdb.repos;
    const d1 = memory.create({
      project_id: project.id,
      kind: 'decision',
      title: 'Use SQLite',
      body: 'why: simple',
      tags: ['db', 'adr'],
      source: 'agent',
    });
    expect(Memory.parse(d1)).toEqual(d1);
    const d2 = memory.create({
      project_id: project.id,
      kind: 'decision',
      title: 'Use WAL',
      tags: ['db'],
      source: 'owner',
    });
    memory.create({ project_id: project.id, kind: 'note', title: 'misc', source: 'controller' });
    expect(memory.update(d1.id, { superseded_by: d2.id, tags: ['db', 'adr', 'old'] })).toMatchObject({
      superseded_by: d2.id,
      tags: ['db', 'adr', 'old'],
    });
    expect(memory.list(project.id).map((m) => m.title)).toEqual(['misc', 'Use WAL', 'Use SQLite']);
    expect(memory.list(project.id, { kind: 'decision', tag: 'db' })).toHaveLength(2);
    expect(memory.list(project.id, { tag: 'adr' }).map((m) => m.id)).toEqual([d1.id]);
    expect(memory.list(project.id, { kind: 'decision', current_only: true }).map((m) => m.id)).toEqual([d2.id]);
    expect(memory.delete(d2.id)).toBe(true);
    expect(memory.get(d1.id)?.superseded_by).toBeNull();
  });
});
