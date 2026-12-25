// Node auto-update, part C (task VM-440): when a node is updated, how success and failure end, with a real in-memory
// database and a fake node channel.
import { PROTOCOL_VERSION, TEST_NODE_LABEL, type Job } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../db/index.js';
import { memoryDb } from '../../test/db.js';
import { autoUpdateState, withUpdateJob } from './auto-update.js';
import { AUTO_UPDATE_PENDING_MS, AUTO_UPDATE_RETRY_MS, NodeAutoUpdater, autoUpdateKey } from './auto-updater.js';
import type { ProtocolMismatch } from './service.js';

const C_OLD = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const C_NEW = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const IMAGE = `ghcr.io/vibemachine-hq/vibemachine:v0.4.0@sha256:${'b'.repeat(64)}`;
const TZ = 'UTC';
// Wednesday 2026-12-02 03:00 UTC.
const T0 = Date.parse('2026-12-02T03:00:00.000Z');

let mdb: MasterDatabase;
let now: number;
let live: Map<string, { commit: string | null }>;
let refused: Map<string, ProtocolMismatch>;
let calls: { nodeId: string; input: Record<string, unknown> }[];
let answer: () => Promise<unknown>;
let events: { type: string; summary: string }[];
let updater: NodeAutoUpdater;

beforeEach(() => {
  mdb = memoryDb();
  now = T0;
  live = new Map();
  refused = new Map();
  calls = [];
  events = [];
  answer = () => Promise.resolve({ container: 'vibem-node', from_image: 'a', to_image: IMAGE, helper: 'h' });
  updater = new NodeAutoUpdater({
    repos: mdb.repos,
    nodes: {
      liveBuild: (id) => live.get(id) ?? null,
      connected: (id) => live.has(id),
      mismatchOf: (id) => refused.get(id) ?? null,
      selfUpdate: (nodeId, input) => {
        calls.push({ nodeId, input: input as unknown as Record<string, unknown> });
        return answer() as never;
      },
    },
    build: () => ({ version: '0.4.0', commit: C_NEW, dirty: false, release: false, image: IMAGE }),
    events: { publish: (e) => (events.push({ type: e.type, summary: e.summary ?? '' }), undefined as never) },
    now: () => now,
  });
});
afterEach(() => mdb.close());

function node(name: string, settings: Record<string, unknown> = { 'maintenance.auto_update': 'latest' }) {
  const n = mdb.repos.nodes.create({ name, arch: 'arm64' });
  mdb.repos.nodes.update(n.id, { settings: settings as never, vibem_version: '0.4.0' });
  live.set(n.id, { commit: C_OLD });
  return n;
}
const status = (id: string) => mdb.repos.nodes.get(id)!.status;
const healthOpen = (id: string) =>
  mdb.repos.inbox.list({}).filter((i) => i.dedup_key === autoUpdateKey(id) && i.status === 'open');

