import type { FilesDiff } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import {
  ancestors,
  changedDirs,
  diffBlocks,
  withDiff,
  childrenOf,
  contentBytes,
  filesParams,
  filterFiles,
  fileSize,
  imageSrc,
  nextZoom,
  parseFilesState,
  shownRepo,
  sourceQuery,
  sourceValue,
  uncommitted,
  viewerKind,
  type TreeEntry,
} from './model.js';

const entries: TreeEntry[] = [
  { path: 'src', type: 'dir', size: null },
  { path: 'README.md', type: 'file', size: 10 },
  { path: 'src/app.ts', type: 'file', size: 20, status: 'M' },
  { path: 'src/util', type: 'dir', size: null },
  { path: 'src/util/a.ts', type: 'file', size: 5, status: '?' },
  { path: 'docs/shot.png', type: 'file', size: 99 }, // no `docs` dir entry (truncated listing)
];

describe('workbench files model (task 168)', () => {
  it('round-trips the URL state; a run wins over a ref', () => {
    const s = parseFilesState(new URLSearchParams('repo=api&run=01R&ref=main&path=src/a.ts&diff=1&compare=b.png'));
    expect(s).toEqual({
      repo: 'api',
      run: '01R',
      ref: 'main',
      path: 'src/a.ts',
      diff: true,
      base: null,
      compare: 'b.png',
      line: null,
    });
    expect(parseFilesState(filesParams(s))).toEqual(s);
    expect(sourceQuery(s)).toEqual({ repo: 'api', run: '01R' });
    expect(sourceQuery({ repo: null, run: null, ref: 'vibem/run-x' })).toEqual({ ref: 'vibem/run-x' });
    expect(filesParams(parseFilesState(new URLSearchParams(''))).toString()).toBe('');
    const hit = parseFilesState(new URLSearchParams('path=src/a.ts&line=42'));
    expect(hit.line).toBe(42);
    expect(filesParams(hit).get('line')).toBe('42');
    expect(parseFilesState(new URLSearchParams('line=abc')).line).toBeNull();
    expect(parseFilesState(new URLSearchParams('line=0')).line).toBeNull();
  });

  it('marks directories that contain changed entries at any depth (task 347)', () => {
    expect([...changedDirs(entries)].sort()).toEqual(['src', 'src/util']);
    expect(changedDirs([{ path: 'a/b/c.ts', type: 'file', size: 1, status: 'A' }])).toEqual(new Set(['a', 'a/b']));
  });

  it('builds the tree: directories first, missing directories synthesised', () => {
    const c = childrenOf(entries);
    expect(c.get('')!.map((e) => e.path)).toEqual(['docs', 'src', 'README.md']);
    expect(c.get('src')!.map((e) => e.path)).toEqual(['src/util', 'src/app.ts']);
    expect(c.get('docs')!.map((e) => e.path)).toEqual(['docs/shot.png']);
    expect(ancestors('src/util/a.ts')).toEqual(['src', 'src/util']);
    expect(ancestors('README.md')).toEqual([]);
  });

  it('filters file names and counts uncommitted entries', () => {
    expect(filterFiles(entries, '.TS').map((e) => e.path)).toEqual(['src/app.ts', 'src/util/a.ts']);
    expect(filterFiles(entries, '  ')).toEqual([]);
    expect(uncommitted(entries)).toBe(2);
  });

  it('picks the viewer by mime, encoding and size', () => {
    const r = (o: object) => ({
      path: 'x',
      mime: 'text/plain',
      encoding: 'utf8' as const,
      too_large: false,
      size: 3,
      ...o,
    });
    expect(viewerKind(r({ path: 'a.ts' }))).toBe('code');
    expect(viewerKind(r({ path: 'README.md' }))).toBe('markdown');
    expect(viewerKind(r({ path: 'logo.svg', mime: 'image/svg+xml' }))).toBe('svg');
    expect(viewerKind(r({ mime: 'image/png', encoding: 'base64' }))).toBe('image');
    expect(viewerKind(r({ mime: 'application/pdf', encoding: 'base64' }))).toBe('pdf');
    expect(viewerKind(r({ mime: 'application/zip', encoding: 'base64' }))).toBe('binary');
    expect(viewerKind(r({ encoding: null, too_large: true }))).toBe('too_large');
    expect(viewerKind(r({ encoding: null }))).toBe('binary');
    expect(viewerKind(r({ size: 0 }))).toBe('empty');
  });

  it('image sources: base64 data URLs; SVG encoded for <img>, never inline markup', () => {
    expect(imageSrc({ mime: 'image/png', encoding: 'base64', content: 'iVBO' })).toBe('data:image/png;base64,iVBO');
    const svg = imageSrc({ mime: 'image/svg+xml', encoding: 'utf8', content: '<svg onload="x()"/>' })!;
    expect(svg.startsWith('data:image/svg+xml;charset=utf-8,')).toBe(true);
    expect(svg).not.toContain('<');
    expect(imageSrc({ mime: 'image/png', encoding: null, content: null })).toBeNull();
  });

  it('decodes content bytes, formats sizes, steps the zoom', () => {
    expect([...contentBytes({ encoding: 'base64', content: btoa('hi') })!]).toEqual([104, 105]);
    expect([...contentBytes({ encoding: 'utf8', content: 'é' })!]).toEqual([0xc3, 0xa9]);
    expect(fileSize(950)).toBe('950 B');
    expect(fileSize(12_600)).toBe('12.3 KB');
    expect(fileSize(4_300_000)).toBe('4.1 MB');
    expect(nextZoom('fit', 1)).toBe(0.5);
    expect(nextZoom('fit', -1)).toBe('fit');
    expect(nextZoom(4, 1)).toBe(4);
  });
});

