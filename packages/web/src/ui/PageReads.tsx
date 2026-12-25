/**
 * The reads of a whole page (VM-2738): when every one of them failed, the page says so once at its top instead of once
 * per card. A single failed read stays in its card (`LoadError`), a failed refresh is `PageRefreshError`'s.
 */
import { notifyManager, useQueryClient, type Query, type QueryKey } from '@tanstack/react-query';
import { useCallback, useRef, useSyncExternalStore, type ReactNode } from 'react';
import { LoadError } from './kit.js';

/**
 * A read that failed and has nothing to show. It stays one while it is asked again (`error` is then null), so the
 * page's line does not give way to a page of "Loading…" on every retry.
 */
const unread = (q: Query) => q.state.data === undefined && q.state.errorUpdateCount > 0;

/**
 * The page's content, or one {@link LoadError} while all mounted queries whose key starts with one of `keys` failed
 * without data. The content stays mounted, hidden: its queries keep polling and Retry asks all of them again.
 */
export function PageReads({
  what,
  keys,
  children,
}: {
  /** `the usage`, … */
  what: string;
  keys: readonly QueryKey[];
  children: ReactNode;
}) {
  const client = useQueryClient();
  const cache = client.getQueryCache();
  const subscribe = useCallback((changed: () => void) => cache.subscribe(notifyManager.batchCalls(changed)), [cache]);
  // "active" leaves out a disabled query, which says nothing about the page.
  const reads = (type: 'active' | 'all') => [...new Set(keys.flatMap((queryKey) => cache.findAll({ queryKey, type })))];
  const failedOf = (type: 'active' | 'all') => {
    const all = reads(type);
    return all.length > 0 && all.every(unread);
  };
  const errorOf = (type: 'active' | 'all') => reads(type).find((q) => q.state.error !== null)?.state.error ?? null;
  const fetchingOf = (type: 'active' | 'all') => reads(type).some((q) => q.state.fetchStatus === 'fetching');
  // No query is observed ("active") in a server render, which the component tests use.
  const failed = useSyncExternalStore(
    subscribe,
    () => failedOf('active'),
    () => failedOf('all'),
  );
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
  // The reason of the last failure while the reads are out again.
  const last = useRef<Error | null>(null);
  if (error) last.current = error;
  return (
    <>
      {failed ? (
        <LoadError
          what={what}
          error={error ?? last.current}
          retrying={retrying}
          onRetry={() => {
            for (const q of reads('active')) void client.refetchQueries({ queryKey: q.queryKey, exact: true });
          }}
        />
      ) : null}
      <div className={failed ? 'hidden' : 'contents'}>{children}</div>
    </>
  );
}
