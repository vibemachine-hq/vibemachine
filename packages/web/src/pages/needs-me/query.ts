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
/** The queue's count: `undefined` while loading, `null` when the read failed without an earlier answer (VM-2086). */
export function useNeedsMeCount(enabled = true): number | null | undefined {
  const q = useNeedsMe(enabled);
  return q.data ? q.data.count : q.isError ? null : undefined;
}
