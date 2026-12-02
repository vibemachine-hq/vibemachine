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

  /** Releases the run's device locks (its end). */
  release(runId: string): void {
    for (const node of this.opts.repos.nodes.list()) {
      for (const d of this.opts.repos.devices.list(node.id)) {
        if (d.lock_run_id === runId) this.opts.repos.devices.update(d.id, { lock_run_id: null });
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
    const next =
      this.opts.repos.devices.update(d.id, {
        ...(label !== undefined ? { label } : {}),
        ...(body.expose !== undefined ? { expose: body.expose } : {}),
        ...(body.exclusive !== undefined ? { exclusive: body.exclusive } : {}),
        ...(body.protect !== undefined ? { protect: body.protect } : {}),
        ...(body.allowed_projects !== undefined ? { allowed_projects: this.projectIds(body.allowed_projects) } : {}),
        ...(body.all_projects !== undefined ? { all_projects: body.all_projects } : {}),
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
      summary: `device "${next.label || next.name}" on ${node.name}: ${next.expose ? 'exposed' : 'not exposed'}${next.exclusive ? ', exclusive' : ''}, protect ${next.protect}, for ${projects}`,
      data: {
        device_id: next.id,
        label: next.label,
        expose: next.expose,
        exclusive: next.exclusive,
        protect: next.protect,
        allowed_projects: next.allowed_projects,
        all_projects: next.all_projects,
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
