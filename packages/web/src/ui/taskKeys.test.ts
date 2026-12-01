// Task keys in text (task VM-159): the detector finds keys in running text but not in URLs, paths or longer words;
// the store resolves many keys with one request and serves repeated asks from its cache.
import type { TaskPreview } from '@vibem/shared';
import { describe, expect, it, vi } from 'vitest';
import { createTaskRefStore, splitTaskKeys, taskKeysIn } from './taskKeys.js';
import { popoverPlace } from './TaskRef.js';

describe('splitTaskKeys', () => {
  it('finds keys of any project prefix in running text', () => {
    expect(splitTaskKeys('Fixed VM-80 and AO3-12, see (VM-7).')).toEqual([
      'Fixed ',
      { key: 'VM-80' },
      ' and ',
      { key: 'AO3-12' },
      ', see (',
      { key: 'VM-7' },
      ').',
    ]);
    expect(splitTaskKeys('VM-80')).toEqual([{ key: 'VM-80' }]);
    expect(splitTaskKeys('VM-1: done; "VM-2"')).toEqual([{ key: 'VM-1' }, ': done; "', { key: 'VM-2' }, '"']);
  });

  it('leaves plain text, URLs, paths, queries, versions and longer words alone', () => {
    expect(splitTaskKeys('no keys here')).toEqual(['no keys here']);
    expect(splitTaskKeys('')).toEqual([]);
    for (const text of [
      'https://gitea.example.com/x/VM-80',
      'see www.example.com/VM-80 now',
      'ssh://git@example.com/VM-80.git',
      'packages/VM-80/file',
      '/board?task=VM-80',
      'a&VM-80',
      'XVM-80x',
      'vm-80',
      'VM-80-2',
      'VM-1.5',
      'VM-0',
      'node.VM-80',
      'mail@VM-80',
      'Vm-80',
    ]) {
      expect(taskKeysIn(text), text).toEqual([]);
    }
  });

  it('a key after a URL in the same text still counts; keys are de-duplicated', () => {
    expect(taskKeysIn('https://example.com/VM-1 then VM-2 and VM-2 again')).toEqual(['VM-2']);
  });
});

const preview = (key: string): TaskPreview => ({
  id: '01M8NWQR55NH0YQWWQZ3GZ3GDB',
  key,
  project_id: '01M8NWQR55NH0YQWWQZ3GZ3GDC',
  project_slug: 'vibe-machine',
  title: `Task ${key}`,
  status: 'ready',
  priority: 2,
  type: 'feature',
  milestone: null,
  run_id: null,
  updated_at: '2026-12-01T08:00:00.000Z',
  excerpt: '',
});

describe('task ref store', () => {
  const setup = (t = { now: 0 }) => {
    const fetch = vi.fn(async (keys: string[]) => keys.filter((k) => k !== 'VM-404').map(preview));
    const store = createTaskRefStore({ fetch, now: () => t.now, batchMs: 5, ttlMs: 1000, missTtlMs: 100 });
    return { fetch, store, t };
  };
  const settle = () => new Promise((r) => setTimeout(r, 20));

  it('resolves many keys with one request and none on repeated asks (hover)', async () => {
    const { fetch, store } = setup();
    const seen = vi.fn();
    store.subscribe(seen);
    for (const k of ['VM-1', 'VM-2', 'vm-3', 'VM-404', 'VM-1']) store.want([k]);
    await settle();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]![0]).toEqual(['VM-1', 'VM-2', 'VM-3', 'VM-404']);
    expect(store.get('VM-2')?.preview?.title).toBe('Task VM-2');
    expect(store.get('VM-404')?.preview).toBeNull();
    expect(seen).toHaveBeenCalled();
    // Repeated renders, hovers and other renderers asking for the same keys: no request.
    for (let i = 0; i < 5; i++) store.want(['VM-1', 'VM-2', 'VM-404']);
    await settle();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('keys asked for while a request is in flight are not asked again', async () => {
    const { fetch, store } = setup();
    store.want(['VM-1']);
    await new Promise((r) => setTimeout(r, 8));
    store.want(['VM-1', 'VM-2']);
    await settle();
    expect(fetch.mock.calls.map((c) => c[0])).toEqual([['VM-1'], ['VM-2']]);
  });

  it('splits more than 100 keys into chunks of 100', async () => {
    const { fetch, store } = setup();
    store.want(Array.from({ length: 250 }, (_, i) => `VM-${i + 1}`));
    await settle();
    expect(fetch.mock.calls.map((c) => c[0].length)).toEqual([100, 100, 50]);
  });

  it('asks again after the cache entry expires (unknown keys sooner); a failed lookup leaves keys plain', async () => {
    const { fetch, store, t } = setup();
    store.want(['VM-1', 'VM-404']);
    await settle();
    t.now = 500;
    store.want(['VM-1', 'VM-404']);
    await settle();
    expect(fetch.mock.calls.map((c) => c[0])).toEqual([['VM-1', 'VM-404'], ['VM-404']]);
    t.now = 2000;
    store.want(['VM-1']);
    await settle();
    expect(fetch).toHaveBeenCalledTimes(3);

    const failing = createTaskRefStore({ fetch: () => Promise.reject(new Error('down')), batchMs: 1 });
    failing.want(['VM-9']);
    await settle();
    expect(failing.get('VM-9')).toMatchObject({ preview: null });
  });

  it('prime stores previews without a request', async () => {
    const { fetch, store } = setup();
    store.prime([preview('VM-5')]);
    store.want(['VM-5']);
    await settle();
    expect(fetch).not.toHaveBeenCalled();
    expect(store.get('vm-5')?.preview?.key).toBe('VM-5');
  });
});

describe('popoverPlace', () => {
  it('stays inside a 390 px screen and flips above when there is no room below', () => {
    const phone = { width: 390, height: 800 };
    const right = popoverPlace({ left: 300, top: 100, bottom: 120 }, { width: 320, height: 200 }, phone);
    expect(right).toEqual({ left: 62, top: 126, width: 320 });
    expect(right.left + right.width).toBeLessThanOrEqual(390 - 8);
    const low = popoverPlace({ left: 10, top: 700, bottom: 720 }, { width: 320, height: 200 }, phone);
    expect(low.top).toBe(700 - 6 - 200);
    const tiny = popoverPlace(
      { left: 10, top: 20, bottom: 40 },
      { width: 320, height: 200 },
      { width: 300, height: 220 },
    );
    expect(tiny.width).toBe(284);
    expect(tiny.top).toBe(46);
  });
});
