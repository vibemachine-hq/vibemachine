/**
 * `ask` permissions inside services (task VM-899): a request that carries the owner's approval of exactly this call
 * (`X-Vibem-Confirm`, checked by the route guard) runs its handler in this context, so a service resolving a capability
 * set to `ask` lets it through instead of asking again. Outside a request nothing is approved.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const storage = new AsyncLocalStorage<{ approved: boolean }>();

/** Runs `fn` with the approval state of the current call. */
export function withAskApproval<T>(approved: boolean, fn: () => T): T {
  return storage.run({ approved }, fn);
}

/** Whether the current call was approved by the owner (a valid, unused confirmation of exactly this call). */
export function askApproved(): boolean {
  return storage.getStore()?.approved === true;
}
