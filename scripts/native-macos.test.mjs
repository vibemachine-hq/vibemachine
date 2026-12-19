import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// The macOS (launchd) paths of images/native/install.sh (VM-2168) on Linux: scripts/native-macos-check.sh stands in for
// launchctl, dscl, id and chown and installs a stub darwin bundle as LaunchAgents and LaunchDaemons.
describe('native install on macOS (VM-2168)', () => {
  it('passes every check of scripts/native-macos-check.sh', () => {
    const result = spawnSync('sh', [join(ROOT, 'scripts/native-macos-check.sh')], { encoding: 'utf8' });
    expect(result.stdout + result.stderr).toContain('all native macOS installer checks passed');
    expect(result.status).toBe(0);
  }, 60_000);
});

// macOS runs these with /bin/sh = bash 3.2 in POSIX mode, which Linux shells (dash, bash 5) do not reproduce (VM-2168):
// - a quote inside ${name:-…} in double quotes opens a quoted string that swallows the script up to the next quote
//   (the darwin bundle's installer died with `docker_host: unbound variable` 140 lines later);
// - `NAME=value fn …` before a shell function keeps NAME set after the call.
const MAC_SCRIPTS = [
  'install.sh',
  'images/native/install.sh',
  'scripts/install-macos-check.sh',
  'scripts/native-macos-check.sh',
  'scripts/native-macos-it.sh',
  'scripts/native-bundle-darwin.sh',
];

describe('shell scripts run by macOS /bin/sh (bash 3.2, VM-2168)', () => {
  it.each(MAC_SCRIPTS)('%s has no quote inside a ${…:-…} expansion', (file) => {
    const lines = readFileSync(join(ROOT, file), 'utf8').split('\n');
    const hits = lines
      .map((line, i) => ({ line, n: i + 1 }))
      .filter(({ line }) => !/^\s*#/.test(line) && /\$\{[A-Za-z_][A-Za-z0-9_]*:?[-+=?][^}]*'/.test(line));
    expect(hits.map(({ n, line }) => `${file}:${n}: ${line.trim()}`)).toEqual([]);
  });

  it.each(MAC_SCRIPTS)('%s unsets variables assigned before a shell function call', (file) => {
    const text = readFileSync(join(ROOT, file), 'utf8');
    const fns = [...text.matchAll(/^\s*([A-Za-z_][A-Za-z0-9_]*)\(\)\s*\{/gm)].map((m) => m[1]);
    const lines = text.split('\n');
    const hits = [];
    lines.forEach((line, i) => {
      const m = /^\s*((?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|[^\s"]+)\s+)+)([A-Za-z_][A-Za-z0-9_]*)(?:\s|$)/.exec(line);
      if (!m || !fns.includes(m[2])) return;
      // The statement may go on over continuation lines; the next line after it must unset what it assigned.
      let j = i;
      while (lines[j]?.trimEnd().endsWith('\\')) j += 1;
      const next = lines[j + 1]?.trim() ?? '';
      const names = [...m[1].matchAll(/([A-Za-z_][A-Za-z0-9_]*)=/g)].map((a) => a[1]);
      const unset = next.startsWith('unset ') ? next.slice(6).split(/\s+/) : [];
      if (!names.every((n) => unset.includes(n))) hits.push(`${file}:${i + 1}: ${line.trim()}`);
    });
    expect(hits).toEqual([]);
  });
});
