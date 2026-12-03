/**
 * git's way to the master's read proxy over TLS (task VM-580). Sessions pin the master's internal CA without a
 * host-name check (`VIBEM_CA_FILE`, task VM-34), but git (libcurl) cannot: it checks the name in the URL against the
 * certificate. Every master certificate therefore carries the fixed name `vibem-master` (`MASTER_TLS_NAME`), and a
 * run's git fetches from `https://vibem-master:<port>/git-proxy/…` with the CA as `http.<url>.sslCAInfo`:
 * - restricted runs: `vibem-master` is an alias of the run's egress sidecar, whose TCP forward reaches the master;
 * - `full` runs: an `/etc/hosts` entry maps it to the master's address (resolved by the node).
 * A master whose certificate lacks the name (not yet restarted after the update), a master address only the node can
 * reach (loopback) and the host runtime keep the plain-HTTP URL of the same port.
 */
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { connect as tlsConnect, type ConnectionOptions, type TLSSocket } from 'node:tls';
import { EGRESS_MASTER_PORT, MASTER_TLS_NAME } from '@vibem/shared';

/** `DNS:a, IP Address:1.2.3.4` (Node's `subjectaltname`) → `['a', '1.2.3.4']`. */
export function sanNames(subjectaltname: string | undefined): string[] {
  return (subjectaltname ?? '')
    .split(',')
    .map((e) => e.replace(/^\s*(?:DNS|IP Address):/, '').trim())
    .filter(Boolean);
}

/** The names in the certificate the master at `masterUrl` serves, checked against the pinned CA (no host name). */
export function masterCertNames(
  masterUrl: string,
  ca: string,
  connect: (opts: ConnectionOptions) => TLSSocket = tlsConnect,
  timeoutMs = 5000,
): Promise<string[]> {
  const u = new URL(masterUrl);
  return new Promise((resolve, reject) => {
    const socket = connect({
      host: u.hostname.replace(/^\[|\]$/g, ''),
      port: Number(u.port || 443),
      ca,
      checkServerIdentity: () => undefined,
      ...(isIP(u.hostname) ? {} : { servername: u.hostname }),
    });
    const timer = setTimeout(() => socket.destroy(new Error('timed out')), timeoutMs);
    socket.once('secureConnect', () => {
      clearTimeout(timer);
      const names = sanNames(socket.getPeerCertificate().subjectaltname);
      socket.end();
      resolve(names);
    });
    socket.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

/** {@link masterCertNames} cached for `ttlMs` (a master re-issues its certificate only when it starts). */
export function cachedCertNames(load: () => Promise<string[]>, ttlMs = 10 * 60_000, now = Date.now) {
  let cached: { at: number; names: Promise<string[]> } | undefined;
  return (): Promise<string[]> => {
    if (!cached || now() - cached.at > ttlMs) {
      const names = load();
      cached = { at: now(), names };
      // A failure is not cached: the next run asks again.
      names.catch(() => {
        if (cached?.names === names) cached = undefined;
      });
    }
    return cached.names;
  };
}

/** The node's address of a host name (first answer), or null. */
export async function resolveHost(host: string): Promise<string | null> {
  try {
    return (await lookup(host)).address;
  } catch {
    return null;
  }
}

const loopback = (ip: string) => /^127\./.test(ip) || ip === '::1' || /^::ffff:127\./i.test(ip);

export interface ReadProxyBaseInput {
  /** The master URL sessions use (`VIBEM_API` outside the egress sidecar). */
  masterUrl: string;
  /** The internal CA when sessions reach the master over https with it, else undefined. */
  ca: string | undefined;
  /** The run sits behind an egress sidecar (network policy `allowlist`/`none`). */
  restricted: boolean;
  /** The run uses the host runtime (no container, no `/etc/hosts` of its own). */
  host: boolean;
  certNames: () => Promise<string[]>;
  resolve: (host: string) => Promise<string | null>;
}

export interface ReadProxyBase {
  /** Base URL the read proxy path is appended to (`readProxyUrl`). */
  base: string;
  /** With TLS: the CA for `http.<url>.sslCAInfo` is needed; `extraHost` (`vibem-master:<ip>`) for `full` runs. */
  tls?: { extraHost?: string };
  /** Why it stays on plain HTTP although the master speaks TLS (a log line), if so. */
  plainBecause?: string;
}

/** Where a run's git reaches the master's read proxy (see the module comment). */
export async function readProxyBase(input: ReadProxyBaseInput): Promise<ReadProxyBase> {
  const u = new URL(input.masterUrl);
  const path = u.pathname.replace(/\/+$/, '');
  if (u.protocol !== 'https:' || !input.ca) return { base: input.masterUrl };
  const plain = (why: string): ReadProxyBase => ({
    base: `http://${u.host}${path}`,
    plainBecause: `git reads the master's read proxy over plain HTTP: ${why}`,
  });
  if (input.host) return plain('the host runtime cannot give git a host name the certificate covers');
  let names: string[];
  try {
    names = await input.certNames();
  } catch (err) {
    return plain(`the master's certificate could not be read (${(err as Error).message})`);
  }
  if (!names.includes(MASTER_TLS_NAME)) {
    return plain(`the master's certificate lacks ${MASTER_TLS_NAME} (restart the updated master to re-issue it)`);
  }
  if (input.restricted) return { base: `https://${MASTER_TLS_NAME}:${EGRESS_MASTER_PORT}${path}`, tls: {} };
  const hostname = u.hostname.replace(/^\[|\]$/g, '');
  const ip = isIP(hostname) ? hostname : await input.resolve(hostname);
  if (!ip) return plain(`${hostname} does not resolve on the node`);
  if (loopback(ip)) return plain(`${hostname} is a loopback address the run cannot reach under another name`);
  return {
    base: `https://${MASTER_TLS_NAME}:${u.port || 443}${path}`,
    tls: { extraHost: `${MASTER_TLS_NAME}:${ip}` },
  };
}
