import { isIP } from 'node:net';

/**
 * Browser-facing request checks (SPEC §12, tasks 121/122) for callers authenticated by cookie or trusted network:
 *
 * - **Host allow-list** (DNS rebinding): an attacker domain re-resolved to the master's address makes the master
 *   same-origin with the attacker page. A trusted-network owner principal is granted only when the request's Host
 *   is an IP literal, `localhost`, or a name from `VIBEM_PUBLIC_HOSTS`.
 * - **Origin check** (CSRF, cross-site WebSocket hijacking): a request carrying an `Origin` header must come from the
 *   master's own origin (Origin host:port = request host:port) or a configured `VIBEM_ALLOWED_ORIGINS` entry.
 *   Requests without `Origin` (CLI, curl, nodes) are unaffected; bearer-token requests are never checked (browsers
 *   cannot attach a token cross-site).
 */
export interface BrowserGuardOptions {
  /** Extra host names (no port) the master is reached by, e.g. `myagent.local`, `vibe.example.com`. */
  publicHosts?: readonly string[];
  /** Extra full origins allowed to call the API from a browser, e.g. a dev server `http://localhost:5173`. */
  allowedOrigins?: readonly string[];
}

interface HostPort {
  hostname: string;
  port: string;
}

export class BrowserGuard {
  private readonly hosts: Set<string>;
  private readonly origins: Set<string>;

  constructor(opts: BrowserGuardOptions = {}) {
    this.hosts = new Set((opts.publicHosts ?? []).map(normalizeHostname));
    this.origins = new Set((opts.allowedOrigins ?? []).map((o) => new URL(o).origin));
  }

  /** True when the Host names the master directly (IP literal, localhost, a configured public host). */
  isKnownHost(host: string | undefined): boolean {
    const parsed = parseHost(host, 'http');
    if (!parsed) return false;
    const name = parsed.hostname;
    return isIP(name) !== 0 || name === 'localhost' || this.hosts.has(name);
  }

  /**
   * True when `origin` may act on behalf of a cookie/trusted principal: absent, same origin as the request
   * (`host` + `protocol` as resolved through trusted proxies), or explicitly allowed.
   */
  isAllowedOrigin(origin: string | undefined, host: string | undefined, protocol: string): boolean {
    if (origin === undefined) return true;
    let url: URL;
    try {
      url = new URL(origin);
    } catch {
      return false; // includes `Origin: null` (sandboxed frames, file://)
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    if (this.origins.has(url.origin)) return true;
    const own = parseHost(host, protocol);
    if (!own) return false;
    const originPort = url.port || (url.protocol === 'https:' ? '443' : '80');
    return normalizeHostname(url.hostname) === own.hostname && originPort === own.port;
  }
}

/** Problems with `VIBEM_PUBLIC_HOSTS` / `VIBEM_ALLOWED_ORIGINS` entries (for env validation). */
export function browserGuardProblems(publicHosts: readonly string[], allowedOrigins: readonly string[]): string[] {
  const problems: string[] = [];
  for (const h of publicHosts) {
    if (!/^[A-Za-z0-9.-]+\.?$/.test(h) || h.startsWith('.') || h.startsWith('-')) {
      problems.push(`VIBEM_PUBLIC_HOSTS: "${h}" is not a host name (no scheme, port or path)`);
    }
  }
  for (const o of allowedOrigins) {
    if (!isOrigin(o)) problems.push(`VIBEM_ALLOWED_ORIGINS: "${o}" is not an origin like https://host[:port]`);
  }
  return problems;
}

function isOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.origin === value.replace(/\/$/, '');
  } catch {
    return false;
  }
}

function normalizeHostname(name: string): string {
  let n = name.trim().toLowerCase();
  if (n.startsWith('[') && n.endsWith(']')) n = n.slice(1, -1);
  if (n.endsWith('.')) n = n.slice(0, -1);
  return n;
}

function parseHost(host: string | undefined, protocol: string): HostPort | undefined {
  if (!host) return undefined;
  const scheme = protocol === 'https' || protocol === 'https:' ? 'https' : 'http';
  try {
    const url = new URL(`${scheme}://${host}`);
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) return undefined;
    return { hostname: normalizeHostname(url.hostname), port: url.port || (scheme === 'https' ? '443' : '80') };
  } catch {
    return undefined;
  }
}
