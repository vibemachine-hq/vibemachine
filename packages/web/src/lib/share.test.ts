// Share to VibeMachine (VM-1780): the share the service worker stored, and the task draft / message made of it.
import { describe, expect, it } from 'vitest';
import {
  dropShare,
  isShareId,
  readShare,
  SHARE_CACHE,
  shareDraft,
  shareFilePath,
  shareMessage,
  shareMetaPath,
} from './share.js';

/** A CacheStorage holding one cache in memory, keyed by path (as the service worker writes it). */
function fakeCaches(): CacheStorage & { entries: Map<string, Response> } {
  const entries = new Map<string, Response>();
  const path = (r: RequestInfo | URL) =>
    new URL(typeof r === 'string' ? r : r instanceof URL ? r.href : r.url, 'https://vm.example.com').pathname;
  const cache = {
    match: async (r: RequestInfo | URL) => entries.get(path(r))?.clone(),
    put: async (r: RequestInfo | URL, res: Response) => void entries.set(path(r), res),
    delete: async (r: RequestInfo | URL) => entries.delete(path(r)),
    keys: async () => [...entries.keys()].map((p) => new Request(`https://vm.example.com${p}`)),
  };
  return {
    entries,
    open: async (name: string) => {
      expect(name).toBe(SHARE_CACHE);
      return cache as unknown as Cache;
    },
  } as unknown as CacheStorage & { entries: Map<string, Response> };
}

describe('readShare / dropShare', () => {
  it('reads the text fields and files back as File objects; drop removes only that share', async () => {
    const store = fakeCaches();
    const id = 'mx1abc23';
    const meta = {
      title: 'Bug',
      text: 'The button is cut off',
      url: 'https://shop.example.com/cart',
      files: [{ name: 'shot.png', type: 'image/png', size: 3 }],
      at: 1,
    };
    await (await store.open(SHARE_CACHE)).put(shareMetaPath(id), new Response(JSON.stringify(meta)));
    await (await store.open(SHARE_CACHE)).put(shareFilePath(id, 0), new Response(new Uint8Array([1, 2, 3])));
    await (await store.open(SHARE_CACHE)).put(shareMetaPath('other123'), new Response('{}'));
    const got = await readShare(id, store);
    expect(got).toMatchObject({ title: 'Bug', text: 'The button is cut off', url: 'https://shop.example.com/cart' });
    expect(got!.files.map((f) => [f.name, f.type, f.size])).toEqual([['shot.png', 'image/png', 3]]);
    await dropShare(id, store);
    expect(await readShare(id, store)).toBeNull();
    expect([...store.entries.keys()]).toEqual([shareMetaPath('other123')]);
  });

  it('no share, a bad id or no Cache API: null', async () => {
    expect(await readShare('nope1234', fakeCaches())).toBeNull();
    expect(await readShare('../meta', fakeCaches())).toBeNull();
    expect(await readShare('abc12345', undefined)).toBeNull();
    expect(isShareId(null)).toBe(false);
    expect(isShareId('mx1abc23')).toBe(true);
  });
});

describe('shareDraft / shareMessage', () => {
  it('title from the shared title, else the first line, else the link, else the file; link added once', () => {
    expect(shareDraft({ title: 'Cart bug', text: 'Total is wrong', url: 'https://x.example.com/a' })).toEqual({
      title: 'Cart bug',
      description: 'Total is wrong\n\nhttps://x.example.com/a',
    });
    expect(shareDraft({ title: '', text: '\n  First line\nsecond', url: '' }).title).toBe('First line');
    expect(shareDraft({ title: '', text: '', url: 'https://github.com/a/b' })).toEqual({
      title: 'github.com/a/b',
      description: 'https://github.com/a/b',
    });
    expect(shareDraft({ title: '', text: 'see https://x.example.com', url: 'https://x.example.com' }).description).toBe(
      'see https://x.example.com',
    );
    expect(shareDraft({ title: '', text: '', url: '', files: [{ name: 'Screenshot_1.png' }] }).title).toBe(
      'Screenshot_1.png',
    );
  });

  it('a long title is one line of at most 200 characters, cut at a word; non-Latin text stays', () => {
    const t = shareDraft({ title: `${'слово '.repeat(60)}`, text: '', url: '' }).title;
    expect(t.length).toBeLessThanOrEqual(200);
    expect(t.endsWith('слово…')).toBe(true);
    expect(shareDraft({ title: 'a\nb', text: '', url: '' }).title).toBe('a b');
  });

  it('the message has title, text and link, each once', () => {
    expect(shareMessage({ title: 'Look', text: 'at this', url: 'https://x.example.com' })).toBe(
      'Look\n\nat this\n\nhttps://x.example.com',
    );
    expect(
      shareMessage({ title: 'at this', text: 'at this https://x.example.com', url: 'https://x.example.com' }),
    ).toBe('at this https://x.example.com');
  });
});
