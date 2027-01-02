/** Git provider queries shared by Settings › Git, the Repos tab and the new-project dialog (tasks 324, 413). */
import { useQuery } from '@tanstack/react-query';
import type { GitProviderEntry, GitProviderInfo } from '@vibem/shared';
import { api } from '../lib/api.js';

export const GIT_PROVIDER_KEY = ['git', 'provider'] as const;
export const GIT_PROVIDERS_KEY = ['git', 'providers'] as const;

/** Short kind labels for tables and pickers. */
export const PROVIDER_KIND: Record<string, string> = {
  builtin: 'Built-in',
  gitea: 'Gitea',
  forgejo: 'Forgejo',
  github: 'GitHub',
  gitlab: 'GitLab',
  bitbucket: 'Bitbucket',
  none: 'None (remotes only)',
  plugin: 'Plugin',
};

export function useGitProvider() {
  return useQuery({
    queryKey: GIT_PROVIDER_KEY,
    queryFn: () => api.ops.getGitProvider({}) as Promise<GitProviderInfo>,
    staleTime: 60_000,
  });
}

/** Every git host: provider records and git integrations without one (decision 59, task 411, VM-3178). */
export function useGitProviders(enabled = true) {
  return useQuery({
    enabled,
    queryKey: GIT_PROVIDERS_KEY,
    queryFn: async () => (await api.ops.listGitProviders({ query: { limit: 200 } })).items as GitProviderEntry[],
    staleTime: 60_000,
  });
}

/** The hosts a project can be put on: not one that is off or broken; `keep`: the one it has stays listed. */
export const usableHosts = (hosts: readonly GitProviderEntry[], keep?: string | null): GitProviderEntry[] =>
  hosts.filter((g) => !g.error || g.name === keep);
