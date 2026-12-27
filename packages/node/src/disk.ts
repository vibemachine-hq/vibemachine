/**
 * Node disk accounting and GC (SPEC §4.7.1 "Disk", task 132). The node measures what VibeMachine uses on its disk —
 * its own images (master/node and run image), project/run images,
 * per-project caches (`<data>/cache/<project id>`) and workspaces (`<workspaces>/<slug>/`, sessions in `<slug>/sessions/<run id>`) — plus every run's own usage (its session directory and its container's
 * writable layer, Docker `SizeRw`). When the node budget (`allocatable.disk_gb`) is over 90 %, the GC frees space in
 * the SPEC order until usage is at or below the target:
 *
 *   1. dangling `vibem-` images (project images that lost their tag)
 *   2. old run images (project images other than the newest of their project; VibeMachine's own images of earlier
 *      releases, except the one before the current, VM-2483)
 *   3. caches of inactive projects (no run in the master's activity window, archived or unknown projects)
 *   4. VibeMachine's own images of the release before the current one (kept for going back while there is another way)
 *   5. workspaces of archived projects (and of projects the master no longer knows)
 *
 * Images used by a container and workspaces with an active session are never removed. Every OS/Docker access goes
 * through {@link DiskFs} / {@link DiskDocker}, so the logic is unit-tested with fakes.
 */
import { spawn } from 'node:child_process';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { DockerUsage } from '@vibem/shared';
import { VIBEM_LABELS } from '@vibem/shared/node';
import type { DockerEngine } from './docker/engine.js';
import { removeTree } from './remove-tree.js';

const MB = 1024 * 1024;
const toMb = (bytes: number) => Math.round((bytes / MB) * 10) / 10;

/** The filesystem as the accountant sees it. */
export interface DiskFs {
  /** Bytes used by `path` (0 when it does not exist, and only then); rejects when the size cannot be told. */
  du(path: string): Promise<number>;
  /** Entry names of a directory ([] when it does not exist). */
  list(path: string): Promise<string[]>;
  remove(path: string): Promise<void>;
}

export interface DiskImage {
  id: string;
  tags: string[];
  /** `repo@sha256:…` references (Docker `RepoDigests`); the only names of an image pulled by its digest. */
  digests?: string[];
  /** Bytes (Docker `Size`; layers shared between images are counted once per image, so this over-estimates). */
  size: number;
  /** Unix seconds. */
  created: number;
  labels: Record<string, string>;
}

export interface DiskContainer {
  id: string;
  image_id: string;
  labels: Record<string, string>;
  /** Bytes of the writable layer (`SizeRw`). */
  size_rw: number;
}

export interface DiskDocker {
  images(): Promise<DiskImage[]>;
  /** All containers (running or not) with their writable-layer size. */
  containers(): Promise<DiskContainer[]>;
  /** Removes the image with all its names; Docker refuses one that a container uses. */
  removeImage(image: DiskImage): Promise<void>;
}

export interface DiskLayout {
  /** `<data dir>/cache`: per-project caches `cache/<project id>/` (and `cache/shared/`). */
  cache: string;
  /** Workspace root of the {@link WorkspaceManager}: `<slug>/sessions/<run id>`, `<slug>/browse`. */
  workspaces: string;
  /** `<data dir>/nix`: the Nix store of packages (task 297); counted in the total. */
  nix?: string;
  /** Collects unreferenced Nix store paths (NixManager.gc); the GC's first step when given. */
  nixGc?: () => Promise<{ freed_mb: number }>;
  /** Run images this node starts containers on, preferred first: the first one it has is never removed. */
  runImages?: () => string[];
}

/** What the node reports in its heartbeat (`disk_usage`, `run_disk_mb`). */
export interface DiskReport {
  measured_at: string;
  images_mb: number;
  caches_mb: number;
  workspaces_mb: number;
  /** The Nix store (absent when the layout has none). */
  nix_mb?: number;
  /** All of Docker, also what is not VibeMachine's (VM-3077); absent when it did not answer yet. */
  docker?: DockerUsage;
  /** images + caches + workspaces + Nix store + run writable layers. */
  total_mb: number;
  /** Per run: session directory + container writable layer. */
  runs: Record<string, number>;
}

