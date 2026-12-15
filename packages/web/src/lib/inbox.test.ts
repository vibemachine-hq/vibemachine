import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from './api.js';
import { INBOX_PAGE, listInboxAll, openInboxByProject } from './inbox.js';

/** A fake `listInbox` over `total` items (ids 0…total-1, newest first) paging by an index cursor. */
function fakeInbox(total: number) {
  return vi.spyOn(api.ops, 'listInbox').mockImplementation((async (args: {
    query: { limit: number; cursor?: string };
  }) => {
    const start = args.query.cursor ? Number(args.query.cursor) : 0;
    const end = Math.min(total, start + args.query.limit);
    const items = Array.from({ length: end - start }, (_, i) => ({ id: String(start + i) }));
    return { items, next_cursor: end < total ? String(end) : null };
  }) as never);
}

describe('listInboxAll (VM-690)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('follows next_cursor over a list longer than one page', async () => {
    const spy = fakeInbox(INBOX_PAGE * 2 + 71);
    const res = await listInboxAll<{ id: string }>({ status: 'open' });
    expect(res.items).toHaveLength(INBOX_PAGE * 2 + 71);
    expect(res.items.at(-1)?.id).toBe(String(INBOX_PAGE * 2 + 70));
    expect(res.more).toBe(false);
    expect(spy).toHaveBeenCalledTimes(3);
    expect(spy.mock.calls[1]?.[0]).toMatchObject({ query: { status: 'open', limit: INBOX_PAGE, cursor: '500' } });
  });

  it('stops at the cap and says there is more', async () => {
    fakeInbox(271);
    const res = await listInboxAll<{ id: string }>({ status: 'answered' }, 200);
    expect(res.items).toHaveLength(200);
    expect(res.more).toBe(true);
    const all = await listInboxAll<{ id: string }>({ status: 'answered' }, 300);
    expect(all).toMatchObject({ more: false });
    expect(all.items).toHaveLength(271);
  });

  it('ends on a cursor that does not move', async () => {
    vi.spyOn(api.ops, 'listInbox').mockResolvedValue({ items: [{ id: 'a' }], next_cursor: 'same' } as never);
    const res = await listInboxAll({ status: 'open' });
    expect(res.items).toHaveLength(2);
  });
});

describe('openInboxByProject (VM-2065)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('counts every open item per project over all pages, not the first 200', async () => {
    // 620 open items: 3 of 4 in project P1, every 4th global; more than one page.
    const spy = vi.spyOn(api.ops, 'listInbox').mockImplementation((async (args: {
      query: { limit: number; cursor?: string; fields?: string };
    }) => {
      const total = 620;
      const start = args.query.cursor ? Number(args.query.cursor) : 0;
      const end = Math.min(total, start + args.query.limit);
      const items = Array.from({ length: end - start }, (_, i) => ({
        id: String(start + i),
        project_id: (start + i) % 4 === 3 ? null : 'P1',
      }));
      return { items, next_cursor: end < total ? String(end) : null };
    }) as never);
    expect(await openInboxByProject()).toEqual({ P1: 465 });
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy.mock.calls[0]?.[0]).toMatchObject({ query: { status: 'open', fields: 'id,project_id' } });
  });
});
