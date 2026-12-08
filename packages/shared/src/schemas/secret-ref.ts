// External secret ref parsing (task VM-852), kept free of heavy imports: the node entry (`@vibem/shared/node`,
// VM-762) loads it through node-mounts.ts.

/**
 * An external secret ref (SPEC §17.44.4, task VM-852): `<integration>:<mount>/<path>#<key>` names key `<key>` of the
 * KV v2 secret `<path>` under mount `<mount>` of a `secrets` integration (HashiCorp Vault), e.g.
 * `vault-main:kv/vibem/github#token`. The integration name has no spaces, `/` or `#`; the last `:` before the first
 * `/` ends it. Resolved by the master at use time, never stored as a value.
 */
export const EXTERNAL_SECRET_REF_PATTERN =
  /^([^\s/#]{1,64}):([A-Za-z0-9_.-]{1,128})\/([A-Za-z0-9_.@=+-]+(?:\/[A-Za-z0-9_.@=+-]+)*)#([A-Za-z0-9_.@=+-]{1,256})$/;

export interface ExternalSecretRefParts {
  integration: string;
  mount: string;
  path: string;
  key: string;
}

/** The parts of an external secret ref; null for a plain vault secret name or anything malformed. */
export function parseExternalSecretRef(ref: string): ExternalSecretRefParts | null {
  if (ref.length > 600) return null;
  const m = EXTERNAL_SECRET_REF_PATTERN.exec(ref);
  if (!m) return null;
  const [, integration, mount, path, key] = m as unknown as [string, string, string, string, string];
  if (path.split('/').some((seg) => seg === '.' || seg === '..')) return null;
  return { integration, mount, path, key };
}