/** `org.opencontainers.image.title` of VibeMachine's own images (their Dockerfiles in `images/`). */
const OWN_TITLES = new Set(['vibemachine', 'vibemachine-run']);
const titleOf = (img: DiskImage) => img.labels['org.opencontainers.image.title'] ?? '';

/** The repository of a reference, without tag and digest (`host:5000/a/b:1@sha256:…` → `host:5000/a/b`). */
function repoOf(ref: string): string {
  const named = ref.split('@')[0]!;
  const at = named.lastIndexOf(':');
  return at > named.lastIndexOf('/') ? named.slice(0, at) : named;
}
/** Built by VibeMachine for a project, a run or a job. */
const labelled = (img: DiskImage) =>
  Boolean(img.labels[VIBEM_LABELS.project]) || img.labels[VIBEM_LABELS.managed] === 'true';
const tagsOf = (img: DiskImage) => img.tags.filter((t) => t !== '<none>:<none>');
const refsOf = (img: DiskImage) => [...tagsOf(img), ...(img.digests ?? [])];

/**
 * Everything VibeMachine built or pulled for itself: a `vibem.*` label, a `vibem-` / `vibemachine` tag, or the title
 * label of its published images (`ghcr.io/vibemachine-hq/vibemachine-run:<version>`, or pulled by digest without a tag).
 */
export function isVibemImage(img: DiskImage): boolean {
  if (labelled(img)) return true;
  return OWN_TITLES.has(titleOf(img)) || img.tags.some((t) => /^vibem(?:-|achine)/.test(t));
}

/**
 * `vibemachine` / `vibemachine-run` when `img` is a release of that image, else null. Images built on top of it inherit
 * its title label, so every name of the image must be VibeMachine's too: an owner's `my-run:1` is not a release.
 */
function releaseOf(img: DiskImage): string | null {
  const title = titleOf(img);
  if (!OWN_TITLES.has(title)) return null;
  if (labelled(img)) return null;
  const refs = refsOf(img);
  return refs.length > 0 && refs.every((r) => repoOf(r).split('/').pop() === title) ? title : null;
}

/** Lost its name. VibeMachine's own image pulled by its digest has no tag either, but may be the current one. */
const dangling = (img: DiskImage) => (labelled(img) ? tagsOf(img) : refsOf(img)).length === 0;

/** Whether `img` is what `ref` names; a digest in the reference decides over its tag. */
function named(img: DiskImage, ref: string): boolean {
  const digest = ref.split('@')[1];
  if (digest) return (img.digests ?? []).includes(`${repoOf(ref)}@${digest}`);
  return img.tags.includes(ref) || img.tags.includes(`${ref}:latest`);
}

/**
 * VibeMachine's own images of earlier releases, oldest first. The newest of each kind stays (an update pulls it before
 * anything runs on it), and so does the current one: the run image the node uses, else the newest a container uses.
 * `previous` = the release right before the current one.
 */
function earlierReleases(
  images: readonly DiskImage[],
  used: ReadonlySet<string>,
  runImages: readonly string[],
): { old: DiskImage[]; previous: DiskImage[] } {
  const out = { old: [] as DiskImage[], previous: [] as DiskImage[] };
  const inUse = runImages.map((ref) => images.find((i) => named(i, ref))).find((i) => i !== undefined);
  for (const title of OWN_TITLES) {
    const all = images.filter((i) => releaseOf(i) === title).sort((a, b) => b.created - a.created);
    const current = all.find((i) => i.id === inUse?.id) ?? all.find((i) => used.has(i.id)) ?? all[0];
    if (!current) continue;
    const previous = all[all.indexOf(current) + 1];
    for (const i of all) {
      if (i === all[0] || i === current || used.has(i.id)) continue;
      (i === previous ? out.previous : out.old).push(i);
    }
  }
  out.old.sort((a, b) => a.created - b.created);
  return out;
}

/** Errors of connecting to Docker that mean there is none on this node (or it is off, or not for this user). */
const NO_DOCKER = new Set(['ENOENT', 'ECONNREFUSED', 'EACCES', 'EPERM']);

