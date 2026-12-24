/**
 * Containers tab / node Docker section (task 182, SPEC §17.28, DESIGN `Containers tab`): pure helpers that group the
 * nodes' inventory reports for display — containers by kind, images with the "current" (newest) image per project,
 * volumes — plus the prune-preview result shape. The data comes from `GET /projects/:id/containers` (project) or
 * `GET /nodes/:id/inventory` (node, managed + unmanaged).
 */
import type { InventoryContainer, InventoryImage, InventoryVolume, Node, NodeInventoryView } from '@vibem/shared';
import type { Tone } from '../../ui/kit.js';

/** A container/image/volume with the node it lives on. */
export type OnNode<T> = T & { node_id: string; node_name: string };
export type CContainer = OnNode<InventoryContainer>;
export type CImage = OnNode<InventoryImage>;
export type CVolume = OnNode<InventoryVolume>;

export interface ContainersData {
  containers: CContainer[];
  images: CImage[];
  volumes: CVolume[];
}

/** Display order and labels of the container groups (DESIGN: run, test stack, browser, …). */
export const KIND_GROUPS = [
  { kind: 'run', label: 'Runs' },
  { kind: 'controller', label: 'Controllers' },
  { kind: 'chat', label: 'Chats' },
  { kind: 'test_stack', label: 'Test stacks' },
  { kind: 'browser', label: 'Browser sessions' },
  { kind: 'terminal', label: 'Terminals' },
  { kind: 'mcp_install', label: 'MCP installs' },
  { kind: 'mcp_sidecar', label: 'MCP sidecars' },
  { kind: 'image_build', label: 'Image builds' },
  { kind: 'job', label: 'Jobs' },
] as const;

export const UNMANAGED = 'unmanaged';

export interface ContainerGroup {
  /** A managed kind, `other` (managed without a known kind) or `unmanaged`. */
  key: string;
  label: string;
  items: CContainer[];
}

/**
 * Containers grouped by kind in the DESIGN order; managed containers without a known kind go to "Other", unmanaged
 * ones (node view only) to a last read-only group. Inside a group: running first, then newest first.
 */
export function groupContainers(list: readonly CContainer[]): ContainerGroup[] {
  const known = new Set<string>(KIND_GROUPS.map((g) => g.kind));
  const buckets = new Map<string, CContainer[]>();
  for (const c of list) {
    const key = !c.managed ? UNMANAGED : c.kind && known.has(c.kind) ? c.kind : 'other';
    const b = buckets.get(key) ?? [];
    b.push(c);
    buckets.set(key, b);
  }
  const order: { key: string; label: string }[] = [
    ...KIND_GROUPS.map((g) => ({ key: g.kind, label: g.label })),
    { key: 'other', label: 'Other' },
    { key: UNMANAGED, label: 'Unmanaged (read-only)' },
  ];
  const rank = (c: CContainer) => (c.state === 'running' ? 0 : 1);
  return order
    .filter((g) => buckets.has(g.key))
    .map((g) => ({
      ...g,
      items: [...buckets.get(g.key)!].sort(
        (a, b) => rank(a) - rank(b) || Date.parse(b.created_at) - Date.parse(a.created_at),
      ),
    }));
}

/** Docker state → pill tone. */
export function stateTone(state: string): Tone {
  switch (state) {
    case 'running':
      return 'green';
    case 'restarting':
    case 'paused':
    case 'created':
      return 'yellow';
    case 'dead':
      return 'red';
    default:
      return 'gray';
  }
}

/** `0.0.0.0:3000→3000/tcp` style, published ports first; unpublished ones as `3000/tcp`. */
export function portsLabel(ports: InventoryContainer['ports']): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of [...ports].sort((a, b) => (a.public === null ? 1 : 0) - (b.public === null ? 1 : 0))) {
    const s = p.public === null ? `${p.private}/${p.type}` : `${p.public}→${p.private}/${p.type}`;
    if (!seen.has(s)) out.push(s);
    seen.add(s);
  }
  return out;
}

