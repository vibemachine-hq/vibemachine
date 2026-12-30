/**
 * Project run images (SPEC §6.1 step 3, task 34): each project extends `vibemachine-run` with its
 * `.vibemachine/Dockerfile`. The node builds it natively (no cross-arch emulation) and caches it by a key over the
 * Dockerfile, the other build-context files and the base image id, so a second run reuses the image and any change
 * (Dockerfile, context file, new base image) triggers a rebuild. Docker access goes through {@link DockerImages}
 * (the docker CLI in production, a fake in unit tests).
 *
 * With a container registry (task VM-208, SPEC §17.40) the image is shared between nodes: before building, the node
 * pulls `<registry>/<namespace>/<project>-run:<cache key>` and tags it locally; after a build it pushes it there. A
 * missing base image is pulled pinned to the master's version (`<registry>/<namespace>/vibemachine-run:<version>`).
 * The cache key covers the base image id, so nodes share a project image only when they run the same base image
 * (one pulled from the registry has the same id everywhere). Registry failures never fail a run: the node builds.
 *
 * Run start (task VM-302) builds on the run's effective image: `FROM vibemachine-run[:tag]` lines are rewritten to it
 * for the build ({@link rebaseDockerfile}), and a Dockerfile that is only the template's FROM line builds nothing.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import type { RegistryAccess } from '@vibem/shared';
import { PROJECT_IMAGE_PREFIX, managedLabels } from '@vibem/shared/node';

/** Image labels set on project images (ownership + cache key). */
export const IMAGE_LABELS = {
  project: 'vibem.project',
  cacheKey: 'vibem.cache-key',
  baseId: 'vibem.base-id',
} as const;

/** Default base image of project images. */
export const RUN_BASE_IMAGE = 'vibemachine-run:latest';

/** Files of `.vibemachine/` that never go into the image (documentation, agent rules) and do not affect the key. */
export const CONTEXT_IGNORED = new Set(['rules.md', 'README.md']);

export interface ImageInfo {
  id: string;
  labels: Readonly<Record<string, string>>;
}

export interface ImageBuildSpec {
  /** Build context directory (`<workspace>/.vibemachine`). */
  contextDir: string;
  /** Dockerfile path. */
  dockerfile: string;
  tags: readonly string[];
  labels: Readonly<Record<string, string>>;
  /** Each build log line, as it arrives. */
  onLine: (line: string) => void;
  signal?: AbortSignal;
}

/** Login of a registry operation (never stored: the docker CLI gets a throwaway config dir). */
export interface RegistryLogin {
  registry: string;
  username: string;
  password: string;
}

export interface DockerImages {
  inspect(ref: string): Promise<ImageInfo | undefined>;
  /** Builds; rejects with the tail of the log when the build fails or is aborted. */
  build(spec: ImageBuildSpec): Promise<void>;
  /** Pulls `ref` from its registry; rejects with the (password-free) reason when it is missing or the pull fails. */
  pull?(ref: string, login: RegistryLogin, signal?: AbortSignal): Promise<void>;
  /** Pushes the local image `ref`; rejects with the (password-free) reason. */
  push?(ref: string, login: RegistryLogin, signal?: AbortSignal): Promise<void>;
  /** Tags the local image `source` as `target`. */
  tag?(source: string, target: string): Promise<void>;
}

export interface EnsureImageInput {
  /** Project ULID (label) and slug (image name). */
  projectId: string;
  projectSlug: string;
  /** Workspace root holding `.vibemachine/Dockerfile`. */
  workspaceDir: string;
  /** Base image (default `vibemachine-run:latest`). */
  baseImage?: string;
  /** The project's registry access (task VM-208): pull before a build, push after it; absent = local only. */
  registry?: RegistryAccess;
  /**
   * A Dockerfile that adds nothing to the base ({@link templateOnly}: only `FROM vibemachine-run…`, no other context
   * file) runs the base image without a build (run start, task VM-302).
   */
  skipTemplate?: boolean;
  onLine?: (line: string) => void;
  signal?: AbortSignal;
}

export interface EnsuredImage {
  /** Image to run (`vibem-project-<slug>:<key>`, or the base image when the project has no Dockerfile). */
  image: string;
  cacheKey: string | null;
  /** Built by this call (false: cache hit or base image). */
  built: boolean;
  /** With a registry (task VM-208): the image came from the registry instead of a build. */
  pulled?: boolean;
  /** With a registry: the built image was pushed (`<prefix>run:<key>`); false when the push failed. */
  pushed?: boolean;
}