describe('NodeAutoUpdater (VM-440)', () => {
  it('updates an idle node in its window: cordoned, node.self_update of the published image (anonymous), then back on the target', async () => {
    const n = node('pi');
    await updater.tick(TZ);
    expect(calls).toEqual([{ nodeId: n.id, input: { image: IMAGE, registry: null, username: null, password: null } }]);
    expect(status(n.id)).toBe('cordoned');
    expect(updater.pendingOf(n.id)).toMatchObject({ version: '0.4.0', commit: C_NEW });
    expect(events.map((e) => e.type)).toEqual(['node.auto_update.started']);
    // Still on the old build: nothing new; back on the target: uncordoned, finished.
    await updater.tick(TZ);
    expect(calls).toHaveLength(1);
    live.set(n.id, { commit: C_NEW });
    await updater.tick(TZ);
    expect(status(n.id)).toBe('ready');
    expect(updater.pendingOf(n.id)).toBeNull();
    expect(events.at(-1)).toMatchObject({
      type: 'node.auto_update.finished',
      summary: 'node pi auto-updated to 0.4.0 (bbbbbbbb)',
    });
  });

  it('a master on a local build updates no node (VM-1581)', async () => {
    const local = new NodeAutoUpdater({
      repos: mdb.repos,
      nodes: {
        liveBuild: (id) => live.get(id) ?? null,
        connected: (id) => live.has(id),
        mismatchOf: (id) => refused.get(id) ?? null,
        selfUpdate: (nodeId, input) => {
          calls.push({ nodeId, input: input as unknown as Record<string, unknown> });
          return answer() as never;
        },
      },
      build: () => ({ version: '0.4.0', commit: C_NEW, dirty: false, release: true, image: 'vibemachine:dev' }),
      now: () => now,
    });
    const n = node('pi');
    await local.tick(TZ);
    expect(calls).toEqual([]);
    expect(status(n.id)).toBe('ready');
  });

  it('leaves alone: channel off, up to date, busy, outside its window, not ready, not connected', async () => {
    const off = node('off', { 'maintenance.auto_update': 'off' });
    const done = node('done');
    live.set(done.id, { commit: C_NEW });
    const busy = node('busy');
    const p = mdb.repos.projects.create({ slug: 'p', name: 'P' });
    const run = mdb.repos.runs.create({ project_id: p.id, mode: 'dev', provider: 'claude', model: 'm', effort: 'low' });
    mdb.repos.runs.update(run.id, { node_id: busy.id, status: 'running' } as never);
    const late = node('late', {
      'maintenance.auto_update': 'latest',
      'maintenance.prune_window': 'Mon-Sun 22:00-23:00',
    });
    const work = node('work');
    mdb.repos.nodes.update(work.id, { work_windows: ['Mon-Fri 09:00-17:00'] });
    const cordoned = node('cordoned');
    mdb.repos.nodes.update(cordoned.id, { status: 'cordoned' });
    const gone = node('gone');
    live.delete(gone.id);
    await updater.tick(TZ);
    expect(calls).toEqual([]);
    // Inside the prune window it goes (the prune window wins over work windows).
    now = Date.parse('2026-12-02T22:30:00.000Z');
    await updater.tick(TZ);
    expect(calls.map((c) => c.nodeId)).toEqual([late.id]);
    void off;
  });

  it('a refusal uncordons, raises the health item and waits 6 h before the same build again', async () => {
    const n = node('pi');
    answer = () => Promise.reject(new Error('pull reg.example/…: unauthorized'));
    await updater.tick(TZ);
    expect(status(n.id)).toBe('ready');
    expect(events.map((e) => e.type).filter((t) => t.startsWith('node.auto_update'))).toEqual([
      'node.auto_update.started',
      'node.auto_update.failed',
    ]);
    const [item] = healthOpen(n.id);
    expect(item).toMatchObject({ type: 'health', title: 'Auto-update of pi failed', node_id: n.id });
    expect(item!.context).toContain('unauthorized');
    expect(item!.context).toContain('The node keeps running 0.4.0');
    now += AUTO_UPDATE_RETRY_MS - 60_000;
    await updater.tick(TZ);
    expect(calls).toHaveLength(1);
    now += 120_000;
    answer = () => Promise.resolve({ container: 'vibem-node', from_image: 'a', to_image: IMAGE, helper: 'h' });
    await updater.tick(TZ);
    expect(calls).toHaveLength(2);
    // Success resolves the item.
    live.set(n.id, { commit: C_NEW });
    await updater.tick(TZ);
    expect(healthOpen(n.id)).toEqual([]);
  });

  it('not back on the target in time: failed, uncordoned', async () => {
    const n = node('pi');
    await updater.tick(TZ);
    now += AUTO_UPDATE_PENDING_MS + 1000;
    await updater.tick(TZ);
    expect(status(n.id)).toBe('ready');
    expect(healthOpen(n.id)[0]!.context).toMatch(/was not back on 0.4.0 \(bbbbbbbb\) within 10 min/);
  });
});

