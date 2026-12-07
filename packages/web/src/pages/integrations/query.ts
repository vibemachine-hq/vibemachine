/** The integrations list query (task VM-1037), shared by the Integrations page and the MCP tab's generated rows. */
import { useQuery } from '@tanstack/react-query';
import type { Integration } from '@vibem/shared';
import { api } from '../../lib/api.js';

export const INTEGRATIONS_KEY = ['integrations', 'list'] as const;

export function useIntegrations() {
  return useQuery({
    queryKey: INTEGRATIONS_KEY,
    queryFn: async () => (await api.ops.listIntegrations({ query: { limit: 200 } as never })).items as Integration[],
    staleTime: 10_000,
  });
}
