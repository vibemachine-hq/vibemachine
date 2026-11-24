/**
 * Task key prefixes (SPEC §4.1/§4.3): each project gets an immutable upper-case prefix, tasks get `PREFIX-N`.
 *
 * Derivation from the slug (and the display name as a hint):
 * - slug with several `-` separated words → initials of up to 4 words (`sync-music` → `SM`);
 * - single-word slug whose name has several words or camelCase humps → their initials (`syncmusic` +
 *   "SyncMusic" → `SM`);
 * - otherwise the first 3 characters of the slug (`vibemachine` → `VIB`, `ab` → `AB`);
 * - a prefix must start with a letter, so `3d-print` → `P3P` style results get a leading `P`.
 * Collisions with existing prefixes get a numeric suffix (`SM`, `SM2`, `SM3`, …).
 */
export const KEY_PREFIX_PATTERN = /^[A-Z][A-Z0-9]{0,9}$/;

export function deriveKeyPrefix(slug: string, name?: string): string {
  const words = slug.split('-').filter(Boolean);
  let prefix: string;
  if (words.length >= 2) {
    prefix = initials(words);
  } else {
    const nameWords = name ? splitName(name) : [];
    prefix = nameWords.length >= 2 ? initials(nameWords) : (words[0] ?? '').slice(0, 3);
  }
  prefix = prefix.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (prefix === '') prefix = 'P';
  if (!/^[A-Z]/.test(prefix)) prefix = `P${prefix}`;
  return prefix.slice(0, 8);
}

/** First candidate not in `taken`: `base`, `base2`, `base3`, … */
export function uniqueKeyPrefix(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base}${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}

export function formatTaskKey(prefix: string, seq: number): string {
  return `${prefix}-${seq}`;
}

function initials(words: string[]): string {
  return words
    .slice(0, 4)
    .map((w) => w[0] ?? '')
    .join('');
}

/** Splits a display name into words on non-alphanumerics and camelCase humps ("SyncMusic App" → 3 words). */
function splitName(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
}
