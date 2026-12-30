/**
 * Project files (SPEC §17.46, task VM-3075): large files outside git that belong to a project. Entries are announced
 * (which checks the limits before a byte is sent), their content arrives in resumable pieces, is checked by its sha256
 * and kept once per project. Nodes read the manifest and the content over HTTP; `onChanged` tells them what to drop.
 */
import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import {
  PROJECT_FILES_MAX_ENTRIES,
  PROJECT_FILES_PATH,
  PROJECT_FILES_UPLOAD_TTL_MS,
  projectFilesCanonical,
  projectFilesSize,
  type Config,
  type NodeProjectFilesCopiesMessage,
  type NodeProjectFilesCopy,
  type ProjectFileItem,
  type ProjectFileManifestEntry,
  type ProjectFiles,
  type ProjectFilesAdded,
  type ProjectFilesManifest,
  type ProjectFilesRemoved,
  type ProjectFileUploadResult,
  type RunProjectFiles,
} from '@vibem/shared';
import type { MasterDatabase } from '../db/index.js';
import type { ProjectFileRow, ProjectFileUploadRow } from '../db/repositories/project-files.js';
import { newId } from '../db/ids.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import { PieceTooLong, type ProjectFileStore } from './store.js';

const GB = 1024 ** 3;
/** Children of a folder one answer shows. */
const SHOWN = 1000;
/** Changes within this time reach the nodes and the activity log as one. */
const SETTLE_MS = 2000;
const LIVE = ['queued', 'starting', 'running'] as const;

export interface AddEntry {
  path: string;
  type: 'file' | 'dir' | 'symlink';
  size?: number | undefined;
  sha256?: string | undefined;
  executable?: boolean | undefined;
  target?: string | undefined;
  source?: string | undefined;
}

export interface ProjectFileServiceOptions {
  db: Pick<MasterDatabase, 'transaction' | 'repos'>;
  store: ProjectFileStore;
  /** The config of a project (null = global). */
  config: (projectId: string) => Pick<Config, 'project_files' | 'backups'>;
  events?: EventBus;
  now?: () => number;
  /** Tells the nodes holding a copy which version is current (null = no files). */
  onChanged?: (projectId: string, rev: string | null, nodeIds: string[]) => void;
  settleMs?: number;
}

interface Version {
  manifest: ProjectFilesManifest;
  /** Paths whose content is gone from the disk. */
  missing: string[];
  files: number;
  bytes: number;
}

export class ProjectFileService {
  private readonly now: () => number;
  private readonly versions = new Map<string, Version>();
  private readonly writing = new Map<string, { abort: AbortController; done: Promise<unknown> }>();
  private readonly settling = new Map<
    string,
    { timer: NodeJS.Timeout; actor: string; added: number; removed: number }
  >();

  constructor(private readonly opts: ProjectFileServiceOptions) {
    this.now = opts.now ?? Date.now;
  }

  private get repo() {
    return this.opts.db.repos.projectFiles;
  }

  private get store() {
    return this.opts.store;
  }

  // ── Reading ──

  /** The current version: what runs get. Files without their content (a restore without them) are left out. */
  private version(projectId: string): Version {
    const known = this.versions.get(projectId);
    if (known) return known;
    const missing: string[] = [];
    const entries: ProjectFileManifestEntry[] = [];
    let files = 0;
    let bytes = 0;
    for (const r of this.repo.list(projectId)) {
      if (r.type === 'file') {
        if (!this.store.has(projectId, r.sha256!)) {
          missing.push(r.path);
          continue;
        }
        files++;
        bytes += r.size;
      }
      const { path, type, size, sha256, executable, target } = r;
      entries.push({ path, type, size, sha256, executable, target });
    }
    const rev = entries.length === 0 ? null : createHash('sha256').update(projectFilesCanonical(entries)).digest('hex');
    const version = { manifest: { rev, entries }, missing, files, bytes };
    this.versions.set(projectId, version);
    return version;
  }

