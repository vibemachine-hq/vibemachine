// Node image build job over the node channel (task VM-277): a real master and node agent in-process; the node
// downloads the master's build context with its node token, and its docker CLI is a fake over a fake registry, so no
// image is built or pushed. Covers the job (progress lines, result), the token path (vault → node over loopback,
// never in logs/events), the manifest step, cancellation, the protocol check and the source route's authorisation.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { PROTOCOL_VERSION, VERSION, type Job, type JobLogLine, type NodeUpdateOffer } from '@vibem/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../master/src/app.js';
import type { BuildInfo } from '../../master/src/build-info.js';
import { TokenService } from '../../master/src/auth/tokens.js';
import { loadEnv } from '../../master/src/env.js';
import { FakeGitProvider } from '../../master/src/git/index.js';
import { createLogger } from '../../master/src/logger.js';
import { Redactor } from '../../master/src/redact.js';
import { SecretVault } from '../../master/src/secrets/index.js';
import { memoryDb } from '../../master/test/db.js';
import { fakeManifestLists } from '../../master/test/manifest-lists.js';
import { freeTestPort } from '../../master/test/ports.js';
import { NodeAgent, joinMaster, nodeHello } from '../src/index.js';
import { runImageBuild, type ImageBuildDocker } from '../src/image-build.js';

const TOKEN = 'ghp_registryWriteToken0123456789abcdef';
const SOURCE = 'fake build context tarball bytes';
const REPO = 'registry.example.com/vibemachine-hq/vibemachine';

let lastPort = 3106;
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  vi.unstubAllEnvs();
});

