/**
 * Sign out of this browser (VM-2551). Unsent drafts go only when the session really ended (shared machines, VM-83); a
 * failed request keeps them and shows the banner under the top bar: the menu the button sits in closes on the click.
 */
import type { AuthMe } from '@vibem/shared';
import { useMutation, useMutationState, useQueryClient } from '@tanstack/react-query';
import { TriangleAlert, X } from 'lucide-react';
import { api, errorMessage } from '../lib/api.js';
import { forgetNewTokens } from '../lib/newTokens.js';
import { clearDrafts } from '../ui/drafts.js';
import { ME_KEY, noteSignOut } from './AuthGate.js';

export const SIGN_OUT_KEY = ['auth', 'sign-out'] as const;

/** Resolves only when the session ended; also when it did and just the answer got lost on the way. */
export async function endSession(
  logout: () => Promise<unknown> = () => api.ops.authLogout(),
  me: () => Promise<Pick<AuthMe, 'authenticated'>> = () => api.ops.getAuthMe() as Promise<AuthMe>,
): Promise<void> {
  try {
    await logout();
  } catch (err) {
    const now = await me().catch(() => null);
    if (now?.authenticated !== false) throw err;
  }
}

export function useSignOut() {
  const client = useQueryClient();
  return useMutation({
    mutationKey: SIGN_OUT_KEY,
    mutationFn: () => endSession(),
    onSuccess: () => {
      noteSignOut();
      clearDrafts();
      forgetNewTokens();
      void client.invalidateQueries({ queryKey: ME_KEY });
    },
  });
}

/** Says that the last Sign out failed, until it is dismissed or tried again. */
export function SignOutFailedBanner() {
  const client = useQueryClient();
  const signOut = useSignOut();
  const last = useMutationState({
    filters: { mutationKey: SIGN_OUT_KEY },
    select: (m) => ({ status: m.state.status, error: m.state.error }),
  }).at(-1);
  if (last?.status !== 'error') return null;
  const dismiss = () => {
    const cache = client.getMutationCache();
    for (const m of cache.findAll({ mutationKey: SIGN_OUT_KEY })) cache.remove(m);
  };
  return (
    <div
      role="alert"
      className="flex shrink-0 items-center gap-2 border-b border-bd px-6 py-2 text-[13px] text-tx max-md:px-3"
      style={{ background: 'color-mix(in srgb, var(--red) 12%, transparent)' }}
    >
      <TriangleAlert size={14} className="shrink-0 text-red" aria-hidden="true" />
      <span className="min-w-0 flex-1 break-words">
        <strong className="font-semibold">Signing out failed.</strong> {errorMessage(last.error)} You are still signed
        in on this device.
      </span>
      <button
        type="button"
        onClick={() => signOut.mutate()}
        className="h-7 shrink-0 rounded-md border border-bd bg-s1 px-2.5 text-[12px] font-semibold hover:bg-s2 max-md:h-11"
      >
        Try again
      </button>
      <button
        type="button"
        aria-label="Dismiss"
        onClick={dismiss}
        className="flex size-7 shrink-0 items-center justify-center rounded-md text-tx3 hover:bg-s2 hover:text-tx max-md:size-11"
      >
        <X size={14} aria-hidden="true" />
      </button>
    </div>
  );
}
