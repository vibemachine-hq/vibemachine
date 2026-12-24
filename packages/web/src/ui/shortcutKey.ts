/**
 * The key of a shortcut, lower case (VM-2623). A layout without Latin letters (Ukrainian, Greek, Arabic, …) sends its
 * own letter or digit: then the key's position counts, as on a US keyboard (`л` on KeyK → `k`). Latin layouts keep what
 * they type, wherever the key sits (Dvorak, AZERTY).
 */
export function shortcutKey(e: Pick<KeyboardEvent, 'key' | 'code'>): string {
  const own = /^(?:\p{L}|\p{Nd})$/u.test(e.key) && !/^[\p{Script=Latin}0-9]$/u.test(e.key);
  const at = own ? /^(?:Key([A-Z])|Digit([0-9]))$/.exec(e.code) : null;
  return (at?.[1] ?? at?.[2] ?? e.key).toLowerCase();
}
