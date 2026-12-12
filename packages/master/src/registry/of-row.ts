/**
 * The registry an integration row stands for (Settings v2, VM-1694): the row the `registry` role names, as the
 * `registry.*` setting it means. One mapping for the legacy bridge (a role the owner set goes back to `registry.*`,
 * VM-819) and — once `registry.*` is dropped (VM-1695) — for {@link RegistryService} reading the role itself.
 *
 * - no row (the role is null) → `none`;
 * - the built-in row (`vibemachine`, source builtin) → `builtin`;
 * - a Gitea git provider's row → `gitea` with that provider;
 * - a GitLab row with the registry kind → `external` at its registry (`settings.registry_url`, else
 *   registry.gitlab.com), the group's images project as the namespace, the git token (VM-837);
 * - any other row with the registry kind and a URL → `external` with its URL, login, secret, namespace and pull secret;
 * - anything else (no registry kind, no URL, a GitLab without a known registry) → undefined: not a registry.
 */
import type { Config } from '@vibem/shared';
import type { IntegrationRow } from '../db/repositories/integrations.js';
import { gitlabRegistryNamespace, gitlabRegistryOrigin } from '../git/gitlab-registry.js';

export type RegistryRow = Pick<
  IntegrationRow,
  'source' | 'provider' | 'migrated_table' | 'migrated_key' | 'kinds' | 'url' | 'auth' | 'settings'
>;

/** The part of `registry.*` a row decides (absent keys keep their defaults). */
export type RegistryOfRow = Pick<Config['registry'], 'kind'> & Partial<Config['registry']>;

export function registryOfRow(row: RegistryRow | null): RegistryOfRow | undefined {
  if (row === null) return { kind: 'none' };
  if (row.source === 'builtin' && row.provider === 'vibemachine') return { kind: 'builtin' };
  if (row.migrated_table === 'git_providers' && row.provider === 'gitea') {
    return { kind: 'gitea', provider: row.migrated_key };
  }
  const pull = row.auth.extra.pull_secret ? { pull_secret: row.auth.extra.pull_secret } : {};
  if (row.provider === 'gitlab' && row.kinds.includes('registry')) {
    const url = gitlabRegistryOrigin(row);
    if (!url) return undefined;
    return {
      kind: 'external',
      url,
      username: row.auth.username ?? 'vibemachine',
      secret: row.auth.secret ?? null,
      namespace: gitlabRegistryNamespace(row),
      ...pull,
    };
  }
  if (row.kinds.includes('registry') && row.url) {
    return {
      kind: 'external',
      url: row.url,
      username: row.auth.username ?? null,
      secret: row.auth.secret ?? null,
      namespace: typeof row.settings.namespace === 'string' ? row.settings.namespace : null,
      ...pull,
    };
  }
  return undefined;
}