describe('the tree and blocks of a diff (VM-2810)', () => {
  it('statuses come from the diff, deleted files are added, files without a patch keep a block', () => {
    const files: FilesDiff['files'] = [
      { path: 'a.ts', status: 'M', additions: 1, deletions: 0 },
      { path: 'd/gone.ts', status: 'D', additions: 0, deletions: 4 },
    ];
    const tree: TreeEntry[] = [
      { path: 'a.ts', type: 'file', size: 1 },
      { path: 'b.ts', type: 'file', size: 1, status: 'M' },
    ];
    expect(withDiff(tree, files).map((e) => [e.path, e.status])).toEqual([
      ['a.ts', 'M'],
      ['b.ts', undefined],
      ['d/gone.ts', 'D'],
    ]);
    const patch = 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -0,0 +1 @@\n+x\n';
    expect(diffBlocks({ files, patch }).map((f) => [f.path, f.status, f.lines.length, f.del])).toEqual([
      ['a.ts', 'M', 2, 0],
      ['d/gone.ts', 'D', 0, 4],
    ]);
  });
});

describe('viewer header helpers (VM-710)', () => {
  it('names the language, counts lines and splits the path', async () => {
    const { languageName, lineCount, splitPath } = await import('./model.js');
    expect(languageName('src/a.ts', 'text/x-typescript')).toBe('TypeScript');
    expect(languageName('Dockerfile', 'text/plain')).toBe('Dockerfile');
    expect(languageName('data.weird', 'text/x-weird; charset=utf-8')).toBe('weird');
    expect([lineCount(''), lineCount('a'), lineCount('a\nb\n'), lineCount('a\nb')]).toEqual([0, 1, 2, 2]);
    expect(splitPath('src/a/very/long/file.ts')).toEqual({ dir: 'src/a/very/long/', name: 'file.ts' });
    expect(splitPath('README.md')).toEqual({ dir: '', name: 'README.md' });
  });
});

describe('shown repo (VM-694)', () => {
  const code = { name: 'storefront', role: 'code' } as const;
  const ws = { name: 'workspace', role: 'workspace' } as const;
  it('takes the named repo, else the workspace repo, else the first repo of any role', () => {
    expect(shownRepo([code, ws], 'storefront')).toBe(code);
    expect(shownRepo([code, ws], null)).toBe(ws);
    expect(shownRepo([code], null)).toBe(code);
    expect(shownRepo([code], 'gone')).toBe(code);
    expect(shownRepo([], null)).toBeNull();
  });
  it('the tree request names the shown repo when the URL has none', () => {
    expect(sourceQuery({ repo: shownRepo([code], null)?.name ?? null, run: null, ref: null })).toEqual({
      repo: 'storefront',
    });
  });
});

describe('sourceValue', () => {
  const branches = ['main', 'develop'];
  const at = (s: { run?: string; ref?: string }, typing = false) =>
    sourceValue({ run: s.run ?? null, ref: s.ref ?? null }, branches, typing);
  it('shows the run, the listed branch or "other" for any other ref', () => {
    expect(at({})).toBe('');
    expect(at({ ref: 'develop' })).toBe('develop');
    expect(at({ ref: 'v1.2' })).toBe('other');
    expect(at({ run: '01R', ref: 'v1.2' })).toBe('run:01R');
  });
  it('stays on "other" while a ref is typed, whatever is shown (VM-2579)', () => {
    expect(at({}, true)).toBe('other');
    expect(at({ ref: 'develop' }, true)).toBe('other');
    expect(at({ run: '01R' }, true)).toBe('other');
  });
});
