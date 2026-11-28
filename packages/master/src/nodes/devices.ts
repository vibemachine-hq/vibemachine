/**
 * Devices of nodes on the master (task 518, SPEC §4.8): every heartbeat carries what the node discovered; the master
 * keeps one `Device` per node and identity (`match`: vendor:product:serial, else vendor:product + USB port, never the
 * `/dev` name), marks it connected/disconnected as it comes and goes (events `device.connected` /
 * `device.disconnected`) and keeps the owner's settings (label, expose, exclusive, protect) across replugs.
 * New devices start unexposed: nothing reaches a run until the owner says so.
 */
import type { Device, DeviceKind, DeviceMatch, DevicePatch, DiscoveredDevice } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';

export interface DeviceServiceOptions {
  repos: Pick<Repositories, 'devices' | 'nodes'>;
  events?: EventBus;
  now?: () => number;
}

/** The identity of a device on its node. */
export function deviceKey(kind: DeviceKind, m: DeviceMatch): string {
  return [kind, m.vendor ?? '', m.product ?? '', m.serial ? `s:${m.serial}` : `p:${m.path ?? ''}`].join('|');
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
        });
        this.publish('device.connected', d, node.name, `${d.kind} device "${d.name}" appeared on ${node.name}`);
        continue;
      }
      const changed = !old.connected || old.dev_path !== found.dev_path || old.name !== found.name;
      // last_seen_at is written with a change only (or once a minute), not on every heartbeat.
      const stale = !old.last_seen_at || this.now() - Date.parse(old.last_seen_at) >= 60_000;
      if (!changed && !stale) continue;
      const d =
        this.opts.repos.devices.update(old.id, {
          connected: true,
          dev_path: found.dev_path,
          name: found.name,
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

  /** `PATCH /nodes/:id/devices/:dev` (owner): label, expose, exclusive, protect. */
  patch(nodeRef: string, devId: string, body: DevicePatch, actor: string): Device {
    const node = this.node(nodeRef);
    const d = this.opts.repos.devices.get(devId);
    if (!d || d.node_id !== node.id) throw HttpError.notFound('device not found on this node');
    const label = body.label?.trim();
    if (label !== undefined && label.length > 100) throw HttpError.badRequest('label: at most 100 characters');
    const next =
      this.opts.repos.devices.update(d.id, {
        ...(label !== undefined ? { label } : {}),
        ...(body.expose !== undefined ? { expose: body.expose } : {}),
        ...(body.exclusive !== undefined ? { exclusive: body.exclusive } : {}),
        ...(body.protect !== undefined ? { protect: body.protect } : {}),
      }) ?? d;
    this.opts.events?.publish({
      type: 'device.updated',
      actor,
      node_id: node.id,
      summary: `device "${next.label || next.name}" on ${node.name}: ${next.expose ? 'exposed' : 'not exposed'}${next.exclusive ? ', exclusive' : ''}, protect ${next.protect}`,
      data: {
        device_id: next.id,
        label: next.label,
        expose: next.expose,
        exclusive: next.exclusive,
        protect: next.protect,
      },
    });
    return next;
  }
}
