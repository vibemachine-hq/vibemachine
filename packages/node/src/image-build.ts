/**
 * `image.build` (protocol 30, task VM-277): build the node image `images/vibemachine` natively with BuildKit on this
 * node's own Docker from the master's build context, tag it `<image>:<version>-<arch>` and push it to the registry;
 * then, when asked, push the multi-arch manifest `<image>:<version>` once every architecture's image is there.
 *
 * Runs in the node agent, never inside a run: the run's Docker proxy forces the classic builder and the Dockerfile
 * needs BuildKit (finding of VM-197). The context is extracted to a directory first (BuildKit could not build from a
 * tarball on stdin on one host, VM-181). The login uses a throwaway `--config` dir with the password on stdin, so it
 * is never stored in the node's Docker config; every line that leaves the node is scrubbed of the password.
 */
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NodeImageBuildMessage, NodeImageBuildResult } from '@vibem/shared';
import { untrustedHint } from './registry-trust.js';

export type ImageBuildInput = Omit<NodeImageBuildMessage, 'type' | 'request_id'>;

/** The Dockerfile of the node image inside the build context. */
export const NODE_IMAGE_DOCKERFILE = 'images/vibemachine/Dockerfile';
/** Label on the built image (ownership: VibeMachine built it). */
export const NODE_IMAGE_LABEL = 'vibem.node-image';
/** The Dockerfile and label of the run image (`target: 'run'`, task VM-298). */
export const RUN_IMAGE_DOCKERFILE = 'images/vibemachine-run/Dockerfile';
export const RUN_IMAGE_LABEL = 'vibem.run-image';
/** Lines of build output forwarded to the master at most (the job log keeps 2000 per job). */
export const IMAGE_BUILD_MAX_LINES = 1500;

/** One docker CLI call: exit code and (the tail of) its combined output; `onLine` sees each line as it arrives. */
export interface ImageBuildDocker {
  run(
    args: string[],
    opts: {
      configDir: string;
      stdin?: string;
      signal?: AbortSignal;
      env?: Record<string, string>;
      onLine?: (line: string) => void;
    },
  ): Promise<{ code: number; out: string }>;
}

/** What the agent hands to a build: progress to the master, the build context download and cancellation. */
export interface ImageBuildContext {
  /** Forwards progress (percent or null) and log lines to the master (`command.progress`). */
  progress(percent: number | null, lines: string[]): void;
  /** Downloads the master's build context (`.tar.gz`) to `dest`. */
  fetchSource(dest: string, signal: AbortSignal): Promise<void>;
  signal: AbortSignal;
}

/** Unpacks the build context (`tar -xzf`); a fake in unit tests. */
export type ExtractTarball = (tarball: string, dir: string, signal: AbortSignal) => Promise<void>;

/** A failed build with a typed code for `command.result.error.code`. */
export class ImageBuildError extends Error {
  constructor(
    readonly code:
      | 'cancelled'
      | 'docker_unavailable'
      | 'source_failed'
      | 'build_failed'
      | 'arch_mismatch'
      | 'login_failed'
      | 'push_failed',
    message: string,
  ) {
    super(message);
  }
}

/** `uname -m` / Docker spellings → `amd64` / `arm64` (as the master's `normalArch`). */
export function dockerArch(arch: string): string {
  const a = arch.trim().toLowerCase();
  if (a === 'x86_64' || a === 'x64') return 'amd64';
  if (a === 'aarch64' || a === 'arm64v8') return 'arm64';
  return a;
}

/** Text without the password and at most `max` characters (the end matters most). */
export function scrub(text: string, password: string | null, max = 2000): string {
  const clean = password ? text.split(password).join('***') : text;
  const t = clean.trim() || 'failed without output';
  return t.length > max ? t.slice(-max) : t;
}

/** BuildKit plain progress `#7 [build 3/12] RUN …` → the step fraction (0–1), or null. */
export function buildStepFraction(line: string): number | null {
  const m = /^#\d+ \[[^\]\s]*\s*(\d+)\/(\d+)\]/.exec(line);
  if (!m) return null;
  const [n, total] = [Number(m[1]), Number(m[2])];
  return total > 0 ? Math.min(1, Math.max(0, (n - 1) / total)) : null;
}

