/**
 * Unsaved edits when the saved document changes under them (VM-2589): fields the draft changed against `prev` (what it
 * was based on) keep the draft's value, every other field follows `saved`. A missing key is a value too (removed or
 * added). `clashes`: edited fields that the new version changed as well, to something else than the draft has; saving
 * the draft replaces that change.
 */
export function rebase<T>(
  draft: Readonly<Record<string, T>>,
  prev: Readonly<Record<string, T>>,
  saved: Readonly<Record<string, T>>,
): { next: Record<string, T>; clashes: string[] } {
  const same = (a: T | undefined, b: T | undefined) => JSON.stringify(a) === JSON.stringify(b);
  const next: Record<string, T> = { ...saved };
  const clashes: string[] = [];
  for (const k of new Set([...Object.keys(prev), ...Object.keys(draft)])) {
    if (same(draft[k], prev[k])) continue;
    if (!same(saved[k], prev[k]) && !same(saved[k], draft[k])) clashes.push(k);
    if (k in draft) next[k] = draft[k]!;
    else delete next[k];
  }
  return { next, clashes };
}
