// A refused preference write says so (VM-2513): the real hooks against a master that fails.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { OwnerPreferences } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '../lib/api.js';
import { PreferenceErrorToast, watchPreferenceWrites, type PreferenceFailure } from './PreferenceError.js';
import { PREFERENCES_KEY, usePins } from './pins.js';
import { storedUiMode, useSetUiMode } from './uiMode.js';

const PREFS: OwnerPreferences = { pinned_projects: ['a'], ui_mode: 'simple', version: 1, updated_at: null };

describe('failed preference writes (VM-2513)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function world() {
    let fails = true;
    vi.spyOn(api.ops, 'patchPreferences').mockImplementation((async () => {
      if (fails) throw new Error('disk is full');
      return PREFS;
    }) as never);
    vi.spyOn(api.ops, 'getPreferences').mockImplementation((async () => PREFS) as never);
    const client = new QueryClient();
    client.setQueryData(PREFERENCES_KEY, PREFS);
    let shown: PreferenceFailure | null = null;
    watchPreferenceWrites(client, (next) => (shown = next(shown)));
    let hooks: { mode: ReturnType<typeof useSetUiMode>; pins: ReturnType<typeof usePins> } | undefined;
    const Probe = () => {
      hooks = { mode: useSetUiMode(), pins: usePins() };
      return null;
    };
    renderToString(
      <QueryClientProvider client={client}>
        <Probe />
      </QueryClientProvider>,
    );
    return {
      ...hooks!,
      client,
      shown: () => shown,
      works: () => (fails = false),
      settled: () => vi.waitFor(() => expect(client.isMutating()).toBe(0)),
    };
  }

  it('Expert mode: goes back and says it was not changed; the next try clears the message', async () => {
    const w = world();
    w.mode.mutate('expert');
    await w.settled();
    expect(w.client.getQueryData<OwnerPreferences>(PREFERENCES_KEY)?.ui_mode).toBe('simple');
    expect(w.shown()).toEqual({ target: 'mode', title: 'Expert mode was not changed', reason: 'Disk is full.' });
    w.works();
    w.mode.mutate('expert');
    await w.settled();
    expect(w.shown()).toBeNull();
  });

  it.each([
    ['pin', 'The project was not pinned', (p: ReturnType<typeof usePins>) => p.toggle('b')],
    ['unpin', 'The project was not unpinned', (p: ReturnType<typeof usePins>) => p.toggle('a')],
    ['move', 'The order of the pinned projects was not saved', (p: ReturnType<typeof usePins>) => p.move('a', 0)],
  ])('pins: a refused %s is named', async (_, title, act) => {
    const w = world();
    act(w.pins);
    await w.settled();
    expect(w.shown()?.title).toBe(title);
  });

  it('a pin while the pinned list cannot be read is named too, with the reason (VM-2921)', async () => {
    const w = world();
    w.client.setDefaultOptions({ queries: { retry: false } });
    w.client.removeQueries({ queryKey: PREFERENCES_KEY });
    vi.spyOn(api.ops, 'getPreferences').mockRejectedValue(new Error('database is locked'));
    w.pins.toggle('b');
    await w.settled();
    expect(w.shown()).toEqual({
      target: 'pin:b',
      title: 'The project was not pinned',
      reason: 'Database is locked.',
    });
    expect(api.ops.patchPreferences).not.toHaveBeenCalled();
  });

  it('Expert mode switched before the preferences are loaded goes back too', async () => {
    const data = new Map([['vm-ui-mode', 'simple']]);
    const written: string[] = [];
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => {
        data.set(k, v);
        written.push(v);
      },
    });
    const w = world();
    w.client.removeQueries({ queryKey: PREFERENCES_KEY });
    w.mode.mutate('expert');
    await vi.waitFor(() => expect(w.shown()).not.toBeNull());
    expect(written).toEqual(['expert', 'simple']);
    expect(storedUiMode()).toBe('simple');
    expect(w.shown()?.target).toBe('mode');
  });

  it('another change that works does not hide the failure', async () => {
    const w = world();
    w.mode.mutate('expert');
    await w.settled();
    w.works();
    w.pins.toggle('b');
    await w.settled();
    expect(w.shown()?.target).toBe('mode');
  });

  it('other writes are not reported', async () => {
    const w = world();
    await w.client
      .getMutationCache()
      .build(w.client, { mutationKey: ['tasks'], mutationFn: () => Promise.reject(new Error('no')) })
      .execute(undefined)
      .catch(() => undefined);
    expect(w.shown()).toBeNull();
  });

  it('the message is an alert with the reason and a Dismiss button', () => {
    const html = renderToString(
      <PreferenceErrorToast failure={{ target: 'mode', title: 'T', reason: 'R' }} onDismiss={() => {}} />,
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain('>T</span>');
    expect(html).toContain('>R</span>');
    expect(html).toContain('aria-label="Dismiss"');
  });
});