/** Bytes → `1.2 GB`, `350 MB`, `12 KB` (GB from 1000 MB on, never `1015 MB`). */
export function bytes(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—';
  if (n >= 1000 * 1024 ** 2) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${Math.round(n / 1024 ** 2)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

/** Readable image name: first tag, else the short id. */
export function imageName(i: Pick<InventoryImage, 'tags' | 'id'>): string {
  return i.tags[0] ?? shortId(i.id);
}

export function shortId(id: string): string {
  return id.replace(/^sha256:/, '').slice(0, 12);
}

/**
 * Ids of the "current" images: the newest managed image of each project on each node — the one prune keeps
 * (SPEC §17.28 prune rule "except the newest of each project").
 */
export function currentImageIds(images: readonly CImage[]): Set<string> {
  const newest = new Map<string, CImage>();
  for (const i of images) {
    if (!i.managed || !i.project_id) continue;
    const key = `${i.node_id}|${i.project_id}`;
    const prev = newest.get(key);
    if (!prev || Date.parse(i.created_at) > Date.parse(prev.created_at)) newest.set(key, i);
  }
  return new Set([...newest.values()].map((i) => `${i.node_id}|${i.id}`));
}

/** `INVENTORY_MAX_ITEMS` of `@vibem/shared` (not in the light entry): the node caps each list at this many. */
export const INVENTORY_MAX_ITEMS = 500;

/** Human label of an object kind (`project_image` → `project image`; task 355). */
export function kindLabel(kind: string): string {
  return kind.replace(/_/g, ' ');
}

/** Header summary: running/total containers, image disk, volume count. */
export function summary(d: ContainersData): {
  running: number;
  containers: number;
  imageBytes: number;
  images: number;
  volumes: number;
  orphans: number;
} {
  return {
    running: d.containers.filter((c) => c.state === 'running').length,
    containers: d.containers.length,
    imageBytes: d.images.reduce((s, i) => s + i.size_bytes, 0),
    images: d.images.length,
    volumes: d.volumes.length,
    orphans: d.containers.filter((c) => c.orphan).length,
  };
}

/** The node view as a `ContainersData` (every object tagged with the node). */
export function fromNodeInventory(v: NodeInventoryView): ContainersData {
  const on = { node_id: v.node_id, node_name: v.node_name };
  const inv = v.inventory;
  return {
    containers: (inv?.containers ?? []).map((c) => ({ ...c, ...on })),
    images: (inv?.images ?? []).map((i) => ({ ...i, ...on })),
    volumes: (inv?.volumes ?? []).map((x) => ({ ...x, ...on })),
  };
}

/** Restricts the data to one node (`null` = all). */
export function onNode(d: ContainersData, nodeId: string | null): ContainersData {
  if (!nodeId) return d;
  return {
    containers: d.containers.filter((c) => c.node_id === nodeId),
    images: d.images.filter((i) => i.node_id === nodeId),
    volumes: d.volumes.filter((x) => x.node_id === nodeId),
  };
}

/** Distinct nodes present in the data, by name. */
export function nodesOf(d: ContainersData): { id: string; name: string }[] {
  const m = new Map<string, string>();
  for (const x of [...d.containers, ...d.images, ...d.volumes]) m.set(x.node_id, x.node_name);
  return [...m.entries()].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name));
}

/** A node whose containers are unknown right now (VM-412): it cannot report its Docker objects. */
export interface SilentNode {
  id: string;
  name: string;
  /** What keeps it from reporting, for "<name> <reason> — its containers are unknown". */
  reason: string;
  /** The last heartbeat of an unreachable node, if it ever sent one. */
  lastSeen: string | null;
}

/** Heartbeats older than this mean the node stopped reporting (the Nodes page's rule). */
const NODE_STALE_MS = 120_000;

/**
 * Nodes that cannot report their containers (VM-412): unreachable (status or a stale heartbeat) or Docker unreadable
 * (`docker_unavailable`). The project view then says those objects are unknown instead of "no containers".
 */
