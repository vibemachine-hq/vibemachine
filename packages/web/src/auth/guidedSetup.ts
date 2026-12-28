/** Whether the guided first run was left half way. */

/** Session flag: setup is done, the guided steps are still open (VM-1657). */
export const GUIDED_KEY = 'vm-guided-setup';

export function draftStorage(): Storage | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage;
  } catch {
    return null;
  }
}

export function guidedPending(storage: Storage | null = draftStorage()): boolean {
  try {
    return storage?.getItem(GUIDED_KEY) === '1';
  } catch {
    return false;
  }
}
