/**
 * The address a new machine fetches the bootstrap script from (task VM-201). The CLI often talks to the master over
 * loopback (the host wrapper runs it inside the master container), so the request's own origin is no good there; the
 * master picks the best address it knows instead and says when it only knows a loopback one. The same for a request
 * that came through a trusted HTTPS proxy (VM-2465): the proxy answers with a certificate of its own, which no machine
 * that pins the master's internal CA accepts.
 */
import { isIP } from 'node:net';
import type { FastifyRequest } from 'fastify';

/** How a request reached the master. */
export interface RequestAddress {
  /** `Host` header (`host[:port]`). */
  requestHost?: string | undefined;
  /** It came through a trusted proxy (`VIBEM_TRUSTED_PROXIES`): the host is the proxy's address. */
  viaProxy?: boolean;
}

/** The address of a request; `ips` is set only on a master with trusted proxies. */
export function requestAddress(request: Pick<FastifyRequest, 'headers' | 'ips'>): RequestAddress {
  return {
    requestHost: request.headers.host,
    viaProxy: request.ips !== undefined && request.headers['x-forwarded-proto'] !== undefined,
  };
}

export interface BootstrapUrlInput extends RequestAddress {
  /** `VIBEM_RUN_MASTER_URL`: how run containers reach the master — the published port. */
  runMasterUrl?: string | undefined;
  /** `VIBEM_PUBLIC_HOSTS`: names and addresses the owner reaches the master by. */
  publicHosts?: readonly string[];
  /** Names and addresses in the node TLS certificate (local interfaces + the above). */
  certHosts?: readonly string[];
  /** The port the master listens on (inside a container it may be published under another one). */
  listenPort: number;
}

export interface BootstrapUrl {
  /** Origin for the bootstrap line (`http://host:port`). */
  origin: string;
  /** Why the owner should check it, or null when the request's own address is used. */
  warning: string | null;
}

const LOOPBACK_NAMES = new Set(['localhost', 'ip6-localhost', 'ip6-loopback']);

/** Lower case without brackets; IPv6 in its short form (certificates list `0:0:0:0:0:0:0:1` for `::1`). */
function bare(host: string): string {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (isIP(h) !== 6) return h;
  try {
    return new URL(`http://[${h}]`).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return h;
  }
}

export function isLoopbackHost(host: string): boolean {
  const h = bare(host);
  if (LOOPBACK_NAMES.has(h) || h.endsWith('.localhost')) return true;
  if (isIP(h) === 4) return h.startsWith('127.') || h === '0.0.0.0';
  if (isIP(h) === 6) return h === '::1' || h === '::' || /^::ffff:(127\.|7f)/.test(h);
  return false;
}

/** Docker bridge-style and link-local addresses: rarely reachable from another machine. */
function isLikelyInternal(host: string): boolean {
  const h = bare(host);
  if (isIP(h) === 4) {
    const [a, b] = h.split('.').map(Number) as [number, number];
    return (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
  }
  if (isIP(h) === 6) return h.startsWith('fe80:') || h.startsWith('fd');
  return false;
}

function hostPart(host: string): string {
  const h = bare(host);
  return isIP(h) === 6 ? `[${h}]` : h;
}

function splitHostHeader(value: string): { host: string; port: number | undefined } | null {
  try {
    const u = new URL(`http://${value.trim()}`);
    return { host: u.hostname, port: u.port ? Number(u.port) : undefined };
  } catch {
    return null;
  }
}

/** Picks the bootstrap origin: request host → VIBEM_RUN_MASTER_URL → VIBEM_PUBLIC_HOSTS → certificate addresses. */
export function bootstrapUrl(input: BootstrapUrlInput): BootstrapUrl {
  const req = input.requestHost ? splitHostHeader(input.requestHost) : null;
  const proxy = input.viaProxy && req && !isLoopbackHost(req.host) ? bare(req.host) : null;
  if (req && !isLoopbackHost(req.host) && !proxy) {
    return { origin: `http://${hostPart(req.host)}${req.port ? `:${req.port}` : ''}`, warning: null };
  }
  let run: URL | null = null;
  try {
    run = input.runMasterUrl ? new URL(input.runMasterUrl) : null;
  } catch {
    run = null;
  }
  // Without a port of its own, VIBEM_RUN_MASTER_URL with the proxy's name is the proxy too.
  if (run && proxy && !run.port && bare(run.hostname) === proxy) run = null;
  // The published port: VIBEM_RUN_MASTER_URL knows it; else the port the request came in on (a proxy's is its own),
  // else the listen port.
  const port = run?.port ? Number(run.port) : ((proxy ? undefined : req?.port) ?? input.listenPort);
  const why = proxy
    ? `You reached the master through the proxy ${proxy}, and a node cannot join through a proxy`
    : 'You reached the master over loopback';
  const publicHosts = (input.publicHosts ?? []).map((h) => h.trim()).filter((h) => h && !isLoopbackHost(h));
  if (run && !isLoopbackHost(run.hostname)) {
    const named = publicHosts.some((h) => bare(h) === bare(run.hostname));
    if (named || !isLikelyInternal(run.hostname)) {
      return {
        origin: `http://${hostPart(run.hostname)}${run.port ? `:${run.port}` : ''}`,
        warning: `${why}; this line uses VIBEM_RUN_MASTER_URL (${run.hostname}) — the new machine must reach it`,
      };
    }
  }
  const pick = (hosts: readonly string[]) =>
    [...hosts.filter((h) => !isLikelyInternal(h)), ...hosts.filter((h) => isLikelyInternal(h))][0];
  // The proxy's own name last: the master may answer there on its own port, another address surely is the master's.
  const fromPublic = pick(publicHosts.filter((h) => bare(h) !== proxy)) ?? proxy;
  if (fromPublic) {
    return {
      origin: `http://${hostPart(fromPublic)}:${port}`,
      warning:
        `${why}; this line uses ${fromPublic}${fromPublic === proxy ? '' : ' from VIBEM_PUBLIC_HOSTS'} on port ${port}` +
        (run?.port ? '' : ' (if the master is published under another port, change it)'),
    };
  }
  const certIps = (input.certHosts ?? []).filter((h) => isIP(bare(h)) !== 0 && !isLoopbackHost(h));
  const fromCert = pick(certIps);
  if (fromCert) {
    return {
      origin: `http://${hostPart(fromCert)}:${port}`,
      warning:
        `${why}; this line uses ${fromCert}, an address of the master's host` +
        (isLikelyInternal(fromCert) ? ' that looks container-internal' : '') +
        ` — check the new machine reaches it, or set VIBEM_PUBLIC_HOSTS / VIBEM_RUN_MASTER_URL`,
    };
  }
  const own = req ? `http://${hostPart(req.host)}${req.port ? `:${req.port}` : ''}` : `http://127.0.0.1:${port}`;
  return {
    origin: own,
    warning:
      'Only a loopback address of the master is known: another machine cannot use this line — set ' +
      'VIBEM_PUBLIC_HOSTS or VIBEM_RUN_MASTER_URL, or replace the address by the master’s LAN address',
  };
}
