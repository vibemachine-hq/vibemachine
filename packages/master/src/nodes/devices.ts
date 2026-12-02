/**
 * Devices of nodes on the master (task 518, SPEC §4.8): every heartbeat carries what the node discovered; the master
 * keeps one `Device` per node and identity (`match`: vendor:product:serial, else vendor:product + USB port, never the
 * `/dev` name), marks it connected/disconnected as it comes and goes (events `device.connected` /
 * `device.disconnected`) and keeps the owner's settings (label, expose, exclusive, protect) across replugs.
 * New devices start unexposed: nothing reaches a run until the owner says so.
 */
import type {
  Device,
  DeviceKind,
  DeviceMatch,
  DevicePatch,
  DiscoveredDevice,
  GpuRequest,
  NodeRunStartMessage,
} from '@vibem/shared';

export type RunDevice = NonNullable<NodeRunStartMessage['run']['devices']>[number];
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';

export interface DeviceServiceOptions {
  repos: Pick<Repositories, 'devices' | 'nodes'> & Partial<Pick<Repositories, 'projects'>>;
  /** Whether a run still holds what it locked (an ended run's lock is stale; task 519). */
  runActive?: (runId: string) => boolean;
  events?: EventBus;
  now?: () => number;
}

/** The identity of a device on its node. */
export function deviceKey(kind: DeviceKind, m: DeviceMatch): string {
  return [kind, m.vendor ?? '', m.product ?? '', m.serial ? `s:${m.serial}` : `p:${m.path ?? ''}`].join('|');
}

/** Why a node cannot give a run the devices it requires (first missing label). */
export interface DeviceShortage {
  label: string;
  reason: 'device_unavailable' | 'device_locked';
  /** `no device has that label`, `it is not plugged in`, `it is in use by run …`. */
  why: string;
  run_id?: string;
}

/**
 * The devices of one node a run gets for its required labels (task 519; shared by dispatch, placement and next-task
 * selection, VM-2): per label (case-insensitive) an exposed, connected device the project may use (`all_projects` or
 * listed in `allowed_projects`) that no other active run holds (`exclusive` + `lock_run_id`; a lock of an ended run is
 * stale). `runId` = the run asking (its own locks are free); null = a run that does not exist yet.
 */
export function pickDevices(
  all: readonly Device[],
  labels: readonly string[],
  projectId: string,
  runId: string | null,
  runActive?: (runId: string) => boolean,
): { picked: Device[] } | { short: DeviceShortage } {
  const wanted = [...new Set(labels.map((l) => l.trim().toLowerCase()).filter(Boolean))];
  const picked: Device[] = [];
  for (const label of wanted) {
    const candidates = all.filter((d) => d.label.trim().toLowerCase() === label);
    const allowed = candidates.filter((d) => d.all_projects || d.allowed_projects.includes(projectId));
    const usable = allowed.filter((d) => d.expose && d.connected && d.dev_path);
    if (!usable.length) {
      const why = !candidates.length
        ? 'no device has that label'
        : !allowed.length
          ? 'it is not allowed for this project'
          : allowed.some((d) => !d.expose)
            ? 'it is not exposed'
            : 'it is not plugged in';
      return { short: { label, reason: 'device_unavailable', why } };
    }
    const free = usable.find(
      (d) => !d.exclusive || !d.lock_run_id || d.lock_run_id === runId || !runActive?.(d.lock_run_id),
    );
    if (!free) {
      const holder = usable[0]!.lock_run_id!;
      return { short: { label, reason: 'device_locked', why: `it is in use by run ${holder}`, run_id: holder } };
    }
    picked.push(free);
  }
  return { picked };
}

/** `1 nvidia GPU with ≥ 8192 MB VRAM` — a GPU request in words. */
export function describeGpuRequest(req: GpuRequest): string {
  const vram = Math.max(req.min_vram_mb ?? 0, req.vram_mb ?? 0);
  return `${req.count}${req.vendor ? ` ${req.vendor}` : ''} GPU${req.count === 1 ? '' : 's'}${vram ? ` with ≥ ${vram} MB VRAM` : ''}`;
}

/** The runs on a shared GPU that are still active (an ended run's entry is stale). */
export function sharedHolders(d: Device, runId: string | null, runActive?: (runId: string) => boolean): string[] {
  return d.shared_run_ids.filter((id) => id !== runId && (runActive ? runActive(id) : true));
}

