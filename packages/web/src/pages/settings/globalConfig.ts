/** The global settings document, for the settings page and the pages that read a few of its keys. */
import { useQuery } from '@tanstack/react-query';
import { type ConfigDocument } from '@vibem/shared';
import { api } from '../../lib/api.js';

export const GLOBAL_CONFIG_KEY = ['config', 'global', 'explain'] as const;

export function useGlobalConfigExplain() {
  return useQuery({
    queryKey: GLOBAL_CONFIG_KEY,
    queryFn: () => api.ops.getConfig({ query: { effective: true, explain: true } as never }) as Promise<ConfigDocument>,
  });
}
