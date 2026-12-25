// An inventory of any shape is cut to the limits of its schema (VM-2919).
import { expect, it } from 'vitest';
import { clipInventory, INVENTORY_MAX_ITEMS } from './inventory.js';

const labelsOf = (labels: unknown) =>
  (clipInventory({ images: [{ labels }] }) as { images: { labels: unknown }[] }).images[0]!.labels;

it('clips label keys and values; the first of two keys that clip to the same text stays', () => {
  const key = 'k'.repeat(256);
  expect(labelsOf({ [key + 'a']: 'first', [key + 'b']: 'second', short: 'x'.repeat(2000) })).toEqual({
    [key]: 'first',
    short: 'x'.repeat(1024),
  });
});

it('never leaves half of a surrogate pair', () => {
  expect(labelsOf({ a: 'x'.repeat(1023) + '\u{1F600}' })).toEqual({ a: 'x'.repeat(1023) });
});

it('cuts long lists and says so', () => {
  const inv = clipInventory({ truncated: false, volumes: Array.from({ length: INVENTORY_MAX_ITEMS + 1 }, () => ({})) });
  expect(inv.volumes).toHaveLength(INVENTORY_MAX_ITEMS);
  expect(inv.truncated).toBe(true);
});

it('leaves what is no inventory alone', () => {
  for (const raw of [null, 'text', 7, [1]]) expect(clipInventory(raw)).toBe(raw);
  const odd = { containers: 'none', images: [null, 3, { labels: ['a'], ports: [null], tags: 'x' }], error: null };
  expect(clipInventory(odd)).toEqual(odd);
});
