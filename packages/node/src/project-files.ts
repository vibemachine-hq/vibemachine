/**
 * Project files on a node (SPEC §17.46, task VM-3075): before a run starts, what the node lacks of the project's files
 * is fetched from the master, checked by its sha256 and put together as a tree the run mounts read-only.
 *
 * `<data>/files/<project id>/`
 *   - `blobs/<sha256>` and `<sha256>.x`: content without and with the executable bit (hard links share their mode, so
 *     content needed both ways is there twice);
 *   - `parts/<sha256>`: unfinished downloads, continued with `Range`;
 *   - `trees/<rev>`: one version as hard links to the blobs, so versions share what did not change;
 *   - `uses/<run id>`: the version a run mounts. It is on the disk because runs outlive a node process. A tree in use
 *     stays until its run ends;
 *   - `state.json`: the version the master last named.
 */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  chmod,
  copyFile,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  statfs,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { NodeProjectFilesCopy, ProjectFileManifestEntry, RunProjectFiles } from '@vibem/shared';
import {
  projectFilePathProblem,
  projectFilesCanonical,
  projectFilesSize,
  projectLinkProblem,
} from '@vibem/shared/node';
import { removeTree } from './remove-tree.js';

/** A `GET` to the master with the node's token. */
export interface MasterResponse {
  status: number;
  /** `content-range` of a 206. */
  contentRange?: string | undefined;
  body: AsyncIterable<Uint8Array>;
}
export type MasterGet = (path: string, opts: { from?: number; signal?: AbortSignal }) => Promise<MasterResponse>;

/** The files do not fit on this node's disk: the run is refused here, like by a full node. */
export class ProjectFilesNoSpace extends Error {}
/** The master no longer has a file of the manifest: the project's files changed meanwhile. */
class Outdated extends Error {}
/** An answer that trying again does not change. */
class Refused extends Error {}

export interface ProjectFilesOptions {
  /** `<data>/files`. */
  root: string;
  get: MasterGet;
  /** Tells the master about the copies (progress, done, gone). */
  report?: (copies: NodeProjectFilesCopy[], full: boolean) => void;
  log?: (line: string) => void;
  freeBytes?: (path: string) => Promise<number>;
  /** Downloads at once. */
  parallel?: number;
  /** A transfer without a single new byte for this long fails. */
  stallMs?: number;
  /** Wait before the next try of a broken transfer. */
  retryMs?: (attempt: number) => number;
  now?: () => number;
}

export interface ProjectFilesReady {
  /** The tree to mount. */
  dir: string;
  rev: string;
  files: number;
  bytes: number;
  /** Bytes that had to be fetched. */
  fetched: number;
}

interface Manifest {
  rev: string | null;
  entries: ProjectFileManifestEntry[];
}

const ID = /^[0-9A-Za-z]{1,64}$/;
const SHA = /^[0-9a-f]{64}$/;
const PROGRESS_MS = 2000;

const blobName = (e: ProjectFileManifestEntry) => (e.executable ? `${e.sha256}.x` : e.sha256!);
const errno = (err: unknown) => (err as NodeJS.ErrnoException | undefined)?.code;

/** Refuses a manifest whose paths could write outside the tree; the master checks the same, this is the last line. */
export function checkManifest(m: Manifest): void {
  const types = new Map<string, string>();
  for (const e of m.entries) {
    const problem =
      projectFilePathProblem(e.path) ?? (e.type === 'symlink' ? projectLinkProblem(e.path, e.target ?? '') : null);
    if (problem) throw new Refused(`the master sent an invalid project file ${JSON.stringify(e.path)}: ${problem}`);
    if (e.type === 'file' && !SHA.test(e.sha256 ?? '')) throw new Refused(`the master sent no sha256 for ${e.path}`);
    if (types.has(e.path)) throw new Refused(`the master sent ${e.path} twice`);
    types.set(e.path, e.type);
  }
  for (const e of m.entries)
    for (let cut = e.path.lastIndexOf('/'); cut > 0; cut = e.path.lastIndexOf('/', cut - 1))
      if ((types.get(e.path.slice(0, cut)) ?? 'dir') !== 'dir')
        throw new Refused(`the master sent ${e.path} below something that is no folder`);
  if (m.rev !== null && createHash('sha256').update(projectFilesCanonical(m.entries)).digest('hex') !== m.rev)
    throw new Refused('the list of project files arrived damaged');
}

