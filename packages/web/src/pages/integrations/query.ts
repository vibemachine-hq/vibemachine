/** The integrations list query (task VM-1037), shared by the Integrations page and the MCP tab's generated rows. */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Integration, IntegrationTestResult } from '@vibem/shared';
import { useState } from 'react';
import { api, errorMessage } from '../../lib/api.js';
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
  const [pressed, setPressed] = useState<PressedTest | null>(null);
  const test = useMutation({
    mutationFn: async (at: Omit<PressedTest, 'result'>) => {
      const result = await (api.ops.testIntegration({ params: { ref: id } }) as Promise<IntegrationTestResult>).catch(
        (err: unknown) => errorMessage(err),
      );
      setPressed({ ...at, result });
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: INTEGRATIONS_KEY }),
  });
  return {
    run: () => test.mutate({ version: entry?.version, before: entry?.last_test?.tested_at ?? null }),
    pending: test.isPending,
    result: currentTest(pressed, entry),
  };
}
