// Manual node update (task VM-448): the offer logic and the node.update job with a real in-memory database and a fake
// node channel (no Docker, no registry).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION, type Job, type Node, type NodeSmokeRunResult } from '@vibem/shared';
import type { MasterDatabase } from '../db/index.js';
import type { HttpError } from '../errors.js';
import type { JobContext, JobService } from '../jobs/service.js';
import { memoryDb } from '../../test/db.js';
import {
  NODE_UPDATE_JOB,
  NodeUpdates,
  buildLabel,
  nodeRunImages,
  publishedNodeRefs,
  updateOffer,
  type NodeUpdatesDeps,
} from './node-update.js';
import type { ProtocolMismatch } from './service.js';

const C_OLD = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const C_NEW = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
// The master's commit tag (VM-533): `<version>-<short sha>-<arch>`.
const IMAGE = 'reg.example/vibemachine/vibemachine:0.4.0-bbbbbbbb-amd64';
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

  it('finds a digest-pinned master run image by its digest (VM-1578)', () => {
    const hex = 'a'.repeat(64);
    const pinned = `ghcr.io/x/vibemachine-run:v1.2.3@sha256:${hex}`;
    const pulled = {
      tags: ['ghcr.io/x/vibemachine-run:v1.2.3'],
      digests: [`ghcr.io/x/vibemachine-run@sha256:${hex}`],
      labels: {},
    };
    expect(nodeRunImages({ images: [pulled] }, pinned)?.hasMaster).toBe(true);
    // A digest-pinned pull may leave no tag at all.
    expect(nodeRunImages({ images: [{ ...pulled, tags: [] }] }, pinned)?.hasMaster).toBe(true);
    // Same tag, other digest: not the master's image.
    const other = { ...pulled, digests: [`ghcr.io/x/vibemachine-run@sha256:${'b'.repeat(64)}`] };
    expect(nodeRunImages({ images: [other] }, pinned)?.hasMaster).toBe(false);
    // A node older than VM-1578 reports no digests: its tag decides.
    expect(nodeRunImages({ images: [{ tags: pulled.tags, labels: {} }] }, pinned)?.hasMaster).toBe(true);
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
  let inventoryImages: { tags: string[]; digests?: string[]; labels: Record<string, string> }[];
  let clock: number;
  let step: number;
  let onSelfUpdate: () => void;
  let finishes: boolean[];
  let onFinish: (ok: boolean) => void;
  let logTail: string[] | undefined;
  let smokeRuns: (string | null)[];
  let canSmoke: boolean;
  let smokeResult: () => NodeSmokeRunResult;
  /** The build-only connection (VM-531): held, open, ended. */
  let channel: { held: number; open: boolean; ended: number; buildsOnIt: string[] };
  const hello = (over: Partial<NodeSmokeRunResult> = {}): NodeSmokeRunResult => ({
    ok: true,
    runtime: 'docker',
    image: RUN_LOCAL,
    exit_code: 0,
    output: ['hello'],
    duration_ms: 800,
    error: null,
    ...over,
  });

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
      // The node connects again and the master holds the refused connection for its builds (VM-531).
      holdForBuild: async () => {
        channel.held++;
        channel.open = true;
      },
      buildChannel: () => (channel.open ? { proto: mismatch?.proto ?? 30 } : null),
      endBuildChannel: () => {
        if (channel.open) channel.ended++;
        channel.open = false;
      },
      canFinishUpdate: () => conn !== null,
      updateFinish: async (_id, ok) => {
        finishes.push(ok);
        onFinish(ok);
        return ok
          ? { action: 'removed_old' as const, container: 'vibem-node', detail: 'removed vibem-node-old' }
          : {
              action: 'restoring' as const,
              container: 'vibem-node',
              detail: 'helper restores vibem-node-old',
              ...(logTail ? { log_tail: logTail } : {}),
            };
      },
      canSmokeRun: () => canSmoke && conn !== null,
      smokeRun: async (_id, image) => {
        smokeRuns.push(image);
        return smokeResult();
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
    buildImage: async (target, nodeId, _ctx, opts) => {
      builds.push({ target, nodeId });
      if (opts?.buildOnly) {
        expect(channel.open).toBe(true);
        channel.buildsOnIt.push(target);
      }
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
    registry.set('vibemachine:0.4.0-bbbbbbbb-amd64', true);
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
    logTail = undefined;
    smokeRuns = [];
    canSmoke = true;
    smokeResult = () => hello();
    channel = { held: 0, open: false, ended: 0, buildsOnIt: [] };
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
      ['hello run', true],
    ]);
    // The tiny hello run (VM-468) used the master's run image.
    expect(smokeRuns).toEqual([RUN_LOCAL]);
    expect((result.smoke as { name: string; detail: string }[]).at(-1)?.detail).toBe(
      `docker ${RUN_LOCAL}: exit 0 in 0.8 s`,
    );
    expect(mdb.repos.nodes.get(node.id)?.status).toBe('ready');
    const audit = events.find((e) => e.type === 'node.update');
    expect(audit?.data).toMatchObject({ result: 'updated', images: { node: IMAGE, run: RUN } });
    const items = mdb.repos.inbox.list({});
    expect(items.map((i) => i.title)).toEqual([`deck updated ${PROTOCOL_VERSION} → ${PROTOCOL_VERSION}, smoke ok`]);
    expect(items[0]?.node_id).toBe(node.id);
  });

  it('a master on published images hands the node its own refs: no registry lookup, no build (VM-1333)', async () => {
    const ghcr = 'ghcr.io/vibemachine-hq/vibemachine:v0.4.0';
    const ghcrRun = 'ghcr.io/vibemachine-hq/vibemachine-run:v0.4.0';
    expect(publishedNodeRefs('vibemachine:dev', ghcrRun)).toBeNull();
    const refs = publishedNodeRefs(ghcr, ghcrRun)!;
    expect(refs).toEqual({
      image: ghcr,
      run_image: ghcrRun,
      run_image_local: ghcrRun,
      registry: 'ghcr.io',
      username: null,
      password: null,
      published: true,
    });
    onSelfUpdate = () => {
      clock += 5;
      conn = { proto: PROTOCOL_VERSION, commit: C_NEW, at: clock, secure: true, inProcess: false };
      inventoryImages.push({ tags: [ghcrRun], labels: {} });
    };
    let lookups = 0;
    const updates = new NodeUpdates({
      ...deps(),
      runImage: ghcrRun,
      refs: () => refs,
      exists: async () => {
        lookups++;
        return { found: false };
      },
    });
    const result = (await updates.runner()(ctx({ node_id: node.id }))) as Record<string, unknown>;
    expect(lookups).toBe(0);
    expect(builds).toEqual([]);
    expect(selfUpdates).toEqual([
      {
        image: ghcr,
        registry: 'ghcr.io',
        username: null,
        password: null,
        run_image: ghcrRun,
        run_image_local: ghcrRun,
        keep_old: true,
      },
    ]);
    expect(result).toMatchObject({ images: { node: ghcr, run: ghcrRun } });
  });

  it('smoke on a digest-pinned published run image matches it by digest (VM-1578)', async () => {
    const hex = 'c'.repeat(64);
    const ghcr = `ghcr.io/x/vibemachine:v1.2.3@sha256:${'d'.repeat(64)}`;
    const ghcrRun = `ghcr.io/x/vibemachine-run:v1.2.3@sha256:${hex}`;
    const run = async (image: { tags: string[]; digests: string[] }) => {
      onSelfUpdate = () => {
        clock += 5;
        conn = { proto: PROTOCOL_VERSION, commit: C_NEW, at: clock, secure: true, inProcess: false };
        inventoryImages.push({ ...image, labels: {} });
      };
      onFinish = (ok) => {
        if (!ok) conn = { proto: PROTOCOL_VERSION, commit: C_OLD, at: clock + 1, secure: true, inProcess: false };
      };
      const updates = new NodeUpdates({ ...deps(), runImage: ghcrRun, refs: () => publishedNodeRefs(ghcr, ghcrRun)! });
      return updates.runner()(ctx({ node_id: node.id }));
    };
    // The node pulled the pinned ref: Docker keeps the plain tag and the digest, never `tag@digest`.
    const result = (await run({
      tags: ['ghcr.io/x/vibemachine-run:v1.2.3'],
      digests: [`ghcr.io/x/vibemachine-run@sha256:${hex}`],
    })) as Record<string, unknown>;
    expect(result.smoke).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'run image', ok: true })]));
    expect(finishes).toEqual([true]);

    inventoryImages = [];
    finishes = [];
    await expect(
      run({
        tags: ['ghcr.io/x/vibemachine-run:v1.2.3'],
        digests: [`ghcr.io/x/vibemachine-run@sha256:${'e'.repeat(64)}`],
      }),
    ).rejects.toThrow(/smoke failed: run image .* missing/);
    expect(finishes).toEqual([false]);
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
    registry.set('vibemachine:0.4.0-bbbbbbbb-amd64', true);
    conn = { proto: PROTOCOL_VERSION, commit: C_OLD, at: clock, secure: true, inProcess: false };
    builds = [];
    await updates.runner()(ctx({ node_id: node.id }));
    expect(builds).toEqual([]);
  });

  it('a moving alias of another build is not the master build (VM-533): the update builds the commit image', async () => {
    registry.set('vibemachine:0.4.0-amd64', true);
    registry.set('vibemachine:latest-amd64', true);
    builders = [node];
    const updates = new NodeUpdates(deps());
    const c = ctx({ node_id: node.id });
    await updates.runner()(c);
    expect(builds).toEqual([{ target: 'node', nodeId: node.id }]);
    expect(c.lines).toContain(`node image ${IMAGE} is not in the registry: building it on deck`);
    expect(selfUpdates[0]).toMatchObject({ image: IMAGE });
  });

  it('fails with "no <arch> builder" and the push hint when nobody can build the missing image', async () => {
    const updates = new NodeUpdates(deps());
    await expect(updates.runner()(ctx({ node_id: node.id }))).rejects.toThrow(/no amd64 builder.*docker push/s);
    expect(selfUpdates).toEqual([]);
    expect(mdb.repos.inbox.list({})[0]?.title).toBe('Update of deck failed');
    expect(events.find((e) => e.type === 'node.update')?.data).toMatchObject({ result: 'failed' });
  });

  it('keeps one open outcome item per node: a retry closes the earlier failure, a success closes it too (VM-532)', async () => {
    // An item from before the key (same node, the failure title) is closed too; other node items are not.
    const legacy = mdb.repos.inbox.create({ type: 'node', node_id: node.id, title: 'Update of deck failed' });
    const joined = mdb.repos.inbox.create({ type: 'node', node_id: node.id, title: 'deck joined' });
    const updates = new NodeUpdates(deps());
    await expect(updates.runner()(ctx({ node_id: node.id }))).rejects.toThrow(/no amd64 builder/);
    expect(mdb.repos.inbox.get(legacy.id)?.status).toBe('resolved');
    await expect(updates.runner()(ctx({ node_id: node.id }))).rejects.toThrow(/no amd64 builder/);
    const failures = mdb.repos.inbox.list({}).filter((i) => i.title === 'Update of deck failed' && i.id !== legacy.id);
    expect(failures.map((i) => i.status)).toEqual(['open', 'resolved']);
    expect(failures[1]!.context).toMatch(/Resolved: superseded by a later update attempt\.$/);
    expect(events.filter((e) => e.type === 'inbox.resolved')).toHaveLength(2);
    builtNodeImage();
    await updates.runner()(ctx({ node_id: node.id, force: false }));
    expect(mdb.repos.inbox.list({ status: 'open' }).map((i) => i.title)).toEqual([
      `deck updated ${PROTOCOL_VERSION} → ${PROTOCOL_VERSION}, smoke ok`,
      'deck joined',
    ]);
    expect(mdb.repos.inbox.get(failures[0]!.id)!.context).toMatch(/deck has been updated since\.$/);
    expect(mdb.repos.inbox.get(joined.id)?.status).toBe('open');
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

  it('the only node of its arch, refused for its protocol, builds its own images over a build-only connection (VM-531)', async () => {
    conn = null;
    mismatch = { proto: PROTOCOL_VERSION - 2, vibem_version: '0.4.0', commit: C_OLD, arch: 'amd64', at: 'x' };
    mdb.repos.nodes.update(node.id, { status: 'cordoned', cordon_reason: 'protocol_mismatch' });
    registry.delete('vibemachine-run:prod-bbbb-amd64');
    builders = [];
    const updates = new NodeUpdates(deps());
    const c = ctx({ node_id: node.id });
    const result = (await updates.runner()(c)) as { result: string; built: unknown[] };
    // One hold for both images, then the channel ends and the offer goes out on the next hello.
    expect(channel).toEqual({ held: 1, open: false, ended: 1, buildsOnIt: ['node', 'run'] });
    expect(result.built).toEqual([
      { target: 'node', image: IMAGE, on: 'deck' },
      { target: 'run', image: RUN, on: 'deck' },
    ]);
    expect(offers).toEqual([expect.objectContaining({ image: IMAGE })]);
    expect(result.result).toBe('updated');
    expect(c.lines.some((l) => l.includes(`(refused for protocol ${PROTOCOL_VERSION - 2}) builds it itself`))).toBe(
      true,
    );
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

  it("fails the smoke on a failed hello run, restores, and puts the failed container's log into the item (VM-468)", async () => {
    builtNodeImage();
    smokeResult = () => hello({ ok: false, exit_code: 127, output: ['sh: echo: not found'], error: 'exit 127' });
    logTail = ['2026-12-02T10:00:00Z state connected', 'boom: ```weird``` line'];
    onFinish = (ok) => {
      if (!ok) conn = { proto: PROTOCOL_VERSION, commit: C_OLD, at: clock + 1, secure: true, inProcess: false };
    };
    const updates = new NodeUpdates(deps());
    const c = ctx({ node_id: node.id });
    await expect(updates.runner()(c)).rejects.toThrow(
      /smoke failed: hello run \(docker vibemachine-run:prod-bbbb: exit 127 — output: sh: echo: not found\); the old container was restored/,
    );
    expect(finishes).toEqual([false]);
    const item = mdb.repos.inbox.list({})[0]!;
    expect(item.title).toBe('Update of deck failed');
    expect(item.context).toContain('- FAILED hello run: docker vibemachine-run:prod-bbbb: exit 127');
    expect(item.context).toContain(
      "Last lines of the failed container's log:\n```\n2026-12-02T10:00:00Z state connected\nboom: '''weird''' line\n```",
    );
    // The job log has them too.
    expect(c.lines).toContain('  2026-12-02T10:00:00Z state connected');
  });

  it('falls back to the node log the master stored when the node sends no log of its own (VM-468)', async () => {
    builtNodeImage();
    smokeResult = () => hello({ ok: false, output: [], error: 'it did not print hello' });
    onFinish = () => (step = 60_000); // the old container does not come back either
    mdb.repos.nodeLogs.append(
      node.id,
      'boot-new',
      [{ seq: 1, at: '2026-12-02T10:00:00.000Z', level: 'error', text: 'docker: permission denied' }],
      '2026-12-02T10:00:01.000Z',
    );
    const updates = new NodeUpdates(deps());
    await expect(updates.runner()(ctx({ node_id: node.id }))).rejects.toThrow(/hello run .*it did not print hello/);
    expect(mdb.repos.inbox.list({})[0]?.context).toContain(
      "The node's log since the update began (last lines):\n```\ndocker: permission denied\n```",
    );
  });

  it("puts the node's log since the swap into the item when the node does not come back (VM-468)", async () => {
    builtNodeImage();
    onSelfUpdate = () => {
      step = 60_000;
      mdb.repos.nodeLogs.append(
        node.id,
        'boot-new',
        [{ seq: 1, at: '2026-12-02T10:00:00.000Z', level: 'error', text: 'cannot read /data/node.json' }],
        '2026-12-02T10:00:01.000Z',
      );
    };
    const updates = new NodeUpdates(deps());
    await expect(updates.runner()(ctx({ node_id: node.id, force: true }))).rejects.toThrow(/was not back on/);
    expect(smokeRuns).toEqual([]);
    expect(mdb.repos.inbox.list({})[0]?.context).toContain(
      "The node's log since the update began (last lines):\n```\ncannot read /data/node.json\n```",
    );
  });

  it('skips the hello run on a node that had no Docker before, or that cannot start one', async () => {
    builtNodeImage();
    mdb.repos.nodes.update(node.id, { last_heartbeat: { docker_ok: false } as never });
    smokeResult = () => hello({ ok: false, error: 'the hello run did not start: connect ENOENT' });
    const updates = new NodeUpdates(deps());
    const result = (await updates.runner()(ctx({ node_id: node.id }))) as {
      smoke: { name: string; ok: boolean; detail: string }[];
    };
    expect(result.smoke.find((c) => c.name === 'hello run')).toMatchObject({
      ok: true,
      detail: expect.stringMatching(/^skipped: no Docker before the update/),
    });
    // A replay node (test mode) passes it without Docker.
    conn = { proto: PROTOCOL_VERSION, commit: C_OLD, at: clock, secure: true, inProcess: false };
    smokeResult = () => hello({ runtime: 'replay', image: null, output: ['{"type":"result"}'] });
    const replayed = (await updates.runner()(ctx({ node_id: node.id }))) as typeof result;
    expect(replayed.smoke.find((c) => c.name === 'hello run')?.detail).toBe('replay: exit 0 in 0.8 s');
    canSmoke = false;
    conn = { proto: PROTOCOL_VERSION, commit: C_OLD, at: clock, secure: true, inProcess: false };
    const older = (await updates.runner()(ctx({ node_id: node.id }))) as typeof result;
    expect(older.smoke.find((c) => c.name === 'hello run')).toMatchObject({ ok: true, detail: /^skipped/ });
  });

  it('refuses to send registry credentials over plain ws://', async () => {
    builtNodeImage();
    conn = { proto: PROTOCOL_VERSION, commit: C_OLD, at: 1, secure: false, inProcess: false };
    const updates = new NodeUpdates(deps());
    await expect(updates.runner()(ctx({ node_id: node.id }))).rejects.toThrow(/plain ws:\/\//);
    expect(selfUpdates).toEqual([]);
  });
});
