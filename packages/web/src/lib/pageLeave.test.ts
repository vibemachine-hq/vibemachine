// The events that may be a page's last ones (VM-2706), and the requests that outlive it.
import { afterEach, expect, it, vi } from 'vitest';
import { KEEPALIVE_MAX_BYTES, keepaliveFetch } from './api.js';
import { onPageLeave } from './pageLeave.js';

afterEach(() => vi.unstubAllGlobals());

it('calls leave when the page is hidden, unloads or goes away, not when it is shown', () => {
  const doc = Object.assign(new EventTarget(), { visibilityState: 'hidden' });
  const win = new EventTarget();
  vi.stubGlobal('document', doc);
  vi.stubGlobal('window', win);
  const leave = vi.fn();
  const off = onPageLeave(leave);
  doc.dispatchEvent(new Event('visibilitychange'));
  expect(leave).toHaveBeenCalledTimes(1);
  doc.visibilityState = 'visible';
  doc.dispatchEvent(new Event('visibilitychange'));
  expect(leave).toHaveBeenCalledTimes(1);
  win.dispatchEvent(new Event('beforeunload'));
  win.dispatchEvent(new Event('pagehide'));
  expect(leave).toHaveBeenCalledTimes(3);
  off();
  doc.visibilityState = 'hidden';
  doc.dispatchEvent(new Event('visibilitychange'));
  win.dispatchEvent(new Event('pagehide'));
  expect(leave).toHaveBeenCalledTimes(3);
});

it('keepalive only while the bodies on their way fit the limit of the browser', async () => {
  const kept: boolean[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    kept.push(init.keepalive === true);
    return new Response('{}');
  });
  const post = (n: number) => keepaliveFetch('/x', { method: 'POST', headers: {}, body: 'x'.repeat(n) });
  await Promise.all([post(KEEPALIVE_MAX_BYTES - 10), post(11), post(10)]);
  await post(KEEPALIVE_MAX_BYTES);
  expect(kept).toEqual([true, false, true, true]);
});
