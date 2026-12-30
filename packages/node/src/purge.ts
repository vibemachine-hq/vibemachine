/**
 * `project.purge` (protocol 20, decision 65, task 452): removes everything one purged project left on this node —
 * containers, images and volumes labelled `vibem.project=<id>`, its workspace (`<workspaces>/<slug>/`: sessions,
 * the file browser's copies and old mirrors), its cache (`<data>/cache/<id>`), its browser profile (`<data>/browser-profiles/<id>`), its copy of the project files (`<data>/files/<id>`) and its Nix profile
 * with GC root (`<data>/nix/var/vibem/profiles/project-<id>`, `<data>/nix/var/nix/gcroots/vibem/project-<id>`).
 * Containers VibeMachine did not start stay, also those made from a project image (Docker copies its labels to them),
 * with the image and volumes they use (VM-3089).
 * Idempotent: whatever is already gone is skipped. Every OS/Docker access goes through small interfaces (fakes in tests).
 */
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { VIBEM_LABELS } from '@vibem/shared/node';
import type { DockerEngine } from './docker/engine.js';
import { imageLabels, ownLabels, type Labels } from './docker/own-labels.js';
import { removeTree } from './remove-tree.js';

export interface PurgeFs {
  /** Removes a file or directory tree; a missing path is fine. */
  remove(path: string): Promise<void>;
  exists(path: string): Promise<boolean>;
}

export interface PurgeContainer {
  id: string;
  name: string;
  /** Its `vibem.project` label, also when it only has it from its image. */
  project: string | null;
  /** VibeMachine started it (`docker/own-labels.ts`). */
  managed: boolean;
  /** Id of its image. */
  image: string | null;
  /** Names of the volumes it mounts. */
  volumes: string[];
}

export interface PurgeDocker {
  /** Every container on the node, running or not. */
  containers(): Promise<PurgeContainer[]>;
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
  /** Copies of project files (VM-3075). */
  files: string;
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
  /** Left alone on purpose: containers VibeMachine did not start, and the images and volumes they use. */
  kept: string[];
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
  const result: PurgeResult = { containers: 0, images: 0, volumes: 0, dirs: [], kept: [], errors: [] };
  const attempt = async (what: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (err) {
      result.errors.push(`${what}: ${(err as Error).message}`.slice(0, 500));
    }
  };
  if (docker) {
    // Containers first: images and volumes in use cannot be removed.
    const containers = await docker.containers();
    const foreign = containers.filter((c) => !c.managed);
    for (const c of containers) {
      if (c.project !== input.project_id) continue;
      if (!c.managed) {
        result.kept.push(`container ${c.name} (not started by VibeMachine)`);
        continue;
      }
      await attempt(`container ${c.id.slice(0, 12)}`, async () => {
        await docker.removeContainer(c.id);
        result.containers++;
      });
    }
    // Not even tried: a forced removal would break a stopped container, and one in use is no failure to retry.
    for (const i of await docker.images(input.project_id)) {
      const user = foreign.find((c) => c.image === i.id);
      if (user) {
        result.kept.push(`image ${i.id.slice(0, 19)} (used by container ${user.name})`);
        continue;
      }
      await attempt(`image ${i.id.slice(0, 19)}`, async () => {
        await docker.removeImage(i.id);
        result.images++;
      });
    }
    for (const v of await docker.volumes(input.project_id)) {
      const user = foreign.find((c) => c.volumes.includes(v.name));
      if (user) {
        result.kept.push(`volume ${v.name} (used by container ${user.name})`);
        continue;
      }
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
    [`files/${input.project_id}`, join(layout.files, input.project_id)],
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

interface ListedContainer {
  Id: string;
  Names?: string[];
  ImageID?: string;
  Labels?: Labels | null;
  Mounts?: { Type?: string; Name?: string }[] | null;
}

/** {@link PurgeDocker} over the Engine API (images and volumes by the label filter `vibem.project=<id>`). */
export function enginePurgeDocker(engine: Pick<DockerEngine, 'json'>): PurgeDocker {
  const filter = (projectId: string) => encodeURIComponent(JSON.stringify({ label: [`vibem.project=${projectId}`] }));
  return {
    containers: async () => {
      const listed = (await engine.json<ListedContainer[]>('GET', '/containers/json?all=true')) ?? [];
      const images = new Map<string, Labels | undefined>();
      const out: PurgeContainer[] = [];
      for (const c of listed) {
        let labels = c.Labels ?? {};
        const project = labels[VIBEM_LABELS.project] ?? null;
        // Only a container with our labels needs its image's to tell whose they are.
        if (labels[VIBEM_LABELS.managed] === 'true') {
          const image = c.ImageID ?? '';
          if (!images.has(image)) images.set(image, await imageLabels(engine, c.ImageID));
          labels = ownLabels(labels, images.get(image));
        }
        out.push({
          id: c.Id,
          name: (c.Names?.[0] ?? c.Id.slice(0, 12)).replace(/^\//, ''),
          project,
          managed: labels[VIBEM_LABELS.managed] === 'true',
          image: c.ImageID ?? null,
          volumes: (c.Mounts ?? []).flatMap((m) => (m.Type === 'volume' && m.Name ? [m.Name] : [])),
        });
      }
      return out;
    },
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
