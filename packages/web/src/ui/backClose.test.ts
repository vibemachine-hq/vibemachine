// Back closes the overlay on top instead of leaving the page (VM-2715), on a history that behaves like the browser's:
// a traversal is asynchronous and fires popstate after it moved.
import { describe, expect, it, vi } from 'vitest';
import { BackCloser } from './backClose.js';

class FakeWindow extends EventTarget {
  entries = [{ state: null as unknown, path: '/' }];
  at = 0;
  /** Back on the first entry: the app is gone. */
  left = false;
  location = Object.defineProperty({}, 'pathname', { get: () => this.entries[this.at]!.path }) as Location;
  private queue = Promise.resolve();
  history = Object.defineProperty(
    {
      pushState: (state: unknown, _t: string, path?: string) => {
        this.entries.splice(this.at + 1, Infinity, { state, path: path ?? this.entries[this.at]!.path });
        this.at++;
      },
      replaceState: (state: unknown, _t: string, path?: string) => {
        this.entries[this.at] = { state, path: path ?? this.entries[this.at]!.path };
      },
      go: (n: number) => {
        this.queue = this.queue.then(() => {
          if (this.at + n < 0) this.left = true;
          if (!this.entries[this.at + n]) return;
          this.at += n;
          this.dispatchEvent(new Event('popstate'));
        });
      },
      back: () => this.history.go(-1),
    },
    'state',
    { get: () => this.entries[this.at]!.state },
  ) as unknown as History;
}

/** The app on `paths`, one history entry each, with a stand-in for the router's listener. */
function app(...paths: string[]) {
  const win = new FakeWindow();
  win.entries = paths.map((path, idx) => ({ state: { idx, key: `k${idx}` }, path }));
  win.at = paths.length - 1;
  const closer = new BackCloser(win as unknown as Window);
  const router = vi.fn(() => closer.moved());
  win.addEventListener('popstate', router);
  const back = async (times = 1) => {
    for (let i = 0; i < times; i++) win.history.back();
    await new Promise((r) => setTimeout(r, 0));
  };
  return { win, closer, router, back };
}

describe('BackCloser', () => {
  it('Back closes the overlay on top; the page stays and the router sees nothing', async () => {
    const { win, closer, router, back } = app('/', '/board');
    const off = [vi.fn(), vi.fn()].map((close, i) => {
      const remove = closer.open(() => {
        // The entry is back before the overlay closes: closing may change its address.
        expect(win.at).toBe(1);
        close(i);
        remove();
      });
      return close;
    });
    await back();
    expect(off.map((c) => c.mock.calls.length)).toEqual([0, 1]);
    await back();
    expect(off.map((c) => c.mock.calls.length)).toEqual([1, 1]);
    expect(router).not.toHaveBeenCalled();
    expect(win.location.pathname).toBe('/board');
    await back();
    expect(router).toHaveBeenCalledTimes(1);
    expect(win.location.pathname).toBe('/');
  });

  it('an overlay that asks first stays open, and Back keeps working on it', async () => {
    const { win, closer, back } = app('/', '/board');
    const ask = vi.fn();
    closer.open(ask);
    await back();
    await back();
    expect(ask).toHaveBeenCalledTimes(2);
    expect(win.at).toBe(1);
  });

  it('two quick presses do not leave the page', async () => {
    const { win, closer, router, back } = app('/', '/projects', '/board');
    const close = vi.fn();
    closer.open(close);
    await back(2);
    expect(close).toHaveBeenCalledTimes(1);
    expect(win.at).toBe(2);
    expect(router).not.toHaveBeenCalled();
  });

  it('an overlay with its own address on top leaves Back to the router', async () => {
    const { win, closer, router, back } = app('/', '/board');
    const close = vi.fn();
    closer.open(close);
    closer.open(null);
    await back();
    expect(close).not.toHaveBeenCalled();
    expect(router).toHaveBeenCalledTimes(1);
    expect(win.at).toBe(0);
  });

  it('a panel that turns modal under an open sheet leaves Back to the sheet (VM-3099)', async () => {
    const { win, closer, router, back } = app('/', '/board');
    const close = vi.fn(() => remove());
    const remove = closer.open(close);
    closer.open(null, true);
    await back();
    expect(close).toHaveBeenCalledTimes(1);
    expect(router).not.toHaveBeenCalled();
    await back();
    expect(router).toHaveBeenCalledTimes(1);
    expect(win.at).toBe(0);
  });

  it('on the first entry Back closes the overlay too, and the next one leaves the app', async () => {
    const { win, closer, back } = app('/board');
    const close = vi.fn(() => remove());
    const remove = closer.open(close);
    // A second overlay adds no second entry.
    closer.open(() => {})();
    expect(win.entries).toHaveLength(2);
    await back();
    expect(close).toHaveBeenCalledTimes(1);
    expect(win.left).toBe(false);
    await back();
    expect(win.left).toBe(true);
  });

  it('the entry it doubled is not skipped when the page moved on in place', async () => {
    const { win, closer, back } = app('/board');
    closer.open(() => {})();
    win.history.replaceState({ idx: 1 }, '', '/runs');
    closer.moved();
    await back();
    expect(win.location.pathname).toBe('/board');
    expect(win.left).toBe(false);
  });

  it('works from an entry the router did not make', async () => {
    const { win, closer, back } = app('/', '/docs');
    win.history.pushState(null, '');
    const close = vi.fn();
    closer.open(close);
    await back();
    expect(close).toHaveBeenCalledTimes(1);
    expect(win.at).toBe(2);
  });
});
