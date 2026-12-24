// Share target helpers (task VM-1780): title and body from a share, reading back what the service worker kept.
import { describe, expect, it } from 'vitest';
import {
  dropShare,
  isEmptyShare,
  isShareId,
  leftOutNote,
  linkOf,
  readShare,
  SHARE_CACHE,
  shareBodyOf,
  shareFromQuery,
  taskTitleOf,
  type SharedContent,
} from './share.js';

const share = (s: Partial<SharedContent>): SharedContent => ({ title: '', text: '', url: '', files: [], ...s });
const png = (name = 'a.png') => new File([new Uint8Array([137, 80, 78, 71])], name, { type: 'image/png' });

/** A minimal CacheStorage over a Map: what the worker puts, the page reads. */
function fakeCaches(): CacheStorage & { entries: Map<string, Response> } {
  const entries = new Map<string, Response>();
  const key = (r: RequestInfo | URL) =>
    new URL(typeof r === 'string' ? r : r instanceof URL ? r.href : r.url, 'https://vm.example').href;
  const cache = {
    match: async (r: RequestInfo | URL) => entries.get(key(r))?.clone(),
    put: async (r: RequestInfo | URL, res: Response) => void entries.set(key(r), res),
    keys: async () => [...entries.keys()].map((u) => new Request(u)),
    delete: async (r: RequestInfo | URL) => entries.delete(key(r)),
  };
  return { entries, open: async (name: string) => (name === SHARE_CACHE ? cache : null) } as never;
}

describe('share target (VM-1780)', () => {
  it('taskTitleOf: the shared title, else the first text line without the link, else the link, else a screenshot', () => {
    expect(taskTitleOf(share({ title: '  Checkout  breaks ', text: 'more' }))).toBe('Checkout breaks');
    expect(taskTitleOf(share({ text: '\n  Login button is gray\nsecond line' }))).toBe('Login button is gray');
    expect(taskTitleOf(share({ text: 'https://example.com/a/b?x=1' }))).toBe('example.com/a/b');
    expect(taskTitleOf(share({ text: 'Look at this https://example.com/x' }))).toBe('Look at this');
    expect(taskTitleOf(share({ url: 'https://example.com/' }))).toBe('example.com');
    expect(taskTitleOf(share({ files: [png()] }))).toBe('Shared screenshot');
    expect(taskTitleOf(share({ files: [png(), png('b.png')] }))).toBe('Shared screenshots (2)');
    expect(taskTitleOf(share({}))).toBe('');
    const long = taskTitleOf(share({ text: 'x'.repeat(500) }));
    expect(long).toHaveLength(200);
    expect(long.endsWith('…')).toBe(true);
  });

  it('shareBodyOf and linkOf: the text plus a link it does not contain; the link from the text', () => {
    expect(shareBodyOf({ text: 'see', url: 'https://e.com' })).toBe('see\n\nhttps://e.com');
    expect(shareBodyOf({ text: 'see https://e.com', url: 'https://e.com' })).toBe('see https://e.com');
    expect(shareBodyOf({ text: '', url: '' })).toBe('');
    expect(linkOf({ text: 'a http://x.org/p b', url: '' })).toBe('http://x.org/p');
    expect(linkOf({ text: 'a', url: 'https://u' })).toBe('https://u');
  });

  it('shareFromQuery, isEmptyShare and isShareId', () => {
    const q = shareFromQuery(new URLSearchParams('text=hi&url=https%3A%2F%2Fe.com'));
    expect(q).toEqual({ title: '', text: 'hi', url: 'https://e.com', files: [] });
    expect(isEmptyShare(q)).toBe(false);
    // A form post sends CRLF line breaks (VM-1947): the title is the first line, the text keeps LF.
    const crlf = shareFromQuery(new URLSearchParams({ text: 'Total overlaps\r\nSeen on the phone.' }));
    expect(crlf.text).toBe('Total overlaps\nSeen on the phone.');
    expect(taskTitleOf(crlf)).toBe('Total overlaps');
    expect(isEmptyShare(share({}))).toBe(true);
    expect(isShareId('lq2x3k-ab12cd34')).toBe(true);
    expect(isShareId('../x')).toBe(false);
    expect(isShareId(null)).toBe(false);
  });

  it('leftOutNote says how many files did not arrive (VM-2717)', () => {
    expect(leftOutNote(share({ files: [png()] }))).toBeNull();
    expect(leftOutNote(share({ files: [png()], leftOut: { over: 0, empty: 0 } }))).toBeNull();
    expect(leftOutNote(share({ files: [png(), png()], leftOut: { over: 3, empty: 1 } }))).toBe(
      'Only the first 2 of 5 shared files arrived: 3 were left out. 1 shared file was empty and left out.',
    );
  });

  it('readShare returns what the worker kept, files with their names and types; dropShare removes it', async () => {
    const store = fakeCaches();
    const cache = await store.open(SHARE_CACHE);
    const id = 'lq2x3k-ab12cd34';
    await cache.put(
      `/__share/${id}`,
      new Response(
        JSON.stringify({ title: 'T', text: 'body', url: '', files: [{ name: 'shot.png', type: 'image/png' }] }),
      ),
    );
    await cache.put(`/__share/${id}/0`, new Response(new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' })));
    await cache.put('/__share/other-1/0', new Response('keep'));
    const got = (await readShare(id, store))!;
    expect(got).toMatchObject({ title: 'T', text: 'body', url: '' });
    expect(got.files.map((f) => [f.name, f.type, f.size])).toEqual([['shot.png', 'image/png', 3]]);
    await dropShare(id, store);
    expect([...store.entries.keys()].map((k) => new URL(k).pathname)).toEqual(['/__share/other-1/0']);
    expect(await readShare(id, store)).toBeNull();
    expect(await readShare('bad id', store)).toBeNull();
    expect(await readShare(id, undefined)).toBeNull();
  });
});
