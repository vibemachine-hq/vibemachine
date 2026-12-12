/**
 * The `registry` facet of integration adapters (SPEC §17.44.3, task VM-834): where an integration's images live, the
 * Docker login nodes and runs use, and the catalog the master reads and cleans up — today's {@link RegistryCatalog}
 * (OCI distribution API) bound to the integration's origin and credentials. The `oci` adapter, the Gitea/Forgejo
 * packages and the built-in registry all build their facet here; they differ only in where the namespace, the
 * username and the secrets come from.
 */
import type { IntegrationConfig, RegistryFacet, RegistryLogin, RegistryLoginUse } from '@vibem/shared';
import type { RegistryTokens } from './builtin/auth.js';
import { CatalogError, type CatalogTarget, type RegistryCatalog } from './catalog.js';

/** Login name of master-minted built-in registry tokens (the registry ignores it). */
export const BUILTIN_USERNAME = 'vibem';

/**
 * The login name that goes with a built-in registry token sent to nodes (task VM-532): `vibem` with zero to two `-`
 * so that the node's `X-Registry-Auth` JSON (`{username, password, serveraddress}`) is a multiple of 3 bytes long.
 * Nodes before the VM-532 fix encode that header as unpadded base64url, which dockerd's padded decoder rejects in two
 * of three lengths — the pull then goes out anonymously ("no basic auth credentials"). Base64 of a multiple of 3
 * bytes has no padding, so the N-1 node's header decodes too (a node update runs in the old node). The registry
 * ignores the username.
 */
export function builtinUsername(registry: string, password: string): string {
  const base = JSON.stringify({ username: BUILTIN_USERNAME, password, serveraddress: registry }).length;
  return BUILTIN_USERNAME + '-'.repeat((3 - (base % 3)) % 3);
}

