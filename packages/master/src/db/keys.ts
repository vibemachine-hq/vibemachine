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
export { deriveKeyPrefix, KEY_PREFIX_PATTERN, uniqueKeyPrefix } from '@vibem/shared';

export function formatTaskKey(prefix: string, seq: number): string {
  return `${prefix}-${seq}`;
}
