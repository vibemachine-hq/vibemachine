// UI wording guards: words a person must not read in the web UI any more.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = new URL('.', import.meta.url).pathname;

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return sources(path);
    return /\.(ts|tsx)$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) ? [path] : [];
  });
}

describe('UI wording', () => {
  it('says Controller, not "Global controller" (VM-1599; the role id global_controller stays)', () => {
    const hits = sources(SRC).flatMap((file) =>
      readFileSync(file, 'utf8')
        .split('\n')
        .map((line, i) => ({ file: file.slice(SRC.length), line: i + 1, text: line }))
        .filter((l) => /global controller/i.test(l.text)),
    );
    expect(hits).toEqual([]);
  });
});
