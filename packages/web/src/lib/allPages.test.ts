import { expect, it } from 'vitest';
import { allPages } from './allPages.js';

it('reads every page: the oldest file, the one the owner attached, is there (VM-2720)', async () => {
  const files = Array.from({ length: 1201 }, (_, i) => i);
  const asked: (string | undefined)[] = [];
  const load = ({ limit, cursor }: { limit: number; cursor?: string }) => {
    asked.push(cursor);
    const from = Number(cursor ?? 0);
    const to = from + limit;
    return Promise.resolve({ items: files.slice(from, to), next_cursor: to < files.length ? String(to) : null });
  };
  expect(await allPages(load)).toEqual(files);
  expect(asked).toEqual([undefined, '500', '1000']);
  // A cursor that does not move ends the list instead of looping.
  expect(await allPages(() => Promise.resolve({ items: [1], next_cursor: 'x' }))).toEqual([1, 1]);
});