/**
 * The GPUs of one node a run gets for its request (task VM-271; shared by placement and dispatch): `count` devices of
 * kind `gpu` of the vendor and with the VRAM asked for that the run's project may use, exposed, plugged in, usable on
 * this node (`gpu.unavailable` null), and free: an `exclusive` GPU when no other active run holds its lock, a `shared`
 * one while fewer than `max_shared_runs` (default 1) other active runs use it. Free GPUs are taken in index order,
 * exclusive ones before shared ones only when they tie on index. `runId` = the run asking (what it holds is free);
 * null = a run that does not exist yet. The shortage says why, naming the first reason that left too few GPUs.
 */
export function pickGpus(
  all: readonly Device[],
  req: GpuRequest,
  projectId: string,
  runId: string | null,
  runActive?: (runId: string) => boolean,
): { picked: Device[] } | { short: string } {
  const want = describeGpuRequest(req);
  let left = all.filter((d) => d.kind === 'gpu');
  const steps: [string, (d: Device) => boolean][] = [
    ['no GPU', () => true],
    [`not ${req.vendor}`, (d) => !req.vendor || d.gpu?.vendor === req.vendor],
    [
      'too little VRAM',
      (d) => {
        const need = Math.max(req.min_vram_mb ?? 0, req.vram_mb ?? 0);
        return !need || (d.gpu?.vram_mb ?? 0) >= need;
      },
    ],
    ['not allowed for this project', (d) => d.all_projects || d.allowed_projects.includes(projectId)],
    ['not exposed', (d) => d.expose],
    ['not plugged in', (d) => d.connected && !!d.dev_path],
    ['unusable here', (d) => !d.gpu?.unavailable],
  ];
  for (const [why, keep] of steps) {
    const next = left.filter(keep);
    if (next.length < req.count) {
      const dropped = left.filter((d) => !keep(d));
      const detail =
        why === 'unusable here'
          ? dropped
              .map((d) => d.gpu?.unavailable)
              .filter(Boolean)
              .slice(0, 2)
              .join('; ')
          : '';
      const plural = (n: number) => `${n} GPU${n === 1 ? '' : 's'}`;
      return {
        short: `needs ${want}: ${
          why === 'no GPU'
            ? left.length
              ? `the node has only ${plural(left.length)}`
              : 'the node has no GPU'
            : `${dropped.length} of ${plural(left.length)} ${why}${detail ? ` (${detail})` : ''}`
        }`,
      };
    }
    left = next;
  }
  const free = left.filter((d) =>
    d.share === 'shared'
      ? sharedHolders(d, runId, runActive).length < (d.max_shared_runs ?? 1)
      : !d.lock_run_id || d.lock_run_id === runId || !runActive?.(d.lock_run_id),
  );
  if (free.length < req.count) {
    const busy = left.filter((d) => !free.includes(d));
    const users = busy
      .slice(0, 3)
      .map((d) =>
        d.share === 'shared'
          ? `${gpuName(d)} shared by ${sharedHolders(d, runId, runActive).length}/${d.max_shared_runs ?? 1} runs`
          : `${gpuName(d)} in use by run ${d.lock_run_id}`,
      );
    return { short: `needs ${want}: ${free.length ? `only ${free.length} free` : 'none free'} (${users.join('; ')})` };
  }
  const order = (d: Device) => d.gpu?.index ?? Number.MAX_SAFE_INTEGER;
  const picked = [...free]
    .sort((a, b) => order(a) - order(b) || Number(a.share === 'shared') - Number(b.share === 'shared'))
    .slice(0, req.count);
  return { picked };
}

/**
 * GPUs on a node that runs could get (task VM-18): exposed, plugged in and usable here. Placement steers runs that
 * ask for no GPU away from such nodes, so GPU runs find them free.
 */
export function spareGpus(all: readonly Device[]): number {
  return all.filter((d) => d.kind === 'gpu' && d.expose && d.connected && !!d.dev_path && !d.gpu?.unavailable).length;
}

/** `gpu0` or the owner's label. */
function gpuName(d: Device): string {
  return d.label || (d.gpu?.index != null ? `gpu${d.gpu.index}` : d.name || d.id);
}