  manifest(projectId: string): ProjectFilesManifest {
    return this.version(projectId).manifest;
  }

  /** What `run.start` tells the node; null = the project has no files. */
  forRun(projectId: string): RunProjectFiles | null {
    const { manifest, files, bytes } = this.version(projectId);
    if (manifest.rev === null) return null;
    const min_free_bytes = Math.floor(this.opts.config(projectId).project_files.min_free_gb * GB);
    return { rev: manifest.rev, files, bytes, min_free_bytes };
  }

  /** The names at the top, for the run's prompt. */
  top(projectId: string, limit: number): { name: string; dir: boolean; size: number }[] {
    return this.repo.children(projectId, '', limit).map((c) => ({
      name: c.name,
      dir: c.below > 0 || this.repo.get(projectId, c.name)?.type === 'dir',
      size: c.size,
    }));
  }

  /** A node may read a project's files while it has a run or a copy of the project. */
  nodeMayRead(projectId: string, nodeId: string): boolean {
    return this.repo.copy(projectId, nodeId) !== undefined || this.liveOn(projectId, nodeId);
  }

  private liveOn(projectId: string, nodeId: string): boolean {
    return (
      this.opts.db.repos.runs.list({ project_id: projectId, node_id: nodeId, status: [...LIVE], limit: 1 }).length > 0
    );
  }

  view(projectId: string, dir = ''): ProjectFiles {
    if (dir !== '' && this.repo.get(projectId, dir)?.type !== 'dir' && !this.repo.hasBelow(projectId, dir))
      throw HttpError.notFound(`the project's files have no folder ${dir}`);
    const { manifest, missing, files, bytes } = this.version(projectId);
    const gone = new Set(missing);
    const children = this.repo.children(projectId, dir, SHOWN + 1);
    const items = children.slice(0, SHOWN).map((c): ProjectFileItem => {
      const path = dir === '' ? c.name : `${dir}/${c.name}`;
      const own = this.repo.get(projectId, path);
      const folder = own === undefined || own.type === 'dir';
      return {
        name: c.name,
        path,
        type: own?.type ?? 'dir',
        size: c.size,
        files: c.files,
        sha256: own?.sha256 ?? null,
        executable: own?.executable ?? false,
        target: own?.target ?? null,
        missing: folder ? missing.some((m) => m.startsWith(`${path}/`)) : gone.has(path),
        added_at: own?.added_at ?? null,
        added_by: own?.added_by ?? null,
      };
    });
    const rank = (i: ProjectFileItem) => (i.type === 'dir' ? 0 : 1);
    items.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
    const cfg = this.opts.config(projectId);
    const uploads = this.repo.uploads(projectId);
    const parts = cfg.backups.parts;
    return {
      mount: PROJECT_FILES_PATH,
      rev: manifest.rev,
      files,
      bytes,
      missing: missing.length,
      stored_bytes: sum(this.repo.contents(projectId).values()) + sum(uploads.map((u) => u.received)),
      limit_bytes: Math.floor(cfg.project_files.max_gb * GB),
      available_bytes: this.available(cfg.project_files.min_free_gb),
      in_backups: parts ? parts.includes('project_files') : cfg.backups.project_files,
      dir,
      items,
      truncated: children.length > SHOWN,
      copies: this.repo
        .copies(projectId)
        .map((c) => ({
          node_id: c.node_id,
          node_name: this.opts.db.repos.nodes.get(c.node_id)?.name ?? c.node_id,
          state: c.state,
          current: c.state === 'ready' && c.rev === manifest.rev,
          bytes: c.bytes,
          bytes_done: c.bytes_done,
          bytes_total: c.bytes_total,
          error: c.error,
          updated_at: c.updated_at,
        }))
        .sort((a, b) => a.node_name.localeCompare(b.node_name)),
      uploads: uploads.map((u) => ({
        id: u.id,
        path: u.path,
        size: u.size,
        offset: this.store.received(projectId, u.id),
        created_by: u.created_by,
        updated_at: u.updated_at,
      })),
    };
  }

