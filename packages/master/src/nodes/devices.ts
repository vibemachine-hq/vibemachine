/**
 * Devices of nodes on the master (task 518, SPEC §4.8): every heartbeat carries what the node discovered; the master
 * keeps one `Device` per node and identity (`match`: vendor:product:serial, else vendor:product + USB port, never the
 * `/dev` name; a serial number two devices share counts with the port, VM-3109), marks it connected/disconnected as it comes and goes (events `device.connected` /
 * `device.disconnected`) and keeps the owner's settings (label, expose, exclusive, protect) across replugs.
 * New devices start unexposed: nothing reaches a run until the owner says so.
 */
import type {
  Device,
  DevicePatch,
  DiscoveredDevice,
  GpuRequest,
  NetworkFinding,
  NodeRunStartMessage,
} from '@vibem/shared';
import { attachedDevice, deviceHost, gpuName, pickDevices, pickGpus, sharedHolders } from '@vibem/shared';

// Pure picking rules, shared with the web UI's requirements warning (VM-2826).
export { pickDevices, pickGpus, sharedHolders };
export { describeGpuRequest, type DeviceShortage } from '@vibem/shared';

export type RunDevice = NonNullable<NodeRunStartMessage['run']['devices']>[number];
import type { Repositories } from '../db/index.js';
import { checkVersion, HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import { deviceKey, serialKey } from './device-key.js';
import type { TestDeviceService } from './test-devices.js';

export { deviceKey };

export interface DeviceServiceOptions {
  repos: Pick<Repositories, 'devices' | 'nodes'> & Partial<Pick<Repositories, 'projects' | 'testDevices'>>;
  /** Whether a run still holds what it locked (an ended run's lock is stale; task 519). */
  runActive?: (runId: string) => boolean;
  events?: EventBus;
  now?: () => number;
  /** Test devices (task VM-3120): runs name them like node devices, they are taken and released together. */
  testDevices?: Pick<TestDeviceService, 'acquire' | 'release' | 'held' | 'promptNote' | 'nodeReported'>;
}

/**
 * GPUs on a node that runs could get (task VM-18): exposed, plugged in and usable here. Placement steers runs that
 * ask for no GPU away from such nodes, so GPU runs find them free.
 */
export function spareGpus(all: readonly Device[]): number {
  return all.filter((d) => d.kind === 'gpu' && d.expose && d.connected && !!d.dev_path && !d.gpu?.unavailable).length;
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

  /**
   * Marks serial numbers that several devices of the node have (VM-3109: USB gadgets often carry a placeholder). Such a
   * device is told apart by its USB port from the first time two of them were plugged in together, and for good: which
   * one a single one is cannot be known later. Its record stays with the device at the port where it was last seen; a
   * device at any other port is a new one, so label and exposure never move to another device on a guess.
   */
  private markShared(nodeId: string, discovered: readonly DiscoveredDevice[]): DiscoveredDevice[] {
    const known = this.opts.repos.devices.list(nodeId);
    const shared = new Set(known.filter((d) => d.match.serial_shared).map((d) => serialKey(d.match)));
    const ports = new Map<string, string>();
    for (const { match } of discovered) {
      const key = serialKey(match);
      if (!key || !match.path) continue;
      // One device may have several functions (a disk and its USB device), all at one port.
      if ((ports.get(key) ?? match.path) !== match.path) shared.add(key);
      ports.set(key, match.path);
    }
    shared.delete(null);
    if (!shared.size) return [...discovered];
    for (const d of known) {
      const key = serialKey(d.match);
      if (!shared.has(key) || d.match.serial_shared) continue;
      // Recorded before nodes told the port: the one that is still there under the same device node.
      const same = (f: DiscoveredDevice) =>
        f.kind === d.kind && serialKey(f.match) === key && f.dev_path === d.dev_path;
      const path = d.match.path ?? (d.connected && d.dev_path ? discovered.find(same)?.match.path : undefined);
      this.opts.repos.devices.update(d.id, { match: { ...d.match, ...(path ? { path } : {}), serial_shared: true } });
    }
    return discovered.map((f) =>
      shared.has(serialKey(f.match)) ? { ...f, match: { ...f.match, serial_shared: true } } : f,
    );
  }

  /**
   * Marks USB devices with several disks or serial ports (VM-3202: FT2232 adapters, card readers): each part is a
   * device of its own from the first time two were seen together, and for good. A record from before stays with the part
   * it stood for; one that did not know its part stays with the one under its device node, else with the first.
   */
  private markUnits(nodeId: string, discovered: readonly DiscoveredDevice[]): DiscoveredDevice[] {
    const whole = (d: Pick<Device, 'kind' | 'match'>) => deviceKey(d.kind, { ...d.match, multi_unit: false });
    const known = this.opts.repos.devices.list(nodeId);
    const several = new Set(known.filter((d) => d.match.multi_unit).map(whole));
    const parts = new Map<string, DiscoveredDevice[]>();
    for (const f of discovered) {
      if (!f.match.unit) continue;
      const same = parts.get(whole(f)) ?? [];
      if (same.some((p) => p.match.unit !== f.match.unit)) several.add(whole(f));
      parts.set(whole(f), [...same, f]);
    }
    if (!several.size) return [...discovered];
    for (const d of known) {
      if (!several.has(whole(d)) || d.match.multi_unit) continue;
      const found = parts.get(whole(d)) ?? [];
      const there = d.connected && d.dev_path ? found.find((f) => f.dev_path === d.dev_path) : undefined;
      const first = found.map((f) => f.match.unit!).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))[0];
      const unit = d.match.unit ?? there?.match.unit ?? first;
      if (unit) this.opts.repos.devices.update(d.id, { match: { ...d.match, unit, multi_unit: true } });
    }
    return discovered.map((f) =>
      f.match.unit && several.has(whole(f)) ? { ...f, match: { ...f.match, multi_unit: true } } : f,
    );
  }

  /** Applies what a node discovered (a heartbeat): new devices, replugs, unplugs; `network`: seen around it. */
  sync(nodeId: string, reported: readonly DiscoveredDevice[], network: readonly NetworkFinding[] = []): void {
    const node = this.opts.repos.nodes.get(nodeId);
    if (!node) return;
    const at = new Date(this.now()).toISOString();
    const discovered = this.markUnits(nodeId, this.markShared(nodeId, reported));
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
        const twin = d.match.serial_shared
          ? ` at USB port ${d.match.path ?? '?'} (its serial number is not unique)`
          : '';
        const part = d.match.multi_unit ? `, part ${d.match.unit} of its USB device` : '';
        this.publish(
          'device.connected',
          d,
          node.name,
          `${d.kind} device "${d.name}" appeared on ${node.name}${twin}${part}`,
        );
        continue;
      }
      const gpu = found.gpu ?? null;
      // A device with a serial number of its own moves between ports.
      const { path, unit } = found.match;
      const moved = (!!path && old.match.path !== path) || (!!unit && old.match.unit !== unit);
      const changed =
        !old.connected ||
        moved ||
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
          ...(moved ? { match: { ...old.match, ...(path ? { path } : {}), ...(unit ? { unit } : {}) } } : {}),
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
    this.opts.testDevices?.nodeReported(nodeId, discovered, network);
  }

  /**
   * The devices a run gets on its node (task 519): for each required label an exposed, connected device of the node
   * with that label (case-insensitive) that the run's project may use (`all_projects` or listed in `allowed_projects`;
   * task 521). Exclusive devices are locked for the run (`lock_run_id`) until it ends; a lock of
   * an ended run is stale and taken over. 409 when a label has no usable device or it is locked by another run.
   */
  acquire(runId: string, nodeId: string, required: readonly string[], projectId: string): RunDevice[] {
    const labels = this.opts.testDevices?.acquire(runId, required, projectId) ?? required;
    const attached = this.attached(runId, nodeId);
    if (!labels.length) return attached;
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
    return [
      ...attached,
      ...picked.map((d) => ({ path: d.dev_path!, kind: d.kind, label: d.label, protect: d.protect })),
    ];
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

  /** The hosts of the test devices the run holds: an allow-list network policy lets them through. */
  testDeviceHosts(runId: string): string[] {
    return (this.opts.testDevices?.held(runId) ?? []).flatMap((d) => deviceHost(d) ?? []);
  }

  /** The prompt's paragraph about the test devices among `labels`. */
  testDeviceNote(labels: readonly string[]): string {
    return this.opts.testDevices?.promptNote(labels) ?? '';
  }

  /** The attached test devices the run holds, for its container (VM-3120). */
  private attached(runId: string, nodeId: string): RunDevice[] {
    return (this.opts.testDevices?.held(runId) ?? []).flatMap((t) => {
      const id = attachedDevice(t);
      if (id === null) return [];
      const d = this.opts.repos.devices.get(id);
      if (!d?.connected || !d.dev_path || d.node_id !== nodeId) {
        const why = d && d.node_id !== nodeId ? 'it is attached to another node' : 'it is not plugged in';
        throw new HttpError(409, 'conflict', `device "${t.name}" is not available: ${why}`, {
          reason: 'device_unavailable',
          device: t.name,
        });
      }
      if (d.lock_run_id !== runId) this.opts.repos.devices.update(d.id, { lock_run_id: runId });
      return [{ path: d.dev_path, kind: d.kind, label: t.name, protect: d.protect }];
    });
  }

  /** Releases the run's device locks, test devices and shared GPU places (its end). */
  release(runId: string): void {
    this.opts.testDevices?.release(runId);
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
  patch(nodeRef: string, devId: string, body: DevicePatch, actor: string, ifMatch?: number[]): Device {
    const node = this.node(nodeRef);
    const d = checkVersion(this.resolve(node.id, devId), ifMatch);
    const label = body.label?.trim();
    if (label !== undefined && label.length > 100) throw HttpError.badRequest('label: at most 100 characters');
    const tests = this.opts.repos.testDevices?.list() ?? [];
    const own = tests.find((t) => attachedDevice(t) === d.id);
    const fixed = (['label', 'expose', 'exclusive', 'allowed_projects', 'all_projects'] as const).find(
      (k) => body[k] !== undefined,
    );
    if (own && fixed) {
      throw HttpError.conflict(`this is the test device "${own.name}": change its name and projects there`, {
        reason: 'test_device',
        field: fixed,
      });
    }
    if (label && tests.some((t) => t.name.toLowerCase() === label.toLowerCase())) {
      throw HttpError.conflict(`the label "${label}" is the name of a test device`, { reason: 'exists' });
    }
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
