// Manual node update (task VM-448): the offer logic and the node.update job with a real in-memory database and a fake
// node channel (no Docker, no registry).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION, type Job, type Node } from '@vibem/shared';
import type { MasterDatabase } from '../db/index.js';
import type { HttpError } from '../errors.js';
import type { JobContext, JobService } from '../jobs/service.js';
import { memoryDb } from '../../test/db.js';
import {
  NODE_UPDATE_JOB,
  NodeUpdates,
  buildLabel,
  nodeRunImages,
  updateOffer,
  type NodeUpdatesDeps,
} from './node-update.js';
import type { ProtocolMismatch } from './service.js';

const C_OLD = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const C_NEW = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const IMAGE = 'reg.example/vibemachine/vibemachine:0.4.0-amd64';
const RUN = 'reg.example/vibemachine/vibemachine-run:prod-bbbb-amd64';
const RUN_LOCAL = 'vibemachine-run:prod-bbbb';
const master = { version: '0.4.0', commit: C_NEW, dirty: false };

describe('updateOffer', () => {
  const base = {
    node: { vibem_version: '0.4.0' },
    live: { proto: PROTOCOL_VERSION, commit: C_NEW, in_process: false },
    mismatch: null,
    master,
    runImage: RUN_LOCAL,
    runImages: { tags: ['prod-bbbb'], hasMaster: true },
    job: null,
  };

  it('is up to date when build, protocol and run image match', () => {
    const s = updateOffer(base);
    expect(s).toMatchObject({ available: false, reason: 'up to date', node: null, run_image: null });
  });

  it('offers an update for another build or an older protocol, with from → to labels', () => {
    const s = updateOffer({ ...base, live: { proto: PROTOCOL_VERSION - 1, commit: C_OLD, in_process: false } });
    expect(s.available).toBe(true);
    expect(s.node).toEqual({
      from: `0.4.0 (aaaaaaaa, protocol ${PROTOCOL_VERSION - 1})`,
      to: `0.4.0 (bbbbbbbb, protocol ${PROTOCOL_VERSION})`,
    });
    expect(s.reason).toContain('build aaaaaaaa ≠ bbbbbbbb');
    expect(s.reason).toContain(`protocol ${PROTOCOL_VERSION - 1}`);
  });

  it('offers the run image alone when the node lacks the master run image', () => {
    const s = updateOffer({ ...base, runImages: { tags: ['prod-aaaa'], hasMaster: false } });
    expect(s).toMatchObject({ available: true, node: null, run_image: { from: 'prod-aaaa', to: 'prod-bbbb' } });
  });

  it('offers an update to a node refused for a protocol mismatch', () => {
    const mismatch: ProtocolMismatch = {
      proto: 30,
      vibem_version: '0.3.9',
      commit: C_OLD,
      arch: 'amd64',
      at: '2026-12-02T10:00:00.000Z',
    };
    const s = updateOffer({ ...base, live: null, mismatch, runImages: null });
    expect(s.available).toBe(true);
    expect(s.reason).toBe(`cordoned: protocol 30 ≠ ${PROTOCOL_VERSION}`);
    expect(s.protocol_mismatch).toEqual({ proto: 30, master_proto: PROTOCOL_VERSION, at: mismatch.at });
    expect(s.node?.from).toBe('0.3.9 (aaaaaaaa, protocol 30)');
    expect(s.run_image).toEqual({ from: null, to: 'prod-bbbb' });
  });

  it('never offers the in-process node, a disconnected node or one with an update running', () => {
    expect(updateOffer({ ...base, live: { ...base.live, commit: C_OLD, in_process: true } })).toMatchObject({
      available: false,
      in_process: true,
    });
    expect(updateOffer({ ...base, live: null }).reason).toBe('not connected');
    const job = { id: '01J0000000000000000000000A', status: 'running', created_at: 'x', ended_at: null } as never;
    expect(updateOffer({ ...base, live: { ...base.live, commit: C_OLD }, job })).toMatchObject({
      available: false,
      reason: 'an update is in progress',
    });
  });

  it('labels builds without unknown parts', () => {
    expect(buildLabel({ version: '0.4.0' })).toBe('0.4.0');
    expect(buildLabel({ version: '0.4.0', commit: C_NEW, proto: 33 })).toBe('0.4.0 (bbbbbbbb, protocol 33)');
  });

  it('reads run images from the inventory', () => {
    const inv = {
      images: [
        { tags: ['vibemachine-run:prod-aaaa'], labels: { 'vibem.run-image': 'prod-aaaa' } },
        { tags: [RUN_LOCAL], labels: { 'vibem.run-image': 'prod-bbbb' } },
      ],
    };
    expect(nodeRunImages(inv, RUN_LOCAL)).toEqual({ tags: ['prod-aaaa', 'prod-bbbb'], hasMaster: true });
    expect(nodeRunImages({ images: [inv.images[0]!] }, RUN_LOCAL)?.hasMaster).toBe(false);
    expect(nodeRunImages(null, RUN_LOCAL)).toBeNull();
  });
});

