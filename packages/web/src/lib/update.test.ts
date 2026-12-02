// Self-update after a deploy (task VM-343): reload once per new build id, never mid-edit, no reload loop.
import { describe, expect, it } from 'vitest';
import { holdReload, RELOADED_KEY, UpdateWatcher, editInProgress, resetEditTracking } from './update.js';

function memoryStorage(seed: Record<string, string> = {}) {
  const data = new Map(Object.entries(seed));
  return { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v), data };
}

function make(
  over: {
    current?: string | null;
    remote?: string | null;
    editing?: boolean;
    storage?: ReturnType<typeof memoryStorage>;
  } = {},
) {
  const ctl = {
    remote: 'remote' in over ? (over.remote ?? null) : 'b2',
    editing: over.editing ?? false,
    reloads: 0,
    fail: false,
  };
  const storage = over.storage ?? memoryStorage();
  const w = new UpdateWatcher({
    current: over.current === undefined ? 'b1' : over.current,
    fetchBuild: async () => {
      if (ctl.fail) throw new Error('offline');
      return ctl.remote;
    },
    storage,
    isEditing: () => ctl.editing,
    reload: () => void ctl.reloads++,
  });
  return { w, ctl, storage };
}

describe('UpdateWatcher (VM-343)', () => {
  it('same build: nothing happens', async () => {
    const { w, ctl } = make({ remote: 'b1' });
    await w.check();
    expect(w.state).toBe('current');
    expect(ctl.reloads).toBe(0);
  });

  it('a new build on an idle page: reloads once and remembers the id', async () => {
    const { w, ctl, storage } = make();
    await w.check();
    expect(ctl.reloads).toBe(1);
    expect(storage.data.get(RELOADED_KEY)).toBe('b2');
  });

  it('no reload loop: after the reload the id still differs → only the banner', async () => {
    const storage = memoryStorage();
    const first = make({ storage });
    await first.w.check();
    expect(first.ctl.reloads).toBe(1);
    // The "reloaded" page still runs b1 (a cache in between): same session storage.
    const second = make({ storage });
    await second.w.check();
    await second.w.check();
    expect(second.ctl.reloads).toBe(0);
    expect(second.w.state).toBe('stuck');
    expect(second.w.tryReload()).toBe(false);
    // A later build reloads once again.
    second.ctl.remote = 'b3';
    await second.w.check();
    expect(second.ctl.reloads).toBe(1);
  });

  it('mid-edit: held with the banner, reloads once the edit ends', async () => {
    const states: string[] = [];
    const { w, ctl } = make({ editing: true });
    w.subscribe(() => states.push(w.state));
    await w.check();
    expect(ctl.reloads).toBe(0);
    expect(w.state).toBe('held');
    expect(w.tryReload()).toBe(false);
    ctl.editing = false;
    expect(w.tryReload()).toBe(true);
    expect(ctl.reloads).toBe(1);
    expect(states).toEqual(['held']);
  });

  it('the master going back to our build clears the banner', async () => {
    const { w, ctl } = make({ editing: true });
    await w.check();
    expect(w.state).toBe('held');
    ctl.remote = 'b1';
    await w.check();
    expect(w.state).toBe('current');
    expect(w.tryReload()).toBe(false);
  });

  it('unknown or unreachable master, tests and the dev server: never reload', async () => {
    const offline = make();
    offline.ctl.fail = true;
    await offline.w.check();
    const unknown = make({ remote: null });
    await unknown.w.check();
    const dev = make({ current: 'dev' });
    await dev.w.check();
    const tests = make({ current: null });
    await tests.w.check();
    expect([offline, unknown, dev, tests].map((m) => m.ctl.reloads)).toEqual([0, 0, 0, 0]);
    expect(dev.w.enabled).toBe(false);
    expect(tests.w.enabled).toBe(false);
  });

  it('the Reload button reloads even when stuck', async () => {
    const { w, ctl } = make({ storage: memoryStorage({ [RELOADED_KEY]: 'b2' }) });
    await w.check();
    expect(w.state).toBe('stuck');
    w.reloadNow();
    expect(ctl.reloads).toBe(1);
  });
});

describe('editInProgress (VM-343)', () => {
  const doc = (pending: boolean) =>
    ({ querySelector: () => (pending ? {} : null), activeElement: null }) as unknown as Document;

  it('a running save/send/upload, a pending composer or an explicit hold count as an edit', () => {
    resetEditTracking();
    expect(editInProgress(doc(false), { isMutating: () => 0 })).toBe(false);
    expect(editInProgress(doc(false), { isMutating: () => 1 })).toBe(true);
    expect(editInProgress(doc(true), { isMutating: () => 0 })).toBe(true);
    const release = holdReload();
    expect(editInProgress(doc(false), null)).toBe(true);
    release();
    release();
    expect(editInProgress(doc(false), null)).toBe(false);
  });
});
