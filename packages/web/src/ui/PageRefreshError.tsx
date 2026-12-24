/**
 * One line for a whole page of queries (VM-2910): cards keep the data of an earlier load when a background refresh
 * fails, and the page says so once instead of once per card.
 */
import { notifyManager, useQueryClient, type Query, type QueryKey } from '@tanstack/react-query';
import { useCallback, useSyncExternalStore } from 'react';
import { RefreshError } from './kit.js';

/** Whether a query's last refresh failed while it still has the data of an earlier load. */
const failedRefresh = (q: Query) => q.state.error !== null && q.state.data !== undefined;

/**
 * {@link RefreshError} of the page's mounted queries whose key starts with one of `keys`; Retry asks all that failed
 * again. A query without data is not counted: its card shows the error itself (`errorWithoutData`).
 */
export function PageRefreshError({ what = 'this page', keys }: { what?: string; keys: readonly QueryKey[] }) {
  const client = useQueryClient();
  const cache = client.getQueryCache();
  // Batched like TanStack's useIsFetching: the cache also tells of queries built while another component renders.
  const subscribe = useCallback((changed: () => void) => cache.subscribe(notifyManager.batchCalls(changed)), [cache]);
  const failed = (type: 'active' | 'all') => [
    ...new Set(keys.flatMap((queryKey) => cache.findAll({ queryKey, type, predicate: failedRefresh }))),
  ];
  const errorOf = (type: 'active' | 'all') => failed(type)[0]?.state.error ?? null;
  const fetchingOf = (type: 'active' | 'all') => failed(type).some((q) => q.state.fetchStatus === 'fetching');
  // No query is observed ("active") in a server render, which the component tests use.
  const error = useSyncExternalStore(
    subscribe,
    () => errorOf('active'),
    () => errorOf('all'),
  );
  const retrying = useSyncExternalStore(
    subscribe,
    () => fetchingOf('active'),
    () => fetchingOf('all'),
  );
  return (
    <RefreshError
      what={what}
      error={error}
      retrying={retrying}
      onRetry={() => {
        for (const q of failed('active')) void client.refetchQueries({ queryKey: q.queryKey, exact: true });
      }}
    />
  );
}
