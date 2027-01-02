import type { SecretVault } from '../secrets/index.js';
import type { FetchLike } from './fetch.js';
import { GiteaProvider } from './gitea.js';
import { GitHubProvider } from './github.js';
import { GitLabProvider } from './gitlab.js';
import { NoGitProvider, type GitProvider } from './provider.js';

/** Git provider part of the master environment (see `loadEnv`). */
export interface GitProviderEnv {
  gitProvider: string;
  giteaUrl: string | undefined;
  giteaOwner: string | undefined;
  /** Vault secret holding the Gitea admin token. */
  giteaTokenSecret: string;
}

/** Builds the configured provider; the Gitea admin token is read from the vault on every call. */
export function createGitProvider(
  env: GitProviderEnv,
  vault: Pick<SecretVault, 'reveal'> | undefined,
  opts: { fetch?: FetchLike } = {},
): GitProvider {
  if (env.gitProvider !== 'gitea' || !env.giteaUrl) return new NoGitProvider();
  return new GiteaProvider({
    url: env.giteaUrl,
    owner: env.giteaOwner,
    token: () => {
      if (!vault) return undefined;
      try {
        return vault.reveal(env.giteaTokenSecret);
      } catch {
        return undefined;
      }
    },
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
  });
}

/** An added GitHub or GitLab instance (task VM-16): web URL, owner, and the vault secret holding its token. */
export interface HostedProviderConfig {
  kind: 'github' | 'gitlab';
  url: string;
  owner: string | null;
  tokenSecret: string | null;
  /** The provider record's name (VM-1159: its integration row may carry GitHub App auth). */
  name?: string;
}

/** Builds a GitHub or GitLab provider; its token is read from the vault on every call. */
export function createHostedProvider(
  cfg: HostedProviderConfig,
  vault: Pick<SecretVault, 'reveal'> | undefined,
  opts: { fetch?: FetchLike } = {},
): GitProvider {
  const token = () => {
    if (!vault || !cfg.tokenSecret) return undefined;
    try {
      return vault.reveal(cfg.tokenSecret);
    } catch {
      return undefined;
    }
  };
  const common = {
    url: cfg.url,
    token,
    ...(cfg.owner ? { owner: cfg.owner } : {}),
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
  };
  return cfg.kind === 'github' ? new GitHubProvider(common) : new GitLabProvider(common);
}