/**
 * The GPU request of a run (task VM-271): the largest `requirements.gpu` among its tasks (by count, then VRAM), else
 * the config `resources.limits.gpu`; null = none.
 */
export function runGpuRequest(
  tasks: readonly ({ requirements?: { gpu?: GpuRequest } | null } | undefined)[],
  configured: GpuRequest | null | undefined,
): GpuRequest | null {
  const asked = tasks.map((t) => t?.requirements?.gpu).filter((g): g is GpuRequest => !!g);
  if (!asked.length) return configured ?? null;
  return asked.reduce((a, b) =>
    b.count > a.count ||
    (b.count === a.count && Math.max(b.min_vram_mb ?? 0, b.vram_mb ?? 0) > Math.max(a.min_vram_mb ?? 0, a.vram_mb ?? 0))
      ? b
      : a,
  );
}

/**
 * Whether GPUs a run got for `have` also serve a task asking for `want` (task VM-435): at least as many, of its vendor
 * when it names one, with at least the VRAM it needs.
 */
export function gpuRequestCovers(have: GpuRequest | null | undefined, want: GpuRequest): boolean {
  const vram = (r: GpuRequest) => Math.max(r.min_vram_mb ?? 0, r.vram_mb ?? 0);
  return (
    !!have && have.count >= want.count && (!want.vendor || have.vendor === want.vendor) && vram(have) >= vram(want)
  );
}

/** The labels of the devices a task requires (`requirements.devices`), trimmed; empty when none. */
export function requiredDevices(task: { requirements?: { devices?: readonly string[] } | null } | undefined): string[] {
  return (task?.requirements?.devices ?? []).map((l) => l.trim()).filter(Boolean);
}

export class DeviceService {
  private readonly now: () => number;

  constructor(private readonly opts: DeviceServiceOptions) {
    this.now = opts.now ?? Date.now;
  }

  private publish(type: string, d: Device, nodeName: string, summary: string): void {
    this.opts.events?.publish({
      type,
      actor: 'system',
      node_id: d.node_id,
      summary,
      data: { device_id: d.id, node: nodeName, kind: d.kind, name: d.name, label: d.label, dev_path: d.dev_path },
    });
  }

  /** Applies a node's discovered list (a heartbeat): new devices, replugs, unplugs. */
  sync(nodeId: string, discovered: readonly DiscoveredDevice[]): void {
    const node = this.opts.repos.nodes.get(nodeId);
    if (!node) return;
    const at = new Date(this.now()).toISOString();
    const known = new Map(this.opts.repos.devices.list(nodeId).map((d) => [deviceKey(d.kind, d.match), d]));
    const seen = new Set<string>();
    for (const found of discovered) {
      const key = deviceKey(found.kind, found.match);
      if (seen.has(key)) continue;
      seen.add(key);
      const old = known.get(key);
      if (!old) {
        const d = this.opts.repos.devices.create({
          node_id: nodeId,
          kind: found.kind,
          match: found.match,
          name: found.name,
          dev_path: found.dev_path,
          last_seen_at: at,
          connected: true,
          gpu: found.gpu ?? null,
        });
        this.publish('device.connected', d, node.name, `${d.kind} device "${d.name}" appeared on ${node.name}`);
        continue;
      }
      const gpu = found.gpu ?? null;
      const changed =
        !old.connected ||
        old.dev_path !== found.dev_path ||
        old.name !== found.name ||
        JSON.stringify(old.gpu ?? null) !== JSON.stringify(gpu);
      // last_seen_at is written with a change only (or once a minute), not on every heartbeat.
      const stale = !old.last_seen_at || this.now() - Date.parse(old.last_seen_at) >= 60_000;
      if (!changed && !stale) continue;
      const d =
        this.opts.repos.devices.update(old.id, {
          connected: true,
          dev_path: found.dev_path,
          name: found.name,
          gpu,
          last_seen_at: at,
        }) ?? old;
      if (!old.connected) {
        this.publish(
          'device.connected',
          d,
          node.name,
          `${d.kind} device "${d.label || d.name}" is back on ${node.name}`,
        );
      }
    }
    for (const [key, d] of known) {
      if (seen.has(key) || !d.connected) continue;
      const gone = this.opts.repos.devices.update(d.id, { connected: false, dev_path: null }) ?? d;
      this.publish(
        'device.disconnected',
        gone,
        node.name,
        `${d.kind} device "${d.label || d.name}" was unplugged from ${node.name}`,
      );
    }
  }

