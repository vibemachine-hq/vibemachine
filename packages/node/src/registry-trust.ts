/**
 * Trust the master's built-in registry (task VM-292, SPEC §17.40): it serves the internal CA's certificate, and the
 * Docker daemon trusts a registry's CA from `/etc/docker/certs.d/<host:port>/ca.crt`, read at every pull and push — no
 * daemon.json change, no restart. The node already pins that CA for its master connection; when `welcome` names the
 * registry (`registry_ca_host`), it writes the CA there. The node usually runs in a container (or as an unprivileged
 * user) and cannot write the host's `/etc/docker` itself, so a short helper container with the directory bind-mounted
 * does it (root inside, no network, 32 MB, removed afterwards). It runs at every connect and before every registry
 * operation that names the registry (VM-451: a per-process cache missed a removed certs.d directory); the script
 * leaves an unchanged `ca.crt` alone.
 *
 * VM-451: the helper runs the node's own image (the container it runs in, by id), not the run image a freshly joined
 * machine does not have yet; only a native install falls back to the run image. The master also names the registry in
 * `image.build` and `registry.test`, so a node that connected before the setting changed installs the CA before it
 * logs in; a login that still fails on the certificate says which file to create ({@link untrustedHint}).
 */
export interface TrustEngine {
  json<T>(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<T>;
}

export interface RegistryTrustOptions {
  engine: TrustEngine;
  /** The master's CA (PEM) the node pinned. */
  ca: string;
  /** Image with `sh` for the helper when the node does not run in a container of its own (the run image). */
  image: string;
  /** The node's own container (its hostname inside Docker); its image runs the helper. Null for a native install. */
  selfContainer?: string | null;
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

/** Where Docker reads a registry's CA from. */
export const DOCKER_CERTS_DIR = '/etc/docker/certs.d';

const UNTRUSTED = /x509:|certificate signed by unknown authority|certificate is not trusted|tls: failed to verify/i;

/**
 * A hint for a Docker error caused by the registry's certificate: which file makes this machine's Docker trust the
 * master's CA. Empty for other errors.
 */
export function untrustedHint(out: string, registry: string): string {
  if (!UNTRUSTED.test(out)) return '';
  return (
    ` — this machine's Docker does not trust the master's CA: save it (GET /bootstrap/ca.pem on the master) as ` +
    `${DOCKER_CERTS_DIR}/${registry}/ca.crt on the machine (no Docker restart needed)`
  );
}

export function registryTrust(opts: RegistryTrustOptions): (host: string) => Promise<void> {
  /** The node container's image id, else the configured image. */
  const helperImage = async (): Promise<string> => {
    if (!opts.selfContainer) return opts.image;
    const self = await opts.engine
      .json<{ Image?: string }>('GET', `/containers/${encodeURIComponent(opts.selfContainer)}/json`)
      .catch(() => null);
    return self?.Image || opts.image;
  };
  return async (host) => {
    if (!HOST_RE.test(host) || host.includes('..')) throw new Error(`not a registry host: ${host.slice(0, 100)}`);
    try {
      await install(host);
    } catch (err) {
      const where = `${opts.certsDir ?? DOCKER_CERTS_DIR}/${host}/ca.crt`;
      throw new Error(`${(err as Error).message}; save the master's CA as ${where} by hand`, { cause: err });
    }
    opts.log?.(`registry ${host}: Docker trusts the master's CA (certs.d)`);
  };

  async function install(host: string): Promise<void> {
    const ca = opts.ca.trim();
    const created = await opts.engine.json<{ Id: string }>('POST', '/containers/create', {
      Image: await helperImage(),
      User: '0:0',
      Entrypoint: ['sh'],
      Cmd: ['-c', SCRIPT, 'sh', host],
      Env: [`CA=${ca}`],
      Labels: { 'vibem.helper': 'registry-trust' },
      HostConfig: {
        Binds: [`${opts.certsDir ?? DOCKER_CERTS_DIR}:/certs`],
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
      await opts.engine.json('DELETE', `/containers/${created.Id}?force=1&v=1`).catch(() => undefined);
    }
  }
}
