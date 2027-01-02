/**
 * What nodes found that could be a test device (task VM-3128, SPEC §4.8): Android devices on their USB ports and what
 * announces itself on their network. Kept in memory, as each heartbeat brings all of it again. A proposal is for the
 * owner alone; it becomes a device, and reaches a run, only when the owner adds it.
 */
import type {
  Device,
  DiscoveredDevice,
  NetworkFinding,
  TestDevice,
  TestDeviceConnection,
  TestDeviceProposal,
} from '@vibem/shared';
import { attachedDevice, deviceHost } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { deviceKey } from './device-key.js';

/** A node that stopped reporting proposes nothing after this. */
const FRESH_MS = 180_000;

/** The serial number in Android's announcement: `adb-<serial>`, with wireless debugging `adb-<serial>-<6 random>`. */
export function announcedSerial(f: NetworkFinding): string | null {
  if (f.service === 'ssh') return null;
  return (f.service === 'adb_tls' ? /^adb-(.+)-[A-Za-z0-9]{6}$/ : /^adb-(.+)$/).exec(f.instance)?.[1] ?? null;
}

/** A letter or digit the registry does not take; not the apostrophe-like modifier letters. */
const FOREIGN_LETTER = /(?![A-Za-z0-9])[\p{Lu}\p{Ll}\p{Lt}\p{Lo}\p{N}]/u;

/**
 * A name the registry accepts, from what a device calls itself: accents and signs are dropped. With a letter that
 * cannot be kept the rest would be no name (`Планшет №7` → `No7`, VM-3199): then it is `fallback`.
 */
export function proposedName(text: string, fallback: string): string {
  const plain = text.normalize('NFKD').replace(/\p{M}/gu, '');
  if (FOREIGN_LETTER.test(plain)) return fallback;
  const name = plain
    .replace(/[^A-Za-z0-9 ._-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[ ._-]+/, '')
    .slice(0, 100)
    .trim();
  return name || fallback;
}

export class FoundDevices {
  private readonly nodes = new Map<string, { at: number; adb: Set<string>; network: readonly NetworkFinding[] }>();

  constructor(
    private readonly repos: Pick<Repositories, 'devices' | 'nodes'>,
    private readonly now: () => number,
  ) {}

  note(nodeId: string, devices: readonly DiscoveredDevice[], network: readonly NetworkFinding[]): void {
    const adb = new Set(devices.filter((d) => d.adb).map((d) => deviceKey(d.kind, d.match)));
    this.nodes.set(nodeId, { at: this.now(), adb, network });
  }

  /** What nodes see on their networks now, wireless debugging before plain ADB. */
  private network(): { node_id: string; finding: NetworkFinding }[] {
    const rank = { adb_tls: 0, adb: 1, ssh: 2 };
    return this.fresh()
      .flatMap(([node_id, n]) => n.network.map((finding) => ({ node_id, finding })))
      .sort((a, b) => rank[a.finding.service] - rank[b.finding.service]);
  }

  /** The ADB endpoints announced at an address, one per instance. */
  adbAt(host: string): NetworkFinding[] {
    const found = this.network()
      .map((n) => n.finding)
      .filter((f) => f.host === host && f.service !== 'ssh');
    const service = found[0]?.service;
    return [...new Map(found.filter((f) => f.service === service).map((f) => [f.instance, f])).values()];
  }

  /** What is not registered yet: USB first, then Android on the network, then other machines. */
  proposals(registered: readonly TestDevice[]): TestDeviceProposal[] {
    const ids = new Set(registered.map(attachedDevice));
    const hosts = new Set(registered.map((d) => deviceHost(d)?.toLowerCase()));
    // One phone, by cable and over Wi-Fi: registered twice, two runs could hold it at once.
    const serials = new Set<string | null | undefined>(
      [...ids].map((id) => (id ? this.repos.devices.get(id)?.match.serial : null)),
    );
    for (const { finding } of this.network()) if (hosts.has(finding.host)) serials.add(announcedSerial(finding));
    const out: TestDeviceProposal[] = [];
    // `shared`: several devices have this serial number, so it does not say that this one is registered (VM-3109).
    const add = (
      node_id: string,
      name: string,
      connection: TestDeviceConnection,
      serial: string | null,
      shared = false,
    ) => {
      const node = this.repos.nodes.get(node_id);
      if (!node || (serial !== null && !shared && serials.has(serial))) return;
      out.push({ name, connection, serial, node: { id: node.id, name: node.name } });
    };
    for (const [node_id, n] of this.fresh()) {
      for (const d of this.repos.devices.list(node_id)) {
        if (!this.usable(d, n.adb) || ids.has(d.id)) continue;
        const name = proposedName(d.label || d.name, 'Android device');
        add(node_id, name, { type: 'adb_usb', device_id: d.id }, d.match.serial!, d.match.serial_shared);
      }
    }
    const seen = new Set<string>();
    for (const { node_id, finding: f } of this.network()) {
      if (hosts.has(f.host)) continue;
      const serial = announcedSerial(f);
      // Several nodes see the same device, and one device may announce both ways of ADB.
      const id = f.service === 'ssh' ? `ssh ${f.host}` : `adb ${f.host} ${serial ?? f.instance}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const { host, port } = f;
      if (f.service === 'ssh')
        add(node_id, proposedName(f.name, host), { type: 'ssh', host, port, username: '' }, null);
      else add(node_id, proposedName(f.name, 'Android device'), { type: 'adb_wifi', host, port }, serial);
    }
    return out;
  }

  /** ADB over USB tells devices apart by their serial number. */
  private usable(d: Device, adb: ReadonlySet<string>): boolean {
    return d.connected && !!d.match.serial && adb.has(deviceKey(d.kind, d.match));
  }

  private fresh() {
    return [...this.nodes.entries()].filter(([, n]) => this.now() - n.at < FRESH_MS);
  }
}
