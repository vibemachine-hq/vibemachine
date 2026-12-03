// Prebuild of the master's images for every joined arch after a deploy (task VM-553).
import { VERSION, type Job, type Node, type NodeImageBuildRequest } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { HttpError } from '../errors.js';
import { normalArch } from '../nodes/node-image.js';
import { NODE_IMAGE_BUILD_JOB } from './node-image-build.js';
import {
  NodeImagePrebuild,
  PREBUILD_RETRY_AFTER_MS,
  prebuildKey,
  type NodeImagePrebuildDeps,
} from './node-image-prebuild.js';

const SHA = '3ecb144f0123456789abcdef0123456789abcdef';
const TAG = `${VERSION}-3ecb144f`;
const NOW = Date.parse('2026-12-03T12:00:00Z');

const node = (id: string, arch: string): Node => ({ id, name: id, arch }) as unknown as Node;

interface Queued {
  node: string;
  body: NodeImageBuildRequest;
  key: string;
  actor: string;
}

function setup(opts: {
  nodes: Node[];
  master?: string;
  connected?: string[];
  present?: string[];
  jobs?: Partial<Job>[];
  runTag?: string | null;
  commit?: string | null;
  lookupError?: string;
  enqueueError?: Error;
}) {
  const queued: Queued[] = [];
  const lookups: string[] = [];
  const jobs = (opts.jobs ?? []).map((j, i) => ({
    id: `job${i}`,
    kind: NODE_IMAGE_BUILD_JOB,
    status: 'succeeded',
    node_id: null,
    params: {},
    key: null,
    error: null,
    created_at: new Date(NOW - 3_600_000).toISOString(),
    ended_at: null,
    ...j,
  })) as Job[];
  const connected = new Set(opts.connected ?? opts.nodes.map((n) => n.id));
  const deps: NodeImagePrebuildDeps = {
    nodes: () => opts.nodes,
    inProcess: (id) => id === opts.master,
    builders: (arch) => opts.nodes.filter((n) => normalArch(n.arch) === arch && connected.has(n.id)),
    exists: async (repo, tag) => {
      lookups.push(`${repo}:${tag}`);
      if (opts.lookupError) return { found: null, error: opts.lookupError };
      return { found: (opts.present ?? []).includes(`${repo}:${tag}`) };
    },
    jobs: { list: ({ kind }) => jobs.filter((j) => j.kind === kind) },
    enqueue: (nodeId, body, actor, o) => {
      if (opts.enqueueError) throw opts.enqueueError;
      queued.push({ node: nodeId, body, key: o.key, actor });
      return { job_id: `new${queued.length}` };
    },
    build: () => ({ version: VERSION, commit: opts.commit === undefined ? SHA : opts.commit, dirty: false }),
    runTag: () => (opts.runTag === undefined ? 'prod-3ecb144f' : opts.runTag),
    now: () => NOW,
  };
  return { prebuild: new NodeImagePrebuild(deps), queued, lookups };
}

