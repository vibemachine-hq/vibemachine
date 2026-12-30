/**
 * What announces itself on the node's network as a possible test device (task VM-3128, SPEC §4.8): Android's wireless
 * debugging (`_adb-tls-connect._tcp`, older `_adb._tcp`) and SSH (`_ssh._tcp`), asked for with mDNS only — no address
 * is probed. The questions are RFC 6762 §6.7 one-shot queries from an ordinary port: the answers come back to that port
 * alone, so nothing listens on 5353 and the host's own mDNS daemon is left alone. IPv4.
 *
 * Anybody on the network can answer, with anything: records are bounds-checked, texts cleaned and cut. A finding is
 * only a proposal to the owner.
 */
import { createSocket } from 'node:dgram';
import { isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';
import type { NetworkFinding } from '@vibem/shared';

const GROUP = '224.0.0.251';
const PORT = 5353;
const SERVICES: Readonly<Record<string, NetworkFinding['service']>> = {
  '_adb-tls-connect._tcp.local': 'adb_tls',
  '_adb._tcp.local': 'adb',
  '_ssh._tcp.local': 'ssh',
};
const TYPE = { A: 1, PTR: 12, TXT: 16, SRV: 33 } as const;
/** Interfaces of containers and VMs: what answers there is no device on the owner's network. */
const VIRTUAL = /^(docker|br-|veth|virbr|cni|flannel|podman|lxc|lxd|vmnet|bridge|utun)/;
export const FINDINGS_MAX = 100;
const RECORDS_MAX = 2000;

export interface DnsRecord {
  /** Labels as sent: an instance name may hold dots. */
  name: string[];
  type: number;
  a?: string;
  ptr?: string[];
  srv?: { port: number; target: string[] };
  txt?: Record<string, string>;
}

const key = (labels: readonly string[]) => labels.join('.').toLowerCase();

export function encodeQuery(questions: readonly { name: readonly string[]; type: number }[]): Buffer {
  const head = Buffer.alloc(12);
  head.writeUInt16BE(questions.length, 4);
  const parts = questions.flatMap(({ name, type }) => {
    const labels = name.map((l) => {
      const b = Buffer.from(l, 'utf8').subarray(0, 63);
      return Buffer.concat([Buffer.from([b.length]), b]);
    });
    return [...labels, Buffer.from([0, 0, type, 0, 1])];
  });
  return Buffer.concat([head, ...parts]);
}

/** The records of a DNS answer this module knows; empty for anything malformed or no answer. */
export function decodeAnswer(b: Buffer): DnsRecord[] {
  const out: DnsRecord[] = [];
  /** A name at `at`: its labels and where the bytes after it start. Pointers may only go backwards, so it ends. */
  const nameAt = (at: number): { labels: string[]; next: number } => {
    const labels: string[] = [];
    let next = -1;
    let limit = at;
    for (let total = 0; ;) {
      const len = b.readUInt8(at);
      if (len === 0) return { labels, next: next < 0 ? at + 1 : next };
      if (len >= 0xc0) {
        const to = b.readUInt16BE(at) & 0x3fff;
        if (to >= limit) throw new RangeError('pointer');
        if (next < 0) next = at + 2;
        limit = to;
        at = to;
        continue;
      }
      total += len + 1;
      if (len > 63 || total > 255 || at + 1 + len > b.length) throw new RangeError('name');
      labels.push(b.toString('utf8', at + 1, at + 1 + len));
      at += len + 1;
    }
  };
  try {
    if (!(b.readUInt16BE(2) & 0x8000)) return out;
    const questions = b.readUInt16BE(4);
    const records = b.readUInt16BE(6) + b.readUInt16BE(8) + b.readUInt16BE(10);
    let at = 12;
    for (let i = 0; i < questions; i++) at = nameAt(at).next + 4;
    for (let i = 0; i < records; i++) {
      const { labels: name, next } = nameAt(at);
      const type = b.readUInt16BE(next);
      const start = next + 10;
      const end = start + b.readUInt16BE(next + 8);
      if (end > b.length) break;
      at = end;
      if (type === TYPE.A && end - start === 4) out.push({ name, type, a: b.subarray(start, end).join('.') });
      else if (type === TYPE.PTR) out.push({ name, type, ptr: nameAt(start).labels });
      else if (type === TYPE.SRV && end - start > 6) {
        out.push({ name, type, srv: { port: b.readUInt16BE(start + 4), target: nameAt(start + 6).labels } });
      } else if (type === TYPE.TXT) {
        const txt: Record<string, string> = {};
        for (let p = start; p < end;) {
          const len = b.readUInt8(p);
          const entry = b.toString('utf8', p + 1, Math.min(p + 1 + len, end));
          const eq = entry.indexOf('=');
          if (eq > 0) txt[entry.slice(0, eq).toLowerCase()] = entry.slice(eq + 1);
          p += len + 1;
        }
        out.push({ name, type, txt });
      }
    }
  } catch {
    // Cut off or malformed: what was read before stands.
  }
  return out;
}

const clean = (s: string) =>
  s
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100);

