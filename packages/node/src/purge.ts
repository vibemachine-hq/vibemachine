/**
 * `project.purge` (protocol 20, decision 65, task 452): removes everything one purged project left on this node —
 * containers, images and volumes labelled `vibem.project=<id>`, its workspace (`<workspaces>/<slug>/`: sessions,
 * the file browser's copies and old mirrors), its cache (`<data>/cache/<id>`), its browser profile (`<data>/browser-profiles/<id>`) and its Nix profile
 * with GC root (`<data>/nix/var/vibem/profiles/project-<id>`, `<data>/nix/var/nix/gcroots/vibem/project-<id>`).
 * Idempotent: whatever is already gone is skipped. Every OS/Docker access goes through small interfaces (fakes in tests).
 */
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import type { DockerEngine } from './docker/engine.js';
import { removeTree } from './remove-tree.js';

export interface PurgeFs {
  /** Removes a file or directory tree; a missing path is fine. */
  remove(path: string): Promise<void>;
  exists(path: string): Promise<boolean>;
}

export interface PurgeDocker {
  /** Containers (running or not) with this `vibem.project` label. */
  containers(projectId: string): Promise<{ id: string }[]>;
  /** Force-removes a container (stops it first). */
  removeContainer(id: string): Promise<void>;
  images(projectId: string): Promise<{ id: string }[]>;
  removeImage(id: string): Promise<void>;
  volumes(projectId: string): Promise<{ name: string }[]>;
  removeVolume(name: string): Promise<void>;
}

export interface PurgeLayout {
  workspaces: string;
  cache: string;
  browserProfiles: string;
  /** `<data>/nix`. */
  nix: string;
}

export interface PurgeInput {
  project_id: string;
  slug: string;
}

export interface PurgeResult {
  containers: number;
  images: number;
  volumes: number;
  /** Paths removed (relative names). */
  dirs: string[];
  /** Steps that failed (the rest still ran). */
  errors: string[];
}

const SAFE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;

export async function purgeProject(
  layout: PurgeLayout,
  fs: PurgeFs,
  docker: PurgeDocker | undefined,
  input: PurgeInput,
): Promise<PurgeResult> {
  // Ids and slugs become path segments: refuse anything that could leave the directories.
  if (!SAFE.test(input.project_id) || !SAFE.test(input.slug)) throw new Error('invalid project id or slug');
  const result: PurgeResult = { containers: 0, images: 0, volumes: 0, dirs: [], errors: [] };
  const attempt = async (what: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (err) {
      result.errors.push(`${what}: ${(err as Error).message}`.slice(0, 500));
    }
  };
  if (docker) {
    // Containers first: images and volumes in use cannot be removed.
    for (const c of await docker.containers(input.project_id)) {
      await attempt(`container ${c.id.slice(0, 12)}`, async () => {
        await docker.removeContainer(c.id);
        result.containers++;
      });
    }
    for (const i of await docker.images(input.project_id)) {
      await attempt(`image ${i.id.slice(0, 19)}`, async () => {
        await docker.removeImage(i.id);
        result.images++;
      });
    }
    for (const v of await docker.volumes(input.project_id)) {
      await attempt(`volume ${v.name}`, async () => {
        await docker.removeVolume(v.name);
        result.volumes++;
      });
    }
  }
  const profile = `project-${input.project_id}`;
  const dirs: [string, string][] = [
    [`workspaces/${input.slug}`, join(layout.workspaces, input.slug)],
    [`cache/${input.project_id}`, join(layout.cache, input.project_id)],
    [`browser-profiles/${input.project_id}`, join(layout.browserProfiles, input.project_id)],
    [`nix profile ${profile}`, join(layout.nix, 'var', 'vibem', 'profiles', profile)],
    [`nix gcroot ${profile}`, join(layout.nix, 'var', 'nix', 'gcroots', 'vibem', profile)],
  ];
  for (const [name, path] of dirs) {
    await attempt(name, async () => {
      if (!(await fs.exists(path))) return;
      await fs.remove(path);
      result.dirs.push(name);
    });
  }
  return result;
}

/** {@link PurgeFs} on the host. */
export function hostPurgeFs(): PurgeFs {
  return {
    remove: (path) => removeTree(path),
    exists: (path) =>
      lstat(path).then(
        () => true,
        () => false,
      ),
  };
}

/** {@link PurgeDocker} over the Engine API (label filter `vibem.project=<id>`). */
export function enginePurgeDocker(engine: Pick<DockerEngine, 'json'>): PurgeDocker {
  const filter = (projectId: string) => encodeURIComponent(JSON.stringify({ label: [`vibem.project=${projectId}`] }));
  return {
    containers: async (id) =>
      ((await engine.json<{ Id: string }[]>('GET', `/containers/json?all=true&filters=${filter(id)}`)) ?? []).map(
        (c) => ({ id: c.Id }),
      ),
    removeContainer: async (id) => {
      await engine.json('DELETE', `/containers/${encodeURIComponent(id)}?force=true&v=true`);
    },
    images: async (id) =>
      ((await engine.json<{ Id: string }[]>('GET', `/images/json?filters=${filter(id)}`)) ?? []).map((i) => ({
        id: i.Id,
      })),
    removeImage: async (id) => {
      await engine.json('DELETE', `/images/${encodeURIComponent(id)}?force=true`);
    },
    volumes: async (id) =>
      (
        (await engine.json<{ Volumes?: { Name: string }[] | null }>('GET', `/volumes?filters=${filter(id)}`))
          ?.Volumes ?? []
      ).map((v) => ({ name: v.Name })),
    removeVolume: async (name) => {
      await engine.json('DELETE', `/volumes/${encodeURIComponent(name)}?force=true`);
    },
  };
}
