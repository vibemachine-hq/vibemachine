import { describe, expect, it } from 'vitest';
import { installState, NAVIGATE_MESSAGE, routeFromWorker } from './pwa.js';

const env = {
  isSecureContext: true,
  standalone: false,
  userAgent: 'Mozilla/5.0 (X11; Linux)',
  hasPrompt: false,
  installed: false,
};

describe('PWA install state (task 85)', () => {
  it('follows the environment', () => {
    expect(installState({ ...env, hasPrompt: true })).toBe('available');
    expect(installState(env)).toBe('unavailable');
    expect(installState({ ...env, isSecureContext: false, hasPrompt: true })).toBe('insecure');
    expect(installState({ ...env, standalone: true, isSecureContext: false })).toBe('installed');
    expect(installState({ ...env, installed: true })).toBe('installed');
    expect(installState({ ...env, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' })).toBe('ios');
  });
});

describe('notification taps route in the app (task VM-935)', () => {
  const origin = 'https://vm.example.com';
  it('navigates to the same-origin path and answers on the port', () => {
    const seen: string[] = [];
    const replies: unknown[] = [];
    const port = { postMessage: (m: unknown) => replies.push(m) } as unknown as MessagePort;
    expect(
      routeFromWorker({ type: NAVIGATE_MESSAGE, url: `${origin}/inbox?item=01ABC` }, port, (u) => seen.push(u), origin),
    ).toBe(true);
    expect(
      routeFromWorker({ type: NAVIGATE_MESSAGE, url: '/inbox?group=g1#x' }, undefined, (u) => seen.push(u), origin),
    ).toBe(true);
    expect(seen).toEqual(['/inbox?item=01ABC', '/inbox?group=g1#x']);
    expect(replies).toEqual([{ ok: true }]);
  });
  it('ignores other messages and other origins', () => {
    const seen: string[] = [];
    const nav = (u: string) => seen.push(u);
    expect(routeFromWorker(null, undefined, nav, origin)).toBe(false);
    expect(routeFromWorker({ type: 'other', url: '/inbox' }, undefined, nav, origin)).toBe(false);
    expect(routeFromWorker({ type: NAVIGATE_MESSAGE, url: 'https://evil.example.org/x' }, undefined, nav, origin)).toBe(
      false,
    );
    expect(routeFromWorker({ type: NAVIGATE_MESSAGE, url: 42 }, undefined, nav, origin)).toBe(false);
    expect(seen).toEqual([]);
  });
});