  /**
   * The devices a run gets on its node (task 519): for each required label an exposed, connected device of the node
   * with that label (case-insensitive) that the run's project may use (`all_projects` or listed in `allowed_projects`;
   * task 521). Exclusive devices are locked for the run (`lock_run_id`) until it ends; a lock of
   * an ended run is stale and taken over. 409 when a label has no usable device or it is locked by another run.
   */
  acquire(runId: string, nodeId: string, labels: readonly string[], projectId: string): RunDevice[] {
    if (!labels.length) return [];
    const node = this.opts.repos.nodes.get(nodeId);
    const res = pickDevices(this.opts.repos.devices.list(nodeId), labels, projectId, runId, this.opts.runActive);
    if ('short' in res) {
      const { short } = res;
      if (short.reason === 'device_locked') {
        throw new HttpError(409, 'conflict', `device "${short.label}" is in use by run ${short.run_id}`, {
          reason: 'device_locked',
          device: short.label,
          run_id: short.run_id!,
        });
      }
      throw new HttpError(
        409,
        'conflict',
        `device "${short.label}" is not available on ${node?.name ?? nodeId}: ${short.why}`,
        { reason: 'device_unavailable', device: short.label },
      );
    }
    const picked = res.picked;
    for (const d of picked) {
      if (d.exclusive && d.lock_run_id !== runId) this.opts.repos.devices.update(d.id, { lock_run_id: runId });
    }
    return picked.map((d) => ({ path: d.dev_path!, kind: d.kind, label: d.label, protect: d.protect }));
  }

  /**
   * The GPUs a run gets on its node (task VM-271): {@link pickGpus}, then an exclusive GPU is locked for the run
   * (`lock_run_id`) and a shared one lists it (`shared_run_ids`, stale entries of ended runs dropped) until it ends.
   * 409 `gpu_unavailable` when the node cannot give them.
   */
  acquireGpus(runId: string, nodeId: string, req: GpuRequest | null | undefined, projectId: string): RunDevice[] {
    if (!req) return [];
    const node = this.opts.repos.nodes.get(nodeId);
    const res = pickGpus(this.opts.repos.devices.list(nodeId), req, projectId, runId, this.opts.runActive);
    if ('short' in res) {
      throw new HttpError(409, 'conflict', `no GPU for the run on ${node?.name ?? nodeId}: ${res.short}`, {
        reason: 'gpu_unavailable',
      });
    }
    for (const d of res.picked) {
      if (d.share === 'shared') {
        const holders = sharedHolders(d, runId, this.opts.runActive);
        this.opts.repos.devices.update(d.id, { shared_run_ids: [...holders, runId] });
      } else if (d.lock_run_id !== runId) {
        this.opts.repos.devices.update(d.id, { lock_run_id: runId });
      }
    }
    return res.picked.map((d) => ({
      path: d.dev_path!,
      kind: 'gpu' as const,
      label: d.label || gpuName(d),
      protect: d.protect,
      gpu: { vendor: d.gpu?.vendor ?? 'other', index: d.gpu?.index ?? null },
    }));
  }

  /** Releases the run's device locks and shared GPU places (its end). */
  release(runId: string): void {
    for (const node of this.opts.repos.nodes.list()) {
      for (const d of this.opts.repos.devices.list(node.id)) {
        if (d.lock_run_id === runId) this.opts.repos.devices.update(d.id, { lock_run_id: null });
        if (d.shared_run_ids.includes(runId)) {
          this.opts.repos.devices.update(d.id, { shared_run_ids: d.shared_run_ids.filter((id) => id !== runId) });
        }
      }
    }
  }

  private node(ref: string) {
    const node = this.opts.repos.nodes.get(ref) ?? this.opts.repos.nodes.getByName(ref);
    if (!node) throw HttpError.notFound(`node ${ref} not found`);
    return node;
  }

  /** `GET /nodes/:id/devices`: connected first, then by kind and name. */
  list(nodeRef: string): Device[] {
    const node = this.node(nodeRef);
    return this.opts.repos.devices
      .list(node.id)
      .sort(
        (a, b) =>
          Number(b.connected) - Number(a.connected) ||
          a.kind.localeCompare(b.kind) ||
          (a.label || a.name).localeCompare(b.label || b.name),
      );
  }

