/**
 * Trust the master's built-in registry (task VM-292, SPEC §17.40): it serves the internal CA's certificate, and the
 * Docker daemon trusts a registry's CA from `/etc/docker/certs.d/<host:port>/ca.crt`, read at every pull and push — no
 * daemon.json change, no restart. The node already pins that CA for its master connection; when `welcome` names the
 * registry (`registry_ca_host`), it writes the CA there. The node usually runs in a container (or as an unprivileged
 * user) and cannot write the host's `/etc/docker` itself, so a short helper container with the directory bind-mounted
 * does it (root inside, no network, 32 MB, removed afterwards). Done once per host per process.
 */
export interface TrustEngine {
  json<T>(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<T>;
}

export interface RegistryTrustOptions {
  engine: TrustEngine;
  /** The master's CA (PEM) the node pinned. */
  ca: string;
  /** Image with `sh` for the helper (the run image; every node that runs sessions has it). */
  image: string;
  /** Host directory of Docker's per-registry certificates. */
  certsDir?: string;
  log?: (msg: string) => void;
}

/** `host:port` (DNS name, IPv4 or bracketed IPv6): nothing that could leave the certs.d directory. */
const HOST_RE = /^(?:[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?|\[[0-9A-Fa-f:.]{2,45}\])(?::\d{1,5})?$/;

const SCRIPT =
  'set -e; d="/certs/$1"; mkdir -p "$d"; ' +
  'if [ -f "$d/ca.crt" ] && [ "$(cat "$d/ca.crt")" = "$CA" ]; then exit 0; fi; ' +
  'printf "%s\\n" "$CA" > "$d/ca.crt.new"; mv "$d/ca.crt.new" "$d/ca.crt"';

export function registryTrust(opts: RegistryTrustOptions): (host: string) => Promise<void> {
  const done = new Set<string>();
  return async (host) => {
    if (!HOST_RE.test(host) || host.includes('..')) throw new Error(`not a registry host: ${host.slice(0, 100)}`);
    if (done.has(host)) return;
    const ca = opts.ca.trim();
    const created = await opts.engine.json<{ Id: string }>('POST', '/containers/create', {
      Image: opts.image,
      User: '0:0',
      Entrypoint: ['sh'],
      Cmd: ['-c', SCRIPT, 'sh', host],
      Env: [`CA=${ca}`],
      Labels: { 'vibem.helper': 'registry-trust' },
      HostConfig: {
        Binds: [`${opts.certsDir ?? '/etc/docker/certs.d'}:/certs`],
        Memory: 32 * 1024 * 1024,
        NetworkMode: 'none',
      },
    });
    try {
      await opts.engine.json('POST', `/containers/${created.Id}/start`);
      const res = await opts.engine.json<{ StatusCode?: number }>(
        'POST',
        `/containers/${created.Id}/wait`,
        undefined,
        60_000,
      );
      if ((res?.StatusCode ?? 1) !== 0) throw new Error(`the helper exited with ${res?.StatusCode ?? 'an error'}`);
    } finally {
      await opts.engine.json('DELETE', `/containers/${created.Id}?force=1`).catch(() => undefined);
    }
    done.add(host);
    opts.log?.(`registry ${host}: Docker trusts the master's CA (certs.d)`);
  };
}
