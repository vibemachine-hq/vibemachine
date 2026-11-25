/**
 * Project run images (SPEC §6.1 step 3, task 34): each project extends `vibemachine-run` with its
 * `.vibemachine/Dockerfile`. The node builds it natively (no cross-arch emulation) and caches it by a key over the
 * Dockerfile, the other build-context files and the base image id, so a second run reuses the image and any change
 * (Dockerfile, context file, new base image) triggers a rebuild. Docker access goes through {@link DockerImages}
 * (the docker CLI in production, a fake in unit tests).
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { managedLabels } from '@vibem/shared';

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

export interface DockerImages {
  inspect(ref: string): Promise<ImageInfo | undefined>;
  /** Builds; rejects with the tail of the log when the build fails or is aborted. */
  build(spec: ImageBuildSpec): Promise<void>;
}

export interface EnsureImageInput {
  /** Project ULID (label) and slug (image name). */
  projectId: string;
  projectSlug: string;
  /** Workspace root holding `.vibemachine/Dockerfile`. */
  workspaceDir: string;
  /** Base image (default `vibemachine-run:latest`). */
  baseImage?: string;
  onLine?: (line: string) => void;
  signal?: AbortSignal;
}

export interface EnsuredImage {
  /** Image to run (`vibem-project-<slug>:<key>`, or the base image when the project has no Dockerfile). */
  image: string;
  cacheKey: string | null;
  /** Built by this call (false: cache hit or base image). */
  built: boolean;
}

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
export const projectImageName = (slug: string) => `vibem-project-${slug.toLowerCase()}`;

export class ProjectImages {
  private readonly inflight = new Map<string, Promise<EnsuredImage>>();

  constructor(private readonly docker: DockerImages) {}

  /** The project's run image, built only when no image with the same cache key exists. */
  async ensure(input: EnsureImageInput): Promise<EnsuredImage> {
    const base = input.baseImage ?? RUN_BASE_IMAGE;
    const contextDir = join(input.workspaceDir, '.vibemachine');
    const dockerfile = join(contextDir, 'Dockerfile');
    const files = await contextFiles(contextDir);
    if (!files.some((f) => f.path === 'Dockerfile')) {
      if (!(await this.docker.inspect(base))) throw new ImageBuildError(`base image ${base} is missing`, []);
      return { image: base, cacheKey: null, built: false };
    }
    const baseInfo = await this.docker.inspect(base);
    if (!baseInfo) throw new ImageBuildError(`base image ${base} is missing (build vibemachine-run first)`, []);
    const cacheKey = cacheKeyOf(files, baseInfo.id);
    const image = `${projectImageName(input.projectSlug)}:${cacheKey}`;
    // Two runs of a project starting together share one build.
    const pending = this.inflight.get(image);
    if (pending) return pending.then((r) => ({ ...r, built: false }));
    const job = (async (): Promise<EnsuredImage> => {
      const existing = await this.docker.inspect(image);
      if (existing?.labels[IMAGE_LABELS.cacheKey] === cacheKey) return { image, cacheKey, built: false };
      const tail: string[] = [];
      try {
        await this.docker.build({
          contextDir,
          dockerfile,
          tags: [image, `${projectImageName(input.projectSlug)}:latest`],
          labels: {
            ...managedLabels({ kind: 'image_build', createdBy: 'system', project: input.projectId }),
            [IMAGE_LABELS.project]: input.projectId,
            [IMAGE_LABELS.cacheKey]: cacheKey,
            [IMAGE_LABELS.baseId]: baseInfo.id,
          },
          onLine: (line) => {
            tail.push(line);
            if (tail.length > 50) tail.shift();
            input.onLine?.(line);
          },
          ...(input.signal ? { signal: input.signal } : {}),
        });
      } catch (err) {
        throw new ImageBuildError(`building ${image} failed: ${(err as Error).message}`, tail);
      }
      return { image, cacheKey, built: true };
    })();
    this.inflight.set(image, job);
    try {
      return await job;
    } finally {
      this.inflight.delete(image);
    }
  }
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
    const args = ['-n', '10', this.opts.bin ?? 'docker', 'build', '--progress', 'plain', '-f', spec.dockerfile];
    for (const t of spec.tags) args.push('-t', t);
    for (const [k, v] of Object.entries(spec.labels)) args.push('--label', `${k}=${v}`);
    args.push(spec.contextDir);
    const timeout = AbortSignal.timeout(this.opts.buildTimeoutMs ?? 30 * 60_000);
    const signal = spec.signal ? AbortSignal.any([spec.signal, timeout]) : timeout;
    const { code } = await run('nice', args, spec.onLine, signal);
    if (signal.aborted) throw new Error(timeout.aborted ? 'build timed out' : 'build aborted');
    if (code !== 0) throw new Error(`docker build exited with ${code}`);
  }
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
    const lines = (chunk: Buffer, keep: boolean) => {
      const text = chunk.toString();
      if (keep) stdout += text;
      if (!onLine) return;
      partial += text;
      const parts = partial.split('\n');
      partial = parts.pop() ?? '';
      for (const l of parts) onLine(l);
    };
    child.stdout.on('data', (c: Buffer) => lines(c, true));
    child.stderr.on('data', (c: Buffer) => lines(c, false));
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
