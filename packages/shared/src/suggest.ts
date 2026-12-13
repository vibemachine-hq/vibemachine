// Did-you-mean suggestions (task VM-807; shared since VM-1768: the master suggests `--fields` names too).

/** Edit distance with transpositions (optimal string alignment): `tsak` → `task` is 1. */
export function editDistance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) =>
    Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)),
  );
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, d[i - 2]![j - 2]! + 1);
      d[i]![j] = v;
    }
  }
  return d[a.length]![b.length]!;
}

/**
 * The closest candidates within edit distance `max` of `word` (a candidate starting with it, 3+ letters, counts as 1):
 * only the nearest ones, at most three, alphabetical among equals.
 */
export function closest(word: string, candidates: Iterable<string>, max = 2): string[] {
  const scored = [...new Set(candidates)]
    .filter((c) => c !== word)
    .map((c) => ({ c, d: c.startsWith(word) && word.length >= 3 ? 1 : editDistance(word, c) }))
    .filter((x) => x.d <= max);
  const best = Math.min(...scored.map((x) => x.d));
  return scored
    .filter((x) => x.d === best)
    .map((x) => x.c)
    .sort()
    .slice(0, 3);
}

/**
 * Names close to `word` for a did-you-mean (VM-1768): {@link closest}, else names sharing its first word part
 * (`task_key` → `task_id`, `account` → `account_id`).
 */
export function suggestNames(word: string, candidates: Iterable<string>): string[] {
  const all = [...new Set(candidates)];
  const near = closest(word, all);
  if (near.length > 0) return near;
  const head = word.split(/[_.-]/)[0]!;
  if (head.length < 3) return [];
  return all
    .filter((c) => c !== word && c.split(/[_.-]/)[0] === head)
    .sort()
    .slice(0, 3);
}