/** `host[:port]` and origin of an integration URL; a `CatalogError` when it has none or it is not http(s). */
export function registryAddress(url: string | null): { host: string; origin: string } {
  let u: URL;
  try {
    u = new URL(url ?? '');
  } catch {
    throw new CatalogError('failed', 'the registry integration has no URL');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new CatalogError('failed', `the registry URL must be http(s), not ${u.protocol}`);
  }
  return { host: u.host, origin: u.origin };
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** A facet from its parts: the catalog calls go to `catalog` with the master's own credentials (`target`). */
export function catalogFacet(parts: {
  host: string;
  origin: string;
  namespace: string | null;
  login(use: RegistryLoginUse): RegistryLogin;
  catalog: RegistryCatalog;
  /** The master's credentials for catalog reads and deletes (read when a call is made: rotations apply). */
  target: () => CatalogTarget;
}): RegistryFacet {
  const { catalog, target } = parts;
  return {
    host: parts.host,
    origin: parts.origin,
    namespace: parts.namespace,
    login: parts.login,
    repositories: (prefix) => catalog.repositories(target(), prefix),
    tags: (name) => catalog.tags(target(), name),
    manifest: (name, tag) => catalog.manifest(target(), name, tag),
    remove: (name, digest) => catalog.remove(target(), name, digest),
  };
}

/**
 * The facet of a registry reached with a username and a secret (`oci`, `gitea`/`forgejo` packages): pushes log in
 * with the write secret, pulls only (`pullOnly`) with the read-only `pull_secret` or anonymously, and the master reads
 * the catalog with the write secret. `secret`/`pullSecret` are read on every call (a vault-backed config sees
 * rotations).
 */
export function credentialFacet(
  cfg: IntegrationConfig,
  opts: {
    catalog: RegistryCatalog;
    namespace: string | null;
    username: () => string | null;
    secret: () => string | null;
    /** Login name of the read-only credential (a Harbor pull robot); default `username`. */
    pullUsername?: () => string | null;
  },
  /** The host images are named by when it differs from the API's (Docker Hub: `docker.io`). */
  imageHost?: string,
): RegistryFacet {
  const { host: apiHost, origin } = registryAddress(cfg.url);
  const host = imageHost ?? apiHost;
  const pullSecret = () => str(cfg.auth.extra.pull_secret);
  const creds = (): CatalogTarget => {
    const secret = opts.secret();
    return { origin, username: secret ? (opts.username() ?? '') : null, password: secret };
  };
  return catalogFacet({
    host,
    origin,
    namespace: opts.namespace,
    catalog: opts.catalog,
    target: creds,
    login(use) {
      if (use.pullOnly) {
        const pull = pullSecret();
        return pull
          ? { username: (opts.pullUsername ?? opts.username)(), password: pull }
          : { username: null, password: null };
      }
      if (cfg.auth.method === 'none') return { username: null, password: null };
      const secret = opts.secret();
      if (!secret) throw new CatalogError('unauthorized', `the registry integration ${cfg.name} has no secret`);
      return { username: opts.username(), password: secret };
    },
  });
}

/** The `oci` adapter's facet: namespace from `settings.namespace`, login `auth.username` + the secret. */
export function ociRegistryFacet(cfg: IntegrationConfig, catalog: RegistryCatalog): RegistryFacet {
  return credentialFacet(cfg, {
    catalog,
    namespace: str(cfg.settings.namespace),
    username: () => cfg.auth.username,
    secret: () => cfg.auth.secret,
  });
}

/**
 * The Gitea/Forgejo packages facet (§17.44.8 migration): images under the git owner unless `registry_namespace`
 * says otherwise, logged in as `auth.username` (else the owner) with the registry secret `extra.registry` when it
 * differs from the git token, else the git token itself.
 */
export function giteaRegistryFacet(cfg: IntegrationConfig, catalog: RegistryCatalog): RegistryFacet {
  const owner = str(cfg.settings.owner);
  return credentialFacet(cfg, {
    catalog,
    namespace: str(cfg.settings.registry_namespace) ?? owner,
    username: () => cfg.auth.username ?? owner,
    secret: () => str(cfg.auth.extra.registry) ?? cfg.auth.secret,
  });
}

/** What the built-in registry's facet needs from the master (task VM-292). */
export interface BuiltinRegistryDeps {
  tokens: Pick<RegistryTokens, 'mint'>;
  /** `host:port` nodes reach the master's registry by when the integration has no URL; null = unknown. */
  host(): string | null;
  /** The catalog over the master's in-process fetch (it adds a short-lived master token of its own). */
  catalog: RegistryCatalog;
  /** The in-process origin that catalog answers on. */
  origin: string;
}

/** Namespace of the built-in registry when none is set. */
export const BUILTIN_NAMESPACE = 'vibemachine';

/**
 * The built-in registry's facet (the `vibemachine` adapter): no stored credential — every login is a token the master
 * signs for the asked repositories (pull + push, or pull only) and lifetime; the catalog is read in process.
 * `cfg.url` overrides the address nodes use (the built-in row's URL), `settings.namespace` the namespace.
 */
export function builtinRegistryFacet(cfg: IntegrationConfig, deps: BuiltinRegistryDeps): RegistryFacet {
  const host = cfg.url ? registryAddress(cfg.url).host : deps.host();
  if (!host) {
    throw new CatalogError(
      'failed',
      'the address of the built-in registry is unknown: set the URL of its integration (Integrations › builtin) to https://<master host>:<port>',
    );
  }
  const namespace = str(cfg.settings.namespace) ?? BUILTIN_NAMESPACE;
  return catalogFacet({
    host,
    origin: deps.origin,
    namespace,
    catalog: deps.catalog,
    target: () => ({ origin: deps.origin, username: null, password: null }),
    login(use) {
      const password = deps.tokens.mint({
        sub: use.sub,
        repos: use.repos.map((r) => `${namespace}/${r}`.toLowerCase()),
        actions: use.pullOnly ? ['pull'] : ['pull', 'push'],
        ttlMs: use.ttlMs,
      });
      return { username: builtinUsername(host, password), password };
    },
  });
}

/** The facet with its catalog calls sent to `catalog` instead (a test master's fake registry). */
export function withCatalog(
  facet: RegistryFacet,
  catalog: RegistryCatalog,
  target: () => CatalogTarget,
): RegistryFacet {
  return catalogFacet({ ...facet, login: (use) => facet.login(use), catalog, target });
}