async function until(cond: () => boolean | Promise<boolean>, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Fake docker CLI: `arch`, a shared registry (set of refs); `hold` keeps `build` running until the signal aborts. */
function fakeDocker(arch: string, registry: Set<string>, opts: { hold?: boolean } = {}) {
  const calls: string[][] = [];
  const docker: ImageBuildDocker = {
    run: async (args, o) => {
      calls.push(args);
      if (args[0] === 'version') return { code: 0, out: `${arch}\n` };
      if (args[0] === 'build') {
        o.onLine?.('#5 [build 1/2] FROM node:22-bookworm-slim');
        o.onLine?.('#9 [build 2/2] RUN pnpm build');
        if (opts.hold) {
          await new Promise<void>((resolve) => o.signal?.addEventListener('abort', () => resolve(), { once: true }));
          return { code: 1, out: 'cancelled' };
        }
        return { code: 0, out: '' };
      }
      if (args[0] === 'image') return { code: 0, out: arch };
      if (args[0] === 'login')
        return o.stdin === `${TOKEN}\n` ? { code: 0, out: 'ok' } : { code: 1, out: 'unauthorized' };
      if (args[0] === 'push') {
        registry.add(args[1]!);
        return { code: 0, out: `digest: sha256:${'c'.repeat(64)} size: 9` };
      }
      if (args[0] === 'manifest' && args[1] === 'inspect') return { code: registry.has(args[2]!) ? 0 : 1, out: '' };
      if (args[0] === 'manifest' && args[1] === 'push') registry.add(args.at(-1)!);
      return { code: 0, out: '' };
    },
  };
  return { docker, calls };
}

async function setup(
  opts: {
    proto?: number;
    source?: boolean;
    hold?: boolean;
    registry?: Set<string>;
    runImage?: string;
    build?: BuildInfo;
    /** The node speaks an older protocol (VM-531): it is refused, nothing waits for it to connect. */
    mismatched?: boolean;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'vibem-image-build-e2e-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const tarball = join(dir, 'node-source.tar.gz');
  writeFileSync(tarball, SOURCE);
  vi.stubEnv('VIBEM_NODE_SOURCE_TARBALL', opts.source === false ? join(dir, 'missing.tar.gz') : tarball);

  const db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  const owner = tokens.create({ scope: 'owner' }).secret;
  const redactor = new Redactor();
  let logs = '';
  const registry = opts.registry ?? new Set<string>();
  // The master writes the multi-arch manifest itself (VM-456): a fake over the same registry set.
  const registryManifestLists = fakeManifestLists(registry);

  const app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master', ...(opts.runImage ? { VIBEM_RUN_IMAGE: opts.runImage } : {}) }),
    logger: createLogger({
      level: 'trace',
      redactor,
      destination: new Writable({
        write(chunk: Buffer, _enc, cb) {
          logs += chunk.toString();
          cb();
        },
      }),
    }),
    redactor,
    vault: new SecretVault({ repos: db.repos, key: Buffer.alloc(32, 7), redactor }),
    db,
    tokens,
    git: new FakeGitProvider(),
    registryManifestLists,
    ...(opts.build ? { buildInfo: opts.build } : {}),
    // Registry lookups (node update, VM-531) answer from the same set of refs.
    registryTags: {
      manifest: ({ origin, name, tag }) =>
        Promise.resolve(
          registry.has(`${new URL(origin).host}/${name}:${tag}`)
            ? { digest: `sha256:${'c'.repeat(64)}`, size_bytes: 9 }
            : null,
        ),
    },
  });
  let port = await freeTestPort(lastPort >= 3119 ? 3101 : lastPort + 1);
  for (;;) {
    try {
      await app.listen({ port, host: '127.0.0.1' });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE' || port >= 3119) throw err;
      port = await freeTestPort(port + 1);
    }
  }
  lastPort = port;
  cleanups.push(async () => {
    await app.close();
    db.close();
  });
  const url = `http://127.0.0.1:${port}`;
  const call = async (method: string, path: string, body?: unknown, token = owner) => {
    const res = await fetch(`${url}/api/v1${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: res.status, body: json as Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
  };
  const cfg = await call('PATCH', '/config', {
    registry: {
      kind: 'external',
      url: 'https://registry.example.com',
      namespace: 'vibemachine-hq',
      username: 'vibem-bot',
      secret: { value: TOKEN },
    },
  });
  expect(cfg.status, JSON.stringify(cfg.body)).toBe(200);

  const fake = fakeDocker('aarch64', registry, opts.hold ? { hold: true } : {});
  const extracted: string[] = [];
  const jt = app.nodes!.createJoinToken({ name: 'pi' });
  const joined = await joinMaster({
    master: url,
    joinToken: jt.secret,
    name: 'pi',
    hello: nodeHello({ arch: 'arm64' }),
  });
  /** A node process (a container start): the same token; `offers` collects update offers (VM-531). */
  const startAgent = (proto?: number, offers?: NodeUpdateOffer[]) => {
    const a = new NodeAgent({
      master: url,
      token: joined.token,
      hello: () => nodeHello({ arch: 'arm64', ...(proto !== undefined ? { proto } : {}) }),
      heartbeat: () => ({}),
      imageBuild: (input, ctx) =>
        runImageBuild(input, ctx, fake.docker, async (file) => {
          const { readFileSync } = await import('node:fs');
          extracted.push(readFileSync(file, 'utf8'));
        }),
      ...(offers ? { onUpdateOffer: (o: NodeUpdateOffer) => void offers.push(o) } : {}),
      initialBackoffMs: 20,
    });
    cleanups.push(() => a.stop());
    a.start();
    return a;
  };
  const agent = startAgent(opts.proto);
  if (!opts.mismatched) await until(() => app.nodes!.connected(joined.node.id));
  const job = async (id: string) => (await call('GET', `/jobs/${id}`)).body as unknown as Job;
  const jobLog = async (id: string) =>
    ((await call('GET', `/jobs/${id}/logs?limit=500`)).body.items as JobLogLine[]).map((l) => l.line);
  return {
    app,
    db,
    call,
    job,
    jobLog,
    fake,
    extracted,
    registry,
    lists: registryManifestLists.calls,
    retags: registryManifestLists.retags,
    nodeToken: joined.token,
    nodeId: joined.node.id,
    agent,
    startAgent,
    logs: () => logs,
  };
}

describe('a node refused for its protocol builds its own update image (VM-531)', () => {
  it('the update job holds its next connection open for image.build, then the offer goes out', async () => {
    const OLD = PROTOCOL_VERSION - 2;
    const t = await setup({ proto: OLD, mismatched: true });
    // Refused: cordoned for the protocol, its process ends (a container restarts it).
    await until(() => t.agent.state === 'incompatible');
    expect(t.db.repos.nodes.get(t.nodeId)).toMatchObject({ status: 'cordoned', cordon_reason: 'protocol_mismatch' });

    const res = await t.call('POST', '/nodes/pi/image-update', {});
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    const id = res.body.job_id as string;
    await until(async () => (await t.jobLog(id)).some((l) => l.includes('builds it itself when it connects again')));

    // The restarted node is refused again but kept on a build-only connection: it builds and pushes.
    const restarted = t.startAgent(OLD);
    await until(() => t.registry.has(`${REPO}:${VERSION}-arm64`), 15_000);
    await until(() => restarted.state === 'incompatible');
    expect(t.fake.calls.some((c) => c[0] === 'build')).toBe(true);
    expect(t.db.repos.nodes.get(t.nodeId)?.status).toBe('cordoned');
    expect(t.app.nodes!.connected(t.nodeId)).toBe(false);

    // Its next start gets the update offer of the image it just built.
    const offers: NodeUpdateOffer[] = [];
    t.startAgent(OLD, offers);
    await until(() => offers.length > 0, 15_000);
    expect(offers[0]).toMatchObject({ image: `${REPO}:${VERSION}-arm64` });
    const log = await t.jobLog(id);
    expect(log).toContain(`building node image ${REPO}:${VERSION}-arm64 on pi over its build-only connection`);
    expect(log).toContain('pi built its images; it reconnects for the update offer');
    expect(log.join('\n')).not.toContain(TOKEN);
    await t.call('POST', `/jobs/${id}/cancel`, {});
  });
});

describe('node image build job (task VM-277)', () => {
  it('builds on the node from the master build context and pushes <version>-<arch>; progress in the job log', async () => {
    const t = await setup();
    const res = await t.call('POST', '/nodes/pi/image-build', {});
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    const id = res.body.job_id as string;
    await until(async () => ['succeeded', 'failed'].includes((await t.job(id)).status), 15_000);
    const job = await t.job(id);
    expect(job.status, job.error ?? '').toBe('succeeded');
    expect(job).toMatchObject({ kind: 'node.image_build', scope: 'node', progress: { percent: 100 } });
    expect(job.result).toMatchObject({
      image: `${REPO}:${VERSION}-arm64`,
      arch: 'arm64',
      pushed: true,
      digest: `sha256:${'c'.repeat(64)}`,
      node_name: 'pi',
      registry: 'registry.example.com',
      // arm64 alone: amd64 is not in the registry yet.
      manifest: { status: 'skipped', image: `${REPO}:${VERSION}` },
    });
    // The node really fetched the master's build context with its node token.
    expect(t.extracted).toEqual([SOURCE]);
    expect(t.registry.has(`${REPO}:${VERSION}-arm64`)).toBe(true);

    const log = await t.jobLog(id);
    expect(log).toContain('#9 [build 2/2] RUN pnpm build');
    expect(log.some((l) => l.includes(`pushed ${REPO}:${VERSION}-arm64`))).toBe(true);
    const events = JSON.stringify(t.db.repos.events.list({ limit: 1000 }));
    expect(events).toContain('node.source_served');
    for (const dump of [JSON.stringify(job), log.join('\n'), events, t.logs()]) expect(dump).not.toContain(TOKEN);

    // One build per node at a time: a second request while none is active starts a new job.
    const again = await t.call('POST', '/nodes/pi/image-build', { push: false });
    expect(again.status).toBe(202);
    expect(again.body.job_id).not.toBe(id);
  });

  it('a master built from a commit (VM-533): <version>-<sha>-<arch>, the moving aliases, the build identity', async () => {
    const SHA = '3ecb144f0123456789abcdef0123456789abcdef';
    const TAG = `${VERSION}-3ecb144f`;
    const registry = new Set([`${REPO}:${TAG}-amd64`]);
    const t = await setup({
      registry,
      build: { version: VERSION, commit: SHA, dirty: false, built_at: null, image: null },
    });
    const id = (await t.call('POST', '/nodes/pi/image-build', {})).body.job_id as string;
    await until(async () => ['succeeded', 'failed'].includes((await t.job(id)).status), 15_000);
    const job = await t.job(id);
    expect(job.status, job.error ?? '').toBe('succeeded');
    expect(job.result).toMatchObject({
      image: `${REPO}:${TAG}-arm64`,
      commit: SHA,
      manifest: { status: 'pushed', image: `${REPO}:${TAG}` },
      aliases: [`${REPO}:${VERSION}-arm64`, `${REPO}:latest-arm64`, `${REPO}:${VERSION}`, `${REPO}:latest`],
    });
    for (const tag of [`${TAG}-arm64`, `${VERSION}-arm64`, 'latest-arm64', TAG, VERSION, 'latest']) {
      expect(registry.has(`${REPO}:${tag}`), tag).toBe(true);
    }
    expect(t.retags.map((r) => [r.from, r.to])).toEqual([
      [`${TAG}-arm64`, [`${VERSION}-arm64`, 'latest-arm64']],
      [TAG, [VERSION, 'latest']],
    ]);
    // The node builds with the build identity: /version, `vibem --version` and the OCI labels of the image.
    const build = t.fake.calls.find((c) => c[0] === 'build')!;
    expect(build).toContain(`VIBEM_BUILD_COMMIT=${SHA}`);
    expect(build).toContain(`VIBEM_BUILD_VERSION=${VERSION}+3ecb144f`);
    expect(build).toContain('VIBEM_BUILD_DIRTY=0');
    expect(build).toContain(`${REPO}:${TAG}-arm64`);
  });

  it('pushes the multi-arch manifest once the other architecture is in the registry', async () => {
    const registry = new Set([`${REPO}:${VERSION}-amd64`]);
    const t = await setup({ registry });
    const res = await t.call('POST', '/nodes/pi/image-build', {});
    const id = res.body.job_id as string;
    await until(async () => ['succeeded', 'failed'].includes((await t.job(id)).status), 15_000);
    expect((await t.job(id)).result).toMatchObject({ manifest: { status: 'pushed', image: `${REPO}:${VERSION}` } });
    expect(registry.has(`${REPO}:${VERSION}`)).toBe(true);
    // Written by the master with the registry's write token; the node no longer runs `docker manifest` (VM-456).
    expect(t.lists).toEqual([
      {
        version: VERSION,
        username: 'vibem-bot',
        origin: 'https://registry.example.com',
        name: 'vibemachine-hq/vibemachine',
        arches: ['amd64', 'arm64'],
        password: TOKEN,
      },
    ]);
    expect(t.fake.calls.some((c) => c[0] === 'manifest')).toBe(false);
    expect(await t.jobLog(id)).toContain(`pushed manifest ${REPO}:${VERSION} (amd64, arm64; sha256:${'d'.repeat(64)})`);
  });

  it('cancelling the job stops the build on the node', async () => {
    const t = await setup({ hold: true });
    const id = (await t.call('POST', '/nodes/pi/image-build', {})).body.job_id as string;
    await until(async () => (await t.jobLog(id)).includes('#9 [build 2/2] RUN pnpm build'), 15_000);
    expect((await t.call('POST', `/jobs/${id}/cancel`)).status).toBe(200);
    await until(async () => (await t.job(id)).status === 'cancelled', 15_000);
    expect(t.fake.calls.some((c) => c[0] === 'push')).toBe(false);
  });

  it('409: no build context (no_source)', async () => {
    // An older node (protocol < 30, node_outdated) can no longer connect to a protocol-31 master (it accepts N-1 = 30):
    // registry.test.ts covers the refusal in RegistryService.
    const none = await setup({ source: false });
    const r2 = await none.call('POST', '/nodes/pi/image-build', {});
    expect(r2.status).toBe(409);
    expect(r2.body.error.details).toMatchObject({ reason: 'no_source' });
  });

  it("target run (VM-298): builds images/vibemachine-run tagged like the master's run image; refused without one", async () => {
    const none = await setup();
    const refused = await none.call('POST', '/nodes/pi/image-build', { target: 'run' });
    expect(refused.status).toBe(409);
    expect(refused.body.error.details).toMatchObject({ reason: 'no_run_image' });
    for (const c of cleanups.splice(0).reverse()) await c();

    const registry = new Set([`registry.example.com/vibemachine-hq/vibemachine-run:prod-abc-amd64`]);
    const t = await setup({ runImage: 'vibemachine-run:prod-abc', registry });
    const res = await t.call('POST', '/nodes/pi/image-build', { target: 'run' });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    const id = res.body.job_id as string;
    await until(async () => ['succeeded', 'failed'].includes((await t.job(id)).status), 15_000);
    const job = await t.job(id);
    expect(job.status, job.error ?? '').toBe('succeeded');
    const RUN_REPO = 'registry.example.com/vibemachine-hq/vibemachine-run';
    expect(job.result).toMatchObject({
      image: `${RUN_REPO}:prod-abc-arm64`,
      pushed: true,
      // amd64 was there already: the multi-arch tag nodes pull is pushed.
      manifest: { status: 'pushed', image: `${RUN_REPO}:prod-abc` },
    });
    const build = t.fake.calls.find((c) => c[0] === 'build')!;
    expect(build[build.indexOf('-f') + 1]).toMatch(/images\/vibemachine-run\/Dockerfile$/);
    expect(build).toContain('vibem.run-image=prod-abc');
    expect(registry.has(`${RUN_REPO}:prod-abc`)).toBe(true);
    // Not a node image: the node images status does not count it as a build.
    const status = (await t.call('GET', '/registry/node-images')).body;
    expect(JSON.stringify(status)).not.toContain(id);
  });

  it('the build context route serves node tokens only', async () => {
    const t = await setup();
    const asOwner = await t.call('GET', '/nodes/source.tar.gz');
    expect(asOwner.status).toBe(403);
    const asNode = await t.call('GET', '/nodes/source.tar.gz', undefined, t.nodeToken);
    expect(asNode.status).toBe(200);
    expect(asNode.body).toBe(SOURCE);
  });
});