  /** Bytes new content may still take on the master's disk; null = unknown. */
  private available(minFreeGb: number): number | null {
    const free = this.store.freeBytes();
    if (free === null) return null;
    const promised = sum(this.repo.uploads().map((u) => u.size - u.received));
    return Math.max(0, Math.floor(free - minFreeGb * GB - promised));
  }

  /** One file's content (the whole or a range of it). */
  content(
    projectId: string,
    sha256: string,
  ): { size: number; stream(start: number, end: number): NodeJS.ReadableStream } {
    const size = this.repo.contents(projectId).get(sha256);
    if (size === undefined) throw HttpError.notFound("no file of the project's files has this content");
    if (!this.store.has(projectId, sha256)) {
      this.versions.delete(projectId);
      throw HttpError.notFound('the content is not on the master any more; add the file again');
    }
    return { size, stream: (start, end) => this.store.read(projectId, sha256, { start, end }) };
  }

  // ── Adding ──

  add(projectId: string, entries: readonly AddEntry[], actor: string): ProjectFilesAdded {
    const batch = new Map<string, AddEntry>();
    for (const e of entries) {
      if (batch.has(e.path)) throw HttpError.badRequest(`${e.path} is named twice`);
      batch.set(e.path, e);
    }
    const uploads = new Map(this.repo.uploads(projectId).map((u) => [u.path, u]));
    for (const e of entries) this.checkPlace(projectId, e.path, e.type, batch, uploads);

    // What each file needs: nothing (its content is here), the rest of an upload, or a new one.
    const contents = this.repo.contents(projectId);
    const plan = entries.map((e) => {
      const open = uploads.get(e.path);
      if (e.type !== 'file') return { e, open, resume: false, done: true };
      const here = e.sha256 !== undefined && contents.get(e.sha256) === e.size && this.store.has(projectId, e.sha256);
      const same = e.sha256 === undefined && this.sameAsBefore(projectId, e) ? this.repo.get(projectId, e.path)! : null;
      if (same)
        return { e: { ...e, sha256: same.sha256!, executable: same.executable }, open, resume: false, done: true };
      const resume = !here && open !== undefined && sameSource(open, e);
      return { e, open, resume, done: here };
    });
    this.checkLimits(projectId, plan, contents);

    const dropped = plan.flatMap((p) => (p.open && !p.resume ? [p.open] : []));
    const before: ProjectFileRow[] = [];
    let changed = 0;
    const results = this.opts.db.transaction(() => {
      for (const u of dropped) this.repo.removeUpload(u.id);
      return plan.map(({ e, open, resume, done }): ProjectFilesAdded['results'][number] => {
        if (done) {
          const old = this.repo.get(projectId, e.path);
          const row = {
            project_id: projectId,
            path: e.path,
            type: e.type,
            size: e.type === 'file' ? e.size! : 0,
            sha256: e.type === 'file' ? e.sha256! : null,
            executable: e.type === 'file' && (e.executable ?? (old?.sha256 === e.sha256 && old!.executable)),
            target: e.type === 'symlink' ? e.target! : null,
            source: e.type === 'file' ? (e.source ?? null) : null,
            added_by: actor,
          };
          if (!old || !sameEntry(old, row)) {
            if (old) before.push(old);
            this.repo.put(row);
            changed++;
          }
          return { path: e.path, state: 'done', upload_id: null, offset: 0 };
        }
        if (resume && open) {
          this.repo.touchUpload(open.id, { executable: e.executable ?? null });
          return { path: e.path, state: 'upload', upload_id: open.id, offset: this.store.received(projectId, open.id) };
        }
        const id = newId();
        this.repo.addUpload({
          id,
          project_id: projectId,
          path: e.path,
          size: e.size!,
          sha256: e.sha256 ?? null,
          executable: e.executable ?? null,
          source: e.source ?? null,
          created_by: actor,
        });
        return { path: e.path, state: 'upload', upload_id: id, offset: 0 };
      });
    });
    for (const u of dropped) this.discard(u);
    if (changed > 0) this.changed(projectId, actor, { added: changed });
    void this.collect(projectId, before);
    return { results };
  }

