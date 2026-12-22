// VM-2222: the file browser's content search reads `git grep` without -z, so git quotes every path with a non-ASCII
// character, a quote or a backslash ("\303\234bersicht.md"). The match names a file that does not exist: opening it fails.
// Expected: SPEC 14.1: content search of a repo's files; every other listing of files.ts asks git for raw names (-z).
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { FileBrowser } from '../../../../packages/node/src/files.js';

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'vibem-salv-quote-'));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

async function search(name: string) {
  const ws = join(tmp, 'root/shop/sessions/S1/ws');
  mkdirSync(ws, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: ws });
  writeFileSync(join(ws, name), 'needle\n');
  const fb = new FileBrowser(join(tmp, 'root'));
  const base = { project_slug: 'shop', repo: { name: 'app', path: '.' }, source: { session: 'S1' } };
  const found = (await fb.handle({ ...base, op: 'search', query: 'needle' } as never)) as {
    matches: { path: string }[];
  };
  return found.matches.map((m) => m.path);
}

it('control: a match in a plain file name', async () => {
  expect(await search('plan.md')).toEqual(['plan.md']);
});

it('a match in a file with an umlaut has the path of the file', async () => {
  expect(await search('Übersicht.md')).toEqual(['Übersicht.md']);
});
