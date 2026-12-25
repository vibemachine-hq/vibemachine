// One look for every field (VM-2741): a form that draws an editable field on the page's grey looks disabled.
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { expect, it } from 'vitest';

const src = join(import.meta.dirname, '..');

it('no input, select or textarea has the grey page fill: they take their classes from ui/fields.ts', () => {
  const grey: string[] = [];
  for (const file of readdirSync(src, { recursive: true, encoding: 'utf8' })) {
    if (!file.endsWith('.tsx') || file.endsWith('.test.tsx')) continue;
    const text = readFileSync(join(src, file), 'utf8');
    for (const m of text.matchAll(/<(?:input|select|textarea)\b[^<]*?className=(?:"([^"]*)"|\{`([^`]*)`)/g)) {
      if (/(?<![:-])\bbg-bg\b/.test(m[1] ?? m[2] ?? '')) grey.push(relative(src, join(src, file)));
    }
  }
  expect(grey).toEqual([]);
});