describe('NodeImagePrebuild (task VM-553)', () => {
  it("queues the node image for each joined foreign arch on a builder of that arch, not for the master's own node", async () => {
    const { prebuild, queued } = setup({
      nodes: [node('pi', 'arm64'), node('deck', 'amd64'), node('pi2', 'aarch64')],
      master: 'pi',
      runTag: null,
    });
    const pass = await prebuild.pass();
    expect(pass.skipped).toBeNull();
    expect(pass.items.map((i) => [i.target, i.arch, i.state, i.node_name, i.image])).toEqual([
      ['node', 'amd64', 'queued', 'deck', `vibemachine:${TAG}-amd64`],
      ['node', 'arm64', 'queued', 'pi2', `vibemachine:${TAG}-arm64`],
    ]);
    expect(queued).toEqual([
      { node: 'deck', body: { push: true }, key: prebuildKey('node', 'amd64', TAG), actor: 'system' },
      { node: 'pi2', body: { push: true }, key: prebuildKey('node', 'arm64', TAG), actor: 'system' },
    ]);
  });

  it('builds on the in-process node when it is the only builder of an arch a remote node needs', async () => {
    const { prebuild, queued } = setup({
      nodes: [node('pi', 'arm64'), node('pi2', 'arm64')],
      master: 'pi',
      connected: ['pi'],
      runTag: null,
    });
    await prebuild.pass();
    expect(queued.map((q) => q.node)).toEqual(['pi']);
  });

  it('skips present tags; the run image waits for the builder the node image took', async () => {
    const { prebuild, queued, lookups } = setup({
      nodes: [node('m', 'arm64'), node('deck', 'amd64'), node('pi2', 'arm64')],
      master: 'm',
      present: [`vibemachine:${TAG}-arm64`],
    });
    const pass = await prebuild.pass();
    expect(pass.items.map((i) => `${i.target}/${i.arch}:${i.state}`)).toEqual([
      'node/amd64:queued',
      'node/arm64:present',
      'run/amd64:waiting',
      'run/arm64:queued',
    ]);
    expect(queued.map((q) => [q.node, q.body.target ?? 'node'])).toEqual([
      ['deck', 'node'],
      ['pi2', 'run'],
    ]);
    expect(lookups).toContain('vibemachine-run:prod-3ecb144f-amd64');
  });

  it('does nothing without a build commit', async () => {
    const { prebuild, queued, lookups } = setup({ nodes: [node('deck', 'amd64')], commit: null });
    const pass = await prebuild.pass();
    expect(pass.skipped).toMatch(/no build commit/);
    expect(queued).toEqual([]);
    expect(lookups).toEqual([]);
  });

  it('reports an active build of the arch, a missing builder and a failed lookup without queueing', async () => {
    const active = setup({
      nodes: [node('deck', 'amd64')],
      runTag: null,
      jobs: [{ status: 'running', node_id: 'deck', id: 'busy' }],
    });
    expect((await active.prebuild.pass()).items).toMatchObject([{ state: 'building', job_id: 'busy' }]);
    expect(active.queued).toEqual([]);

    const offline = setup({ nodes: [node('deck', 'amd64')], connected: [], runTag: null });
    expect((await offline.prebuild.pass()).items).toMatchObject([{ state: 'no_builder' }]);

    const down = setup({ nodes: [node('deck', 'amd64')], runTag: null, lookupError: 'registry unreachable' });
    expect((await down.prebuild.pass()).items).toMatchObject([{ state: 'unknown', reason: 'registry unreachable' }]);
    expect(down.queued).toEqual([]);
  });

  it('retries a failed prebuild once, not before 30 min, and never after a success of the same build', async () => {
    const key = prebuildKey('node', 'amd64', TAG);
    const recent = setup({
      nodes: [node('deck', 'amd64')],
      runTag: null,
      jobs: [{ key, status: 'failed', error: 'disk full', ended_at: new Date(NOW - 60_000).toISOString() }],
    });
    expect((await recent.prebuild.pass()).items).toMatchObject([{ state: 'failed' }]);
    expect(recent.queued).toEqual([]);

    const old = setup({
      nodes: [node('deck', 'amd64')],
      runTag: null,
      jobs: [
        { key, status: 'failed', error: 'x', ended_at: new Date(NOW - PREBUILD_RETRY_AFTER_MS - 1).toISOString() },
      ],
    });
    expect((await old.prebuild.pass()).items).toMatchObject([{ state: 'queued' }]);

    const twice = setup({
      nodes: [node('deck', 'amd64')],
      runTag: null,
      jobs: [
        { key, status: 'failed', ended_at: new Date(NOW - 7_200_000).toISOString() },
        { key, status: 'failed', ended_at: new Date(NOW - 7_200_000).toISOString() },
      ],
    });
    expect((await twice.prebuild.pass()).items).toMatchObject([{ state: 'failed' }]);
    expect(twice.queued).toEqual([]);

    const gone = setup({ nodes: [node('deck', 'amd64')], runTag: null, jobs: [{ key, status: 'succeeded' }] });
    expect((await gone.prebuild.pass()).items).toMatchObject([{ state: 'failed' }]);
    expect(gone.queued).toEqual([]);
  });

  it('turns a 409 of the build setup into unknown with its message', async () => {
    const { prebuild } = setup({
      nodes: [node('deck', 'amd64')],
      runTag: null,
      enqueueError: HttpError.conflict('this master has no build context to send', { reason: 'no_source' }),
    });
    expect((await prebuild.pass()).items).toMatchObject([{ state: 'unknown', reason: /no build context/ }]);
  });

  it('shares one pass between concurrent callers', async () => {
    const { prebuild, queued } = setup({ nodes: [node('deck', 'amd64')], runTag: null });
    const [a, b] = await Promise.all([prebuild.pass(), prebuild.pass()]);
    expect(a).toBe(b);
    expect(queued).toHaveLength(1);
  });
});
