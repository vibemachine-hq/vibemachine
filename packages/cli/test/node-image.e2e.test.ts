// `vibem node image build` (task VM-278): a real master and node agent in-process; the node's docker CLI is a fake
// over a fake registry (as in packages/node/test/image-build.e2e.test.ts), so no image is built or pushed.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VERSION } from '@vibem/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../master/src/app.js';
import { TokenService } from '../../master/src/auth/tokens.js';
import { loadEnv } from '../../master/src/env.js';
import { FakeGitProvider } from '../../master/src/git/index.js';
import { createLogger } from '../../master/src/logger.js';
import { Redactor } from '../../master/src/redact.js';
import { SecretVault } from '../../master/src/secrets/index.js';
import { memoryDb } from '../../master/test/db.js';
import { fakeManifestLists } from '../../master/test/manifest-lists.js';
import { freeTestPort } from '../../master/test/ports.js';
import { NodeAgent, joinMaster, nodeHello } from '../../node/src/index.js';
import { runImageBuild, type ImageBuildDocker } from '../../node/src/image-build.js';
import { main } from '../src/index.js';
import { imageBuildLines, nodeImageLines } from '../src/commands/nodes.js';
import { fakeIO } from './io.js';

const TOKEN = 'ghp_registryWriteToken0123456789abcdef';
const REPO = 'registry.example.com/vibemachine-hq/vibemachine';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  vi.unstubAllEnvs();
});

async function until(cond: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Fake docker CLI of an arm64 node over the shared `registry` (set of refs). */
function fakeDocker(registry: Set<string>): ImageBuildDocker {
  return {
    run: async (args, o) => {
      if (args[0] === 'version') return { code: 0, out: 'aarch64\n' };
      if (args[0] === 'build') {
        o.onLine?.('#9 [build 2/2] RUN pnpm build');
        return { code: 0, out: '' };
      }
      if (args[0] === 'image') return { code: 0, out: 'arm64' };
      if (args[0] === 'login') return { code: 0, out: 'ok' };
      if (args[0] === 'push') {
        registry.add(args[1]!);
        return { code: 0, out: `digest: sha256:${'c'.repeat(64)} size: 9` };
      }
      if (args[0] === 'manifest' && args[1] === 'inspect') return { code: registry.has(args[2]!) ? 0 : 1, out: '' };
      if (args[0] === 'manifest' && args[1] === 'push') registry.add(args.at(-1)!);
      return { code: 0, out: '' };
    },
  };
}

async function setup(opts: { proto?: number; registry?: Set<string>; commit?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'vibem-cli-node-image-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const tarball = join(dir, 'node-source.tar.gz');
  writeFileSync(tarball, 'fake build context');
  vi.stubEnv('VIBEM_NODE_SOURCE_TARBALL', tarball);

  const db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  const owner = tokens.create({ scope: 'owner' }).secret;
  const redactor = new Redactor();
  const registry = opts.registry ?? new Set<string>();
  const app = await buildApp({
    ...(opts.commit
      ? { buildInfo: { version: VERSION, commit: opts.commit, dirty: false, built_at: null, image: null } }
      : {}),
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: createLogger({ level: 'silent', redactor }),
    redactor,
    vault: new SecretVault({ repos: db.repos, key: Buffer.alloc(32, 7), redactor }),
    db,
    tokens,
    git: new FakeGitProvider(),
    // The master writes the multi-arch manifest (VM-456).
    registryManifestLists: fakeManifestLists(registry),
    // Tag lookups (VM-279/VM-553) over the same fake registry.
    registryTags: {
      manifest: async ({ tag }) =>
        registry.has(`${REPO}:${tag}`) ? { digest: `sha256:${'c'.repeat(64)}`, size_bytes: 9 } : null,
    },
  });
  let port = await freeTestPort(3101);
  for (;;) {
    try {
      await app.listen({ port, host: '127.0.0.1' });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE' || port >= 3119) throw err;
      port = await freeTestPort(port + 1);
    }
  }
  cleanups.push(async () => {
    await app.close();
    db.close();
  });
  const url = `http://127.0.0.1:${port}`;
  const vibem = async (argv: string[]) => {
    const io = fakeIO({ env: { VIBEM_API: url, VIBEM_TOKEN: owner } });
    const code = await main(argv, io);
    return { code, out: io.stdout, err: io.stderr };
  };
  const res = await fetch(`${url}/api/v1/config`, {
    method: 'PATCH',
    headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      registry: {
        kind: 'external',
        url: 'https://registry.example.com',
        namespace: 'vibemachine-hq',
        username: 'vibem-bot',
        secret: { value: TOKEN },
      },
    }),
  });
  expect(res.status, await res.text()).toBe(200);

  const docker = fakeDocker(registry);
  const jt = app.nodes!.createJoinToken({ name: 'pi' });
  const joined = await joinMaster({ master: url, joinToken: jt.secret, name: 'pi', hello: nodeHello() });
  const agent = new NodeAgent({
    master: url,
    token: joined.token,
    hello: () => nodeHello(opts.proto !== undefined ? { proto: opts.proto } : {}),
    heartbeat: () => ({}),
    imageBuild: (input, ctx) => runImageBuild(input, ctx, docker, async () => {}),
    initialBackoffMs: 20,
  });
  cleanups.push(() => agent.stop());
  agent.start();
  await until(() => app.nodes!.connected(joined.node.id));
  return { vibem, registry };
}

