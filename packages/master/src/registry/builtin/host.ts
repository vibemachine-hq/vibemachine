/**
 * The address of the built-in registry (task VM-292) when its integration row's URL does not set one: the master's own port
 * (its TLS side) under the name nodes reach it by — the host of `VIBEM_RUN_MASTER_URL` (deploy scripts set the LAN
 * address there; it is in the internal certificate, VM-81), else the first `VIBEM_PUBLIC_HOSTS` entry. Docker names a
 * registry `host:port`, so the port is always there. Null when neither is set (a join still uses the host the
 * machine reached the master by).
 */
import { isIP } from 'node:net';
import { bareHost } from '../../tls/node-tls.js';

export function builtinRegistryHost(
  env: { port: number; publicHosts: readonly string[] },
  processEnv: Readonly<Record<string, string | undefined>>,
): string | null {
  const withPort = (host: string, port: number | string) => `${isIP(host) === 6 ? `[${host}]` : host}:${port}`;
  const run = processEnv.VIBEM_RUN_MASTER_URL?.trim();
  if (run) {
    try {
      const u = new URL(run);
      const host = bareHost(run);
      if (host && host !== '*') return withPort(host, u.port || env.port);
    } catch {
      /* not a URL: try the public hosts */
    }
  }
  for (const entry of env.publicHosts) {
    const host = bareHost(entry);
    if (host && host !== '*') return withPort(host, env.port);
  }
  return null;
}
