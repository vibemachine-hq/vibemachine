/**
 * Inbox lists that follow `next_cursor` (task VM-690): one API page holds at most 500 items, and the Inbox, the
 * Dashboard's "Needs you" and the shell counter must see every open item, not the newest page. The API has no total,
 * so a count is the length of the whole paged list (`fields: 'id'` keeps that cheap).
 */
import type { InboxItem } from '@vibem/shared';
import { api } from './api.js';

/** Page size of each request (the API's maximum). */
export const INBOX_PAGE = 500;

export interface InboxList<T> {
  items: T[];
  /** More items exist past `max` (only when a cap was given). */
  more: boolean;
}

/** Every item of an inbox query, newest first, page by page; stops after `max` items (then `more` is true). */
export async function listInboxAll<T = InboxItem>(
  query: Record<string, unknown>,
  max = Number.POSITIVE_INFINITY,
): Promise<InboxList<T>> {
  const items: T[] = [];
  let cursor: string | undefined;
  for (;;) {
    const res = (await api.ops.listInbox({
      query: { ...query, limit: Math.min(INBOX_PAGE, max - items.length), ...(cursor ? { cursor } : {}) } as never,
    })) as { items: T[]; next_cursor?: string | null };
    items.push(...res.items);
    const next = res.next_cursor ?? undefined;
    // A cursor that does not move (or an empty page) would loop forever: treat it as the end.
    if (!next || next === cursor || res.items.length === 0) return { items, more: false };
    if (items.length >= max) return { items, more: true };
    cursor = next;
  }
}

/**
 * Open inbox items per project id (the project header's Needs you and the sidebar badges): every page, not the newest
 * 200 (VM-2065), so the count is what the project's inbox lists.
 */
export async function openInboxByProject(): Promise<Record<string, number>> {
  const { items } = await listInboxAll<Pick<InboxItem, 'id' | 'project_id'>>({
    status: 'open',
    fields: 'id,project_id',
  });
  const out: Record<string, number> = {};
  for (const i of items) if (i.project_id) out[i.project_id] = (out[i.project_id] ?? 0) + 1;
  return out;
}