/** Everything heard in one round, and what is still missing to make findings of it. */
export class Answers {
  private readonly instances = new Map<
    string,
    { labels: string[]; service: NetworkFinding['service']; from: string }
  >();
  private readonly srv = new Map<string, NonNullable<DnsRecord['srv']>>();
  private readonly txt = new Map<string, Record<string, string>>();
  private readonly hosts = new Map<string, Set<string>>();
  private records = 0;

  /** `from`: the address the answer came from. */
  add(records: readonly DnsRecord[], from: string): void {
    for (const r of records) {
      if (++this.records > RECORDS_MAX) return;
      const at = key(r.name);
      const service = SERVICES[at];
      if (r.ptr && service && key(r.ptr).endsWith(`.${at}`)) {
        if (!this.instances.has(key(r.ptr))) this.instances.set(key(r.ptr), { labels: r.ptr, service, from });
      } else if (r.srv) this.srv.set(at, r.srv);
      else if (r.txt) this.txt.set(at, r.txt);
      else if (r.a) this.hosts.set(at, (this.hosts.get(at) ?? new Set()).add(r.a));
    }
  }

  /** Services announced without their port: responders need not send it along. */
  missing(): { name: readonly string[]; type: number }[] {
    return [...this.instances.entries()]
      .filter(([id]) => !this.srv.has(id))
      .slice(0, 20)
      .flatMap(([, { labels }]) => [
        { name: labels, type: TYPE.SRV },
        { name: labels, type: TYPE.TXT },
      ]);
  }

  findings(): NetworkFinding[] {
    const out: NetworkFinding[] = [];
    for (const [id, { labels, service, from }] of this.instances) {
      const srv = this.srv.get(id);
      if (!srv?.port) continue;
      const known = this.hosts.get(key(srv.target));
      // Mostly a device answers for itself; behind a reflector the address is in its record only.
      const host = !known || known.has(from) ? from : [...known][0]!;
      const instance = clean(labels[0] ?? '');
      if (!isIPv4(host) || !instance) continue;
      const txt = this.txt.get(id) ?? {};
      out.push({
        service,
        host,
        port: srv.port,
        instance,
        // Newer Android versions send what the owner calls the device; the rest only have the instance name.
        name: clean(txt.given_name ?? txt.name ?? '') || instance,
      });
    }
    return out
      .sort((a, b) => `${a.service} ${a.host} ${a.port}`.localeCompare(`${b.service} ${b.host} ${b.port}`))
      .slice(0, FINDINGS_MAX);
  }
}

/** The node's own IPv4 addresses on real networks. */
export function lanAddresses(all: ReturnType<typeof networkInterfaces> = networkInterfaces()): string[] {
  return Object.entries(all).flatMap(([name, list]) =>
    VIRTUAL.test(name) ? [] : (list ?? []).filter((a) => a.family === 'IPv4' && !a.internal).map((a) => a.address),
  );
}

export interface BrowseOptions {
  addresses?: readonly string[];
  /** How long answers are waited for; halfway missing records are asked for. */
  waitMs?: number;
  /** Tests: another group or a plain address. */
  group?: string;
  port?: number;
}

/** One round: asks on every real interface and returns who answered. Never fails; without a network it finds nothing. */
export async function browseNetwork(opts: BrowseOptions = {}): Promise<NetworkFinding[]> {
  const { addresses = lanAddresses(), waitMs = 3000, group = GROUP, port = PORT } = opts;
  const answers = new Answers();
  const ask = encodeQuery(Object.keys(SERVICES).map((s) => ({ name: s.split('.'), type: TYPE.PTR })));
  await Promise.all(
    addresses.map(
      (address) =>
        new Promise<void>((resolve) => {
          const socket = createSocket('udp4');
          const timers: NodeJS.Timeout[] = [];
          const done = () => {
            for (const t of timers) clearTimeout(t);
            socket.close();
            resolve();
          };
          const send = (msg: Buffer) => socket.send(msg, port, group, () => undefined);
          socket.once('error', done);
          socket.on('message', (msg, from) => answers.add(decodeAnswer(msg), from.address));
          socket.bind(0, address, () => {
            try {
              socket.setMulticastInterface(address);
            } catch {
              return done();
            }
            send(ask);
            timers.push(
              setTimeout(() => {
                const missing = answers.missing();
                if (missing.length) send(encodeQuery(missing));
              }, waitMs / 2),
              setTimeout(done, waitMs),
            );
          });
        }),
    ),
  );
  return answers.findings().filter((f) => !addresses.includes(f.host));
}

/** Rounds a device may miss before it is gone: single multicast packets get lost on Wi-Fi. */
const KEEP_MS = 180_000;

/** Browses again and again and remembers each finding for {@link KEEP_MS}. */
export function networkBrowser(
  browse: () => Promise<NetworkFinding[]> = browseNetwork,
  now: () => number = Date.now,
): () => Promise<NetworkFinding[]> {
  const seen = new Map<string, { at: number; finding: NetworkFinding }>();
  return async () => {
    // By name, not by port: a device under a new port replaces itself.
    for (const finding of await browse()) {
      seen.set(`${finding.service} ${finding.host} ${finding.instance}`, { at: now(), finding });
    }
    for (const [id, { at }] of seen) if (now() - at >= KEEP_MS) seen.delete(id);
    return [...seen.values()].map((s) => s.finding).slice(0, FINDINGS_MAX);
  };
}