/** `<prefix>run:<cache key>`: a project run image in the registry (task VM-208). */
export const registryRunImage = (registry: RegistryAccess, cacheKey: string) => `${registry.prefix}run:${cacheKey}`;

const loginOf = (r: RegistryAccess): RegistryLogin => ({
  registry: r.registry,
  username: r.username,
  password: r.password,
});

export class ImageBuildError extends Error {
  constructor(
    message: string,
    readonly logTail: string[],
  ) {
    super(message);
    this.name = 'ImageBuildError';
  }
}

/** `vibem-project-<slug>` — image names start with `vibem-` like every other VibeMachine Docker object. */
export const projectImageName = (slug: string) => `${PROJECT_IMAGE_PREFIX}${slug.toLowerCase()}`;

/** A build (or registry pull) that every run waiting for the image shares; no single run owns it (VM-2495). */
interface SharedJob {
  result: Promise<EnsuredImage>;
  /** Fires when every run that waited has been stopped. */
  abort: AbortController;
  waiting: Set<EnsureImageInput>;
}

export class ProjectImages {
  private readonly inflight = new Map<string, SharedJob>();
  /** Projects whose last run here used the base image: nothing in `.vibemachine/` adds to it (VM-3083). */
  private readonly onBase = new Set<string>();

  constructor(private readonly docker: DockerImages) {}

  /** The project's run image, built only when no image with the same cache key exists (nor in the registry). */
  async ensure(input: EnsureImageInput): Promise<EnsuredImage> {
    const r = await this.ensureImage(input);
    if (r.cacheKey === null) this.onBase.add(input.projectId);
    else this.onBase.delete(input.projectId);
    return r;
  }

  /**
   * The run image the project's last run on this node used, without a checkout or a build (MCP checks, VM-3083):
   * null = the base image, undefined = not known here (no run yet, or the image is gone). With `own_image` the project
   * is known to have an image of its own: a session here on the base (an older checkout) says nothing (VM-3107).
   */
  async current(project: {
    id: string;
    slug: string;
    own_image?: true | undefined;
  }): Promise<string | null | undefined> {
    if (!project.own_image && this.onBase.has(project.id)) return null;
    const latest = `${projectImageName(project.slug)}:latest`;
    const info = await this.docker.inspect(latest);
    // An image of an earlier project with the same slug is not this one's.
    return info?.labels[IMAGE_LABELS.project] === project.id ? latest : undefined;
  }

