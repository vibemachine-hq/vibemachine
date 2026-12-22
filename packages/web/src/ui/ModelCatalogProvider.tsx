/**
 * Merges the Claude models the master read from the provider into the pickers' catalog (VM-2218). While the list loads,
 * or when it cannot be read, the pickers show the maintained catalog.
 */
import { mergeModelCatalog, type ProviderModelList } from '@vibem/shared';
import { useQuery } from '@tanstack/react-query';
import { useMemo, type ReactNode } from 'react';
import { api } from '../lib/api.js';
import { ModelCatalogContext } from './modelCatalog.js';

export const PROVIDER_MODELS_KEY = ['provider-models'] as const;

export function ModelCatalogProvider({ enabled = true, children }: { enabled?: boolean; children: ReactNode }) {
  const { data } = useQuery({
    queryKey: PROVIDER_MODELS_KEY,
    queryFn: () => api.ops.getProviderModels() as Promise<ProviderModelList>,
    enabled,
    staleTime: 3_600_000,
  });
  const catalog = useMemo(() => mergeModelCatalog(data?.models ?? []), [data]);
  return <ModelCatalogContext.Provider value={catalog}>{children}</ModelCatalogContext.Provider>;
}
