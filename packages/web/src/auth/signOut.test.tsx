// Sign out (VM-2551): a failed request says so and keeps the drafts; they go only when the session ended.
import { MutationObserver, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../lib/api.js';
import { readDraft, writeDraft } from '../ui/drafts.js';
import { SIGN_OUT_KEY, SignOutFailedBanner, endSession, useSignOut } from './signOut.js';

const failed = new ApiError(500, 'internal', 'internal error');
const fails = () => Promise.reject(failed);

function memoryStorage(): Storage {
  const m = new Map<string, string>();
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => void m.set(k, v),
    removeItem: (k) => void m.delete(k),
    key: (i) => [...m.keys()][i] ?? null,
    clear: () => m.clear(),
    get length() {
      return m.size;
    },
  };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

afterEach(() => vi.unstubAllGlobals());

describe('endSession', () => {
  it('does not ask who is signed in after a normal answer', async () => {
    const me = vi.fn();
    await endSession(() => Promise.resolve({ ok: true }), me);
    expect(me).not.toHaveBeenCalled();
  });

  it('fails while the session lives, or when nobody can tell', async () => {
    await expect(endSession(fails, () => Promise.resolve({ authenticated: true }))).rejects.toBe(failed);
    await expect(endSession(fails, () => Promise.reject(new Error('down')))).rejects.toBe(failed);
  });

  it('counts as signed out when only the answer was lost', async () => {
    await expect(endSession(fails, () => Promise.resolve({ authenticated: false }))).resolves.toBeUndefined();
  });
});

describe('useSignOut and its banner', () => {
  /** Signs out against a master answering `status` to the logout; the session lives on unless that is 200. */
  async function signOut(status: number) {
    vi.stubGlobal('localStorage', memoryStorage());
    vi.stubGlobal('fetch', (input: RequestInfo | URL) =>
      Promise.resolve(
        String(input instanceof Request ? input.url : input).includes('/auth/logout')
          ? json(status, status === 200 ? { ok: true } : { error: { code: 'internal', message: 'internal error' } })
          : json(200, { authenticated: status !== 200, setup_required: false }),
      ),
    );
    writeDraft('controller:p1', 'unsent words');
    const client = new QueryClient();
    let mutate: (() => Promise<void>) | undefined;
    const Button = () => {
      mutate = useSignOut().mutateAsync;
      return null;
    };
    const html = () =>
      renderToString(
        <QueryClientProvider client={client}>
          <Button />
          <SignOutFailedBanner />
        </QueryClientProvider>,
      );
    expect(html()).toBe('');
    await mutate!().catch(() => undefined);
    return { html, client };
  }

  it('a failed request shows the banner and keeps the drafts; a new try hides it', async () => {
    const { html, client } = await signOut(500);
    expect(html()).toContain('Signing out failed.');
    expect(html()).toContain('role="alert"');
    expect(readDraft('controller:p1')).toBe('unsent words');
    void new MutationObserver(client, { mutationKey: SIGN_OUT_KEY, mutationFn: () => new Promise(() => {}) }).mutate();
    expect(html()).toBe('');
  });

  it('a successful one removes the drafts and shows nothing', async () => {
    const { html } = await signOut(200);
    expect(html()).toBe('');
    expect(readDraft('controller:p1')).toBe('');
  });
});