  /** The client cannot hash (a browser), but names the file the entry already came from, unchanged since. */
  private sameAsBefore(projectId: string, e: AddEntry): boolean {
    if (e.type !== 'file' || e.source === undefined) return false;
    const old = this.repo.get(projectId, e.path);
    return (
      old?.type === 'file' && old.source === e.source && old.size === e.size && this.store.has(projectId, old.sha256!)
    );
  }

  /** Refuses an entry below a file or link, and a file or link in the place of a folder with content. */
  private checkPlace(
    projectId: string,
    path: string,
    type: AddEntry['type'],
    batch?: ReadonlyMap<string, AddEntry>,
    uploads?: ReadonlyMap<string, ProjectFileUploadRow>,
  ): void {
    for (let cut = path.lastIndexOf('/'); cut > 0; cut = path.lastIndexOf('/', cut - 1)) {
      const parent = path.slice(0, cut);
      const kind =
        batch?.get(parent)?.type ??
        this.repo.get(projectId, parent)?.type ??
        (uploads?.has(parent) ? 'file' : undefined);
      if (kind !== undefined && kind !== 'dir')
        throw HttpError.conflict(`${path}: ${parent} is a ${kind === 'file' ? 'file' : 'link'}, not a folder`, {
          reason: 'not_a_folder',
        });
    }
    if (type !== 'dir' && this.repo.hasBelow(projectId, path))
      throw HttpError.conflict(`${path} is a folder with files in it; remove it first`, { reason: 'is_a_folder' });
  }

  private checkLimits(
    projectId: string,
    plan: readonly { e: AddEntry; resume: boolean; done: boolean; open: ProjectFileUploadRow | undefined }[],
    contents: ReadonlyMap<string, number>,
  ): void {
    const totals = this.repo.totals(projectId);
    if (totals.entries + this.repo.uploads(projectId).length + plan.length > PROJECT_FILES_MAX_ENTRIES) {
      const fresh = plan.filter((p) => !p.open && !this.repo.get(projectId, p.e.path)).length;
      if (totals.entries + this.repo.uploads(projectId).length + fresh > PROJECT_FILES_MAX_ENTRIES)
        throw new HttpError(
          413,
          'bad_request',
          `a project holds at most ${PROJECT_FILES_MAX_ENTRIES} files, folders and links; pack them into an archive`,
          { reason: 'too_many' },
        );
    }
    // Equal new content of one batch arrives once per path but is kept once.
    const fresh = new Map<string, number>();
    for (const p of plan) if (!p.done && !p.resume) fresh.set(p.e.sha256 ?? `path:${p.e.path}`, p.e.size!);
    const incoming = sum(fresh.values());
    if (incoming === 0) return;

    const cfg = this.opts.config(projectId).project_files;
    // Content only the replaced files hold goes when the new one is complete.
    const paths = new Set(plan.map((p) => p.e.path));
    const leaving = new Map<string, number>();
    for (const p of plan) {
      const sha = this.repo.get(projectId, p.e.path)?.sha256;
      if (sha) leaving.set(sha, (leaving.get(sha) ?? 0) + 1);
    }
    let kept = sum(contents.values());
    for (const [sha, n] of leaving)
      if (this.repo.uses(projectId, sha) === n && !plan.some((p) => p.e.sha256 === sha)) kept -= contents.get(sha) ?? 0;
    const open = this.repo
      .uploads(projectId)
      .filter((u) => !paths.has(u.path) || plan.some((p) => p.resume && p.open === u));
    const total = kept + sum(open.map((u) => u.size)) + incoming;
    const limit = cfg.max_gb * GB;
    if (total > limit)
      throw new HttpError(
        413,
        'bad_request',
        `the project's files would take ${projectFilesSize(total)}, more than the ${projectFilesSize(limit)} allowed ` +
          '(setting project_files.max_gb)',
        { reason: 'project_limit', needed_bytes: total, limit_bytes: Math.floor(limit) },
      );
    const available = this.available(cfg.min_free_gb);
    // Dropped uploads give their space back first.
    const back = sum(plan.map((p) => (p.open && !p.resume ? p.open.size : 0)));
    if (available !== null && incoming > available + back)
      throw new HttpError(
        413,
        'bad_request',
        `not enough disk space on the master: ${projectFilesSize(incoming)} needed, ${projectFilesSize(available + back)} ` +
          `free above the ${projectFilesSize(cfg.min_free_gb * GB)} kept free (setting project_files.min_free_gb)`,
        { reason: 'disk_full', needed_bytes: incoming, available_bytes: available + back },
      );
  }

