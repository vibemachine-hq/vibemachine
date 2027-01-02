import type { SecretVault } from '../secrets/index.js';
import type { FetchLike } from './fetch.js';
import { GiteaProvider } from './gitea.js';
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
