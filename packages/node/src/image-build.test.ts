// Node image build (task VM-277): fake docker CLI + fake registry, fake download and unpack. No real build or push.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ImageBuildError } from './image-build.js';
import {
  buildStepFraction,
  dockerArch,
  pushDigest,
  runImageBuild,
  type ImageBuildContext,
  type ImageBuildDocker,
  type ImageBuildInput,
} from './image-build.js';

const PASSWORD = 'gta_s3cret-registry-token';
const DIGEST = `sha256:${'ab'.repeat(32)}`;

const input = (over: Partial<ImageBuildInput> = {}): ImageBuildInput => ({
  image: 'gitea.example.com/vibemachine/vibemachine',
  version: '0.4.0',
  commit: 'abc1234',
  push: true,
  registry: 'gitea.example.com',
  username: 'vibem-bot',
  password: PASSWORD,
  manifest_arches: null,
  ...over,
});

interface Call {
  args: string[];
  stdin?: string;
  env?: Record<string, string>;
  configDir: string;
}

/** A fake docker CLI over a fake registry (a set of pushed refs). */
function fakeDocker(
  opts: { arch?: string; builtArch?: string; registry?: Set<string>; fail?: Record<string, string> } = {},
) {
  const calls: Call[] = [];
  const registry = opts.registry ?? new Set<string>();
  const local = new Set<string>();
  let loggedIn = false;
  const docker: ImageBuildDocker = {
    run: async (args, o) => {
      calls.push({
        args,
        configDir: o.configDir,
        ...(o.stdin ? { stdin: o.stdin } : {}),
        ...(o.env ? { env: o.env } : {}),
      });
      const fail = opts.fail?.[args[0]!];
      if (fail) return { code: 1, out: fail };
      switch (args[0]) {
        case 'version':
          return { code: 0, out: `${opts.arch ?? 'arm64'}\n` };
        case 'build': {
          const tag = args[args.indexOf('-t') + 1]!;
          o.onLine?.('#1 [internal] load build definition from Dockerfile');
          o.onLine?.('#5 [build 1/4] FROM docker.io/library/node:22-bookworm-slim');
          o.onLine?.('#9 [build 3/4] RUN pnpm install --frozen-lockfile');
          o.onLine?.(`#12 using ${PASSWORD} somewhere it should not`);
          local.add(tag);
          return { code: 0, out: 'done' };
        }
        case 'image':
          return local.has(args.at(-1)!)
            ? { code: 0, out: `${opts.builtArch ?? opts.arch ?? 'arm64'}\n` }
            : { code: 1, out: 'No such image' };
        case 'login':
          loggedIn = o.stdin === `${PASSWORD}\n`;
          return loggedIn ? { code: 0, out: 'Login Succeeded' } : { code: 1, out: 'unauthorized' };
        case 'push':
          if (!loggedIn) return { code: 1, out: 'denied: requested access to the resource is denied' };
          registry.add(args[1]!);
          return { code: 0, out: `0.4.0-arm64: digest: ${DIGEST} size: 1234` };
        case 'manifest':
          if (args[1] === 'inspect')
            return registry.has(args[2]!) ? { code: 0, out: '{}' } : { code: 1, out: 'no such manifest' };
          if (args[1] === 'create') return { code: 0, out: 'Created manifest list' };
          if (args[1] === 'push') {
            registry.add(args.at(-1)!);
            return { code: 0, out: DIGEST };
          }
          return { code: 1, out: 'unknown' };
        case 'logout':
          loggedIn = false;
          return { code: 0, out: '' };
        default:
          return { code: 1, out: `unexpected ${args.join(' ')}` };
      }
    },
  };
  return { docker, calls, registry };
}

function context(signal = new AbortController().signal) {
  const progress: { percent: number | null; lines: string[] }[] = [];
  const downloads: string[] = [];
  const ctx: ImageBuildContext = {
    signal,
    progress: (percent, lines) => progress.push({ percent, lines }),
    fetchSource: async (dest) => {
      downloads.push(dest);
      writeFileSync(dest, 'tarball');
    },
  };
  const extracted: { tarball: string; dir: string; content: string }[] = [];
  const extract = async (tarball: string, dir: string) => {
    extracted.push({ tarball, dir, content: readFileSync(tarball, 'utf8') });
  };
  return { ctx, progress, downloads, extract, extracted, lines: () => progress.flatMap((p) => p.lines) };
}

