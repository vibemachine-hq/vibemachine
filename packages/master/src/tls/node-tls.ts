/**
 * The master's internal TLS for the node channel (decision 44, task 260): its own CA, created on first start in
 * `<data>/tls/` (keys 0600), and a server certificate from it that the master serves on its normal port next to plain
 * HTTP (see `polyglot.ts`). Join tokens carry the CA fingerprint, so `vibem-node join` pins the CA instead of trusting
 * the first certificate it sees; with TLS a node receives session secrets without `VIBEM_NODE_SECRETS_INSECURE`.
 *
 * The server certificate lives a year and is re-issued when it has less than 30 days left or a current host name or
 * address is missing from it (checked on start and daily); the CA lives ten years. Owner-facing HTTPS with real
 * certificates is separate (M9).
 */
import { X509Certificate } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { hostname, networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { MASTER_TLS_NAME } from '@vibem/shared';
import { certFingerprint, createCa, issueCert } from './x509.js';

export interface NodeTlsMaterial {
  caCert: string;
  /** `sha256:<hex>` of the CA certificate. */
  fingerprint: string;
  serverCert: string;
  serverKey: string;
}

export interface NodeTlsOptions {
  /** Directory of the CA and server files (`<data>/tls`). */
  dir: string;
  /**
   * Extra names and addresses in the server certificate (`VIBEM_PUBLIC_HOSTS` and the host of
   * `VIBEM_RUN_MASTER_URL`, see {@link certHosts}): IP literals become IP SANs, names DNS SANs (task VM-81).
   */
  hosts?: readonly string[];
  /** Addresses and names of this host (tests). */
  local?: () => { dns: string[]; ips: string[] };
  now?: () => number;
}

const SERVER_DAYS = 365;
const RENEW_BEFORE_DAYS = 30;

/** Host names and addresses the master may be reached by. */
export function localNames(): { dns: string[]; ips: string[] } {
  const h = hostname();
  const dns = [...new Set(['localhost', h, ...(h.includes('.') ? [] : [`${h}.local`])])];
  const ips = new Set(['127.0.0.1', '::1']);
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) if (!a.internal && !a.address.startsWith('fe80:')) ips.add(a.address);
  }
  return { dns, ips: [...ips] };
}

/**
 * A host entry as the certificate needs it: the bare host of `name`, `name:port`, `[v6]:port` or a URL; undefined when
 * there is none. IPv6 brackets are removed.
 */
export function bareHost(entry: string): string | undefined {
  let e = entry.trim();
  if (!e) return undefined;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(e)) {
    try {
      e = new URL(e).hostname;
    } catch {
      return undefined;
    }
  }
  if (e.startsWith('[')) return e.slice(1, e.indexOf(']') > 0 ? e.indexOf(']') : undefined) || undefined;
  if (isIP(e) === 6) return e;
  const host = e.replace(/:\d+$/, '').toLowerCase();
  return host || undefined;
}

/**
 * The names and addresses nodes and browsers reach this master by, for its certificate (task VM-81):
 * `VIBEM_PUBLIC_HOSTS` and the host of `VIBEM_RUN_MASTER_URL` (deploy scripts set it to the host's LAN address, which
 * a master in Docker never sees on its own interfaces).
 */
export function certHosts(publicHosts: readonly string[], runMasterUrl: string | undefined): string[] {
  const out = new Set<string>();
  for (const e of [...publicHosts, ...(runMasterUrl ? [runMasterUrl] : [])]) {
    const host = bareHost(e);
    if (host && host !== '*') out.add(host);
  }
  return [...out];
}

/** Split into DNS names and IP addresses (an IP in a DNS SAN never matches an IP target). */
export function splitHosts(hosts: readonly string[]): { dns: string[]; ips: string[] } {
  const dns: string[] = [];
  const ips: string[] = [];
  for (const h of hosts) (isIP(h) ? ips : dns).push(h);
  return { dns, ips };
}

/** `DNS:` and `IP Address:` entries of a certificate's subjectAltName, as plain names/addresses. */
export function certSanNames(pem: string): string[] {
  const san = new X509Certificate(pem).subjectAltName ?? '';
  return san
    .split(/,\s*/)
    .map((e) => e.replace(/^(?:DNS|IP Address):/, '').trim())
    .filter(Boolean);
}