export class ProjectFilesCache {
  /** One change at a time per project. */
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly now: () => number;

  constructor(private readonly opts: ProjectFilesOptions) {
    this.now = opts.now ?? Date.now;
  }

  private dir(projectId: string, ...parts: string[]): string {
    // The id becomes a path segment.
    if (!ID.test(projectId)) throw new Error('invalid project id');
    return join(this.opts.root, projectId, ...parts);
  }

  private exclusive<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
    const before = this.queues.get(projectId) ?? Promise.resolve();
    const mine = before.then(fn, fn);
    const settled = mine.catch(() => undefined);
    this.queues.set(projectId, settled);
    void settled.then(() => {
      if (this.queues.get(projectId) === settled) this.queues.delete(projectId);
    });
    return mine;
  }

  // ── For runs ──

  /**
   * Brings the project's files to this node and returns the tree for run `runId`, which keeps it until
   * {@link release}; null when the project has no files any more.
   */
  async ensure(
    projectId: string,
    spec: RunProjectFiles,
    runId: string,
    signal?: AbortSignal,
  ): Promise<ProjectFilesReady | null> {
    if (!ID.test(runId)) throw new Error('invalid run id');
    signal?.throwIfAborted();
    const work = this.exclusive(projectId, () => {
      signal?.throwIfAborted();
      return this.bring(projectId, spec, runId, signal);
    });
    if (!signal) return work;
    // A run that waits for another run's transfer can still be stopped.
    return Promise.race([
      work,
      new Promise<never>((_, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason as Error), { once: true }),
      ),
    ]);
  }

  private async bring(
    projectId: string,
    spec: RunProjectFiles,
    runId: string,
    signal: AbortSignal | undefined,
  ): Promise<ProjectFilesReady | null> {
    if (SHA.test(spec.rev) && (await exists(this.dir(projectId, 'trees', spec.rev)))) {
      await this.use(projectId, runId, spec.rev);
      const dir = this.dir(projectId, 'trees', spec.rev);
      return { dir, rev: spec.rev, files: spec.files, bytes: spec.bytes, fetched: 0 };
    }
    let progress = { done: 0, total: spec.bytes };
    let rev: string = spec.rev;
    const tell = (state: NodeProjectFilesCopy['state'], error: string | null = null) =>
      this.tell(projectId, state, rev, progress, error);
    try {
      for (let tries = 0; ; tries++) {
        const manifest = await this.manifest(projectId, signal);
        if (manifest.rev === null) {
          await this.keepOnly(projectId, null);
          await this.tellHeld(projectId);
          return null;
        }
        rev = manifest.rev;
        try {
          const fetched = await this.fetchMissing(projectId, manifest, spec.min_free_bytes, signal, (done, total) => {
            progress = { done, total };
            this.report(projectId, 'fetching', rev, done, progress, null);
          });
          await this.build(projectId, manifest);
          await this.use(projectId, runId, rev);
          if (signal?.aborted) {
            // Its release may have come before the mark.
            await rm(this.dir(projectId, 'uses', runId), { force: true });
            signal.throwIfAborted();
          }
          // What only older versions needed goes now, unless a run still has them.
          await this.keepOnly(projectId, manifest);
          const files = manifest.entries.filter((e) => e.type === 'file');
          const bytes = files.reduce((s, e) => s + e.size, 0);
          progress = { done: progress.total, total: progress.total };
          await tell('ready');
          return { dir: this.dir(projectId, 'trees', rev), rev, files: files.length, bytes, fetched };
        } catch (err) {
          if (!(err instanceof Outdated) || tries >= 5) throw err;
        }
      }
    } catch (cause) {
      const err = errno(cause) === 'ENOSPC' ? diskFull() : cause;
      const stopped = signal?.aborted === true;
      await tell(stopped ? 'partial' : 'failed', stopped ? null : (err as Error).message.slice(0, 500));
      throw err;
    }
  }

  /** The run ended: its tree goes when it is not the current version any more. */
  async release(projectId: string, runId: string): Promise<void> {
    if (!ID.test(runId) || !(await exists(this.dir(projectId, 'uses', runId)))) return;
    await this.exclusive(projectId, async () => {
      await rm(this.dir(projectId, 'uses', runId), { force: true });
      await this.dropUnused(projectId, (await this.state(projectId)).rev);
      await this.tellHeld(projectId);
    });
  }

  /** After a (re)start of the node: marks of runs that are gone are dropped. */
  async reconcile(activeRuns: readonly string[]): Promise<void> {
    const active = new Set(activeRuns);
    for (const id of await this.projects())
      for (const run of await list(this.dir(id, 'uses'))) if (!active.has(run)) await this.release(id, run);
  }

  // ── For the master ──

  /**
   * The project's files changed (`rev`, null = none left): drops what they do not need. A transfer in progress ends
   * first, so the answer does not wait for it.
   */
  async prune(projectId: string, rev: string | null): Promise<{ queued: boolean }> {
    if (!(await exists(this.dir(projectId)))) {
      this.opts.report?.([gone(projectId)], false);
      return { queued: false };
    }
    const busy = this.queues.has(projectId);
    const work = this.exclusive(projectId, async () => {
      const manifest = rev === null ? null : await this.manifest(projectId);
      await this.keepOnly(projectId, manifest?.rev ? manifest : null);
      await this.tellHeld(projectId);
    });
    if (!busy) {
      await work;
      return { queued: false };
    }
    work.catch((err: Error) => this.opts.log?.(`project files of ${projectId}: pruning failed: ${err.message}`));
    return { queued: true };
  }

  /** Every copy on this node, for the master after a (re)connect and a disk GC. */
  async reportAll(): Promise<void> {
    const copies: NodeProjectFilesCopy[] = [];
    // A transfer in progress reports itself.
    for (const id of await this.projects()) copies.push(await this.held(id));
    this.opts.report?.(
      copies.filter((c) => c.state !== 'gone'),
      true,
    );
  }

  private async projects(): Promise<string[]> {
    return (await list(this.opts.root)).filter((n) => ID.test(n));
  }

  /** What is there when nothing is being fetched. */
  private async held(projectId: string): Promise<NodeProjectFilesCopy> {
    const bytes = await this.bytes(projectId);
    const { rev, needed } = await this.state(projectId);
    const ready = rev !== null && (await exists(this.dir(projectId, 'trees', rev)));
    if (!ready && bytes === 0) return gone(projectId);
    return {
      project_id: projectId,
      state: this.queues.has(projectId) && !ready ? 'fetching' : ready ? 'ready' : 'partial',
      rev,
      bytes,
      bytes_done: ready ? needed : Math.min(bytes, needed),
      bytes_total: needed,
      error: null,
    };
  }

  private async tellHeld(projectId: string): Promise<void> {
    const copy = await this.held(projectId);
    this.opts.report?.([copy.state === 'fetching' ? { ...copy, state: 'partial' } : copy], false);
  }

  private async tell(
    projectId: string,
    state: NodeProjectFilesCopy['state'],
    rev: string,
    progress: { done: number; total: number },
    error: string | null,
  ): Promise<void> {
    if (this.opts.report)
      this.report(projectId, state, rev, await this.bytes(projectId).catch(() => 0), progress, error);
  }

  private report(
    projectId: string,
    state: NodeProjectFilesCopy['state'],
    rev: string,
    bytes: number,
    progress: { done: number; total: number },
    error: string | null,
  ): void {
    this.opts.report?.(
      [{ project_id: projectId, state, rev, bytes, bytes_done: progress.done, bytes_total: progress.total, error }],
      false,
    );
  }

  /** Bytes on the disk, each content once: what trees of older versions still hold counts too. */
  private async bytes(projectId: string): Promise<number> {
    const seen = new Set<number>();
    let total = 0;
    const count = async (file: string) => {
      const st = await lstat(file).catch(() => null);
      if (!st?.isFile() || seen.has(st.ino)) return;
      seen.add(st.ino);
      total += st.size;
    };
    for (const sub of ['blobs', 'parts'])
      for (const n of await list(this.dir(projectId, sub))) await count(this.dir(projectId, sub, n));
    const { rev } = await this.state(projectId);
    const walk = async (dir: string): Promise<void> => {
      for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
        if (e.isDirectory()) await walk(join(dir, e.name));
        else if (e.isFile()) await count(join(dir, e.name));
      }
    };
    for (const tree of await list(this.dir(projectId, 'trees')))
      if (tree !== rev) await walk(this.dir(projectId, 'trees', tree));
    return total;
  }

  // ── Transfer ──

  private async manifest(projectId: string, signal?: AbortSignal): Promise<Manifest> {
    const text = await this.retrying(signal, async () => {
      const res = await this.opts.get(`/projects/${projectId}/project-files/manifest`, signal ? { signal } : {});
      const chunks: Uint8Array[] = [];
      for await (const c of res.body) chunks.push(c);
      const body = Buffer.concat(chunks).toString('utf8');
      if (res.status !== 200) throw answer(res.status, 'the list of project files', body);
      return body;
    });
    const manifest = JSON.parse(text) as Manifest;
    checkManifest(manifest);
    return manifest;
  }

  /** Fetches every content the version needs and this node lacks; returns the bytes that came over the network. */
  private async fetchMissing(
    projectId: string,
    manifest: Manifest,
    minFree: number,
    signal: AbortSignal | undefined,
    progress: (done: number, total: number) => void,
  ): Promise<number> {
    for (const d of ['blobs', 'parts', 'trees', 'uses'])
      await mkdir(this.dir(projectId, d), { recursive: true, mode: 0o755 });
    const files = manifest.entries.filter((e) => e.type === 'file');
    const wanted = new Map(files.map((e) => [blobName(e), e]));
    const have = new Set(await list(this.dir(projectId, 'blobs')));
    const missing = [...wanted].filter(([name]) => !have.has(name)).map(([, e]) => e);
    const total = [...wanted.values()].reduce((s, e) => s + e.size, 0);
    const absent = missing.reduce((s, e) => s + e.size, 0);
    if (missing.length === 0) return 0;

    // The same content with the other mode is copied here instead of fetched again.
    const fetch = new Map<string, ProjectFileManifestEntry[]>();
    const copy: ProjectFileManifestEntry[] = [];
    for (const e of missing) {
      if (have.has(blobName({ ...e, executable: !e.executable }))) copy.push(e);
      else fetch.set(e.sha256!, [...(fetch.get(e.sha256!) ?? []), e]);
    }
    let parts = 0;
    for (const sha of fetch.keys())
      parts += (await lstat(this.dir(projectId, 'parts', sha)).catch(() => null))?.size ?? 0;
    await this.checkSpace(projectId, manifest, absent, parts, minFree);

    let done = total - absent + parts;
    let fetched = 0;
    let last = 0;
    const step = (n: number, force = false) => {
      done += n;
      if (!force && this.now() - last < PROGRESS_MS) return;
      last = this.now();
      progress(Math.min(done, total), total);
    };
    step(0, true);
    for (const e of copy) {
      signal?.throwIfAborted();
      await this.addBlob(
        projectId,
        e,
        this.dir(projectId, 'blobs', blobName({ ...e, executable: !e.executable })),
        true,
      );
      step(e.size);
    }
    const queue = [...fetch.values()];
    const abort = new AbortController();
    const both = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
    const worker = async () => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        both.throwIfAborted();
        const [first, ...others] = next as [ProjectFileManifestEntry, ...ProjectFileManifestEntry[]];
        await this.download(projectId, first, both, (n) => {
          if (n > 0) fetched += n;
          step(n);
        });
        const part = this.dir(projectId, 'parts', first.sha256!);
        for (const e of others) await this.addBlob(projectId, e, part, true);
        await this.addBlob(projectId, first, part, false);
      }
    };
    const workers = Array.from({ length: Math.min(this.opts.parallel ?? 3, queue.length) }, () =>
      worker().catch((err: unknown) => {
        abort.abort(err);
        throw err;
      }),
    );
    // All of them have stopped writing before the caller goes on; the first failure is the reason.
    const ended = await Promise.allSettled(workers);
    if (ended.some((r) => r.status === 'rejected')) {
      signal?.throwIfAborted();
      throw abort.signal.reason;
    }
    return fetched;
  }

  private async checkSpace(
    projectId: string,
    manifest: Manifest,
    absent: number,
    parts: number,
    minFree: number,
  ): Promise<void> {
    const free = () => (this.opts.freeBytes ?? diskFree)(this.dir(projectId));
    const need = Math.max(0, absent - parts);
    if ((await free()) - minFree >= need) return;
    // Older versions nobody uses make room first.
    await this.dropContent(projectId, manifest);
    const left = Math.max(0, (await free()) - minFree);
    if (left >= need) return;
    throw new ProjectFilesNoSpace(
      `the project's files do not fit on this node: ${projectFilesSize(need)} to fetch, ${projectFilesSize(left)} free ` +
        `above the ${projectFilesSize(minFree)} kept free (setting project_files.min_free_gb)`,
    );
  }

  /** Downloads one content into its part file, continuing what is there, and checks it. */
  private async download(
    projectId: string,
    e: ProjectFileManifestEntry,
    signal: AbortSignal,
    progress: (bytes: number) => void,
  ): Promise<void> {
    const part = this.dir(projectId, 'parts', e.sha256!);
    for (let damaged = 0; ; damaged++) {
      await this.retrying(signal, async (moved) => {
        const from = (await lstat(part).catch(() => null))?.size ?? 0;
        if (from >= e.size && (from > 0 || (await exists(part)))) return;
        const res = await this.opts.get(`/projects/${projectId}/project-files/content/${e.sha256}`, { from, signal });
        if (res.status !== 200 && res.status !== 206) {
          let body = '';
          for await (const c of res.body) if (body.length < 500) body += Buffer.from(c).toString('utf8');
          throw answer(res.status, e.path, body);
        }
        // A 200 is the whole file from its start.
        const append = res.status === 206 && from > 0;
        if (append && !res.contentRange?.startsWith(`bytes ${from}-`)) throw new Error('the master sent another range');
        if (!append && from > 0) progress(-from);
        const fh = await open(part, append ? 'a' : 'w', 0o600);
        let size = append ? from : 0;
        try {
          for await (const chunk of res.body) {
            if (size + chunk.length > e.size) throw new Refused(`${e.path} is longer than announced`);
            for (let at = 0; at < chunk.length;) at += (await fh.write(chunk, at, chunk.length - at)).bytesWritten;
            size += chunk.length;
            progress(chunk.length);
            moved();
          }
          if (size === e.size) await fh.sync();
        } finally {
          await fh.close();
        }
        if (size < e.size) throw new Error(`the connection ended after ${size} of ${e.size} bytes`);
      });
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(part, { highWaterMark: 1 << 20, signal }))
        hash.update(chunk as Buffer);
      const size = (await lstat(part)).size;
      if (size === e.size && hash.digest('hex') === e.sha256) return;
      await rm(part, { force: true });
      progress(-size);
      if (damaged > 0) throw new Error(`${e.path} arrived damaged twice (its sha256 differs)`);
      this.opts.log?.(`project files of ${projectId}: ${e.path} arrived damaged; fetching it again`);
    }
  }

  /** Runs `fn` again after a broken connection until nothing arrived for a while. */
  private async retrying<T>(signal: AbortSignal | undefined, fn: (moved: () => void) => Promise<T>): Promise<T> {
    let since = this.now();
    let attempt = 0;
    const moved = () => {
      since = this.now();
      attempt = 0;
    };
    for (;;) {
      signal?.throwIfAborted();
      try {
        return await fn(moved);
      } catch (err) {
        signal?.throwIfAborted();
        if (err instanceof Outdated || err instanceof Refused) throw err;
        if (errno(err) === 'ENOSPC') throw diskFull();
        if (this.now() - since >= (this.opts.stallMs ?? 10 * 60_000))
          throw new Error(`fetching the project's files failed: ${(err as Error).message}`, { cause: err });
        const wait = this.opts.retryMs?.(attempt) ?? Math.min(30_000, 1000 * 2 ** attempt);
        attempt++;
        await sleep(wait, signal);
      }
    }
  }

  /** Puts checked content among the blobs with its mode; the name appears only when it is whole. */
  private async addBlob(projectId: string, e: ProjectFileManifestEntry, from: string, copy: boolean): Promise<void> {
    const to = this.dir(projectId, 'blobs', blobName(e));
    let file = from;
    if (copy) {
      file = this.dir(projectId, 'parts', `${blobName(e)}.copy`);
      await rm(file, { force: true });
      await copyFile(from, file);
    }
    await chmod(file, e.executable ? 0o555 : 0o444);
    await rename(file, to);
  }

  // ── Versions ──

  /** The tree of a version: links to the blobs, whole or not there. */
  private async build(projectId: string, manifest: Manifest): Promise<void> {
    const to = this.dir(projectId, 'trees', manifest.rev!);
    if (await exists(to)) return;
    const tmp = this.dir(projectId, 'trees', 'new.partial');
    await removeTree(tmp);
    await openFolder(tmp);
    const made = new Set<string>(['']);
    const folder = async (path: string) => {
      if (made.has(path)) return;
      await folder(path.includes('/') ? dirname(path) : '');
      await openFolder(join(tmp, path));
      made.add(path);
    };
    for (const e of manifest.entries) {
      const at = join(tmp, e.path);
      if (e.type === 'dir') {
        await folder(e.path);
        continue;
      }
      await folder(e.path.includes('/') ? dirname(e.path) : '');
      if (e.type === 'symlink') {
        await symlink(e.target!, at);
        continue;
      }
      const blob = this.dir(projectId, 'blobs', blobName(e));
      try {
        await link(blob, at);
      } catch (err) {
        // Too many links to one content (thousands of equal files), or a file system without hard links.
        if (!['EMLINK', 'EPERM', 'ENOTSUP', 'EOPNOTSUPP'].includes(errno(err) ?? '')) throw err;
        await copyFile(blob, at);
        await chmod(at, e.executable ? 0o555 : 0o444);
      }
    }
    await rename(tmp, to);
  }

  private async use(projectId: string, runId: string, rev: string): Promise<void> {
    await mkdir(this.dir(projectId, 'uses'), { recursive: true, mode: 0o755 });
    await writeFile(this.dir(projectId, 'uses', runId), rev);
    // Shows when the files were last needed.
    const at = new Date(this.now());
    await utimes(this.dir(projectId), at, at).catch(() => undefined);
  }

  private async state(projectId: string): Promise<{ rev: string | null; needed: number }> {
    try {
      const s = JSON.parse(await readFile(this.dir(projectId, 'state.json'), 'utf8')) as {
        rev?: unknown;
        needed?: unknown;
      };
      return {
        rev: typeof s.rev === 'string' && SHA.test(s.rev) ? s.rev : null,
        needed: typeof s.needed === 'number' ? s.needed : 0,
      };
    } catch {
      return { rev: null, needed: 0 };
    }
  }

  /** Makes `manifest` (null = no files) the version to keep and drops everything else that no run uses. */
  private async keepOnly(projectId: string, manifest: Manifest | null): Promise<void> {
    const wanted = new Map(
      (manifest?.entries ?? []).filter((e) => e.type === 'file').map((e) => [blobName(e), e.size]),
    );
    const needed = [...wanted.values()].reduce((s, n) => s + n, 0);
    const file = this.dir(projectId, 'state.json');
    await writeFile(`${file}.tmp`, JSON.stringify({ rev: manifest?.rev ?? null, needed }));
    await rename(`${file}.tmp`, file);
    await this.dropContent(projectId, manifest);
    await this.dropUnused(projectId, manifest?.rev ?? null);
  }

  /** Content the version does not hold, and trees nobody uses; a tree in use keeps its own links to the content. */
  private async dropContent(projectId: string, manifest: Manifest | null): Promise<void> {
    const files = (manifest?.entries ?? []).filter((e) => e.type === 'file');
    const blobs = new Set(files.map(blobName));
    const parts = new Set(files.map((e) => e.sha256!));
    for (const n of await list(this.dir(projectId, 'blobs')))
      if (!blobs.has(n)) await rm(this.dir(projectId, 'blobs', n), { force: true });
    for (const n of await list(this.dir(projectId, 'parts')))
      if (!parts.has(n)) await rm(this.dir(projectId, 'parts', n), { force: true });
    await this.dropTrees(projectId, manifest?.rev ?? null);
  }

  private async dropTrees(projectId: string, keep: string | null): Promise<void> {
    const used = new Set<string>();
    for (const run of await list(this.dir(projectId, 'uses')))
      used.add(await readFile(this.dir(projectId, 'uses', run), 'utf8').catch(() => ''));
    for (const tree of await list(this.dir(projectId, 'trees')))
      if (tree !== keep && !used.has(tree)) await removeTree(this.dir(projectId, 'trees', tree));
  }

  /** Drops trees nobody uses, and the whole folder when nothing is left to keep. */
  private async dropUnused(projectId: string, keep: string | null): Promise<void> {
    await this.dropTrees(projectId, keep);
    if (keep === null && (await list(this.dir(projectId, 'uses'))).length === 0) await removeTree(this.dir(projectId));
  }
}

