/** Compact output (SPEC: token economy): one line per item, fields separated by two spaces, no decoration. */

/** Removes control characters so server text can never drive the terminal. */
export function clean(value: unknown): string {
  // eslint-disable-next-line no-control-regex
  return String(value ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '?');
}

/** One-line form of a text (newlines → ` ⏎ `, cut to `max`). */
export function oneLine(value: unknown, max = 120): string {
  const s = clean(value).replace(/\r?\n/g, ' ⏎ ').replace(/\t/g, ' ');
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** Joins non-empty columns. */
export function line(...cols: (string | number | null | undefined | false)[]): string {
  return cols.filter((c) => c !== undefined && c !== null && c !== false && c !== '').join('  ');
}

/** `key: value` lines for a detail view; multi-line values are indented. */
export function detail(fields: [string, unknown][]): string[] {
  const out: string[] = [];
  for (const [k, v] of fields) {
    if (v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0)) continue;
    const text = Array.isArray(v)
      ? v.map((x) => clean(x)).join(', ')
      : clean(typeof v === 'object' ? JSON.stringify(v) : v);
    if (text.includes('\n')) {
      out.push(`${k}:`);
      for (const l of text.split('\n')) out.push(`  ${l}`);
    } else {
      out.push(`${k}: ${text}`);
    }
  }
  return out;
}

export function json(value: unknown): string {
  return JSON.stringify(value, null, 2);
}
