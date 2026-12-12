/**
 * The registry an integration row stands for (Settings v2, VM-1694/VM-1695): the row the `registry` role names, as the
 * registry setting {@link RegistryService} resolves (the retired `registry.*` keys, which the data migration
 * `registry-migration.ts` moved onto the rows).
 *
 * - no row (the role is null) → `none`;
 * - a `vibemachine` row with the registry kind (the built-in row; a project's own built-in address or namespace) →
 *   `builtin`, its URL the address nodes reach it by, `settings.namespace` the namespace;
 * - a Gitea git provider's row → `gitea` with that provider; its registry values beside the git ones:
 *   `settings.registry_namespace`, the login `auth.username`, the registry token `auth.extra.registry` (the git token
 *   otherwise), the pull token `auth.extra.pull_secret`;
 * - a Gitea registry row of its own (`settings.git_provider`, a project's own login on a Gitea's Packages) → `gitea`
 *   with its namespace, login and token;
 * - a GitLab row with the registry kind → `external` at its registry (`settings.registry_url`, else
 *   registry.gitlab.com), the group's images project as the namespace, the git token (VM-837);
 * - any other row with the registry kind and a URL → `external` with its URL, login, secret, namespace and pull secret;
 * - anything else (no registry kind, no URL, a GitLab without a known registry) → undefined: not a registry.
 */
import type { RegistryKind } from '@vibem/shared';
import type { IntegrationRow } from '../db/repositories/integrations.js';
import { gitlabRegistryNamespace, gitlabRegistryOrigin } from '../git/gitlab-registry.js';

export type RegistryRow = Pick<
  IntegrationRow,
  'source' | 'provider' | 'migrated_table' | 'migrated_key' | 'kinds' | 'url' | 'auth' | 'settings'
>;

/** The registry setting a row means (null = the kind's default: the provider's owner, the token's user, …). */
export interface RegistrySetting {
  kind: RegistryKind;
  /** Kind gitea: the git provider whose Packages registry it is; null = the default provider. */
  provider: string | null;
  url: string | null;
  namespace: string | null;
  username: string | null;
  /** Vault secret with the registry token (packages read/write). */
  secret: string | null;
  /** Vault secret with a read-only token for pulls; null = anonymous pulls. */
  pull_secret: string | null;
}

export const NO_REGISTRY: RegistrySetting = {
  kind: 'none',
  provider: null,
  url: null,
  namespace: null,
  username: null,
  secret: null,
  pull_secret: null,
};

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null);

export function registryOfRow(row: RegistryRow | null): RegistrySetting | undefined {
  if (row === null) return NO_REGISTRY;
  const pull_secret = str(row.auth.extra.pull_secret);
  if (row.provider === 'vibemachine' && row.kinds.includes('registry')) {
    return { ...NO_REGISTRY, kind: 'builtin', url: row.url, namespace: str(row.settings.namespace) };
  }
  if (row.migrated_table === 'git_providers' && row.provider === 'gitea') {
    return {
      kind: 'gitea',
      provider: row.migrated_key,
      url: null,
      namespace: str(row.settings.registry_namespace),
      username: row.auth.username,
      secret: str(row.auth.extra.registry),
      pull_secret,
    };
  }
  if (row.provider === 'gitea' && row.kinds.includes('registry') && str(row.settings.git_provider)) {
    return {
      kind: 'gitea',
      provider: str(row.settings.git_provider),
      url: null,
      namespace: str(row.settings.namespace),
      username: row.auth.username,
      secret: row.auth.secret,
      pull_secret,
    };
  }
  if (row.provider === 'gitlab' && row.kinds.includes('registry')) {
    const url = gitlabRegistryOrigin(row);
    if (!url) return undefined;
    return {
      kind: 'external',
      provider: null,
      url,
      username: row.auth.username ?? 'vibemachine',
      secret: row.auth.secret ?? null,
      namespace: gitlabRegistryNamespace(row),
      pull_secret,
    };
  }
  if (row.kinds.includes('registry') && row.url) {
    return {
      kind: 'external',
      provider: null,
      url: row.url,
      username: row.auth.username ?? null,
      secret: row.auth.secret ?? null,
      namespace: str(row.settings.namespace),
      pull_secret,
    };
  }
  return undefined;
}