/** What Docker answers; nothing on a node without Docker. A Docker that does not answer in time is an error. */
function unlessNoDocker<T>(answer: Promise<T[]>): Promise<T[]> {
  return answer.catch((err: unknown) => {
    if (NO_DOCKER.has((err as NodeJS.ErrnoException | undefined)?.code ?? '')) return [];
    throw err;
  });
}

/** Measures it all; rejects when a part cannot be measured: an unknown size is no measurement, not 0 (VM-2433). */
export async function measureDisk(
  layout: DiskLayout,
  fs: DiskFs,
  docker: DiskDocker,
  now: () => Date = () => new Date(),
): Promise<DiskReport> {
  const [images, containers, caches, workspaces, nix] = await Promise.all([
    unlessNoDocker(docker.images()),
    unlessNoDocker(docker.containers()),
    fs.du(layout.cache),
    fs.du(layout.workspaces),
    layout.nix ? fs.du(layout.nix) : Promise.resolve(0),
  ]);
  const imageBytes = images.filter(isVibemImage).reduce((s, i) => s + i.size, 0);
  const runs: Record<string, number> = {};
  let layers = 0;
  for (const c of containers) {
    const run = c.labels[VIBEM_LABELS.run];
    if (!run) continue;
    layers += c.size_rw;
    runs[run] = (runs[run] ?? 0) + c.size_rw;
  }
  for (const slug of await fs.list(layout.workspaces)) {
    const sessions = join(layout.workspaces, slug, 'sessions');
    for (const run of await fs.list(sessions)) runs[run] = (runs[run] ?? 0) + (await fs.du(join(sessions, run)));
  }
  return {
    measured_at: now().toISOString(),
    images_mb: toMb(imageBytes),
    caches_mb: toMb(caches),
    workspaces_mb: toMb(workspaces),
    ...(layout.nix ? { nix_mb: toMb(nix) } : {}),
    total_mb: toMb(imageBytes + caches + workspaces + nix + layers),
    runs: Object.fromEntries(Object.entries(runs).map(([k, v]) => [k, toMb(v)])),
  };
}

export type ProjectDiskState = 'active' | 'inactive' | 'archived';

export interface GcInput {
  /** Free space until `total_mb` is at or below this. */
  target_mb: number;
  /** The master's view of projects; projects it does not list count as archived. */
  projects: { id: string; slug: string; state: ProjectDiskState }[];
  /** Runs that are active on this node (their sessions are kept). */
  active_runs: string[];
  /** Plan only. */
  dry_run?: boolean;
}

export type GcStep = 'nix_store' | 'dangling_image' | 'old_run_image' | 'inactive_cache' | 'archived_workspace';
export const GC_ORDER: readonly GcStep[] = [
  'nix_store',
  'dangling_image',
  'old_run_image',
  'inactive_cache',
  'archived_workspace',
];

export interface GcItem {
  step: GcStep;
  /** Image id or directory path. */
  target: string;
  /** Tag, project slug or id, for people. */
  label: string;
  freed_mb: number;
  error?: string;
}

export interface GcResult {
  dry_run: boolean;
  before_mb: number;
  after_mb: number;
  target_mb: number;
  items: GcItem[];
  /** Still above the target after every step. */
  over_target: boolean;
}

interface Candidate {
  step: GcStep;
  target: string;
  label: string;
  bytes: number;
  remove: () => Promise<void>;
}

