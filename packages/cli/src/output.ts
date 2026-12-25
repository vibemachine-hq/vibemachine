/** Compact output (SPEC: token economy): one line per item, fields separated by two spaces, no decoration. */

/**
 * Text as plain text: plain colour codes go, CRLF becomes a newline and every other control character but tab and
 * newline a `?`. `Context.out`, `.err` and `.print` pass everything through it (VM-2268); what a command hands through
 * byte for byte on purpose (exec, container logs, `repo cat`) uses `ctx.io` itself.
 */
export function clean(value: unknown): string {
  return (
    String(value ?? '')
      // eslint-disable-next-line no-control-regex
      .replace(/\u001b\[[0-9;:]*m/g, '')
      .replace(/\r\n/g, '\n')
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '?')
  );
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

/** Pretty JSON; the control characters JSON leaves as they are (DEL, C1) are escaped too, the value stays the same. */
export function json(value: unknown): string {
  // `undefined` has no JSON text: it is printed as such, as before.
  return String(JSON.stringify(value, null, 2)).replace(
    /[\u007f-\u009f]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

/** The permission check of an integration or git provider test (VM-1420). */
export interface PermissionCheck {
  permissions?: { name: string; required: string; granted: string | null; ok: boolean; feature: string }[] | undefined;
  app_events?: { name: string; subscribed: boolean; feature: string }[] | undefined;
  permissions_note?: string | null | undefined;
}

/**
 * A GitHub App's permissions as a table — `ok`, `MISSING` (none granted) or `LOW` (granted below the required level),
 * the granted and required level and the feature — then its event subscriptions; a token's scopes in one line.
 */
export function permissionLines(r: PermissionCheck): string[] {
  const out: string[] = [];
  if (r.permissions?.length) {
    const width = Math.max(...r.permissions.map((p) => p.name.length));
    out.push('permissions (granted / required — what needs it):');
    for (const p of r.permissions) {
      const mark = p.ok ? 'ok     ' : p.granted ? 'LOW    ' : 'MISSING';
      out.push(
        `  ${mark} ${p.name.padEnd(width)}  ${(p.granted ?? 'none').padEnd(5)} / ${p.required.padEnd(5)}  ${p.feature}`,
      );
    }
  }
  if (r.app_events?.length) {
    const on = r.app_events.filter((e) => e.subscribed).map((e) => e.name);
    const off = r.app_events.filter((e) => !e.subscribed);
    out.push(`App events: ${on.length ? on.join(', ') : 'none subscribed'}`);
    for (const e of off) out.push(`  not subscribed: ${e.name} (${e.feature}; repo webhooks still deliver it)`);
  }
  if (r.permissions_note) out.push(`permissions: ${r.permissions_note}`);
  return out;
}