  /** `PATCH /nodes/:id/devices/:dev` (owner): label, expose, exclusive, protect, the projects that may use it. */
  patch(nodeRef: string, devId: string, body: DevicePatch, actor: string): Device {
    const node = this.node(nodeRef);
    const d = this.resolve(node.id, devId);
    const label = body.label?.trim();
    if (label !== undefined && label.length > 100) throw HttpError.badRequest('label: at most 100 characters');
    if ((body.share !== undefined || body.max_shared_runs !== undefined) && d.kind !== 'gpu') {
      throw HttpError.badRequest('share and max_shared_runs apply to GPUs only');
    }
    // On a GPU `exclusive` and `share` say the same (`vibem device set --exclusive|--shared`); `share` wins.
    const share =
      d.kind === 'gpu'
        ? (body.share ?? (body.exclusive === undefined ? undefined : body.exclusive ? 'exclusive' : 'shared'))
        : undefined;
    const exclusive = share !== undefined ? share === 'exclusive' : body.exclusive;
    const next =
      this.opts.repos.devices.update(d.id, {
        ...(label !== undefined ? { label } : {}),
        ...(body.expose !== undefined ? { expose: body.expose } : {}),
        ...(exclusive !== undefined ? { exclusive } : {}),
        ...(body.protect !== undefined ? { protect: body.protect } : {}),
        ...(body.allowed_projects !== undefined ? { allowed_projects: this.projectIds(body.allowed_projects) } : {}),
        ...(body.all_projects !== undefined ? { all_projects: body.all_projects } : {}),
        ...(share !== undefined ? { share } : {}),
        ...(body.max_shared_runs !== undefined ? { max_shared_runs: body.max_shared_runs } : {}),
      }) ?? d;
    const projects = next.all_projects
      ? 'all projects'
      : next.allowed_projects.length
        ? next.allowed_projects.map((id) => this.opts.repos.projects?.get(id)?.slug ?? id).join(', ')
        : 'no project';
    this.opts.events?.publish({
      type: 'device.updated',
      actor,
      node_id: node.id,
      summary: `device "${next.label || next.name}" on ${node.name}: ${next.expose ? 'exposed' : 'not exposed'}${next.kind === 'gpu' ? (next.share === 'shared' ? `, shared by up to ${next.max_shared_runs ?? 1} runs` : ', exclusive') : next.exclusive ? ', exclusive' : ''}, protect ${next.protect}, for ${projects}`,
      data: {
        device_id: next.id,
        label: next.label,
        expose: next.expose,
        exclusive: next.exclusive,
        protect: next.protect,
        allowed_projects: next.allowed_projects,
        all_projects: next.all_projects,
        ...(next.kind === 'gpu' ? { share: next.share, max_shared_runs: next.max_shared_runs } : {}),
      },
    });
    return next;
  }

  /**
   * A device of the node by ULID, label (case-insensitive) or kind when the node has one device of it (task 522); 404
   * when nothing matches, 409 when a label or kind is ambiguous.
   */
  private resolve(nodeId: string, ref: string): Device {
    const byId = this.opts.repos.devices.get(ref);
    if (byId) {
      if (byId.node_id !== nodeId) throw HttpError.notFound('device not found on this node');
      return byId;
    }
    const all = this.opts.repos.devices.list(nodeId);
    const want = ref.trim().toLowerCase();
    for (const pick of [
      (d: Device) => d.label.trim().toLowerCase() === want,
      (d: Device) => d.kind === want,
      (d: Device) => d.name.trim().toLowerCase() === want,
    ]) {
      const hits = all.filter(pick);
      if (hits.length === 1) return hits[0]!;
      if (hits.length > 1) {
        throw HttpError.conflict(`"${ref.slice(0, 100)}" matches ${hits.length} devices on this node; use the id`);
      }
    }
    throw HttpError.notFound('device not found on this node');
  }

  /** Project refs (id or slug) → ids; 404 for an unknown one. */
  private projectIds(refs: readonly string[]): string[] {
    const ids = refs.map((ref) => {
      const p = this.opts.repos.projects?.resolve(ref);
      if (!p || p.internal) throw HttpError.notFound(`project not found: ${ref.slice(0, 64)}`);
      return p.id;
    });
    return [...new Set(ids)];
  }
}