/** Candidates in GC order (each step's own order: images oldest first, directories largest first). */
async function candidates(layout: DiskLayout, fs: DiskFs, docker: DiskDocker, input: GcInput): Promise<Candidate[]> {
  const [images, containers] = await Promise.all([
    unlessNoDocker(docker.images()),
    unlessNoDocker(docker.containers()),
  ]);
  const used = new Set(containers.map((c) => c.image_id));
  const free = images.filter((i) => isVibemImage(i) && !used.has(i.id)).sort((a, b) => a.created - b.created);
  const out: Candidate[] = [];
  const image = (step: GcStep, i: DiskImage): Candidate => ({
    step,
    target: i.id,
    label:
      tagsOf(i)[0] ??
      i.digests?.[0]?.slice(0, i.digests[0].indexOf('@') + 20) ??
      i.id.replace(/^sha256:/, '').slice(0, 12),
    bytes: i.size,
    remove: () => docker.removeImage(i),
  });
  for (const i of free) if (dangling(i)) out.push(image('dangling_image', i));
  // Newest image per project stays (the next run reuses it); untagged ones were handled above.
  const newest = new Map<string, DiskImage>();
  for (const i of images) {
    const p = i.labels[VIBEM_LABELS.project];
    if (!p || dangling(i)) continue;
    const cur = newest.get(p);
    if (!cur || i.created > cur.created) newest.set(p, i);
  }
  for (const i of free) {
    const p = i.labels[VIBEM_LABELS.project];
    if (p && !dangling(i) && newest.get(p)?.id !== i.id) out.push(image('old_run_image', i));
  }
  const releases = earlierReleases(images, used, layout.runImages?.() ?? []);
  for (const i of releases.old) out.push(image('old_run_image', i));

  const byId = new Map(input.projects.map((p) => [p.id, p]));
  const bySlug = new Map(input.projects.map((p) => [p.slug, p]));
  const dirs = async (step: GcStep, root: string, names: string[], label: (n: string) => string) => {
    const sized = await Promise.all(names.map(async (n) => ({ n, bytes: await fs.du(join(root, n)) })));
    for (const { n, bytes } of sized.sort((a, b) => b.bytes - a.bytes)) {
      const path = join(root, n);
      out.push({ step, target: path, label: label(n), bytes, remove: () => fs.remove(path) });
    }
  };
  // What a live session uses stays: its project's workspace and, whatever the project's state, its cache (VM-2421).
  const active = new Set(input.active_runs);
  const slugs = await fs.list(layout.workspaces);
  const inUse = new Set<string>();
  for (const slug of active.size ? slugs : []) {
    const sessions = await fs.list(join(layout.workspaces, slug, 'sessions'));
    if (sessions.some((s) => active.has(s))) inUse.add(slug);
  }
  const caches = (await fs.list(layout.cache)).filter((id) => {
    const project = byId.get(id);
    return id !== 'shared' && project?.state !== 'active' && !(project && inUse.has(project.slug));
  });
  await dirs('inactive_cache', layout.cache, caches, (id) => byId.get(id)?.slug ?? id);
  // After the caches, but before workspaces: an image can be pulled again, unpushed work in a workspace is lost.
  for (const i of releases.previous) {
    const c = image('old_run_image', i);
    out.push({ ...c, label: `${c.label} (previous release)` });
  }
  const workspaces = slugs.filter((s) => (bySlug.get(s)?.state ?? 'archived') === 'archived' && !inUse.has(s));
  await dirs('archived_workspace', layout.workspaces, workspaces, (slug) => slug);
  return out;
}

/** Frees space in GC order until the measured total is at or below `target_mb` (or plans it with `dry_run`). */
export async function runDiskGc(layout: DiskLayout, fs: DiskFs, docker: DiskDocker, input: GcInput): Promise<GcResult> {
  const before = (await measureDisk(layout, fs, docker)).total_mb;
  let total = before;
  const items: GcItem[] = [];
  // Unreferenced Nix store paths go first: nothing uses them (profiles are GC roots). Unknown until collected, so a
  // dry run does not list them.
  if (total > input.target_mb && layout.nixGc && layout.nix && !input.dry_run) {
    const item: GcItem = { step: 'nix_store', target: layout.nix, label: 'unreferenced Nix store paths', freed_mb: 0 };
    try {
      item.freed_mb = (await layout.nixGc()).freed_mb;
    } catch (err) {
      item.error = String((err as Error)?.message ?? err).slice(0, 500);
    }
    total -= item.freed_mb;
    items.push(item);
  }
  if (total > input.target_mb) {
    for (const c of await candidates(layout, fs, docker, input)) {
      if (total <= input.target_mb) break;
      const item: GcItem = { step: c.step, target: c.target, label: c.label, freed_mb: toMb(c.bytes) };
      if (!input.dry_run) {
        try {
          await c.remove();
        } catch (err) {
          item.freed_mb = 0;
          item.error = String((err as Error)?.message ?? err).slice(0, 500);
        }
      }
      total -= item.freed_mb;
      items.push(item);
    }
  }
  const planned = Math.max(0, total);
  // What was removed is reported also when the disk cannot be measured again.
  const after =
    input.dry_run || items.length === 0
      ? planned
      : await measureDisk(layout, fs, docker).then(
          (r) => r.total_mb,
          () => planned,
        );
  return {
    dry_run: input.dry_run === true,
    before_mb: before,
    after_mb: Math.round(after * 10) / 10,
    target_mb: input.target_mb,
    items,
    over_target: after > input.target_mb,
  };
}