  private async ensureImage(input: EnsureImageInput): Promise<EnsuredImage> {
    const base = input.baseImage ?? RUN_BASE_IMAGE;
    const contextDir = join(input.workspaceDir, '.vibemachine');
    const files = await contextFiles(contextDir);
    const registry = input.registry && this.docker.pull && this.docker.push && this.docker.tag ? input.registry : null;
    // Run start (VM-302): nothing to add to the base = nothing to ask Docker (a node without the docker CLI included).
    if (input.skipTemplate && (!files.some((f) => f.path === 'Dockerfile') || templateOnly(files))) {
      return { image: base, cacheKey: null, built: false };
    }
    const baseInfo =
      (await this.docker.inspect(base)) ?? (registry ? await this.pullBase(base, registry, input) : undefined);
    if (!files.some((f) => f.path === 'Dockerfile')) {
      if (!baseInfo) throw new ImageBuildError(`base image ${base} is missing`, []);
      return { image: base, cacheKey: null, built: false };
    }
    if (!baseInfo) throw new ImageBuildError(`base image ${base} is missing (build vibemachine-run first)`, []);
    const cacheKey = cacheKeyOf(files, baseInfo.id);
    const name = projectImageName(input.projectSlug);
    const image = `${name}:${cacheKey}`;
    // Two runs of a project starting together share one build; stopping one of them leaves it to the other (VM-2495).
    const pending = this.inflight.get(image);
    if (pending) {
      input.onLine?.(`waiting for ${image}, which another run of the project is building`);
      return { ...(await this.wait(image, pending, input)), built: false };
    }
    const abort = new AbortController();
    const waiting = new Set<EnsureImageInput>();
    const { signal } = abort;
    const say = (line: string) => {
      for (const w of waiting) w.onLine?.(line);
    };
    const work = async (): Promise<EnsuredImage> => {
      const existing = await this.docker.inspect(image);
      if (existing?.labels[IMAGE_LABELS.cacheKey] === cacheKey) {
        // `:latest` is the image of the last run, also when another branch built a newer one (VM-3083).
        await this.docker.tag?.(image, `${name}:latest`).catch(() => undefined);
        return { image, cacheKey, built: false };
      }
      const remote = registry ? registryRunImage(registry, cacheKey) : null;
      if (registry && remote) {
        // Another node built this key already: pull it instead of building (task VM-208).
        try {
          await this.docker.pull!(remote, loginOf(registry), signal);
          const pulled = await this.docker.inspect(remote);
          if (pulled?.labels[IMAGE_LABELS.cacheKey] !== cacheKey) {
            throw new Error(`${remote} carries no ${IMAGE_LABELS.cacheKey}=${cacheKey} label`);
          }
          await this.docker.tag!(remote, image);
          await this.docker.tag!(remote, `${name}:latest`);
          say(`pulled ${remote} from the registry (no build)`);
          return { image, cacheKey, built: false, pulled: true };
        } catch (err) {
          if (signal.aborted) throw new ImageBuildError(`pulling ${remote} was aborted`, []);
          say(`not in the registry (${(err as Error).message}); building ${image}`);
        }
      }
      const tail: string[] = [];
      // The build's FROM is the base this key was computed for (task VM-302), not whatever `vibemachine-run:latest`
      // happens to be on this node: a rewritten copy of the Dockerfile outside the context.
      const original = files.find((f) => f.path === 'Dockerfile')!.content.toString('utf8');
      const rebased = rebaseDockerfile(original, base);
      const tmp = await mkdtemp(join(tmpdir(), 'vibem-image-'));
      try {
        // A copy: the checkout it comes from goes away with its run, which may be stopped before the build ends.
        const context = join(tmp, 'context');
        await cp(contextDir, context, { recursive: true, verbatimSymlinks: true });
        if (rebased !== original) await writeFile(join(tmp, 'Dockerfile'), rebased);
        await this.docker.build({
          contextDir: context,
          dockerfile: join(rebased !== original ? tmp : context, 'Dockerfile'),
          tags: [image, `${name}:latest`],
          labels: {
            ...managedLabels({ kind: 'image_build', createdBy: 'system', project: input.projectId }),
            [IMAGE_LABELS.project]: input.projectId,
            [IMAGE_LABELS.cacheKey]: cacheKey,
            [IMAGE_LABELS.baseId]: baseInfo.id,
          },
          onLine: (line) => {
            tail.push(line);
            if (tail.length > 50) tail.shift();
            say(line);
          },
          signal,
        });
      } catch (err) {
        throw new ImageBuildError(`building ${image} failed: ${(err as Error).message}`, tail);
      } finally {
        await rm(tmp, { recursive: true, force: true });
      }
      if (!registry || !remote) return { image, cacheKey, built: true };
      // Share the build with the other nodes; a failed push only costs them a build of their own.
      try {
        await this.docker.tag!(image, remote);
        await this.docker.push!(remote, loginOf(registry), signal);
        say(`pushed ${remote} to the registry`);
        return { image, cacheKey, built: true, pushed: true };
      } catch (err) {
        say(`pushing ${remote} failed: ${(err as Error).message}`);
        return { image, cacheKey, built: true, pushed: false };
      }
    };
    const job: SharedJob = { result: work().finally(() => this.forget(image, job)), abort, waiting };
    this.inflight.set(image, job);
    return this.wait(image, job, input);
  }

  /** The job's result for one run, or an error as soon as that run is stopped; the last one to go ends the job. */
  private wait(image: string, job: SharedJob, input: EnsureImageInput): Promise<EnsuredImage> {
    job.waiting.add(input);
    return new Promise((resolve, reject) => {
      const stopped = () => {
        job.waiting.delete(input);
        reject(new ImageBuildError(`the run was stopped while it waited for ${image}`, []));
        if (job.waiting.size > 0) return;
        // A run that starts now builds anew instead of joining a job that ends.
        this.forget(image, job);
        job.abort.abort();
      };
      if (input.signal?.aborted) stopped();
      else input.signal?.addEventListener('abort', stopped, { once: true });
      job.result.then(resolve, reject).finally(() => {
        input.signal?.removeEventListener('abort', stopped);
        job.waiting.delete(input);
      });
    });
  }

  private forget(image: string, job: SharedJob): void {
    if (this.inflight.get(image) === job) this.inflight.delete(image);
  }

