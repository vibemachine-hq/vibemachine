/** Names spelled in lower case, also at the start of a sentence. */
const LOWER_CASE_NAMES: ReadonlySet<string> = new Set([
  'ghcr',
  'kubectl',
  'npm',
  'ntfy',
  'pnpm',
  'ssh',
  'systemd',
  'vibem',
]);

/**
 * The master words its messages in lower case; shown on their own they start with a capital. What begins with a name
 * keeps its case (VM-656, VM-2993): a product written in lower case (`ntfy is unreachable`), an address or scheme
 * (`tcp:// needs TLS`), a config key or a path (`settings.room …`).
 */
export function capitalFirst(text: string): string {
  if (!text) return text;
  const word = /^[a-z][\w-]*/.exec(text)?.[0] ?? '';
  if (LOWER_CASE_NAMES.has(word) || /^[a-z][\w+-]*(?::\/\/|[._/][\w./-])/.test(text) || word.includes('_')) return text;
  return text[0]!.toUpperCase() + text.slice(1);
}