export function silentNodes(
  nodes: Pick<Node, 'id' | 'name' | 'status' | 'last_heartbeat' | 'problems'>[],
  now = Date.now(),
): SilentNode[] {
  const out: SilentNode[] = [];
  for (const n of nodes) {
    const at = n.last_heartbeat?.at;
    if (n.status === 'unreachable' || !at || now - Date.parse(at) > NODE_STALE_MS) {
      out.push({ id: n.id, name: n.name, reason: 'is unreachable', lastSeen: at ?? null });
    } else if (n.problems?.some((p) => p.code === 'docker_unavailable')) {
      out.push({ id: n.id, name: n.name, reason: 'cannot read Docker', lastSeen: null });
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

const ORPHAN_REASON: Record<string, string> = {
  run_ended: 'run ended',
  run_unknown: 'unknown run',
  project_archived: 'project archived',
  project_unknown: 'unknown project',
};

/** "orphaned · auto-stop in 8 min" / "orphaned · stopped" / "orphaned · stop failed" (DESIGN Containers tab). */
export function orphanLabel(c: Pick<InventoryContainer, 'orphan' | 'state'>, now = Date.now()): string | null {
  const o = c.orphan;
  if (!o) return null;
  if (o.stop_error) return 'orphaned · stop failed';
  if (o.stopped_at || c.state !== 'running') return 'orphaned';
  const min = Math.max(0, Math.round((Date.parse(o.stop_at) - now) / 60_000));
  return min >= 90 ? `orphaned · auto-stop in ${Math.round(min / 60)}h` : `orphaned · auto-stop in ${min} min`;
}

export function orphanReason(c: Pick<InventoryContainer, 'orphan'>): string {
  return c.orphan ? (ORPHAN_REASON[c.orphan.reason] ?? c.orphan.reason) : '';
}

/** One entry of a `docker.prune` job result (`would_remove[]` / `removed[]` / `failed[]`). */
export interface PruneItem {
  kind: 'container' | 'image' | 'volume';
  target: string;
  name: string;
  reason: string;
  error?: string;
}

export interface PruneResult {
  node_id: string;
  node_name: string;
  dry_run: boolean;
  would_remove?: PruneItem[];
  removed?: PruneItem[];
  failed?: PruneItem[];
}

/** Bytes the listed images would free (sizes from the data; containers/volumes have no size in the report). */
export function pruneFrees(items: readonly PruneItem[], d: ContainersData): number {
  const size = new Map(d.images.map((i) => [i.id, i.size_bytes]));
  return items.filter((i) => i.kind === 'image').reduce((s, i) => s + (size.get(i.target) ?? 0), 0);
}

/** What a container is called in a row (VM-2808): the part that tells it apart first, the rest muted after it. */
export interface ContainerTitle {
  main: string;
  detail: string | null;
}

const COMPOSE = { service: 'com.docker.compose.service', project: 'com.docker.compose.project' } as const;

/**
 * A run's container by the task it works on (`VM-12 Fix the cart`, then the short run id), a compose container by its
 * service (then the replica from the second on and the stack), an MCP sidecar by its server. Other names lose
 * `vibem-` and the kind the group title already says; a trailing ULID shows its last 8 characters.
 */
export function containerTitle(
  c: Pick<InventoryContainer, 'name' | 'kind' | 'run_id' | 'labels'>,
  task?: { key: string; title: string } | null,
): ContainerTitle {
  if (c.run_id && (!c.kind || c.kind === 'run' || c.kind === 'controller' || c.kind === 'chat')) {
    const id = c.run_id.slice(-8).toLowerCase();
    return task ? { main: `${task.key} ${task.title}`, detail: id } : { main: `run ${id}`, detail: null };
  }
  const service = c.labels[COMPOSE.service];
  if (service) {
    const replica = Number(/[-_](\d+)$/.exec(c.name)?.[1] ?? 1);
    return { main: replica > 1 ? `${service} ${replica}` : service, detail: c.labels[COMPOSE.project] ?? null };
  }
  const mcp = c.labels['vibem.mcp'];
  if (mcp) return { main: mcp, detail: null };
  const bare = c.name.replace(/^vibem-/, '');
  const ulid = /^(.*?)-?([0-9a-hjkmnp-tv-z]{26})$/i.exec(bare);
  if (ulid) return { main: `${ulid[1] || 'container'} ${ulid[2]!.slice(-8).toLowerCase()}`, detail: null };
  const kind = c.kind ? `${c.kind.replace(/_/g, '-')}-` : null;
  return { main: kind && bare !== c.name && bare.startsWith(kind) ? bare.slice(kind.length) : bare, detail: null };
}

/** `ghcr.io/org/vibemachine-run:0.5.4@sha256:…` → `vibemachine-run` + `:0.5.4`; a bare image id → its short form. */
export function shortImage(image: string): { name: string; tag: string } {
  const id = /^(?:sha256:)?([0-9a-f]{12})[0-9a-f]{52}$/.exec(image);
  if (id) return { name: id[1]!, tag: '' };
  const [ref = '', digest] = image.split('@');
  const last = ref.slice(ref.lastIndexOf('/') + 1);
  const at = last.indexOf(':');
  if (at >= 0) return { name: last.slice(0, at), tag: last.slice(at) };
  return { name: last, tag: digest ? `@${digest.replace(/^sha256:/, '').slice(0, 12)}` : '' };
}

const UNITS: readonly [RegExp, string][] = [
  [/^sec/, 's'],
  [/^min/, 'min'],
  [/^hour/, 'h'],
  [/^day/, 'd'],
  [/^week/, 'wk'],
  [/^month/, 'mo'],
  [/^year/, 'y'],
];

/** Docker's own durations, short: `42 minutes` → `42 min`, `About an hour` → `1 h`, `Less than a second` → `1 s`. */
function shortSpan(text: string): string | null {
  const m = /(\d+|\ban?) (second|minute|hour|day|week|month|year)s?\b/i.exec(text);
  if (!m) return null;
  const unit = UNITS.find(([re]) => re.test(m[2]!.toLowerCase()))![1];
  return `${/^\d/.test(m[1]!) ? m[1] : 1} ${unit}`;
}

/**
 * The one-line state of a row (VM-2808): a running container is its dot and how long it is up, any other says its
 * state too (`exited (1) · 12 min`: ended that long ago). The health shows only when it is not healthy.
 */
export function stateLine(c: Pick<InventoryContainer, 'state' | 'status'>): { tone: Tone; text: string } {
  const span = shortSpan(c.status);
  if (c.state === 'running') {
    const health = /\((unhealthy|health: starting)\)/.exec(c.status)?.[1];
    const parts = [span ?? 'running', ...(health ? [health === 'unhealthy' ? health : 'starting'] : [])];
    return { tone: health === 'unhealthy' ? 'red' : health ? 'yellow' : stateTone(c.state), text: parts.join(' · ') };
  }
  const code = /^\w+ \((\d+)\)/.exec(c.status)?.[1];
  const state = code && code !== '0' ? `${c.state} (${code})` : c.state;
  return {
    tone: stateTone(c.state),
    text: span ? `${state} · ${span}` : state,
  };
}
