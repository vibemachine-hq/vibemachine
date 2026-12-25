/**
 * Called when a dialog opens: drops the error an earlier try left in its mutations, which is not one of this dialog
 * (VM-2996). A mutation still running is left alone.
 */
export function openClean(...mutations: readonly { isPending: boolean; reset: () => void }[]): void {
  for (const m of mutations) if (!m.isPending) m.reset();
}