  /**
   * A missing base image from the registry, pinned to the master's version (task VM-208, absorbed VM-63), tagged as
   * `base`; undefined when the registry does not have it either (a local build of vibemachine-run stays the fallback).
   */
  private async pullBase(
    base: string,
    registry: RegistryAccess,
    input: EnsureImageInput,
  ): Promise<ImageInfo | undefined> {
    try {
      await this.docker.pull!(registry.base_image, loginOf(registry), input.signal);
      await this.docker.tag!(registry.base_image, base);
      input.onLine?.(`pulled the base image ${registry.base_image} as ${base}`);
      return await this.docker.inspect(base);
    } catch (err) {
      input.onLine?.(`base image ${registry.base_image} is not in the registry: ${(err as Error).message}`);
      return undefined;
    }
  }
}

/** `FROM [--platform=…] vibemachine-run[:tag]` (the template's base, any tag), capturing what surrounds the name. */
const RUN_BASE_FROM = /^(\s*FROM\s+(?:--platform=\S+\s+)?)vibemachine-run(?::[\w.-]+)?(?=\s|$)/gim;

/** The Dockerfile with every `FROM vibemachine-run[:tag]` on `base` (task VM-302); other FROM lines are kept. */
export function rebaseDockerfile(content: string, base: string): string {
  return content.replace(RUN_BASE_FROM, (_m, head: string) => `${head}${base}`);
}

/**
 * The context is only a Dockerfile whose instructions are one `FROM vibemachine-run[:tag]` (comments, blank lines and
 * parser directives aside): the project image would be the base image itself (task VM-302).
 */
export function templateOnly(files: readonly { path: string; content: Buffer }[]): boolean {
  if (files.length !== 1 || files[0]!.path !== 'Dockerfile') return false;
  const lines = files[0]!.content
    .toString('utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'));
  return lines.length === 1 && new RegExp(RUN_BASE_FROM.source, 'i').test(lines[0]!) && !/\sAS\s/i.test(lines[0]!);
}

interface ContextFile {
  path: string;
  content: Buffer;
}

/** Files of the build context (recursive, sorted), without {@link CONTEXT_IGNORED} top-level files. */
async function contextFiles(dir: string): Promise<ContextFile[]> {
  const out: ContextFile[] = [];
  const walk = async (d: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = join(d, e.name);
      const rel = relative(dir, full).split('\\').join('/');
      if (e.isDirectory()) await walk(full);
      else if (e.isFile() && !CONTEXT_IGNORED.has(rel)) out.push({ path: rel, content: await readFile(full) });
    }
  };
  await walk(dir);
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** 16 hex chars of sha256 over the base image id and every context file (path + content). */
export function cacheKeyOf(files: readonly ContextFile[], baseId: string): string {
  const h = createHash('sha256');
  h.update(`base\0${baseId}\0`);
  for (const f of files) {
    h.update(`file\0${f.path}\0${f.content.length}\0`);
    h.update(f.content);
  }
  return h.digest('hex').slice(0, 16);
}

export interface DockerCliOptions {
  /** docker binary (default `docker`). */
  bin?: string;
  /** Build timeout (default 30 min). */
  buildTimeoutMs?: number;
  /** Timeout of a registry pull or push (default 15 min). */
  registryTimeoutMs?: number;
  /** Environment the docker CLI sees (default `process.env`; decides BuildKit flags). */
  env?: Readonly<Record<string, string | undefined>>;
}

/**
 * {@link DockerImages} over the docker CLI. Builds run under `nice` (the Pi keeps serving runs while a project
 * image builds) with a timeout; BuildKit's default builder has no per-build memory limit (DECISIONS, task 34).
 */
export class DockerCli implements DockerImages {
  constructor(private readonly opts: DockerCliOptions = {}) {}

  async inspect(ref: string): Promise<ImageInfo | undefined> {
    // `{{json .}}`: newer Docker omits `Config.Labels` when an image has none, so a field template would fail.
    const { code, stdout } = await run(this.opts.bin ?? 'docker', ['image', 'inspect', '--format', '{{json .}}', ref]);
    if (code !== 0) return undefined;
    const info = JSON.parse(stdout) as { Id: string; Config?: { Labels?: Record<string, string> | null } };
    return { id: info.Id, labels: info.Config?.Labels ?? {} };
  }

