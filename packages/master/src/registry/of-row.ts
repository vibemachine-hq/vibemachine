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
 * - a GHCR row, or a github.com row with the registry kind → `external` at ghcr.io, the images' owner as the namespace
 *   and, without a login name, as the login (VM-2393); not with a GitHub App: GHCR takes no installation tokens, and
 *   the row's secret is the App's private key, which must not leave the master;
 * - a Docker Hub row → `external` at Docker Hub, the namespace (default the Docker ID); a Harbor row its project;
 * - a Forgejo's (or an added Gitea's) row → `external` at its URL, the packages' owner and token;
 * - any other row with the registry kind and a URL → `external` with its URL, login, secret, namespace and pull secret;
 * - anything else (no registry kind, no URL, a GitLab without a known registry) → undefined: not a registry
 *   ({@link registryRowProblem} says why).
 */
import type { RegistryKind } from '@vibem/shared';
import type { IntegrationRow } from '../db/repositories/integrations.js';
import { gitlabRegistryNamespace, gitlabRegistryOrigin } from '../git/gitlab-registry.js';
import { DOCKERHUB_REGISTRY, dockerhubNamespace } from './dockerhub-adapter.js';
import { GHCR_ORIGIN, ghcrOwner } from './ghcr-adapter.js';
import { harborProject } from './harbor-adapter.js';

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

/** github.com (or no URL): the only GitHub whose images live on ghcr.io. */
function isGithubCom(url: string | null): boolean {
  if (!url) return true;
  try {
    return ['github.com', 'www.github.com'].includes(new URL(url).hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** Why a row with the registry kind cannot be a registry, naming what to set; null = it can. */
export function registryRowProblem(row: RegistryRow): string | null {
  const r = registryOfRow(row);
  if (!r) {
    if (row.provider === 'github' && row.auth.method === 'app') {
      return 'signs in as a GitHub App, which GHCR does not accept: add a GitHub Container Registry integration with a classic personal token';
    }
    if (row.provider === 'github')
      return 'is no github.com: only github.com has a registry VibeMachine knows (ghcr.io)';
    if (row.provider === 'gitlab') return 'has no registry address: set settings.registry_url';
    return 'is no container registry with an address';
  }
  if (r.kind !== 'external') return null;
  if (!r.namespace)
    return `has no namespace for the images: set settings.${NAMESPACE_SETTING[row.provider] ?? 'namespace'}`;
  if (!r.username) return 'has no username for the login';
  return null;
}

/** The setting that names where a provider's images live. */
const NAMESPACE_SETTING: Readonly<Record<string, string>> = {
  github: 'owner',
  ghcr: 'owner',
  harbor: 'project',
  gitlab: 'registry_namespace',
  gitea: 'registry_namespace',
  forgejo: 'registry_namespace',
};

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
  if (!row.kinds.includes('registry')) return undefined;
  const external = {
    kind: 'external' as const,
    provider: null,
    username: row.auth.username ?? null,
    secret: row.auth.secret ?? null,
    pull_secret,
  };
  if (row.provider === 'ghcr' || row.provider === 'github') {
    if (row.provider === 'github' && (row.auth.method === 'app' || !isGithubCom(row.url))) return undefined;
    const namespace = ghcrOwner(row);
    // GHCR checks the token, not the name.
    return { ...external, url: GHCR_ORIGIN, namespace, username: external.username ?? namespace };
  }
  if (row.provider === 'dockerhub') {
    return { ...external, url: DOCKERHUB_REGISTRY, namespace: dockerhubNamespace(row) };
  }
  if (!row.url) return undefined;
  if (row.provider === 'harbor') return { ...external, url: row.url, namespace: harborProject(row) };
  if (row.provider === 'forgejo' || row.provider === 'gitea') {
    const owner = str(row.settings.owner);
    return {
      ...external,
      url: row.url,
      namespace: str(row.settings.registry_namespace) ?? str(row.settings.namespace) ?? owner,
      username: external.username ?? owner,
      secret: str(row.auth.extra.registry) ?? external.secret,
    };
  }
  return { ...external, url: row.url, namespace: str(row.settings.namespace) };
}
