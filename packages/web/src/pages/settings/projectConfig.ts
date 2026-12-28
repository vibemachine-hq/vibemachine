/** A project's settings document, for the settings page and the pages that read a few of its keys. */
import { useQuery } from '@tanstack/react-query';
import type { ConfigDocument } from '@vibem/shared';
import { api } from '../../lib/api.js';

export const projectConfigKey = (projectId: string) => ['config', 'project', projectId] as const;

export function useProjectConfig(projectId: string) {
  return useQuery({
    queryKey: projectConfigKey(projectId),
    queryFn: () =>
      api.ops.getProjectConfig({
        params: { id: projectId },
        query: { effective: true, explain: true } as never,
      }) as Promise<ConfigDocument>,
  });
}