  async build(spec: ImageBuildSpec): Promise<void> {
    // `--progress` is BuildKit's; the legacy builder (`DOCKER_BUILDKIT=0`, e.g. behind a run's Docker proxy) rejects it.
    const legacy = (this.opts.env ?? process.env).DOCKER_BUILDKIT === '0';
    const args = ['-n', '10', this.opts.bin ?? 'docker', 'build', ...(legacy ? [] : ['--progress', 'plain'])];
    args.push('-f', spec.dockerfile);
    for (const t of spec.tags) args.push('-t', t);
    for (const [k, v] of Object.entries(spec.labels)) args.push('--label', `${k}=${v}`);
    args.push(spec.contextDir);
    const timeout = AbortSignal.timeout(this.opts.buildTimeoutMs ?? 30 * 60_000);
    const signal = spec.signal ? AbortSignal.any([spec.signal, timeout]) : timeout;
    const { code } = await run('nice', args, spec.onLine, signal);
    if (signal.aborted) throw new Error(timeout.aborted ? 'build timed out' : 'build aborted');
    if (code !== 0) throw new Error(`docker build exited with ${code}`);
  }

  async tag(source: string, target: string): Promise<void> {
    const { code, out } = await cli(this.opts.bin ?? 'docker', ['image', 'tag', source, target]);
    if (code !== 0) throw new Error(out.trim() || `docker tag exited with ${code}`);
  }

  pull(ref: string, login: RegistryLogin, signal?: AbortSignal): Promise<void> {
    return this.withLogin(login, (config) => ['--config', config, 'pull', '--quiet', ref], signal);
  }

  push(ref: string, login: RegistryLogin, signal?: AbortSignal): Promise<void> {
    return this.withLogin(login, (config) => ['--config', config, 'push', '--quiet', ref], signal);
  }

  /**
   * Logs in with a throwaway config dir (password on stdin, never an argument), runs one command and removes the
   * dir; the error text is scrubbed of the password.
   */
  private async withLogin(
    login: RegistryLogin,
    args: (configDir: string) => string[],
    signal?: AbortSignal,
  ): Promise<void> {
    const bin = this.opts.bin ?? 'docker';
    const configDir = await mkdtemp(join(tmpdir(), 'vibem-registry-'));
    const timeout = AbortSignal.timeout(this.opts.registryTimeoutMs ?? 15 * 60_000);
    const sig = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const scrub = (text: string) => (login.password ? text.split(login.password).join('***') : text).trim();
    try {
      const auth = await cli(
        bin,
        ['--config', configDir, 'login', '--username', login.username, '--password-stdin', login.registry],
        { stdin: `${login.password}\n`, signal: sig },
      );
      if (auth.code !== 0) throw new Error(`login to ${login.registry} failed: ${scrub(auth.out).slice(-500)}`);
      const res = await cli(bin, args(configDir), { signal: sig });
      if (sig.aborted) throw new Error(timeout.aborted ? 'timed out' : 'aborted');
      if (res.code !== 0) throw new Error(scrub(res.out).slice(-500) || `docker exited with ${res.code}`);
    } finally {
      await rm(configDir, { recursive: true, force: true });
    }
  }
}

/** One docker CLI call with optional stdin: exit code and the combined output tail. */
function cli(
  bin: string,
  args: string[],
  opts: { stdin?: string; signal?: AbortSignal } = {},
): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    let out = '';
    const keep = (c: string) => (out = (out + c).slice(-8000));
    child.stdout.setEncoding('utf8').on('data', keep);
    child.stderr.setEncoding('utf8').on('data', keep);
    child.on('error', (err) =>
      resolve({ code: 1, out: (err as NodeJS.ErrnoException).code === 'ABORT_ERR' ? 'aborted' : String(err) }),
    );
    child.on('close', (code) => resolve({ code: code ?? 1, out }));
    child.stdin.on('error', () => undefined);
    child.stdin.end(opts.stdin ?? '');
  });
}

function run(
  cmd: string,
  args: string[],
  onLine?: (line: string) => void,
  signal?: AbortSignal,
): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], ...(signal ? { signal } : {}) });
    let stdout = '';
    let partial = '';
    const lines = (text: string, keep: boolean) => {
      if (keep) stdout += text;
      if (!onLine) return;
      partial += text;
      const parts = partial.split('\n');
      partial = parts.pop() ?? '';
      for (const l of parts) onLine(l);
    };
    child.stdout.setEncoding('utf8').on('data', (c: string) => lines(c, true));
    child.stderr.setEncoding('utf8').on('data', (c: string) => lines(c, false));
    child.on('error', (err) => {
      if ((err as NodeJS.ErrnoException).code === 'ABORT_ERR') return;
      reject(err);
    });
    child.on('close', (code) => {
      if (partial && onLine) onLine(partial);
      resolve({ code, stdout });
    });
  });
}
