/**
 * API tokens created here whose value was not dismissed yet (VM-2590). The master shows a value only once, so they
 * live outside the page: opening another section or creating a second token loses none. In memory only, never stored;
 * a sign-out and a reload of the app forget them.
 */
import type { ApiTokenCreated } from '@vibem/shared';
import { useSyncExternalStore } from 'react';

let tokens: readonly ApiTokenCreated[] = [];
const listeners = new Set<() => void>();

function set(next: readonly ApiTokenCreated[]): void {
  tokens = next;
  for (const l of listeners) l();
}

export const newTokens = (): readonly ApiTokenCreated[] => tokens;
/** Newest first. */
export const keepNewToken = (t: ApiTokenCreated): void => set([t, ...tokens]);
/** Dismissed, or revoked: the value is not shown again. */
export const forgetNewToken = (id: string): void => set(tokens.filter((t) => t.token.id !== id));
export const forgetNewTokens = (): void => set([]);

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => void listeners.delete(cb);
}

export const useNewTokens = (): readonly ApiTokenCreated[] => useSyncExternalStore(subscribe, newTokens, newTokens);