  /** One piece of an upload. A newer request for the same upload ends an older one that hangs on a dead connection. */
  async piece(
    projectId: string,
    id: string,
    offset: number,
    data: AsyncIterable<Uint8Array>,
    actor: string,
  ): Promise<ProjectFileUploadResult> {
    for (let other = this.writing.get(id); other; other = this.writing.get(id)) {
      other.abort.abort();
      await other.done.catch(() => undefined);
    }
    const abort = new AbortController();
    const done = this.write(projectId, id, offset, data, abort.signal, actor);
    const mine = { abort, done };
    this.writing.set(id, mine);
    try {
      return await done;
    } finally {
      if (this.writing.get(id) === mine) this.writing.delete(id);
    }
  }

  private async write(
    projectId: string,
    id: string,
    offset: number,
    data: AsyncIterable<Uint8Array>,
    signal: AbortSignal,
    actor: string,
  ): Promise<ProjectFileUploadResult> {
    const upload = this.repo.upload(projectId, id);
    if (!upload) throw HttpError.notFound('upload not found (finished, given up or expired); add the file again');
    const at = this.store.received(projectId, id);
    if (offset !== at)
      throw HttpError.conflict(`the master has ${at} bytes of ${upload.path}; go on from there`, {
        reason: 'offset_mismatch',
        offset: at,
      });
    const stop = new Promise<never>((_, reject) =>
      signal.addEventListener('abort', () => reject(HttpError.conflict('another request took over this upload')), {
        once: true,
      }),
    );
    stop.catch(() => undefined);
    let length: number;
    try {
      length = await this.store.append(projectId, id, { offset, size: upload.size, data: until(data, stop), signal });
    } catch (err) {
      if (err instanceof PieceTooLong)
        throw new HttpError(413, 'bad_request', `more bytes than the announced ${upload.size} of ${upload.path}`, {
          reason: 'too_large',
        });
      if ((err as NodeJS.ErrnoException).code === 'ENOSPC')
        throw new HttpError(413, 'bad_request', 'the disk of the master is full', { reason: 'disk_full' });
      throw err;
    } finally {
      this.repo.touchUpload(id, { received: this.store.received(projectId, id) });
    }
    if (length < upload.size) return { offset: length, done: false };

    const { sha256, executable } = await this.store.inspect(projectId, id, upload.size);
    const current = this.repo.upload(projectId, id);
    if (!current) throw HttpError.notFound('the upload was given up');
    if (current.sha256 !== null && current.sha256 !== sha256) {
      this.repo.removeUpload(id);
      this.store.drop(projectId, id);
      throw HttpError.conflict(`${upload.path} arrived damaged (its sha256 differs); add it again`, {
        reason: 'hash_mismatch',
      });
    }
    this.checkPlace(projectId, current.path, 'file');
    const old = this.repo.get(projectId, current.path);
    this.store.commit(projectId, id, sha256);
    this.opts.db.transaction(() => {
      this.repo.removeUpload(id);
      this.repo.put({
        project_id: projectId,
        path: current.path,
        type: 'file',
        size: current.size,
        sha256,
        executable: current.executable ?? executable,
        target: null,
        source: current.source,
        added_by: actor,
      });
    });
    this.changed(projectId, actor, { added: 1 });
    if (old) void this.collect(projectId, [old]);
    return { offset: length, done: true };
  }