describe('node image build (task VM-277)', () => {
  it('builds natively with BuildKit from the unpacked context, tags <version>-<arch>, logs in on stdin and pushes', async () => {
    const d = fakeDocker({ arch: 'aarch64' });
    const c = context();
    const res = await runImageBuild(input(), c.ctx, d.docker, c.extract);
    expect(res).toMatchObject({
      image: 'gitea.example.com/vibemachine/vibemachine:0.4.0-arm64',
      arch: 'arm64',
      pushed: true,
      digest: DIGEST,
      manifest: { status: 'not_requested' },
    });
    expect(c.extracted).toEqual([expect.objectContaining({ content: 'tarball' })]);

    const build = d.calls.find((x) => x.args[0] === 'build')!;
    expect(build.env).toEqual({ DOCKER_BUILDKIT: '1' });
    expect(build.args).toContain('--progress');
    expect(build.args).toContain('VIBEM_BUILD_COMMIT=abc1234');
    expect(build.args.at(-1)).toBe(c.extracted[0]!.dir); // a directory, not the tarball on stdin
    expect(build.args[build.args.indexOf('-f') + 1]).toBe(join(c.extracted[0]!.dir, 'images/vibemachine/Dockerfile'));

    // The password goes in on stdin only, into a throwaway config dir; logout afterwards; the dir is removed.
    const login = d.calls.find((x) => x.args[0] === 'login')!;
    expect(login.args).not.toContain(PASSWORD);
    expect(login.stdin).toBe(`${PASSWORD}\n`);
    expect(d.calls.at(-1)!.args).toEqual(['logout', 'gitea.example.com']);
    expect(existsSync(login.configDir)).toBe(false);
    expect(d.calls.map((x) => x.args[0])).toEqual(['version', 'build', 'image', 'login', 'push', 'logout']);

    // Progress: build lines arrive (scrubbed), percent rises to 100.
    const lines = c.lines();
    expect(lines).toContain('#9 [build 3/4] RUN pnpm install --frozen-lockfile');
    expect(lines.join('\n')).not.toContain(PASSWORD);
    expect(lines.join('\n')).toContain('***');
    const percents = c.progress.map((p) => p.percent).filter((p): p is number => p !== null);
    expect(percents).toEqual([...percents].sort((a, b) => a - b));
    expect(percents.at(-1)).toBe(100);
  });

  it('pushes the multi-arch manifest only when every architecture is in the registry', async () => {
    const registry = new Set<string>();
    const first = fakeDocker({ arch: 'arm64', registry });
    const c1 = context();
    const r1 = await runImageBuild(input({ manifest_arches: ['amd64', 'arm64'] }), c1.ctx, first.docker, c1.extract);
    expect(r1.manifest).toMatchObject({ status: 'skipped', image: 'gitea.example.com/vibemachine/vibemachine:0.4.0' });
    expect(r1.manifest.reason).toContain('amd64');
    expect(first.calls.some((x) => x.args[0] === 'manifest' && x.args[1] === 'create')).toBe(false);

    const second = fakeDocker({ arch: 'x86_64', registry });
    const c2 = context();
    const r2 = await runImageBuild(input({ manifest_arches: ['amd64', 'arm64'] }), c2.ctx, second.docker, c2.extract);
    expect(r2.image).toBe('gitea.example.com/vibemachine/vibemachine:0.4.0-amd64');
    expect(r2.manifest).toEqual({
      status: 'pushed',
      image: 'gitea.example.com/vibemachine/vibemachine:0.4.0',
      reason: null,
    });
    const create = second.calls.find((x) => x.args[0] === 'manifest' && x.args[1] === 'create')!;
    expect(create.args.slice(2)).toEqual([
      '--amend',
      'gitea.example.com/vibemachine/vibemachine:0.4.0',
      'gitea.example.com/vibemachine/vibemachine:0.4.0-amd64',
      'gitea.example.com/vibemachine/vibemachine:0.4.0-arm64',
    ]);
    expect(registry.has('gitea.example.com/vibemachine/vibemachine:0.4.0')).toBe(true);
  });

  it('a manifest check that fails for another reason than "not found" is reported, not counted missing (VM-456)', async () => {
    const d = fakeDocker({
      fail: { manifest: 'Get "https://gitea.example.com/v2/": x509: certificate signed by unknown authority' },
    });
    const c = context();
    const r = await runImageBuild(input({ manifest_arches: ['amd64', 'arm64'] }), c.ctx, d.docker, c.extract);
    expect(r.manifest.status).toBe('failed');
    expect(r.manifest.reason).toMatch(/^checking amd64 failed: .*x509.*certs\.d\/gitea\.example\.com\/ca\.crt/);
  });

  it('push: false builds and tags only (no login, no push, manifest skipped)', async () => {
    const d = fakeDocker();
    const c = context();
    const res = await runImageBuild(
      input({ push: false, username: null, password: null, manifest_arches: ['amd64', 'arm64'] }),
      c.ctx,
      d.docker,
      c.extract,
    );
    expect(res).toMatchObject({ pushed: false, digest: null, push_ms: null, manifest: { status: 'skipped' } });
    expect(d.calls.map((x) => x.args[0])).toEqual(['version', 'build', 'image']);
  });

  it('typed failures: docker missing, source, build, arch mismatch, login, push; the password never leaks', async () => {
    const run = async (d: ReturnType<typeof fakeDocker>, c = context()) =>
      runImageBuild(input(), c.ctx, d.docker, c.extract).then(
        () => null,
        (err: ImageBuildError) => err,
      );
    expect((await run(fakeDocker({ fail: { version: 'docker: not found' } })))?.code).toBe('docker_unavailable');
    const noSource = context();
    noSource.ctx.fetchSource = async () => {
      throw new Error('HTTP 404: this master has no build context');
    };
    const src = await run(fakeDocker(), noSource);
    expect(src).toMatchObject({ code: 'source_failed' });
    expect(src!.message).toContain('HTTP 404');
    expect(await run(fakeDocker({ fail: { build: 'ERROR: failed to solve' } }))).toMatchObject({
      code: 'build_failed',
      message: expect.stringContaining('failed to solve'),
    });
    expect((await run(fakeDocker({ arch: 'arm64', builtArch: 'amd64' })))?.code).toBe('arch_mismatch');
    const login = await run(fakeDocker({ fail: { login: `unauthorized: bad password ${PASSWORD}` } }));
    expect(login?.code).toBe('login_failed');
    expect(login!.message).not.toContain(PASSWORD);
    const x509 = await run(fakeDocker({ fail: { login: 'x509: certificate signed by unknown authority' } }));
    expect(x509!.message).toMatch(/certs\.d\/gitea\.example\.com\/ca\.crt/);
    expect((await run(fakeDocker({ fail: { push: 'denied: no write access' } })))?.code).toBe('push_failed');
  });

  it('a cancelled build stops and reports cancelled', async () => {
    const abort = new AbortController();
    const d = fakeDocker();
    const c = context(abort.signal);
    c.ctx.fetchSource = async (dest) => {
      writeFileSync(dest, 'x');
      abort.abort('cancel');
    };
    await expect(runImageBuild(input(), c.ctx, d.docker, c.extract)).rejects.toMatchObject({ code: 'cancelled' });
    expect(d.calls.some((x) => x.args[0] === 'build')).toBe(false);
  });

  it('helpers: arch names, BuildKit step fraction, push digest', () => {
    expect(dockerArch('x86_64')).toBe('amd64');
    expect(dockerArch('aarch64\n')).toBe('arm64');
    expect(buildStepFraction('#9 [build 3/4] RUN x')).toBe(0.5);
    expect(buildStepFraction('#2 [internal] load .dockerignore')).toBeNull();
    expect(pushDigest(`latest: digest: ${DIGEST} size: 1`)).toBe(DIGEST);
    expect(pushDigest('nothing')).toBeNull();
  });
});
