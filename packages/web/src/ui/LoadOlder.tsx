/**
 * Paged newest-first lists (VM-2537): the end of the loaded rows says how many of them there are and loads the older
 * ones, instead of ending at the page size without a word.
 */
import type { InfiniteData } from '@tanstack/react-query';
import { errorMessage } from '../lib/api.js';
import { Button } from '../pages/controls.js';
import { ErrorLine } from './kit.js';

export type ListPage<T> = { items: T[]; next_cursor?: string | null };
export type ListPages<T> = InfiniteData<ListPage<T>, unknown>;

export const nextCursor = (last: ListPage<unknown>): string | undefined => last.next_cursor ?? undefined;

/** The loaded rows of every page. */
export const pageItems = <T,>(data: ListPages<T> | undefined): T[] => data?.pages.flatMap((p) => p.items) ?? [];

/** The query for a `QueryRefreshError`: a failed older page is told by {@link LoadOlder}, not as a failed refresh. */
export const refreshOf = <Q extends { error: unknown; isFetchNextPageError: boolean }>(q: Q): Q =>
  q.isFetchNextPageError ? { ...q, error: null } : q;

/** `Showing 200 of 236 jobs`, without a total `Showing the newest 200 jobs`. */
export function shownText(shown: number, what: string, total?: number): string {
  return total === undefined ? `Showing the newest ${shown} ${what}` : `Showing ${shown} of ${total} ${what}`;
}

/** Nothing once everything is loaded. */
export function LoadOlder({
  q,
  shown,
  what,
  total,
  className = '',
}: {
  q: {
    hasNextPage: boolean;
    isFetchingNextPage: boolean;
    isFetchNextPageError: boolean;
    error: unknown;
    fetchNextPage: () => unknown;
  };
  shown: number;
  /** The rows, in plural: `jobs`. */
  what: string;
  /** How many there are, when known. */
  total?: number | undefined;
  className?: string;
}) {
  if (!q.hasNextPage) return null;
  return (
    <div className={`flex flex-col items-center gap-1.5 ${className}`} data-testid="load-older">
      {q.isFetchNextPageError ? (
        <ErrorLine className="text-[12px]">{`Could not load older ${what}: ${errorMessage(q.error)}`}</ErrorLine>
      ) : null}
      <span className="text-[12px] text-tx3">{shownText(shown, what, total)}</span>
      <Button onClick={() => void q.fetchNextPage()} disabled={q.isFetchingNextPage}>
        {q.isFetchingNextPage ? 'Loading…' : 'Load older'}
      </Button>
    </div>
  );
}