  cancel(projectId: string, id: string): void {
    const upload = this.repo.upload(projectId, id);
    if (!upload) throw HttpError.notFound('upload not found');
    this.repo.removeUpload(id);
    this.discard(upload);
  }

  /** Ends a write in progress and deletes the bytes of an upload that is no longer in the database. */
  private discard(upload: Pick<ProjectFileUploadRow, 'id' | 'project_id'>): void {
    const active = this.writing.get(upload.id);
    active?.abort.abort();
    this.store.drop(upload.project_id, upload.id);
    void active?.done.catch(() => undefined).then(() => this.store.drop(upload.project_id, upload.id));
  }

  // ── Removing ──

  async remove(projectId: string, path: string, actor: string): Promise<ProjectFilesRemoved> {
    const uploads = this.repo.uploads(projectId).filter((u) => u.path === path || u.path.startsWith(`${path}/`));
    const gone = this.opts.db.transaction(() => {
      for (const u of uploads) this.repo.removeUpload(u.id);
      return this.repo.remove(projectId, path);
    });
    if (gone.length === 0 && uploads.length === 0) throw HttpError.notFound(`the project's files have no ${path}`);
    for (const u of uploads) this.discard(u);
    if (gone.length > 0) this.changed(projectId, actor, { removed: gone.length });
    const freed = await this.collect(projectId, gone);
    return { removed: gone.length, freed_bytes: freed + sum(uploads.map((u) => u.received)) };
  }

  /** Deletes the content of `rows` no entry holds any more; returns the bytes. */
  private async collect(projectId: string, rows: readonly ProjectFileRow[]): Promise<number> {
    let freed = 0;
    for (const [sha, size] of new Map(rows.flatMap((r) => (r.sha256 ? [[r.sha256, r.size] as const] : [])))) {
      // Asked right before each delete: the same content may have been added again meanwhile.
      if (this.repo.uses(projectId, sha) > 0 || !this.store.has(projectId, sha)) continue;
      await this.store.remove(projectId, sha).catch(() => undefined);
      freed += size;
    }
    return freed;
  }

  /** A purged project's content. */
  async purge(projectId: string): Promise<void> {
    for (const u of this.repo.uploads(projectId)) this.cancel(projectId, u.id);
    const settling = this.settling.get(projectId);
    if (settling) clearTimeout(settling.timer);
    this.settling.delete(projectId);
    this.versions.delete(projectId);
    await this.store.removeProject(projectId);
  }

  /** Hourly: uploads nobody continued, and files a crash left without a row. */
  async sweep(): Promise<number> {
    let n = 0;
    const before = this.now() - PROJECT_FILES_UPLOAD_TTL_MS;
    for (const u of this.repo.staleUploads(new Date(before).toISOString())) {
      if (this.writing.has(u.id)) continue;
      this.repo.removeUpload(u.id);
      this.discard(u);
      n++;
    }
    const strays = this.store.strays(this.now() - 3600_000, {
      upload: (p, id) => this.repo.upload(p, id) !== undefined,
      content: (p, sha) => this.repo.uses(p, sha) > 0,
    });
    for await (const file of strays) {
      await rm(file, { force: true });
      n++;
    }
    return n;
  }

  // ── Nodes ──

  private changed(projectId: string, actor: string, by: { added?: number; removed?: number }): void {
    this.versions.delete(projectId);
    const last = this.settling.get(projectId);
    if (last) clearTimeout(last.timer);
    const added = (last?.added ?? 0) + (by.added ?? 0);
    const removed = (last?.removed ?? 0) + (by.removed ?? 0);
    const timer = setTimeout(() => this.settle(projectId), this.opts.settleMs ?? SETTLE_MS);
    timer.unref();
    this.settling.set(projectId, { timer, actor, added, removed });
  }

