import { afterEach, expect, it, vi } from 'vitest';
import { api } from './api.js';
import { readSecrets } from './secrets.js';

afterEach(() => vi.restoreAllMocks());

it('reads the whole vault: a secret after the first page is not missing (VM-2724)', async () => {
  const names = [...Array.from({ length: 510 }, (_, i) => `BULK_${i}`), 'ZULU_TOKEN'];
  const list = vi.spyOn(api.ops, 'listSecrets').mockImplementation(((o: {
    query: { limit: number; cursor?: string };
  }) => {
    const from = Number(o.query.cursor ?? 0);
    const to = from + o.query.limit;
    const items = names.slice(from, to).map((name) => ({ name }));
    return Promise.resolve({ items, next_cursor: to < names.length ? String(to) : null });
  }) as never);
  expect((await readSecrets()).map((s) => s.name)).toEqual(names);
  expect(list).toHaveBeenCalledTimes(2);
});