describe('vibem node image build (task VM-278)', () => {
  it('queues the job and prints its id; --wait follows it and prints the image and the manifest', async () => {
    const t = await setup();
    const queued = await t.vibem(['node', 'image', 'build', 'pi']);
    expect(queued.code, queued.err.join('\n')).toBe(0);
    expect(queued.out[0]).toMatch(/^[0-9A-Z]{26} {2}queued node\.image_build \(vibem job show [0-9A-Z]{26}; /);
    const id = queued.out[0]!.split(' ')[0]!;
    const job = async () => JSON.parse((await t.vibem(['job', 'show', id, '--json'])).out.join('\n'));
    // No --manifest: the CLI asks for none (the API default is true).
    expect(await job()).toMatchObject({ params: { push: true, manifest: false } });
    const end = Date.now() + 15_000;
    while ((await job()).status !== 'succeeded' && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
    expect((await job()).result).toMatchObject({ manifest: { status: 'not_requested' } });

    // The other architecture is in the registry, so --manifest pushes the multi-arch tag.
    t.registry.add(`${REPO}:${VERSION}-amd64`);
    const done = await t.vibem(['node', 'image', 'build', 'pi', '--manifest', '--wait']);
    expect(done.code, done.err.join('\n')).toBe(0);
    const text = done.out.join('\n');
    expect(text).toMatch(/queued node\.image_build/);
    expect(text).toMatch(/node\.image_build {2}succeeded {2}100%/);
    expect(text).toContain(`pushed  ${REPO}:${VERSION}-arm64  sha256:${'c'.repeat(64)}  build `);
    expect(text).toContain(`manifest pushed  ${REPO}:${VERSION}`);
    expect(t.registry.has(`${REPO}:${VERSION}`)).toBe(true);
    expect(text).not.toContain(TOKEN);
  });

  it('usage errors', async () => {
    // A node older than protocol 30 (node_outdated) can no longer connect to a protocol-31 master (task VM-208);
    // the refusal itself is covered in packages/master/test/registry.test.ts.
    const t = await setup();
    expect((await t.vibem(['node', 'image', 'build', 'pi', '--timeout', '5'])).code).toBe(2);
    expect((await t.vibem(['node', 'image', 'build', 'pi', '--manifest', '--no-push'])).code).toBe(2);
    // --run (task VM-298) asks for the run image; this master has no VIBEM_RUN_IMAGE.
    const run = await t.vibem(['node', 'image', 'build', 'pi', '--run']);
    expect(run.code).toBe(1);
    expect(run.err.join('\n')).toMatch(/no run image to build \(VIBEM_RUN_IMAGE is not set\)/);
  });
});

describe('vibem node image build --all-arches (task VM-553)', () => {
  it("queues the master build's missing image on the joined node of that arch; building while it runs", async () => {
    const sha = '3ecb144f0123456789abcdef0123456789abcdef';
    const t = await setup({ commit: sha });
    const first = await t.vibem(['node', 'image', 'build', '--all-arches']);
    expect(first.code, first.err.join('\n')).toBe(0);
    expect(first.out[0]).toMatch(
      new RegExp(
        `^vibemachine:${VERSION.replace(/\./g, '\\.')}-3ecb144f-(amd64|arm64) {2}queued {2}on pi {2}job [0-9A-Z]{26}$`,
      ),
    );
    expect(first.out.at(-1)).toBe('1 build queued (vibem job ls; vibem node image ls)');
    const id = first.out[0]!.split('job ')[1]!;
    const job = async () => JSON.parse((await t.vibem(['job', 'show', id, '--json'])).out.join('\n'));
    // The node's own arch (the host's); the fake docker builds arm64.
    const arch = /-(amd64|arm64) /.exec(first.out[0]!)![1];
    expect(await job()).toMatchObject({ key: `prebuild:node:${arch}:${VERSION}-3ecb144f`, created_by: 'owner' });
    // Asked again while it builds: building, nothing new.
    const again = await t.vibem(['node', 'image', 'build', '--all-arches', '--json']);
    expect(JSON.parse(again.out.join('\n')).items).toMatchObject([
      { arch, state: expect.stringMatching(/building|present/) },
    ]);
    const end = Date.now() + 15_000;
    while ((await job()).status !== 'succeeded' && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
    expect((await job()).status).toBe('succeeded');
    expect(t.registry.has(`${REPO}:${VERSION}-3ecb144f-arm64`)).toBe(true);
  });

  it('usage errors; no commit: nothing to build', async () => {
    const t = await setup();
    expect((await t.vibem(['node', 'image', 'build'])).code).toBe(2);
    expect((await t.vibem(['node', 'image', 'build', 'pi', '--all-arches'])).code).toBe(2);
    expect((await t.vibem(['node', 'image', 'build', '--all-arches', '--wait'])).code).toBe(2);
    const none = await t.vibem(['node', 'image', 'build', '--all-arches']);
    expect(none.code).toBe(0);
    expect(none.out).toEqual([
      'nothing to build: this master has no build commit: its images have no tag of their own',
    ]);
  });
});

describe('imageBuildLines', () => {
  it('a build without push and without manifest; nothing for an empty result', () => {
    expect(
      imageBuildLines({
        image: 'r/ns/vibemachine:1.0.0-amd64',
        pushed: false,
        digest: null,
        build_ms: 61_400,
        push_ms: null,
        manifest: { status: 'not_requested', image: null, reason: null },
      }),
    ).toEqual(['built  r/ns/vibemachine:1.0.0-amd64  build 61 s']);
    expect(imageBuildLines(null)).toEqual([]);
    expect(imageBuildLines({})).toEqual([]);
  });
});

describe('nodeImageLines (task VM-279)', () => {
  it('per architecture: state, digest, size, builder, the build hint; not configured', () => {
    const base = {
      configured: true,
      reason: null,
      message: null,
      version: '0.5.0',
      repository: 'r.example.com/ns/vibemachine',
      manifest: { image: 'r.example.com/ns/vibemachine:0.5.0', state: 'missing' as const, error: null },
    };
    const arch = {
      digest: null,
      size_bytes: null,
      error: null,
      built_on: null,
      built_at: null,
      job: null,
      nodes: [] as { id: string; name: string }[],
    };
    expect(
      nodeImageLines({
        ...base,
        arches: [
          { ...arch, arch: 'amd64', image: 'x', state: 'missing', nodes: [{ id: 'N2', name: 'deck' }] },
          {
            ...arch,
            arch: 'arm64',
            image: 'y',
            state: 'current',
            digest: `sha256:${'b'.repeat(64)}`,
            size_bytes: 431_000_000,
            built_on: 'pi',
          },
          { ...arch, arch: 'riscv64', image: 'z', state: 'missing' },
        ],
      }),
    ).toEqual([
      'r.example.com/ns/vibemachine:0.5.0  manifest missing',
      'amd64  missing  build: vibem node image build deck',
      'arm64  current  sha256:bbbbbbbbbbbb…  431 MB  built on pi',
      'riscv64  missing  no node of this arch',
    ]);
    // VM-533: the master's build; an alias of another build is an older build, never current.
    expect(
      nodeImageLines({
        ...base,
        version: '0.5.0-3ecb144f',
        build: '0.5.0+3ecb144f',
        manifest: { ...base.manifest, state: 'older' },
        arches: [
          {
            ...arch,
            arch: 'amd64',
            image: 'x',
            state: 'older',
            commit: 'b21eccb8',
            nodes: [{ id: 'N2', name: 'deck' }],
          },
        ],
      }),
    ).toEqual([
      'r.example.com/ns/vibemachine:0.5.0-3ecb144f  manifest older build',
      'master build 0.5.0+3ecb144f',
      'amd64  older build (b21eccb8)  build: vibem node image build deck',
    ]);
    expect(
      nodeImageLines({
        ...base,
        configured: false,
        reason: 'not_configured',
        message: 'no container registry is configured',
        repository: null,
        arches: [],
      }),
    ).toEqual(['no usable registry (not_configured): no container registry is configured — vibemachine 0.5.0']);
  });
});
