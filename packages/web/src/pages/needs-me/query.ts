/** The 'Needs me' queue query (task VM-1752), apart from the page so the shell's badge does not load the page. */
import type { NeedsMeList } from '@vibem/shared';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../lib/api.js';
import { needsMeKey } from './model.js';

/** The queue; live inbox and chat request events refresh it (lib/events domainsOf), a minute's poll as a fallback. */
export function useNeedsMe(enabled = true) {
  return useQuery({
    queryKey: needsMeKey,
    queryFn: () => api.ops.getNeedsMe({}) as Promise<NeedsMeList>,
    enabled,
    refetchInterval: 60_000,
  });
}

/** The nav badge: how many owner actions wait. */
export function useNeedsMeCount(enabled = true): number | undefined {
  return useNeedsMe(enabled).data?.count;
}
