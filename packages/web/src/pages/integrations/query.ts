/** The integrations list query (task VM-1037), shared by the Integrations page and the MCP tab's generated rows. */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { Integration, IntegrationTestResult } from '@vibem/shared';
import { api, errorMessage } from '../../lib/api.js';
import { useSharedMutation } from '../../ui/sharedMutation.js';
import { currentTest, type PressedTest } from './model.js';

export const INTEGRATIONS_KEY = ['integrations', 'list'] as const;

export function useIntegrations() {
  return useQuery({
    queryKey: INTEGRATIONS_KEY,
    queryFn: async () => (await api.ops.listIntegrations({ query: { limit: 200 } as never })).items as Integration[],
    staleTime: 10_000,
  });
}

/** The Test button of a stored integration and its result, which goes when `entry` was changed or tested again. */
export function useIntegrationTest(id: string, entry: Integration | undefined) {
  const qc = useQueryClient();
  // The accounts page shows it in its table row and its phone card (VM-3032).
  const test = useSharedMutation(['integrations', id, 'test'], {
    mutationFn: async (at: Omit<PressedTest, 'result'>): Promise<PressedTest> => {
      const result = await (api.ops.testIntegration({ params: { ref: id } }) as Promise<IntegrationTestResult>).catch(
        (err: unknown) => errorMessage(err),
      );
      return { ...at, result };
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: INTEGRATIONS_KEY }),
  });
  return {
    run: () => test.mutate({ version: entry?.version, before: entry?.last_test?.tested_at ?? null }),
    pending: test.isPending,
    result: currentTest(test.answered?.data ?? null, entry),
  };
}
