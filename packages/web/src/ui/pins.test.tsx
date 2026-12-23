import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { OwnerPreferences } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '../lib/api.js';
import {
  applyPinChange,
  movePinned,
  PREFERENCES_KEY,
  recentProjects,
  recordRecentProject,
  RECENT_MAX,
  usePins,
  waitingPins,
} from './pins.js';

describe('pins (task 539)', () => {
  it('pins, unpins and moves pinned ids', () => {
    expect(applyPinChange(['a', 'b'], { op: 'pin', id: 'c' })).toEqual(['a', 'b', 'c']);
    expect(applyPinChange(['a', 'b'], { op: 'pin', id: 'a' })).toEqual(['a', 'b']);
    expect(applyPinChange(['a', 'b'], { op: 'unpin', id: 'a' })).toEqual(['b']);
    expect(applyPinChange(['a', 'b'], { op: 'unpin', id: 'c' })).toEqual(['a', 'b']);
    expect(movePinned(['a', 'b', 'c'], 'c', 0)).toEqual(['c', 'a', 'b']);
    expect(movePinned(['a', 'b', 'c'], 'a', 1)).toEqual(['b', 'a', 'c']);
    expect(movePinned(['a', 'b', 'c'], 'a', 99)).toEqual(['b', 'c', 'a']);
    expect(movePinned(['a', 'b'], 'x', 0)).toEqual(['a', 'b']);
  });

  it('remembers recently opened projects, newest first, capped', () => {
    const data = new Map<string, string>();
    const storage = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => data.set(k, v) };
    expect(recentProjects(storage)).toEqual([]);
    recordRecentProject('a', storage);
    recordRecentProject('b', storage);
    recordRecentProject('a', storage);
    expect(recentProjects(storage)).toEqual(['a', 'b']);
    for (let i = 0; i < 20; i++) recordRecentProject(`p${i}`, storage);
    expect(recentProjects(storage)).toHaveLength(RECENT_MAX);
    data.set('vm-recent-projects', 'not json');
    expect(recentProjects(storage)).toEqual([]);
  });
});

describe('pinning while the list is not known (VM-2730)', () => {
  afterEach(() => vi.restoreAllMocks());

  /** A master with `stored` pins; `client` has not read them. `read` answers GET /preferences. */
  function world(stored: string[], read?: () => Promise<void>) {
    const prefs = (): OwnerPreferences => ({
      pinned_projects: [...stored],
      ui_mode: 'expert',
      version: 1,
      updated_at: null,
    });
    const get = vi.spyOn(api.ops, 'getPreferences').mockImplementation((async () => {
      await read?.();
      return prefs();
    }) as never);
    const patch = vi.spyOn(api.ops, 'patchPreferences').mockImplementation((async (a: {
      body: { pinned_projects: string[] };
    }) => {
      stored = a.body.pinned_projects;
      return prefs();
    }) as never);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    /** The hook as one place in the UI sees it now. */
    const pins = () => {
      let out: ReturnType<typeof usePins> | undefined;
      const Probe = () => {
        out = usePins();
        return null;
      };
      renderToString(
        <QueryClientProvider client={client}>
          <Probe />
        </QueryClientProvider>,
      );
      return out!;
    };
    const settled = () => vi.waitFor(() => expect(client.isMutating()).toBe(0));
    return { client, get, patch, pins, settled, stored: () => stored };
  }

  function gate() {
    let open!: () => void;
    const opened = new Promise<void>((r) => (open = r));
    return { open, opened };
  }

  it('waits for the running read and adds to the pins that exist', async () => {
    const g = gate();
    const w = world(['a', 'b', 'c'], () => g.opened);
    // The page's own read is under way: the press joins it.
    void w.client.fetchQuery({ queryKey: PREFERENCES_KEY, queryFn: () => api.ops.getPreferences({}) });
    w.pins().toggle('d');
    await vi.waitFor(() => expect(w.pins().isPinned('d')).toBe(true));
    expect(w.patch).not.toHaveBeenCalled();
    g.open();
    await w.settled();
    expect(w.stored()).toEqual(['a', 'b', 'c', 'd']);
    expect(w.get).toHaveBeenCalledTimes(1);
    expect(w.pins().pinned).toEqual(['a', 'b', 'c', 'd']);
  });

  it('keeps several presses made while waiting, and never unpins a project shown as not pinned', async () => {
    const g = gate();
    const w = world(['a', 'b'], () => g.opened);
    w.pins().toggle('a');
    w.pins().toggle('c');
    w.pins().toggle('d');
    await vi.waitFor(() => expect(w.pins().isPinned('d')).toBe(true));
    w.pins().toggle('d');
    await vi.waitFor(() => expect(w.pins().isPinned('d')).toBe(false));
    g.open();
    await w.settled();
    expect(w.stored()).toEqual(['a', 'b', 'c']);
  });

  it('sends quick presses one after the other, so a slow answer drops none', async () => {
    const w = world(['a']);
    w.client.setQueryData(PREFERENCES_KEY, { pinned_projects: ['a'], ui_mode: 'expert', version: 1, updated_at: null });
    const g = gate();
    const answer = w.patch.getMockImplementation()!;
    w.patch.mockImplementationOnce((async (a: never) => {
      await g.opened;
      return answer(a);
    }) as never);
    w.pins().toggle('b');
    w.pins().toggle('c');
    await vi.waitFor(() => expect(w.pins().pinned).toEqual(['a', 'b', 'c']));
    expect(w.patch).toHaveBeenCalledTimes(1);
    g.open();
    await vi.waitFor(() => expect(w.patch).toHaveBeenCalledTimes(2));
    w.pins().toggle('d');
    await w.settled();
    expect(w.stored()).toEqual(['a', 'b', 'c', 'd']);
  });

  it('reads again when another write cancelled the read', async () => {
    const g = gate();
    const w = world(['a'], () => g.opened);
    w.pins().toggle('b');
    await vi.waitFor(() => expect(w.get).toHaveBeenCalledTimes(1));
    await w.client.cancelQueries({ queryKey: PREFERENCES_KEY });
    g.open();
    await w.settled();
    expect(w.stored()).toEqual(['a', 'b']);
  });

  it('after a failed read it reads first; when that fails too it writes nothing', async () => {
    let down = true;
    const w = world(['a', 'b', 'c'], async () => {
      if (down) throw new Error('500');
    });
    await w.client.prefetchQuery({ queryKey: PREFERENCES_KEY, queryFn: () => api.ops.getPreferences({}) });
    w.pins().toggle('d');
    await w.settled();
    expect(w.patch).not.toHaveBeenCalled();
    expect(w.pins().isPinned('d')).toBe(false);
    down = false;
    w.pins().toggle('d');
    await w.settled();
    expect(w.stored()).toEqual(['a', 'b', 'c', 'd']);
  });

  it('shows the waiting pins from the changes under way', () => {
    expect(waitingPins([{ op: 'pin', id: 'a' }, undefined, { op: 'pin', id: 'b' }, { op: 'unpin', id: 'a' }])).toEqual([
      'b',
    ]);
  });
});
