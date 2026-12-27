/**
 * Node inventory (SPEC §17.28, task 180): containers, images, volumes and networks of the node's Docker engine,
 * managed (`vibem.managed=true`) and unmanaged, reported to the master over the node channel.
 */
import type {
  InventoryContainer,
  InventoryImage,
  InventoryNetwork,
  InventoryVolume,
  NodeInventory,
} from '@vibem/shared';
import { INVENTORY_MAX_ITEMS, VIBEM_LABELS, clipInventory } from '@vibem/shared/node';
import type { DockerEngine } from './engine.js';
import { imageLabels, ownLabels, type Labels } from './own-labels.js';

/** The engine calls the collector needs (a fake in tests). */
export type InventoryEngine = Pick<DockerEngine, 'json'>;

interface DockerContainer {
  Id: string;
  Names?: string[] | null;
  Image?: string;
  ImageID?: string;
  State?: string;
  Status?: string;
  Created?: number;
  Ports?: { IP?: string; PrivatePort: number; PublicPort?: number; Type?: string }[] | null;
  Labels?: Record<string, string> | null;
}
interface DockerImage {
  Id: string;
  RepoTags?: string[] | null;
  RepoDigests?: string[] | null;
  Created?: number;
  Size?: number;
  Labels?: Record<string, string> | null;
}
interface DockerVolume {
  Name: string;
  Driver?: string;
  CreatedAt?: string;
  Labels?: Record<string, string> | null;
}
interface DockerNetwork {
  Id: string;
  Name: string;
  Driver?: string;
  Labels?: Record<string, string> | null;
}

function ownership(labels: Record<string, string>) {
  return {
    managed: labels[VIBEM_LABELS.managed] === 'true',
    project_id: labels[VIBEM_LABELS.project] ?? null,
    kind: labels[VIBEM_LABELS.kind] ?? null,
  };
}

const iso = (unixS: number | undefined) => new Date((unixS ?? 0) * 1000).toISOString();

function isoOrNull(s: string | undefined): string | null {
  if (!s) return null;
  const t = Date.parse(s);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

/** `image`: the labels of the container's image, undefined when unknown. */
export function toContainer(c: DockerContainer, image?: Labels): InventoryContainer {
  const labels = c.Labels ?? {};
  const own = ownLabels(labels, image);
  return {
    id: c.Id,
    name: (c.Names?.[0] ?? c.Id.slice(0, 12)).replace(/^\//, ''),
    image: c.Image ?? '',
    state: c.State ?? 'unknown',
    status: c.Status ?? '',
    created_at: iso(c.Created),
    ports: (c.Ports ?? []).slice(0, 64).map((p) => ({
      private: p.PrivatePort,
      public: p.PublicPort ?? null,
      ip: p.IP || null,
      type: p.Type ?? 'tcp',
    })),
    labels,
    ...ownership(own),
    // The run label of a shared session container (VM-2121) names the share, not a run.
    run_id: own[VIBEM_LABELS.share] ? null : (own[VIBEM_LABELS.run] ?? null),
  };
}

/**
 * Reads the engine's state. A failing engine (no docker on the node) gives empty lists with `error` set, so the
 * master still learns why the node shows nothing. Docker limits neither labels nor names: they are clipped to what the
 * master takes (VM-2919).
 */
export async function collectInventory(
  engine: InventoryEngine,
  now: () => Date = () => new Date(),
): Promise<NodeInventory> {
  const collected_at = now().toISOString();
  try {
    const [containers, images, volumes, networks] = await Promise.all([
      engine.json<DockerContainer[]>('GET', '/containers/json?all=1'),
      engine.json<DockerImage[]>('GET', '/images/json'),
      engine.json<{ Volumes?: DockerVolume[] | null }>('GET', '/volumes'),
      engine.json<DockerNetwork[]>('GET', '/networks'),
    ]);
    const usage = new Map<string, number>();
    for (const c of containers) if (c.ImageID) usage.set(c.ImageID, (usage.get(c.ImageID) ?? 0) + 1);
    const vols = volumes.Volumes ?? [];
    const truncated = [containers, images, vols, networks].some((l) => l.length > INVENTORY_MAX_ITEMS);
    const cap = <T>(l: T[]) => l.slice(0, INVENTORY_MAX_ITEMS);
    const listed = cap(containers);
    const labelsOf = new Map<string, Labels | undefined>(images.map((i) => [i.Id, i.Labels ?? {}]));
    // The list leaves out intermediate images; only containers with our labels need theirs.
    for (const c of listed) {
      if (!c.ImageID || labelsOf.has(c.ImageID) || c.Labels?.[VIBEM_LABELS.managed] !== 'true') continue;
      labelsOf.set(c.ImageID, await imageLabels(engine, c.ImageID));
    }
    return clipInventory<NodeInventory>({
      collected_at,
      containers: listed.map((c) => toContainer(c, c.ImageID ? labelsOf.get(c.ImageID) : undefined)),
      images: cap(images).map((i): InventoryImage => {
        const labels = i.Labels ?? {};
        return {
          id: i.Id,
          tags: (i.RepoTags ?? []).filter((t) => t !== '<none>:<none>').slice(0, 64),
          digests: (i.RepoDigests ?? []).filter((d) => d.includes('@sha256:')).slice(0, 64),
          size_bytes: Math.max(0, i.Size ?? 0),
          created_at: iso(i.Created),
          containers: usage.get(i.Id) ?? 0,
          labels,
          ...ownership(labels),
        };
      }),
      volumes: cap(vols).map((v): InventoryVolume => {
        const labels = v.Labels ?? {};
        return {
          name: v.Name,
          driver: v.Driver ?? 'local',
          created_at: isoOrNull(v.CreatedAt),
          labels,
          ...ownership(labels),
        };
      }),
      networks: cap(networks).map((n): InventoryNetwork => {
        const labels = n.Labels ?? {};
        return { id: n.Id, name: n.Name, driver: n.Driver ?? '', labels, ...ownership(labels) };
      }),
      truncated,
      error: null,
    });
  } catch (err) {
    return {
      collected_at,
      containers: [],
      images: [],
      volumes: [],
      networks: [],
      truncated: false,
      error: ((err as Error).message || 'container runtime unavailable').slice(0, 1024),
    };
  }
}
