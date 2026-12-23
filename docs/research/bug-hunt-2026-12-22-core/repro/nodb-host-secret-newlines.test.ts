// VM-2222 (core bug hunt 2026-12-22): a secret with line breaks (SSH key, PEM certificate, service account JSON) reaches
// a host run with the two characters `\n` instead of each line break. envFileLine() writes `\n`, but systemd's
// EnvironmentFile= parser unescapes only `"`, `\`, `` ` `` and `$` in double quotes and keeps any other backslash; a real
// line break inside the quotes is what it reads as one. Expected: "secretEnv: secret environment of the session", the
// same value a Docker run gets (SPEC §3.4 secrets).
import { expect, it } from 'vitest';
import { envFileLine } from '../../../../packages/node/src/host/runtime.js';

/**
 * The double-quote part of parse_env_file_internal() in systemd's src/basic/env-file.c (v246 and later). Checked against
 * load_env_file() of the real libsystemd-shared-252 (Debian 12): `A="a\nb"` gives the 4 characters a \ n b.
 */
function systemdValue(line: string): string {
  const body = line.slice(line.indexOf('="') + 2);
  let out = '';
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (c === '"') return out;
    if (c !== '\\') {
      out += c;
      continue;
    }
    const next = body[++i]!;
    if ('"\\`$'.includes(next)) out += next;
    else if (next !== '\n') out += `\\${next}`;
  }
  throw new Error('unterminated value');
}

it('control: quotes, dollars and backslashes arrive unchanged', () => {
  expect(systemdValue(envFileLine('T', 'a"b\\c$d`e'))).toBe('a"b\\c$d`e');
});

it('a multi-line secret arrives with its line breaks', () => {
  const key = '-----BEGIN KEY-----\nAAAA\nBBBB\n-----END KEY-----\n'; // secret-scan: allow (fake)
  expect(systemdValue(envFileLine('DEPLOY_KEY', key))).toBe(key);
});
