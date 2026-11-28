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
import { hostname, networkInterfaces } from 'node:os';
import { join } from 'node:path';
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
  /** Extra host names in the server certificate (`VIBEM_PUBLIC_HOSTS`). */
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
    return { dns: [...new Set([...local.dns, ...(this.opts.hosts ?? [])])], ips: local.ips };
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

  /** The CA certificate and its fingerprint (after {@link ensure}). */
  ca(): { pem: string; fingerprint: string } {
    const m = this.material ?? this.ensure();
    return { pem: m.caCert, fingerprint: m.fingerprint };
  }
}