describe('NodeUpdates job', () => {
  let mdb: MasterDatabase;
  let node: Node;
  let conn: { proto: number; commit: string | null; at: number; secure: boolean; inProcess: boolean } | null;
  let mismatch: ProtocolMismatch | null;
  let selfUpdates: Record<string, unknown>[];
  let offers: Record<string, unknown>[];
  let registry: Map<string, boolean>;
  let builds: { target: string; nodeId: string }[];
  let builders: Node[];
  let events: { type: string; summary: string; data: Record<string, unknown> }[];
  let inventoryImages: { tags: string[]; labels: Record<string, string> }[];
  let clock: number;
  let step: number;
  let onSelfUpdate: () => void;
  let finishes: boolean[];
  let onFinish: (ok: boolean) => void;

  const deps = (): NodeUpdatesDeps => ({
    repos: mdb.repos,
    nodes: {
      load: (ref) => mdb.repos.nodes.get(ref)!,
      connected: () => conn !== null,
      protocolOf: () => conn?.proto ?? null,
      liveBuild: () => (conn ? { commit: conn.commit } : null),
      mismatchOf: () => mismatch,
      inProcess: () => conn?.inProcess === true,
      channelSecure: () => conn?.secure === true,
      helloAt: () => conn?.at ?? null,
      selfUpdate: async (_id, input) => {
        selfUpdates.push(input as never);
        onSelfUpdate();
        return { container: 'vibem-node', from_image: 'old', to_image: input.image, helper: 'vibem-node-update-x' };
      },
      offerUpdate: async (_id, offer) => {
        offers.push(offer as never);
        // The node takes the offer, pulls and comes back on the master's protocol.
        mismatch = null;
        conn = { proto: PROTOCOL_VERSION, commit: C_NEW, at: clock + 1, secure: true, inProcess: false };
        inventoryImages.push({ tags: [RUN_LOCAL], labels: { 'vibem.run-image': 'prod-bbbb' } });
      },
      withdrawOffer: () => undefined,
      canFinishUpdate: () => conn !== null,
      updateFinish: async (_id, ok) => {
        finishes.push(ok);
        onFinish(ok);
        return ok
          ? { action: 'removed_old' as const, container: 'vibem-node', detail: 'removed vibem-node-old' }
          : { action: 'restoring' as const, container: 'vibem-node', detail: 'helper restores vibem-node-old' };
      },
      inventory: (id) =>
        ({
          node_id: id,
          node_name: 'deck',
          received_at: null,
          inventory: conn ? { containers: [], images: inventoryImages, volumes: [], networks: [] } : null,
        }) as never,
      refreshInventory: async () => conn !== null,
    },
    build: () => master,
    runImage: RUN_LOCAL,
    refs: () => ({
      image: IMAGE,
      run_image: RUN,
      run_image_local: RUN_LOCAL,
      registry: 'reg.example',
      username: 'pull',
      password: 'pw',
    }),
    exists: async (repo, tag) => ({ found: registry.get(`${repo}:${tag}`) ?? false }),
    buildImage: async (target, nodeId) => {
      builds.push({ target, nodeId });
      return target === 'node' ? IMAGE : RUN;
    },
    builders: () => builders,
    events: {
      publish: (e) => (
        events.push({ type: e.type, summary: e.summary ?? '', data: e.data as Record<string, unknown> }),
        undefined as never
      ),
    },
    now: () => (clock += step),
    pollMs: 1,
  });

  const ctx = (params: Record<string, unknown>): JobContext & { lines: string[] } => {
    const lines: string[] = [];
    return {
      job: {} as Job,
      params: params as never,
      attempt: 1,
      signal: new AbortController().signal,
      progress: () => undefined,
      log: (l) => lines.push(l),
      lines,
    };
  };

  /** A succeeded node image build of the master's commit, so the node image counts as present. */
  const builtNodeImage = () => {
    const job = mdb.repos.jobs.create({ kind: 'node.image_build', scope: 'node', created_by: 'owner' });
    mdb.repos.jobs.update(job.id, {
      status: 'succeeded',
      result: { pushed: true, arch: 'amd64', image: IMAGE, commit: C_NEW } as never,
    });
    registry.set('vibemachine:0.4.0-amd64', true);
  };

  beforeEach(() => {
    mdb = memoryDb();
    node = mdb.repos.nodes.create({ name: 'deck', arch: 'amd64' });
    node = mdb.repos.nodes.update(node.id, { vibem_version: '0.4.0' })!;
    clock = 1_000;
    step = 0;
    conn = { proto: PROTOCOL_VERSION, commit: C_OLD, at: 10, secure: true, inProcess: false };
    mismatch = null;
    selfUpdates = [];
    offers = [];
    registry = new Map([['vibemachine-run:prod-bbbb-amd64', true]]);
    builds = [];
    builders = [];
    events = [];
    inventoryImages = [];
    finishes = [];
    onFinish = () => undefined;
    // The node comes back on the new build shortly after the helper started.
    onSelfUpdate = () => {
      clock += 5;
      conn = { proto: PROTOCOL_VERSION, commit: C_NEW, at: clock, secure: true, inProcess: false };
      inventoryImages.push({ tags: [RUN_LOCAL], labels: { 'vibem.run-image': 'prod-bbbb' } });
    };
  });
  afterEach(() => mdb.close());

  it('updates a connected node: images present, self-update with the run image, back on the build, smoke ok', async () => {
    builtNodeImage();
    const updates = new NodeUpdates(deps());
    const c = ctx({ node_id: node.id, force: false });
    const result = (await updates.runner()(c)) as Record<string, unknown>;
    expect(selfUpdates).toEqual([
      {
        image: IMAGE,
        registry: 'reg.example',
        username: 'pull',
        password: 'pw',
        run_image: RUN,
        run_image_local: RUN_LOCAL,
        keep_old: true,
      },
    ]);
    expect(builds).toEqual([]);
    // The smoke passed: the node removes the old container it kept (VM-465).
    expect(finishes).toEqual([true]);
    expect(selfUpdates[0]).toMatchObject({ keep_old: true });
    expect(result).toMatchObject({
      result: 'updated',
      from: { version: '0.4.0', commit: C_OLD, proto: PROTOCOL_VERSION },
      to: { version: '0.4.0', commit: C_NEW, proto: PROTOCOL_VERSION },
      images: { node: IMAGE, run: RUN },
    });
    expect((result.smoke as { name: string; ok: boolean }[]).map((s) => [s.name, s.ok])).toEqual([
      ['connected', true],
      ['build', true],
      ['docker', true],
      ['run image', true],
    ]);
    expect(mdb.repos.nodes.get(node.id)?.status).toBe('ready');
    const audit = events.find((e) => e.type === 'node.update');
    expect(audit?.data).toMatchObject({ result: 'updated', images: { node: IMAGE, run: RUN } });
    const items = mdb.repos.inbox.list({});
    expect(items.map((i) => i.title)).toEqual([`deck updated ${PROTOCOL_VERSION} → ${PROTOCOL_VERSION}, smoke ok`]);
    expect(items[0]?.node_id).toBe(node.id);
  });

  it('builds a missing image on a node of the arch (the node itself first)', async () => {
    const other = mdb.repos.nodes.create({ name: 'other', arch: 'amd64' });
    builders = [other, node];
    const updates = new NodeUpdates(deps());
    const result = (await updates.runner()(ctx({ node_id: node.id }))) as { built: unknown[] };
    expect(builds).toEqual([{ target: 'node', nodeId: node.id }]);
    expect(result.built).toEqual([{ target: 'node', image: IMAGE, on: 'deck' }]);
    // The next update finds the image the previous job built.
    const job = mdb.repos.jobs.create({ kind: NODE_UPDATE_JOB, scope: 'node', node_id: node.id, created_by: 'o' });
    mdb.repos.jobs.update(job.id, { status: 'succeeded', result: result as never });
    registry.set('vibemachine:0.4.0-amd64', true);
    conn = { proto: PROTOCOL_VERSION, commit: C_OLD, at: clock, secure: true, inProcess: false };
    builds = [];
    await updates.runner()(ctx({ node_id: node.id }));
    expect(builds).toEqual([]);
  });

  it('fails with "no <arch> builder" and the push hint when nobody can build the missing image', async () => {
    const updates = new NodeUpdates(deps());
    await expect(updates.runner()(ctx({ node_id: node.id }))).rejects.toThrow(/no amd64 builder.*docker push/s);
    expect(selfUpdates).toEqual([]);
    expect(mdb.repos.inbox.list({})[0]?.title).toBe('Update of deck failed');
    expect(events.find((e) => e.type === 'node.update')?.data).toMatchObject({ result: 'failed' });
  });

  it('reaches a node refused for its protocol through the update offer and lifts the cordon', async () => {
    builtNodeImage();
    conn = null;
    mismatch = { proto: 30, vibem_version: '0.3.9', commit: C_OLD, arch: 'amd64', at: 'x' };
    mdb.repos.nodes.update(node.id, { status: 'cordoned', cordon_reason: 'protocol_mismatch' });
    const updates = new NodeUpdates(deps());
    expect(updates.state(mdb.repos.nodes.get(node.id)!).available).toBe(true);
    const result = (await updates.runner()(ctx({ node_id: node.id }))) as { from: unknown; result: string };
    expect(offers).toEqual([
      expect.objectContaining({ v: 1, image: IMAGE, run_image: RUN, run_image_local: RUN_LOCAL, password: 'pw' }),
    ]);
    expect(selfUpdates).toEqual([]);
    expect(result).toMatchObject({ result: 'updated', from: { version: '0.3.9', proto: 30 } });
    expect(mdb.repos.nodes.get(node.id)?.status).toBe('ready');
    expect(mdb.repos.inbox.list({})[0]?.title).toBe(`deck updated 30 → ${PROTOCOL_VERSION}, smoke ok`);
  });

  it("keeps the owner's cordon: the update lifts only its own (VM-450)", async () => {
    builtNodeImage();
    mdb.repos.nodes.update(node.id, { status: 'cordoned', cordon_reason: 'owner' });
    const updates = new NodeUpdates(deps());
    expect(await updates.runner()(ctx({ node_id: node.id, force: true }))).toMatchObject({ result: 'updated' });
    expect(mdb.repos.nodes.get(node.id)).toMatchObject({ status: 'cordoned', cordon_reason: 'owner' });
  });

  it('fails when a forced update does not bring the node back, and uncordons it', async () => {
    builtNodeImage();
    onSelfUpdate = () => {
      step = 60_000; // never back on the new build: a minute per poll
    };
    const updates = new NodeUpdates(deps());
    await expect(updates.runner()(ctx({ node_id: node.id, force: true }))).rejects.toThrow(/was not back on/);
    expect(mdb.repos.nodes.get(node.id)?.status).toBe('ready');
  });

  it('is a no-op for the in-process node; refuses what it cannot do', async () => {
    conn = { proto: PROTOCOL_VERSION, commit: C_OLD, at: 1, secure: true, inProcess: true };
    const updates = new NodeUpdates(deps());
    expect(await updates.runner()(ctx({ node_id: node.id }))).toMatchObject({ result: 'no_op' });
    const jobs = { enqueue: () => ({ job: { id: 'J' } }) } as unknown as JobService;
    const reason = (fn: () => unknown) => {
      try {
        fn();
      } catch (err) {
        return ((err as HttpError).details as { reason?: string }).reason;
      }
      return 'ok';
    };
    expect(reason(() => updates.enqueue(jobs, node.id, {}, 'owner'))).toBe('in_process');
    conn = { proto: PROTOCOL_VERSION, commit: C_NEW, at: 1, secure: true, inProcess: false };
    inventoryImages = [{ tags: [RUN_LOCAL], labels: {} }];
    expect(reason(() => updates.enqueue(jobs, node.id, {}, 'owner'))).toBe('up_to_date');
    expect(reason(() => updates.enqueue(jobs, node.id, { force: true }, 'owner'))).toBe('ok');
    conn = null;
    expect(reason(() => updates.enqueue(jobs, node.id, { force: true }, 'owner'))).toBe('not_connected');
  });

  it('restores the old container when the smoke fails and waits for it to come back (VM-465)', async () => {
    builtNodeImage();
    // Back on the new build, but without the run image: the smoke fails.
    onSelfUpdate = () => {
      clock += 5;
      conn = { proto: PROTOCOL_VERSION, commit: C_NEW, at: clock, secure: true, inProcess: false };
    };
    onFinish = (ok) => {
      if (!ok) conn = { proto: PROTOCOL_VERSION, commit: C_OLD, at: clock + 1, secure: true, inProcess: false };
    };
    const updates = new NodeUpdates(deps());
    const c = ctx({ node_id: node.id });
    await expect(updates.runner()(c)).rejects.toThrow(
      /smoke failed: run image .*; the old container was restored \(0\.4\.0 \(aaaaaaaa, protocol \d+\)\)/,
    );
    expect(finishes).toEqual([false]);
    expect(c.lines.join('\n')).toContain('restoring the old container: helper restores vibem-node-old');
    expect(mdb.repos.inbox.list({})[0]?.title).toBe('Update of deck failed');
    expect(mdb.repos.nodes.get(node.id)?.status).toBe('ready');
  });

  it('refuses to send registry credentials over plain ws://', async () => {
    builtNodeImage();
    conn = { proto: PROTOCOL_VERSION, commit: C_OLD, at: 1, secure: false, inProcess: false };
    const updates = new NodeUpdates(deps());
    await expect(updates.runner()(ctx({ node_id: node.id }))).rejects.toThrow(/plain ws:\/\//);
    expect(selfUpdates).toEqual([]);
  });
});
