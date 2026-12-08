// Node auto-update, part C (task VM-440): when a node is updated, how success and failure end, with a real in-memory
// database and a fake node channel.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../db/index.js';
import { memoryDb } from '../../test/db.js';
import { AUTO_UPDATE_PENDING_MS, AUTO_UPDATE_RETRY_MS, NodeAutoUpdater, autoUpdateKey } from './auto-updater.js';

const C_OLD = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const C_NEW = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const IMAGE = 'reg.example/vibemachine/vibemachine:0.4.0-arm64';
const TZ = 'UTC';
// Wednesday 2026-12-02 03:00 UTC.
const T0 = Date.parse('2026-12-02T03:00:00.000Z');

let mdb: MasterDatabase;
let now: number;
let live: Map<string, { commit: string | null }>;
let secure: boolean;
let calls: { nodeId: string; input: Record<string, unknown> }[];
let answer: () => Promise<unknown>;
let events: { type: string; summary: string }[];
let updater: NodeAutoUpdater;

beforeEach(() => {
  mdb = memoryDb();
  now = T0;
  live = new Map();
  secure = true;
  calls = [];
  events = [];
  answer = () => Promise.resolve({ container: 'vibem-node', from_image: 'a', to_image: IMAGE, helper: 'h' });
  const job = mdb.repos.jobs.create({ kind: 'node.image_build', scope: 'node', created_by: 'owner' });
  mdb.repos.jobs.update(job.id, {
    status: 'succeeded',
    result: { pushed: true, arch: 'arm64', image: IMAGE, commit: C_NEW } as never,
  });
  updater = new NodeAutoUpdater({
    repos: mdb.repos,
    nodes: {
      liveBuild: (id) => live.get(id) ?? null,
      connected: (id) => live.has(id),
      channelSecure: () => secure,
      selfUpdate: (nodeId, input) => {
        calls.push({ nodeId, input: input as unknown as Record<string, unknown> });
        return answer() as never;
      },
    },
    build: () => ({ version: '0.4.0', commit: C_NEW, dirty: false, release: false }),
    pull: () => ({ registry: 'reg.example', username: 'pull', password: 'pw' }),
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
  it('updates an idle node in its window: cordoned, node.self_update with the pull credentials, then back on the target', async () => {
    const n = node('pi');
    await updater.tick(TZ);
    expect(calls).toEqual([
      { nodeId: n.id, input: { image: IMAGE, registry: 'reg.example', username: 'pull', password: 'pw' } },
    ]);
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

  it('a master on a published image: the node pulls it anonymously, even over plain ws:// (VM-1333)', async () => {
    const ghcr = 'ghcr.io/vibemachine-hq/vibemachine:v0.4.0';
    secure = false;
    const published = new NodeAutoUpdater({
      repos: mdb.repos,
      nodes: {
        liveBuild: (id) => live.get(id) ?? null,
        connected: (id) => live.has(id),
        channelSecure: () => secure,
        selfUpdate: (nodeId, input) => {
          calls.push({ nodeId, input: input as unknown as Record<string, unknown> });
          return answer() as never;
        },
      },
      build: () => ({ version: '0.4.0', commit: C_NEW, dirty: false, release: true, image: ghcr }),
      pull: () => ({ registry: 'reg.example', username: 'pull', password: 'pw' }),
      now: () => now,
    });
    const n = node('pi', { 'maintenance.auto_update': 'stable' });
    await published.tick(TZ);
    expect(calls).toEqual([{ nodeId: n.id, input: { image: ghcr, registry: null, username: null, password: null } }]);
  });

  it('leaves alone: channel off, up to date, busy, outside its window, not ready, not connected', async () => {
    const off = node('off', {});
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

  it('not back on the target in time: failed, uncordoned; plain ws:// with a password: not sent', async () => {
    const n = node('pi');
    await updater.tick(TZ);
    now += AUTO_UPDATE_PENDING_MS + 1000;
    await updater.tick(TZ);
    expect(status(n.id)).toBe('ready');
    expect(healthOpen(n.id)[0]!.context).toMatch(/was not back on 0.4.0 \(bbbbbbbb\) within 10 min/);

    const plain = node('plain');
    secure = false;
    await updater.tick(TZ);
    expect(calls.map((c) => c.nodeId)).toEqual([n.id]);
    expect(status(plain.id)).toBe('ready');
    expect(healthOpen(plain.id)[0]!.context).toMatch(/registry credentials only travel over TLS or loopback/);
  });
});
