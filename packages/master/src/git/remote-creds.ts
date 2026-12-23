/**
 * Credentials of generic remotes (SPEC §17.33, task 332): a repo whose remote is not on the git provider names a vault
 * secret (`repo.credential`) holding `user:password` or a bare token. The master hands them to the run's node only,
 * in the session env under {@link REMOTE_CREDS_ENV}; the node strips that variable before the container starts, so
 * runs never see a credential that has no read-only variant. The node scopes each one to its repo's remote.
 */
import type { Repo } from '@vibem/shared';
import type { SecretVault } from '../secrets/vault.js';

/** Session env variable with the per-repo remote credentials (JSON {@link RemoteCredential}[]); node-only. */
export const REMOTE_CREDS_ENV = 'VIBEM_GIT_REMOTE_CREDS';

/** Username sent with a bare token (GitHub, GitLab, Forgejo and Gitea accept any username with a token). */
export const TOKEN_USERNAME = 'git';

export interface RemoteCredential {
  /** Repo name in the project. */
  repo: string;
  /** The repo's remote URL (the node only uses the credential for it). */
  remote: string;
  username: string;
  password: string;
}

/** `user:password` → both; a value without `:` (or with an empty user) is a bare token. */
export function parseCredential(value: string): { username: string; password: string } {
  const v = value.trim();
  const i = v.indexOf(':');
  if (i > 0 && !/[\s/@]/.test(v.slice(0, i))) return { username: v.slice(0, i), password: v.slice(i + 1) };
  return { username: TOKEN_USERNAME, password: v };
}

/**
 * What the master authenticates with at an http(s) repo's remote (SPEC §4.2): the repo's own secret, else the project
 * provider's credential when the repo has `provider_access`, else nothing (anonymous). Every reader of a repo's remote
 * goes through here; `reveal` returns null for a secret that should count as absent.
 */
export async function repoCredential(
  repo: Pick<Repo, 'credential' | 'provider_access'>,
  from: {
    reveal: (name: string) => string | null;
    provider: () => Promise<{ username: string; password: string } | null | undefined> | undefined;
  },
): Promise<{ username: string; password: string } | null> {
  const own = repo.credential ? from.reveal(repo.credential) : null;
  if (own !== null) return parseCredential(own);
  return repo.provider_access ? ((await from.provider()) ?? null) : null;
}

/**
 * Session env with the credentials of the project's http(s) repos that name one. Unreadable or missing secrets are
 * skipped and reported through `onError` (the node then fetches anonymously and its push fails with git's message).
 */
export function remoteCredentialsEnv(
  repos: readonly Repo[],
  vault: Pick<SecretVault, 'reveal'>,
  onError?: (repo: string, message: string) => void,
): Record<string, string> {
  const creds: RemoteCredential[] = [];
  for (const repo of repos) {
    if (!repo.credential || !/^https?:\/\//i.test(repo.remote)) continue;
    try {
      creds.push({ repo: repo.name, remote: repo.remote, ...parseCredential(vault.reveal(repo.credential)) });
    } catch (err) {
      onError?.(repo.name, err instanceof Error ? err.message : String(err));
    }
  }
  return creds.length ? { [REMOTE_CREDS_ENV]: JSON.stringify(creds) } : {};
}
