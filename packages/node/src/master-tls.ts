/**
 * git's way to the master's read proxy over TLS (task VM-580). Sessions pin the master's internal CA without a
 * host-name check (`VIBEM_CA_FILE`, task VM-34), but git (libcurl) cannot: it checks the name in the URL against the
 * certificate. Every master certificate therefore carries the fixed name `vibem-master` (`MASTER_TLS_NAME`), and a
 * run's git fetches from `https://vibem-master:<port>/git-proxy/…` with the CA as `http.<url>.sslCAInfo`:
 * - restricted runs: `vibem-master` is an alias of the run's egress sidecar, whose TCP forward reaches the master;
 * - `full` runs: an `/etc/hosts` entry maps it to the master's address (resolved by the node).
 * - host-runtime runs: the master's own address where the certificate names it (VM-2902), which every client can use;
 *   git-lfs does not know git's `curloptResolve`. Else (no `/etc/hosts` of their own; task VM-660) `http.<url>.curloptResolve` in the session git config
 *   pins `vibem-master:<port>` to the master's address (git >= 2.37 on the host; the run shares the host's network, so
 *   a loopback master address works too).
 * A master whose certificate lacks the name (not yet restarted after the update), a master address only the node can
 * reach (loopback, container runs) and a host whose git is older than 2.37 keep the plain-HTTP URL of the same port.
 */
import { execFile } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { connect as tlsConnect, type ConnectionOptions, type TLSSocket } from 'node:tls';
import { EGRESS_MASTER_PORT, MASTER_TLS_NAME } from '@vibem/shared/node';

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

/** Whether two host names or addresses are the same (a certificate spells an IPv6 address out). */
function sameHost(a: string, b: string): boolean {
  const plain = (h: string) => (isIP(h) === 6 ? new URL(`http://[${h}]`).hostname : h.toLowerCase());
  return plain(a) === plain(b);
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
  /** The host's git version (`2.47.3`) for host-runtime runs, null when unknown (VM-660). */
  gitVersion?: () => Promise<string | null>;
}

export interface ReadProxyBase {
  /** Base URL the read proxy path is appended to (`readProxyUrl`). */
  base: string;
  /**
   * With TLS: the CA for `http.<url>.sslCAInfo` is needed; `extraHost` (`vibem-master:<ip>`) for `full` runs,
   * `resolve` (`vibem-master:<port>:<ip>`, git's `http.<url>.curloptResolve`) for host-runtime runs.
   */
  tls?: { extraHost?: string; resolve?: string };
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
  let names: string[];
  try {
    names = await input.certNames();
  } catch (err) {
    return plain(`the master's certificate could not be read (${(err as Error).message})`);
  }
  if (!names.includes(MASTER_TLS_NAME)) {
    return plain(`the master's certificate lacks ${MASTER_TLS_NAME} (restart the updated master to re-issue it)`);
  }
  const hostname = u.hostname.replace(/^\[|\]$/g, '');
  if (input.restricted && !input.host) {
    return { base: `https://${MASTER_TLS_NAME}:${EGRESS_MASTER_PORT}${path}`, tls: {} };
  }
  const ip = isIP(hostname) ? hostname : await input.resolve(hostname);
  if (!ip) return plain(`${hostname} does not resolve on the node`);
  const port = u.port || '443';
  if (input.host) {
    const covered = [hostname, ip].find((h) => names.some((n) => sameHost(n, h)));
    if (covered) return { base: `https://${isIP(covered) === 6 ? `[${covered}]` : covered}:${port}${path}`, tls: {} };
    const version = await (input.gitVersion?.() ?? Promise.resolve(null)).catch(() => null);
    if (!gitAtLeast(version, CURLOPT_RESOLVE_GIT)) {
      return plain(
        `git on the host (${version ?? 'version unknown'}) is older than ${CURLOPT_RESOLVE_GIT.join('.')}, which the host runtime needs to give git a host name the certificate covers (http.curloptResolve)`,
      );
    }
    return {
      base: `https://${MASTER_TLS_NAME}:${port}${path}`,
      tls: { resolve: `${MASTER_TLS_NAME}:${port}:${isIP(ip) === 6 ? `[${ip}]` : ip}` },
    };
  }
  if (loopback(ip)) return plain(`${hostname} is a loopback address the run cannot reach under another name`);
  return {
    base: `https://${MASTER_TLS_NAME}:${port}${path}`,
    tls: { extraHost: `${MASTER_TLS_NAME}:${ip}` },
  };
}

/** The first git with `http.curloptResolve` (2.37). */
export const CURLOPT_RESOLVE_GIT: readonly [number, number] = [2, 37];

/** `git version 2.47.3` / `2.47.3.windows.1` → whether it is at least `[major, minor]`; unknown → false. */
export function gitAtLeast(version: string | null | undefined, [major, minor]: readonly [number, number]): boolean {
  const m = /(\d+)\.(\d+)/.exec(version ?? '');
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a > major || (a === major && b >= minor);
}

/** The version of `git` on this machine (`2.47.3`), or null. */
export function localGitVersion(): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('git', ['--version'], { timeout: 5000 }, (err, stdout) =>
      resolve(err ? null : (/(\d+\.\d+(?:\.\d+)?)/.exec(stdout)?.[1] ?? null)),
    );
  });
}
