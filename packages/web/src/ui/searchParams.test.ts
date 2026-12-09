// Search param updates start from the live URL (task VM-1410).
import { describe, expect, it } from 'vitest';
import { liveSearch } from './searchParams.js';

const win = (pathname: string, search: string) => ({ location: { pathname, search } }) as Pick<Window, 'location'>;

describe('liveSearch (VM-1410)', () => {
  it('the browser URL when it shows the route: a filter set right before the render is kept', () => {
    // The type chip changed the URL; the router still renders the params from before it.
    const stale = new URLSearchParams('view=fyi');
    const next = liveSearch('/inbox', stale, win('/inbox', '?view=fyi&type=assumption'));
    next.set('project', 'shop');
    expect(next.toString()).toBe('view=fyi&type=assumption&project=shop');
  });

  it("another path (a memory router in tests, a route left): the router's params", () => {
    const router = new URLSearchParams('view=needs');
    expect(liveSearch('/inbox', router, win('/', '?x=1')).toString()).toBe('view=needs');
    expect(liveSearch('/projects/demo/inbox', router, win('/projects/demo/inbox', '?a=1')).toString()).toBe('a=1');
    expect(liveSearch('/p/ä', router, win('/p/%C3%A4', '?b=2')).toString()).toBe('b=2');
    // A copy: the caller may change it freely.
    const copy = liveSearch('/inbox', router, win('/x', ''));
    copy.set('y', '1');
    expect(router.toString()).toBe('view=needs');
  });
});