  /** Reports what changed since the last quiet moment (at once; tests call it instead of waiting). */
  settle(projectId: string): void {
    const s = this.settling.get(projectId);
    if (!s) return;
    clearTimeout(s.timer);
    this.settling.delete(projectId);
    if (!this.opts.db.repos.projects.get(projectId)) return;
    const { manifest, files, bytes } = this.version(projectId);
    const parts = [s.added > 0 ? `${s.added} added` : null, s.removed > 0 ? `${s.removed} removed` : null];
    this.opts.events?.publish({
      type: 'project.files_changed',
      project_id: projectId,
      actor: s.actor,
      summary: `project files: ${parts.filter(Boolean).join(', ')} (now ${files} files, ${projectFilesSize(bytes)})`,
      data: { added: s.added, removed: s.removed, files, bytes, rev: manifest.rev },
    });
    const holders = this.repo.copies(projectId).map((c) => c.node_id);
    if (holders.length > 0) this.opts.onChanged?.(projectId, manifest.rev, holders);
  }

  /** What a node reports about its copies; asks it to drop what is out of date or not the project's any more. */
  copies(nodeId: string, msg: Pick<NodeProjectFilesCopiesMessage, 'full' | 'copies'>): void {
    const known = new Map(this.repo.copiesOn(nodeId).map((c) => [c.project_id, c]));
    const drop = new Set<string>();
    const seen = new Set<string>();
    for (const c of msg.copies) {
      seen.add(c.project_id);
      if (c.state === 'gone') {
        drop.add(c.project_id);
        continue;
      }
      const project = this.opts.db.repos.projects.get(c.project_id);
      // A copy alone gives no right to read the project's files: it must come from a run of the project there.
      if (!project || (!known.has(c.project_id) && !this.liveOn(c.project_id, nodeId))) {
        this.opts.onChanged?.(c.project_id, null, [nodeId]);
        continue;
      }
      this.repo.putCopy(copyRow(c, nodeId));
      if (msg.full) {
        const { rev } = this.manifest(c.project_id);
        if (c.rev !== rev) this.opts.onChanged?.(c.project_id, rev, [nodeId]);
      }
    }
    if (msg.full) for (const id of known.keys()) if (!seen.has(id)) drop.add(id);
    this.repo.removeCopies(nodeId, [...drop]);
  }

  close(): void {
    for (const s of this.settling.values()) clearTimeout(s.timer);
    this.settling.clear();
  }
}

function copyRow(c: NodeProjectFilesCopy, nodeId: string) {
  return {
    project_id: c.project_id,
    node_id: nodeId,
    state: c.state as Exclude<NodeProjectFilesCopy['state'], 'gone'>,
    rev: c.rev,
    bytes: c.bytes,
    bytes_done: c.bytes_done,
    bytes_total: c.bytes_total,
    error: c.error,
  };
}

function sum(values: Iterable<number>): number {
  let total = 0;
  for (const v of values) total += v;
  return total;
}

/** The announced file is the one an open upload began with: by its sha256, else by the client's mark of the source. */
function sameSource(open: ProjectFileUploadRow, e: AddEntry): boolean {
  if (open.size !== e.size) return false;
  if (e.sha256 !== undefined || open.sha256 !== null) return open.sha256 === e.sha256;
  return open.source !== null && open.source === e.source;
}

function sameEntry(a: ProjectFileRow, b: Omit<ProjectFileRow, 'added_at' | 'added_by' | 'source'>): boolean {
  return (
    a.type === b.type &&
    a.size === b.size &&
    a.sha256 === b.sha256 &&
    a.executable === b.executable &&
    a.target === b.target
  );
}

/** `data`, ended by a rejection of `stop` even while a read hangs. */
async function* until(data: AsyncIterable<Uint8Array>, stop: Promise<never>): AsyncIterable<Uint8Array> {
  const it = data[Symbol.asyncIterator]();
  try {
    for (;;) {
      const next = await Promise.race([it.next(), stop]);
      if (next.done) return;
      yield next.value;
    }
  } finally {
    // Not awaited: a hanging read would keep it.
    void it.return?.()?.catch(() => undefined);
  }
}
