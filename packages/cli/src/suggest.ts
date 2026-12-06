// Did-you-mean suggestions for unknown commands, subcommands and options (task VM-807).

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

/** ` — did you mean a, b?` or nothing. */
export function didYouMean(options: string[]): string {
  return options.length > 0 ? ` — did you mean ${options.join(', ')}?` : '';
}
