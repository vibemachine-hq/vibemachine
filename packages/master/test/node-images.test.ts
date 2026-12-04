// Node images in the registry (task VM-279): `GET /registry/node-images` combines a (fake) registry tag lookup with
// the latest node.image_build job per architecture; credentials stay on the master.
import { VERSION } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import type { BuildInfo } from '../src/build-info.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/fake.js';
import { createLogger } from '../src/logger.js';
import { Redactor } from '../src/redact.js';
import { NODE_IMAGE_BUILD_JOB } from '../src/registry/node-image-build.js';
import { TagLookupError, type RegistryTagLookup, type TagLookupInput } from '../src/registry/tags.js';
import { SecretVault } from '../src/secrets/index.js';
import { memoryDb } from './db.js';

const WRITE = 'ghp_registryWriteToken-0123456789';
const PULL = 'ghp_registryPullToken-0123456789';
const REPO = 'registry.example.com/vibemachine-hq/vibemachine';
// The master's build (VM-533): its images are tagged `<version>-<short sha>`.
const SHA = '3ecb144f0123456789abcdef0123456789abcdef';
const TAG = `${VERSION}-3ecb144f`;
const BUILD: BuildInfo = { version: VERSION, commit: SHA, dirty: false, built_at: null, image: null };

describe('GET /registry/node-images (task VM-279)', () => {
  let db: MasterDatabase;
  let app: FastifyInstance;
  let owner: string;
  let tags: Map<string, { digest: string; size_bytes: number }>;
  let calls: TagLookupInput[];
  let fail: Error | null;
  let start: (env?: Record<string, string>, build?: BuildInfo) => Promise<void>;

  beforeEach(async () => {
    db = memoryDb();
    const tokens = new TokenService({ repos: db.repos });
    owner = tokens.create({ scope: 'owner' }).secret;
    const redactor = new Redactor();
    tags = new Map();
    calls = [];
    fail = null;
    const lookup: RegistryTagLookup = {
      manifest: (input) => {
        calls.push(input);
        if (fail) return Promise.reject(fail);
        return Promise.resolve(tags.get(input.tag) ?? null);
      },
    };
    start = async (env = {}, build = BUILD) => {
      app = await buildApp({
        buildInfo: build,
        env: loadEnv({ VIBEM_ROLE: 'master', ...env }),
        logger: createLogger({ level: 'silent', redactor }),
        redactor,
        vault: new SecretVault({ repos: db.repos, key: Buffer.alloc(32, 9), redactor }),
        db,
        tokens,
        git: new FakeGitProvider(),
        registryTags: lookup,
      });
      await app.ready();
    };
    await start();
  });
  afterEach(async () => {
    await app.close();
    db.close();
  });

  const api = (method: string, url: string, payload?: unknown) =>
    app.inject({
      method: method as never,
      url: `/api/v1${url}`,
      headers: { authorization: `Bearer ${owner}` },
      ...(payload !== undefined ? { payload: payload as never } : {}),
    });
  const configure = async (registry: Record<string, unknown> = {}) => {
    const res = await api('PATCH', '/config', {
      registry: {
        kind: 'external',
        url: 'https://registry.example.com',
        namespace: 'vibemachine-hq',
        username: 'vibem-bot',
        secret: { value: WRITE },
        ...registry,
      },
    });
    expect(res.statusCode, res.body).toBe(200);
  };
  const job = (
    nodeId: string,
    status: string,
    result: Record<string, unknown> | null = null,
    error?: string,
    params?: Record<string, unknown>,
  ) => {
    const j = db.repos.jobs!.create({
      kind: NODE_IMAGE_BUILD_JOB,
      scope: 'node',
      node_id: nodeId,
      created_by: 'owner',
      ...(params ? { params: params as never } : {}),
    });
    db.repos.jobs!.update(j.id, {
      status: status as never,
      result: result as never,
      ...(error ? { error } : {}),
      ...(status === 'succeeded' || status === 'failed' ? { ended_at: new Date().toISOString() } : {}),
    });
    return j.id;
  };

  it('not configured: the reason, both default architectures and no lookup', async () => {
    const res = await api('GET', '/registry/node-images');
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({
      configured: false,
      reason: 'not_configured',
      version: TAG,
      repository: null,
      arches: [
        { arch: 'amd64', state: 'unknown', image: null, job: null, nodes: [] },
        { arch: 'arm64', state: 'unknown', image: null, job: null, nodes: [] },
      ],
    });
    expect(calls).toEqual([]);
  });

  it('current, missing, building and failed per architecture; joined nodes add their arch; the manifest tag', async () => {
    await configure();
    const pi = db.repos.nodes.create({ name: 'pi', arch: 'aarch64', vibem_version: VERSION });
    const deck = db.repos.nodes.create({ name: 'deck', arch: 'x86_64', vibem_version: VERSION });
    const rv = db.repos.nodes.create({ name: 'board', arch: 'riscv64', vibem_version: VERSION });
    tags.set(`${TAG}-arm64`, { digest: `sha256:${'b'.repeat(64)}`, size_bytes: 431_000_000 });
    job(pi.id, 'succeeded', { image: `${REPO}:${TAG}-arm64`, arch: 'arm64', node_name: 'pi' });
    const failed = job(deck.id, 'failed', null, 'build_failed: RUN pnpm build exited 1');
    const building = job(rv.id, 'running');

    const body = (await api('GET', '/registry/node-images')).json();
    expect(body).toMatchObject({
      configured: true,
      repository: REPO,
      version: TAG,
      build: `${VERSION}+3ecb144f`,
      manifest: { image: `${REPO}:${TAG}`, state: 'missing', error: null },
    });
    expect(body.arches.map((a: { arch: string }) => a.arch)).toEqual(['amd64', 'arm64', 'riscv64']);
    const [amd, arm, risc] = body.arches;
    expect(arm).toMatchObject({
      state: 'current',
      image: `${REPO}:${TAG}-arm64`,
      commit: '3ecb144f',
      digest: `sha256:${'b'.repeat(64)}`,
      size_bytes: 431_000_000,
      built_on: 'pi',
      nodes: [{ id: pi.id, name: 'pi' }],
    });
    expect(amd).toMatchObject({
      state: 'failed',
      digest: null,
      job: { id: failed, status: 'failed', node_name: 'deck', error: 'build_failed: RUN pnpm build exited 1' },
      nodes: [{ id: deck.id, name: 'deck' }],
    });
    expect(risc).toMatchObject({ state: 'building', job: { id: building, status: 'running', node_name: 'board' } });

    // Reads with the pull secret when there is one (else the write token), host from the URL.
    expect(calls[0]).toMatchObject({
      origin: 'https://registry.example.com',
      name: 'vibemachine-hq/vibemachine',
      tag: TAG,
      username: 'vibem-bot',
      password: WRITE,
    });
    await configure({ pull_secret: { value: PULL } });
    calls = [];
    await api('GET', '/registry/node-images');
    expect(calls.every((c) => c.password === PULL)).toBe(true);
    // Once amd64 is there too, and the manifest: all current.
    tags.set(`${TAG}-amd64`, { digest: `sha256:${'c'.repeat(64)}`, size_bytes: 1 });
    tags.set(TAG, { digest: `sha256:${'d'.repeat(64)}`, size_bytes: 0 });
    const after = (await api('GET', '/registry/node-images')).json();
    expect(after.manifest.state).toBe('current');
    expect(after.arches[0]).toMatchObject({ arch: 'amd64', state: 'current', built_on: null });
  });

  it('older (VM-533): only the moving alias of another build is there — never current, with its commit', async () => {
    await configure();
    const deck = db.repos.nodes.create({ name: 'deck', arch: 'x86_64', vibem_version: VERSION });
    const stale = `sha256:${'f'.repeat(64)}`;
    // A b21eccb8 build pushed earlier: its own tag and the alias `<version>-amd64` (same digest).
    tags.set(`${VERSION}-b21eccb8-amd64`, { digest: stale, size_bytes: 5 });
    tags.set(`${VERSION}-amd64`, { digest: stale, size_bytes: 5 });
    tags.set(VERSION, { digest: `sha256:${'a'.repeat(64)}`, size_bytes: 0 });
    job(deck.id, 'succeeded', {
      image: `${REPO}:${VERSION}-b21eccb8-amd64`,
      arch: 'amd64',
      node_name: 'deck',
      digest: stale,
      commit: 'b21eccb8aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    });
    const body = (await api('GET', '/registry/node-images')).json();
    expect(body.manifest).toMatchObject({ image: `${REPO}:${VERSION}`, state: 'older' });
    expect(body.arches[0]).toMatchObject({
      arch: 'amd64',
      state: 'older',
      image: `${REPO}:${VERSION}-amd64`,
      commit: 'b21eccb8',
      digest: stale,
      built_on: 'deck',
    });
    expect(body.arches[1]).toMatchObject({ arch: 'arm64', state: 'missing', commit: null });

    // A master without a commit (from sources, `+unknown`): no build tag, so nothing is ever current.
    await app.close();
    await start({}, { ...BUILD, commit: null });
    const unknown = (await api('GET', '/registry/node-images')).json();
    expect(unknown).toMatchObject({ version: VERSION, build: `${VERSION}+unknown` });
    expect(unknown.arches[0]).toMatchObject({ arch: 'amd64', state: 'older', commit: 'b21eccb8' });
    expect(unknown.manifest.state).toBe('older');
  });

  it('target=run (VM-314): the run image tag of VIBEM_RUN_IMAGE with run image builds only; configured: false without one', async () => {
    await configure();
    const none = await api('GET', '/registry/node-images?target=run');
    // An expected state (VM-616): 200 with the reason, no failed request in the browser.
    expect(none.statusCode).toBe(200);
    expect(none.json()).toMatchObject({ configured: false, reason: 'no_run_image', arches: [] });

    await app.close();
    await start({ VIBEM_RUN_IMAGE: 'vibemachine-run:prod-abc' });
    const pi = db.repos.nodes.create({ name: 'pi', arch: 'aarch64', vibem_version: VERSION });
    const RUN = 'registry.example.com/vibemachine-hq/vibemachine-run';
    tags.set('prod-abc-arm64', { digest: `sha256:${'e'.repeat(64)}`, size_bytes: 900_000_000 });
    job(pi.id, 'succeeded', { image: `${RUN}:prod-abc-arm64`, arch: 'arm64', node_name: 'pi' }, undefined, {
      target: 'run',
    });
    const nodeBuild = job(pi.id, 'running');
    const body = (await api('GET', '/registry/node-images?target=run')).json();
    expect(body).toMatchObject({
      configured: true,
      version: 'prod-abc',
      repository: RUN,
      manifest: { image: `${RUN}:prod-abc`, state: 'missing' },
    });
    expect(body.arches[1]).toMatchObject({ arch: 'arm64', state: 'current', built_on: 'pi' });
    expect(body.arches[0]).toMatchObject({ arch: 'amd64', state: 'missing', job: null });
    expect(calls.at(-1)).toMatchObject({ name: 'vibemachine-hq/vibemachine-run' });
    // The node image view ignores run builds and the other way round.
    const nodes = (await api('GET', '/registry/node-images')).json();
    expect(nodes.arches[1]).toMatchObject({ arch: 'arm64', state: 'building', job: { id: nodeBuild } });
  });

  it('a failing lookup: unknown with the error, never the token', async () => {
    await configure();
    fail = new TagLookupError('unauthorized', `the registry refused ${WRITE}`);
    const res = await api('GET', '/registry/node-images');
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.manifest).toMatchObject({ state: 'unknown', error: 'the registry refused ***' });
    expect(body.arches[1]).toMatchObject({ arch: 'arm64', state: 'unknown', error: 'the registry refused ***' });
    expect(res.body).not.toContain(WRITE);
  });
  it('POST /registry/node-images/prebuild (VM-553): per joined arch present, or no builder while nobody is connected', async () => {
    await configure();
    db.repos.nodes.create({ name: 'deck', arch: 'x86_64', vibem_version: VERSION });
    db.repos.nodes.create({ name: 'board', arch: 'riscv64', vibem_version: VERSION });
    tags.set(`${TAG}-riscv64`, { digest: `sha256:${'b'.repeat(64)}`, size_bytes: 1 });
    const res = await api('POST', '/registry/node-images/prebuild');
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({
      automatic: true,
      skipped: null,
      items: [
        {
          target: 'node',
          arch: 'amd64',
          image: `vibemachine:${TAG}-amd64`,
          state: 'no_builder',
          job_id: null,
          node_name: null,
          reason: 'no connected amd64 node can build the node image',
        },
        {
          target: 'node',
          arch: 'riscv64',
          image: `vibemachine:${TAG}-riscv64`,
          state: 'present',
          job_id: null,
          node_name: null,
          reason: null,
        },
      ],
    });
    expect(db.repos.jobs!.list({ kind: NODE_IMAGE_BUILD_JOB })).toEqual([]);
    const off = await api('PATCH', '/config', { registry: { prebuild_node_images: false } });
    expect(off.statusCode, off.body).toBe(200);
    expect((await api('POST', '/registry/node-images/prebuild')).json()).toMatchObject({ automatic: false });
  });
});