function diskFull(): ProjectFilesNoSpace {
  return new ProjectFilesNoSpace("this node's disk is full: the project's files do not fit");
}

/** A folder any user of a run can read, whatever the node's umask. */
async function openFolder(path: string): Promise<void> {
  await mkdir(path);
  await chmod(path, 0o755);
}

function gone(projectId: string): NodeProjectFilesCopy {
  return { project_id: projectId, state: 'gone', rev: null, bytes: 0, bytes_done: 0, bytes_total: 0, error: null };
}

/** The error of an answer that is no content: 404 = the files changed, 5xx and 429 = try again. */
function answer(status: number, what: string, body: string): Error {
  let message = body.slice(0, 300);
  try {
    message = (JSON.parse(body) as { error?: { message?: string } }).error?.message ?? message;
  } catch {
    // not the master's error format (a proxy's page)
  }
  const text = `${what}: the master answered HTTP ${status}${message ? ` (${message})` : ''}`;
  if (status === 404) return new Outdated(text);
  return status >= 500 || status === 429 || status === 408 ? new Error(text) : new Refused(text);
}

async function exists(path: string): Promise<boolean> {
  return (await lstat(path).catch(() => null)) !== null;
}

function list(dir: string): Promise<string[]> {
  return readdir(dir).catch((err: unknown) => {
    if (errno(err) === 'ENOENT') return [];
    throw err;
  });
}

async function diskFree(path: string): Promise<number> {
  const s = await statfs(path);
  return s.bavail * s.bsize;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer);
      reject(signal!.reason as Error);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', stop);
      resolve();
    }, ms);
    signal?.addEventListener('abort', stop, { once: true });
  });
}