/** `latest: digest: sha256:… size: 1234` in `docker push` output → the digest. */
export function pushDigest(out: string): string | null {
  return /digest: (sha256:[0-9a-f]{64})/.exec(out)?.[1] ?? null;
}

/** Batches progress lines (at most every `intervalMs` or 50 lines) and caps the total forwarded. */
class ProgressBuffer {
  private lines: string[] = [];
  private sent = 0;
  private dropped = 0;
  private percent: number | null = null;
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly ctx: ImageBuildContext,
    private readonly password: string | null,
    private readonly intervalMs = 1000,
  ) {}

  line(text: string, percent?: number): void {
    if (percent !== undefined) this.percent = Math.max(this.percent ?? 0, Math.round(percent));
    const t = text.replace(/\s+$/, '');
    if (!t) return;
    if (this.sent + this.lines.length >= IMAGE_BUILD_MAX_LINES) {
      this.dropped++;
      return;
    }
    this.lines.push(scrub(t, this.password, 500));
    if (this.lines.length >= 50) this.flush();
    else this.timer ??= setTimeout(() => this.flush(), this.intervalMs);
  }

  at(percent: number, text: string): void {
    this.line(text, percent);
    this.flush();
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.lines.length && this.percent === null) return;
    const lines = this.lines;
    this.lines = [];
    this.sent += lines.length;
    this.ctx.progress(this.percent, lines);
  }

  close(): void {
    if (this.dropped) this.lines.push(`… ${this.dropped} more output lines not forwarded`);
    this.dropped = 0;
    this.flush();
  }
}

/**
 * Runs the build. Throws {@link ImageBuildError} for failures (they become the command's error code); the master's
 * job fails with that message.
 */
