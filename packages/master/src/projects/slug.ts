/** Ukrainian/Russian Cyrillic → Latin (simplified, URL-friendly). */
// prettier-ignore
const CYRILLIC: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'h', ґ: 'g', д: 'd', е: 'e', є: 'ye', ё: 'yo', ж: 'zh', з: 'z', и: 'y', і: 'i',
  ї: 'yi', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f',
  х: 'kh', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'shch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
};

/** Longest slug (SLUG_PATTERN allows 64 chars). */
export const SLUG_MAX = 64;

/**
 * Derives a project slug from a display name (SPEC §4.1): lower-case ASCII words joined by `-`, camelCase split
 * ("SyncMusic" → `sync-music`), Cyrillic transliterated, diacritics dropped; `project` when nothing is left.
 */
export function slugify(name: string): string {
  const spaced = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
  const ascii = [...spaced.toLowerCase().normalize('NFKD')]
    .map((ch) => CYRILLIC[ch] ?? ch)
    .join('')
    .replace(/[̀-ͯ]/g, '');
  const slug = ascii
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, SLUG_MAX)
    .replace(/-+$/, '');
  return slug || 'project';
}

/** First free slug: `base`, `base-2`, `base-3`, … (kept within {@link SLUG_MAX}). */
export function uniqueSlug(base: string, taken: (slug: string) => boolean): string {
  if (!taken(base)) return base;
  for (let n = 2; ; n++) {
    const suffix = `-${n}`;
    const candidate = `${base.slice(0, SLUG_MAX - suffix.length).replace(/-+$/, '')}${suffix}`;
    if (!taken(candidate)) return candidate;
  }
}