function writePrivate(path: string, content: string): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, content, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

export class NodeTls {
  private material: NodeTlsMaterial | undefined;

  constructor(private readonly opts: NodeTlsOptions) {}

  private path(name: string): string {
    return join(this.opts.dir, name);
  }

  private wanted(): { dns: string[]; ips: string[] } {
    const local = (this.opts.local ?? localNames)();
    const extra = splitHosts(this.opts.hosts ?? []);
    return {
      // The fixed name runs' git reaches the read proxy under (task VM-580); an older certificate is re-issued for it.
      dns: [...new Set([...local.dns, ...extra.dns, MASTER_TLS_NAME])],
      ips: [...new Set([...local.ips, ...extra.ips])],
    };
  }

  /** Why the server certificate must be re-issued, or null. */
  private renewReason(cert: string, caCert: string): string | null {
    const x = new X509Certificate(cert);
    if (!x.checkIssued(new X509Certificate(caCert))) return 'not issued by the current CA';
    const now = (this.opts.now ?? Date.now)();
    if (Date.parse(x.validTo) - now < RENEW_BEFORE_DAYS * 86_400_000) return 'expires soon';
    const w = this.wanted();
    const missing = [...w.dns.filter((d) => !x.checkHost(d)), ...w.ips.filter((ip) => !x.checkIP(ip))];
    return missing.length ? `missing ${missing.join(', ')}` : null;
  }

  /**
   * Loads (or creates) the CA and a current server certificate. Returns the material and whether the server
   * certificate was (re-)issued now with the reason.
   */
  ensure(): NodeTlsMaterial & { issued: string | null } {
    mkdirSync(this.opts.dir, { recursive: true, mode: 0o700 });
    chmodSync(this.opts.dir, 0o700);
    let caCert: string;
    let caKey: string;
    if (existsSync(this.path('ca.crt')) && existsSync(this.path('ca.key'))) {
      caCert = readFileSync(this.path('ca.crt'), 'utf8');
      caKey = readFileSync(this.path('ca.key'), 'utf8');
    } else {
      const ca = createCa(`VibeMachine master CA (${hostname()})`);
      writePrivate(this.path('ca.key'), ca.key);
      writeFileSync(this.path('ca.crt'), ca.cert, { mode: 0o644 });
      ({ cert: caCert, key: caKey } = ca);
    }
    let issued: string | null = null;
    let serverCert = existsSync(this.path('server.crt')) ? readFileSync(this.path('server.crt'), 'utf8') : '';
    let serverKey = existsSync(this.path('server.key')) ? readFileSync(this.path('server.key'), 'utf8') : '';
    const reason = serverCert && serverKey ? this.renewReason(serverCert, caCert) : 'none yet';
    if (reason) {
      const w = this.wanted();
      const s = issueCert({
        cn: 'vibem-master',
        dns: w.dns,
        ips: w.ips,
        serverAuth: true,
        days: SERVER_DAYS,
        issuer: { cert: caCert, key: caKey },
      });
      writePrivate(this.path('server.key'), s.key);
      writeFileSync(this.path('server.crt'), s.cert, { mode: 0o644 });
      ({ cert: serverCert, key: serverKey } = s);
      issued = reason;
    }
    this.material = { caCert, fingerprint: certFingerprint(caCert), serverCert, serverKey };
    return { ...this.material, issued };
  }

  /** Names and addresses in the server certificate being served (after {@link ensure}; task VM-81). */
  serverNames(): string[] {
    return certSanNames((this.material ?? this.ensure()).serverCert);
  }

  /** {@link serverNames} a machine can reach the master by: without the fixed `vibem-master` of runs' git (VM-580). */
  addressNames(): string[] {
    return this.serverNames().filter((n) => n !== MASTER_TLS_NAME);
  }

  /** The CA certificate and its fingerprint (after {@link ensure}). */
  ca(): { pem: string; fingerprint: string } {
    const m = this.material ?? this.ensure();
    return { pem: m.caCert, fingerprint: m.fingerprint };
  }
}