export async function runImageBuild(
  input: ImageBuildInput,
  ctx: ImageBuildContext,
  docker: ImageBuildDocker,
  extract: ExtractTarball = tarExtract,
  now: () => number = Date.now,
): Promise<NodeImageBuildResult> {
  const { signal } = ctx;
  const pw = input.password;
  const out = new ProgressBuffer(ctx, pw);
  const work = await mkdtemp(join(tmpdir(), 'vibem-image-build-'));
  const configDir = join(work, 'docker-config');
  const contextDir = join(work, 'context');
  const cancelled = () => new ImageBuildError('cancelled', 'the image build was cancelled');
  const check = () => {
    if (signal.aborted) throw cancelled();
  };
  const docker1 = (args: string[], extra: { stdin?: string; env?: Record<string, string> } = {}) =>
    docker.run(args, { configDir, signal, ...extra });
  let loggedIn = false;
  try {
    await mkdir(configDir, { recursive: true });
    await mkdir(contextDir, { recursive: true });

    // The Docker daemon's own architecture names the image: native builds only (hard rule 4).
    const ver = await docker1(['version', '--format', '{{.Server.Arch}}']);
    check();
    if (ver.code !== 0) {
      throw new ImageBuildError('docker_unavailable', `docker is not usable on this node: ${scrub(ver.out, pw)}`);
    }
    const arch = dockerArch(ver.out.trim().split('\n').pop() ?? '');
    if (!/^[a-z0-9]{1,20}$/.test(arch)) {
      throw new ImageBuildError('docker_unavailable', `docker reported an unknown architecture: ${ver.out.trim()}`);
    }
    const image = `${input.image}:${input.version}-${arch}`;
    out.at(1, `building ${image} natively on ${arch}`);

    // The master's build context, unpacked.
    const tarball = join(work, 'source.tar.gz');
    try {
      await ctx.fetchSource(tarball, signal);
      check();
      await extract(tarball, contextDir, signal);
    } catch (err) {
      if (signal.aborted) throw cancelled();
      throw new ImageBuildError('source_failed', `the master's build context: ${(err as Error).message}`);
    }
    await rm(tarball, { force: true });
    out.at(5, 'build context unpacked');

    // BuildKit build (DOCKER_BUILDKIT=1, plain progress: one line per event).
    const t0 = now();
    let step = 0;
    const build = await docker
      .run(
        [
          'build',
          '--progress',
          'plain',
          '-f',
          join(contextDir, input.target === 'run' ? RUN_IMAGE_DOCKERFILE : NODE_IMAGE_DOCKERFILE),
          '--build-arg',
          `VIBEM_BUILD_COMMIT=${input.commit}`,
          // The build identity (VM-533): `/version`, `vibem --version` and the OCI labels of the image.
          ...(input.build_version ? ['--build-arg', `VIBEM_BUILD_VERSION=${input.build_version}`] : []),
          ...(input.dirty !== undefined ? ['--build-arg', `VIBEM_BUILD_DIRTY=${input.dirty ? '1' : '0'}`] : []),
          '--label',
          `${input.target === 'run' ? RUN_IMAGE_LABEL : NODE_IMAGE_LABEL}=${input.version}`,
          '-t',
          image,
          contextDir,
        ],
        {
          configDir,
          signal,
          env: { DOCKER_BUILDKIT: '1' },
          onLine: (line) => {
            step = Math.max(step, buildStepFraction(line) ?? 0);
            out.line(line, 5 + 75 * step);
          },
        },
      )
      .catch((err: Error) => ({ code: 1, out: err.message }));
    check();
    const buildMs = Math.max(0, now() - t0);
    if (build.code !== 0) {
      throw new ImageBuildError('build_failed', `docker build failed: ${scrub(build.out, pw)}`);
    }
    const inspect = await docker1(['image', 'inspect', '--format', '{{.Architecture}}', image]);
    const built = dockerArch(inspect.out.trim().split('\n').pop() ?? '');
    if (inspect.code !== 0 || built !== arch) {
      throw new ImageBuildError(
        'arch_mismatch',
        inspect.code !== 0
          ? `the built image ${image} is not there: ${scrub(inspect.out, pw)}`
          : `the built image is ${built || 'of an unknown architecture'}, the node is ${arch}`,
      );
    }
    out.at(80, `built ${image} in ${Math.round(buildMs / 1000)} s`);

    const result: NodeImageBuildResult = {
      image,
      arch,
      pushed: false,
      digest: null,
      manifest: { status: 'not_requested', image: null, reason: null },
      build_ms: buildMs,
      push_ms: null,
    };
    if (!input.push) {
      if (input.manifest_arches) {
        result.manifest = { status: 'skipped', image: null, reason: 'the image was not pushed (push: false)' };
      }
      out.at(100, 'not pushed (push: false)');
      return result;
    }

    // Login (password on stdin, throwaway config) and push.
    if (input.username && pw) {
      const login = await docker1(['login', '--username', input.username, '--password-stdin', input.registry], {
        stdin: `${pw}\n`,
      });
      check();
      if (login.code !== 0) {
        const out = scrub(login.out, pw);
        throw new ImageBuildError(
          'login_failed',
          `docker login ${input.registry} failed: ${out}${untrustedHint(out, input.registry)}`,
        );
      }
      loggedIn = true;
    }
    out.at(82, `pushing ${image}`);
    const t1 = now();
    const push = await docker1(['push', image]);
    check();
    if (push.code !== 0) throw new ImageBuildError('push_failed', `docker push failed: ${scrub(push.out, pw)}`);
    result.pushed = true;
    result.digest = pushDigest(push.out);
    result.push_ms = Math.max(0, now() - t1);
    out.at(95, `pushed ${image}${result.digest ? ` (${result.digest})` : ''}`);

    if (input.manifest_arches) result.manifest = await pushManifest(input, arch, docker1, pw, out);
    out.at(100, 'done');
    return result;
  } finally {
    out.close();
    if (loggedIn) await docker.run(['logout', input.registry], { configDir }).catch(() => undefined);
    await rm(work, { recursive: true, force: true });
  }
}

/** `docker manifest inspect` output for a tag that is not there. */
const NOT_FOUND = /no such manifest|manifest unknown|not found/i;

/**
 * The multi-arch manifest `<image>:<version>` when the image of every asked architecture is in the registry. Only for
 * masters that do not write it themselves (before VM-456).
 */
