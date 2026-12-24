/** Page size of each request (the API's maximum). */
const PAGE = 500;

/**
 * Every item of a paged list: one page leaves out the rest without a word (the files the owner attached first, VM-2720;
 * the newest milestones, VM-2707).
 */
export async function allPages<T>(
  load: (page: { limit: number; cursor?: string }) => Promise<{ items: T[]; next_cursor?: string | null }>,
): Promise<T[]> {
  const items: T[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await load({ limit: PAGE, ...(cursor ? { cursor } : {}) });
    items.push(...page.items);
    const next = page.next_cursor ?? undefined;
    // A cursor that does not move (or an empty page) would loop forever: treat it as the end.
    if (!next || next === cursor || page.items.length === 0) return items;
    cursor = next;
  }
}
