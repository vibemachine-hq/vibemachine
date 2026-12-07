// One page column on wide screens (task VM-386, DESIGN §3): a centred page container (`mx-auto … max-w-[Npx]`) at
// least 900 px wide is always the 1240 px column, so the content edges never jump between pages.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const pages = fileURLToPath(new URL('.', import.meta.url));

/** Centred cards that are deliberately narrower than the page column, with the reason (DESIGN names them). */
const EXCEPTIONS: Readonly<Record<string, string>> = {
  // VM-1017, DESIGN `TaskDrawer`: the standalone task page is the drawer's content in a 960 px card, not a page column.
  'board/TaskPage.tsx: max-w-[960px]': 'standalone task card',
};

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? sources(join(dir, e.name))
      : e.name.endsWith('.tsx') && !e.name.includes('.test.')
        ? [join(dir, e.name)]
        : [],
  );
}

describe('page column width (task VM-386)', () => {
  it('every centred page container of 900 px or more is 1240 px', () => {
    const odd: string[] = [];
    let columns = 0;
    for (const file of sources(pages)) {
      for (const m of readFileSync(file, 'utf8').matchAll(/className="([^"]*\bmx-auto\b[^"]*)"/g)) {
        const w = /\bmax-w-\[(\d+)px\]/.exec(m[1]!);
        if (!w || Number(w[1]) < 900) continue;
        columns++;
        const at = `${file.slice(pages.length)}: max-w-[${w[1]}px]`;
        if (w[1] !== '1240' && !EXCEPTIONS[at]) odd.push(at);
      }
    }
    expect(odd).toEqual([]);
    expect(columns).toBeGreaterThan(10);
  });
});