async function pushManifest(
  input: ImageBuildInput,
  arch: string,
  docker1: (args: string[]) => Promise<{ code: number; out: string }>,
  pw: string | null,
  out: ProgressBuffer,
): Promise<NodeImageBuildResult['manifest']> {
  const list = `${input.image}:${input.version}`;
  const arches = [...new Set([...(input.manifest_arches ?? []), arch])].sort();
  const missing: string[] = [];
  for (const a of arches) {
    if (a === arch) continue;
    const r = await docker1(['manifest', 'inspect', `${input.image}:${input.version}-${a}`]);
    if (r.code === 0) continue;
    // Only "not there" counts as missing; any other error is reported as it is (VM-456: x509 looked like missing).
    if (!NOT_FOUND.test(r.out)) {
      const reason = `checking ${a} failed: ${scrub(r.out, pw)}${untrustedHint(r.out, input.registry)}`;
      out.line(`manifest ${list} failed: ${reason}`);
      return { status: 'failed', image: list, reason };
    }
    missing.push(a);
  }
  if (missing.length) {
    const reason = `no image for ${missing.join(', ')} in the registry yet (build it on a node of that architecture)`;
    out.line(`manifest ${list} skipped: ${reason}`);
    return { status: 'skipped', image: list, reason };
  }
  const refs = arches.map((a) => `${input.image}:${input.version}-${a}`);
  const create = await docker1(['manifest', 'create', '--amend', list, ...refs]);
  const push = create.code === 0 ? await docker1(['manifest', 'push', '--purge', list]) : create;
  if (push.code !== 0) {
    const reason = scrub(push.out, pw);
    out.line(`manifest ${list} failed: ${reason}`);
    return { status: 'failed', image: list, reason };
  }
  out.line(`pushed manifest ${list} (${arches.join(', ')})`);
  return { status: 'pushed', image: list, reason: null };
}

/** {@link ExtractTarball} with the system `tar`. */
export const tarExtract: ExtractTarball = (tarball, dir, signal) =>
  new Promise((resolve, reject) => {
    const child = spawn('tar', ['-xzf', tarball, '-C', dir, '--no-same-owner'], {
      stdio: ['ignore', 'ignore', 'pipe'],
      signal,
    });
    let err = '';
    child.stderr.on('data', (c: Buffer) => (err = (err + c.toString()).slice(-2000)));
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`tar exited ${code}: ${err.trim()}`))));
  });

/**
 * {@link ImageBuildDocker} over the docker CLI (`--config` = the throwaway dir). Lines go to `onLine` as they
 * arrive; a call ends after `timeoutMs` (a full build on a small board takes a while) or on the signal.
 */
export function dockerCliImageBuild(bin = 'docker', timeoutMs = 90 * 60_000): ImageBuildDocker {
  return {
    run: (args, opts) =>
      new Promise((resolve) => {
        const signals = [AbortSignal.timeout(timeoutMs), ...(opts.signal ? [opts.signal] : [])];
        const child = spawn(bin, ['--config', opts.configDir, ...args], {
          stdio: ['pipe', 'pipe', 'pipe'],
          signal: AbortSignal.any(signals),
          env: { ...process.env, DOCKER_CONFIG: opts.configDir, ...opts.env },
        });
        let out = '';
        let partial = '';
        const onData = (c: Buffer) => {
          const text = c.toString();
          out = (out + text).slice(-16_000);
          if (!opts.onLine) return;
          const parts = (partial + text).split('\n');
          partial = parts.pop() ?? '';
          for (const line of parts) opts.onLine(line);
        };
        child.stdout.on('data', onData);
        child.stderr.on('data', onData);
        child.on('error', (err) =>
          resolve({
            code: 1,
            out: (err as NodeJS.ErrnoException).code === 'ABORT_ERR' ? 'timed out or cancelled' : String(err),
          }),
        );
        child.on('close', (code) => {
          if (partial && opts.onLine) opts.onLine(partial);
          resolve({ code: code ?? 1, out });
        });
        child.stdin.end(opts.stdin ?? '');
      }),
  };
}