/** Limit of one `du` of the heartbeat's measurement: it runs in the background, one measurement at a time. */
export const DU_TIMEOUT_MS = 30 * 60_000;
/** Limit of one `du` of a GC: the master waits 10 minutes for its answer. */
export const GC_DU_TIMEOUT_MS = 4 * 60_000;

/** The real filesystem: `du -skx` (fast on big trees), `readdir`, `rm -rf`. */
export function hostDiskFs(timeoutMs = DU_TIMEOUT_MS): DiskFs {
  return {
    du: (path) =>
      new Promise((resolve, reject) => {
        // Its complaints are dropped, not collected: one line per unreadable entry can be a lot.
        const child = spawn('du', ['-skx', path], { stdio: ['ignore', 'pipe', 'ignore'], timeout: timeoutMs });
        let stdout = '';
        let failure = 'du printed no total';
        child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d));
        child.on('error', (err) => (failure = err.message));
        child.on('close', () => {
          // du exits 1 when it cannot read some entries (or they vanish meanwhile) but still prints a total.
          const kb = /^(\d+)\s/.exec(stdout)?.[1];
          if (kb !== undefined) return resolve(Number(kb) * 1024);
          // No total: a missing path is 0; anything else (a du killed at its limit) is unknown.
          const unknown = child.killed
            ? `measuring ${path} took longer than ${timeoutMs / 1000} s`
            : `cannot measure ${path}: ${failure}`;
          lstat(path).then(
            () => reject(new Error(unknown)),
            (e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? resolve(0) : reject(e)),
          );
        });
      }),
    list: (path) => readdir(path).catch(() => [] as string[]),
    remove: (path) => removeTree(path),
  };
}

interface ApiImage {
  Id: string;
  RepoTags?: string[] | null;
  RepoDigests?: string[] | null;
  Size?: number;
  Created?: number;
  Labels?: Record<string, string> | null;
}
interface ApiContainer {
  Id: string;
  ImageID?: string;
  Labels?: Record<string, string> | null;
  SizeRw?: number;
}

/** {@link DiskDocker} over the Engine API. */
export function engineDiskDocker(engine: Pick<DockerEngine, 'json'>): DiskDocker {
  return {
    images: async () =>
      ((await engine.json<ApiImage[]>('GET', '/images/json?all=false')) ?? []).map((i) => ({
        id: i.Id,
        tags: (i.RepoTags ?? []).filter((t) => t !== '<none>:<none>'),
        digests: (i.RepoDigests ?? []).filter((d) => !d.startsWith('<none>')),
        size: i.Size ?? 0,
        created: i.Created ?? 0,
        labels: i.Labels ?? {},
      })),
    containers: async () =>
      ((await engine.json<ApiContainer[]>('GET', '/containers/json?all=true&size=true')) ?? []).map((c) => ({
        id: c.Id,
        image_id: c.ImageID ?? '',
        labels: c.Labels ?? {},
        size_rw: c.SizeRw ?? 0,
      })),
    removeImage: async (image) => {
      const rm = (ref: string) => engine.json('DELETE', `/images/${encodeURIComponent(ref)}?force=false&noprune=false`);
      const refs = refsOf(image);
      // By id Docker removes only an image with one tag in one repository; others go name by name, the last name
      // takes the image with it (a run image pulled from the registry has the master's name too).
      if (tagsOf(image).length <= 1 && new Set(refs.map(repoOf)).size <= 1) {
        await rm(image.id);
        return;
      }
      for (const [n, ref] of refs.entries()) {
        try {
          await rm(ref);
        } catch (err) {
          // Removing a repository's last tag removes its digest names as well.
          if (n === 0 || (err as { status?: number }).status !== 404) throw err;
        }
      }
    },
  };
}