describe('follow_master (VM-1593)', () => {
  let jobs: Job[];
  let build: { version: string; commit: string };
  let follower: NodeAutoUpdater;
  beforeEach(() => {
    jobs = [];
    build = { version: '0.4.0', commit: C_NEW };
    follower = new NodeAutoUpdater({
      repos: mdb.repos,
      nodes: {
        liveBuild: (id) => live.get(id) ?? null,
        connected: (id) => live.has(id),
        mismatchOf: (id) => refused.get(id) ?? null,
        selfUpdate: () => Promise.reject(new Error('follow_master never self-updates directly')),
      },
      build: () => ({ ...build, dirty: false, release: false, image: IMAGE }),
      events: { publish: (e) => (events.push({ type: e.type, summary: e.summary ?? '' }), undefined as never) },
      now: () => now,
      updateJobs: {
        latestJob: (nodeId) => jobs.filter((j) => j.node_id === nodeId).at(-1) ?? null,
        enqueueAuto: (nodeId, target) => {
          const job = {
            id: `J${jobs.length + 1}`,
            node_id: nodeId,
            status: 'queued',
            params: { node_id: nodeId, auto: true, target_commit: target.commit },
            created_at: new Date(now).toISOString(),
          } as unknown as Job;
          jobs.push(job);
          return job;
        },
      },
    });
  });
  const follow = (name: string) => node(name, {}); // the default channel
  const finish = (status: Job['status']) => (jobs.at(-1)!.status = status);

  it('the default channel: an idle or busy node gets the node.update job at once, any time of day; off never', async () => {
    const idle = follow('idle');
    mdb.repos.nodes.update(idle.id, { work_windows: ['Mon-Fri 09:00-17:00'] }); // 03:00: outside, still goes
    const busy = follow('busy');
    const p = mdb.repos.projects.create({ slug: 'p', name: 'P' });
    const run = mdb.repos.runs.create({ project_id: p.id, mode: 'dev', provider: 'claude', model: 'm', effort: 'low' });
    mdb.repos.runs.update(run.id, { node_id: busy.id, status: 'running' } as never);
    node('off', { 'maintenance.auto_update': 'off' });
    await follower.tick(TZ);
    // The busy node's job drains it (cordon, wait for its runs) before the swap: queued now as well.
    expect(jobs.map((j) => [j.node_id, (j.params as { target_commit: string }).target_commit]).sort()).toEqual(
      [
        [idle.id, C_NEW],
        [busy.id, C_NEW],
      ].sort(),
    );
    expect(
      events
        .filter((e) => e.type === 'node.auto_update.started')
        .map((e) => e.summary)
        .sort(),
    ).toEqual(['node busy follows the master to 0.4.0 (bbbbbbbb)', 'node idle follows the master to 0.4.0 (bbbbbbbb)']);
    // A job in flight: nothing new.
    await follower.tick(TZ);
    expect(jobs).toHaveLength(2);
  });

  it('a failed automatic update is not retried for that build; a new master build tries once more', async () => {
    const n = follow('deck');
    await follower.tick(TZ);
    finish('failed');
    now += AUTO_UPDATE_RETRY_MS * 2;
    await follower.tick(TZ);
    await follower.tick(TZ);
    expect(jobs).toHaveLength(1);
    // A manual update that failed on the same build counts too (it aimed at it).
    jobs.push({ ...jobs[0]!, id: 'MANUAL', params: { node_id: n.id, target_commit: C_NEW } } as Job);
    await follower.tick(TZ);
    expect(jobs).toHaveLength(2);
    build = { version: '0.4.1', commit: 'c'.repeat(40) };
    await follower.tick(TZ);
    expect(jobs).toHaveLength(3);
    expect((jobs[2]!.params as { target_commit: string }).target_commit).toBe('c'.repeat(40));
    finish('succeeded');
    live.set(n.id, { commit: 'c'.repeat(40) });
    mdb.repos.nodes.update(n.id, { vibem_version: '0.4.1' });
    await follower.tick(TZ);
    expect(jobs).toHaveLength(3); // up to date
  });

  it('a node refused for its protocol gets the job too (VM-2320); off, latest and an owner cordon do not', async () => {
    const refuse = (name: string, settings: Record<string, unknown>, reason: 'protocol_mismatch' | 'owner') => {
      const n = node(name, settings);
      live.delete(n.id);
      refused.set(n.id, {
        proto: PROTOCOL_VERSION - 2,
        vibem_version: '0.3.0',
        commit: C_OLD,
        arch: 'arm64',
        at: new Date(now).toISOString(),
      });
      mdb.repos.nodes.setState(n.id, { status: 'cordoned', cordon_reason: reason });
      return n;
    };
    const n = refuse('refused', {}, 'protocol_mismatch');
    refuse('owner', {}, 'owner');
    refuse('off', { 'maintenance.auto_update': 'off' }, 'protocol_mismatch');
    refuse('latest', { 'maintenance.auto_update': 'latest' }, 'protocol_mismatch');
    const testMachine = refuse('test', {}, 'protocol_mismatch');
    mdb.repos.nodes.update(testMachine.id, { labels: { [TEST_NODE_LABEL]: 'run' } });
    await follower.tick(TZ);
    expect(jobs.map((j) => j.node_id)).toEqual([n.id]);
    // The update stays the job's: the cordon is lifted by the node's compatible hello.
    expect(mdb.repos.nodes.get(n.id)).toMatchObject({ status: 'cordoned', cordon_reason: 'protocol_mismatch' });
    finish('failed');
    await follower.tick(TZ);
    expect(jobs).toHaveLength(1);
    // Before the refused hello of this master process the node is only gone.
    refused.clear();
    build = { version: '0.4.1', commit: 'c'.repeat(40) };
    await follower.tick(TZ);
    expect(jobs).toHaveLength(1);
  });

  it('the node view: the job is the update in flight, a failed one blocks the build (behind)', () => {
    const n = follow('deck');
    const state = autoUpdateState({
      node: mdb.repos.nodes.get(n.id)!,
      live: live.get(n.id)!,
      master: { ...build, dirty: false, image: IMAGE },
    });
    expect(state).toMatchObject({ channel: 'follow_master', update_available: true });
    const job = {
      id: 'J1',
      status: 'running',
      params: { target_commit: C_NEW },
      created_at: '2026-12-02T03:00:00.000Z',
    } as unknown as Job;
    expect(withUpdateJob(state, job).in_progress).toEqual({ version: '0.4.0', commit: C_NEW, since: job.created_at });
    const failed = withUpdateJob(state, { ...job, status: 'failed' });
    expect(failed.update_available).toBe(false);
    expect(failed.reason).toMatch(/^the automatic update to 0\.4\.0 \(bbbbbbbb\) failed \(job J1\)/);
    expect(withUpdateJob(state, { ...job, status: 'failed', params: { target_commit: C_OLD } })).toEqual(state);
  });
});
