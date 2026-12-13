// lan_address (VM-1396, VM-1852): the compose installer (install.sh) and the native one (images/native/install.sh)
// print the same LAN address: the default route's source address, else the first non-bridge address of `hostname -I`.
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPTS = ['install.sh', 'images/native/install.sh'];

/** The lan_address block of an installer, from its start marker to its end marker. */
const block = (file) => {
  const text = readFileSync(join(ROOT, file), 'utf8');
  const m = /^# --- lan_address:.*?^# --- end lan_address ---$/ms.exec(text);
  if (!m) throw new Error(`${file}: no lan_address block`);
  return m[0];
};

describe('lan_address of the installers (VM-1852)', () => {
  let dir;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'vibem-lan-'));
    // Fakes: docker0 and a compose bridge listed first by hostname -I; the route comes from $ROUTE.
    writeFileSync(
      join(dir, 'hostname'),
      '#!/bin/sh\n[ "$1" = -I ] && echo "172.17.0.1 172.18.0.1 10.0.1.20 fd00::5"\n',
    );
    writeFileSync(
      join(dir, 'ip'),
      [
        '#!/bin/sh',
        'case "$*" in',
        '  *"route get"*) [ -n "$ROUTE" ] && echo "$ROUTE" ;;',
        '  *"addr show"*) printf "%s\\n" "3: docker0    inet 172.17.0.1/16 brd 172.17.255.255 scope global docker0"' +
          ' "4: br-1a2b    inet 172.18.0.1/16 scope global br-1a2b" "2: eth0    inet 10.0.1.20/24 scope global eth0" ;;',
        'esac',
        '',
      ].join('\n'),
    );
    chmodSync(join(dir, 'hostname'), 0o755);
    chmodSync(join(dir, 'ip'), 0o755);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const run = (file, route) => {
    const fn = join(dir, 'fn.sh');
    writeFileSync(fn, block(file));
    return execFileSync('sh', ['-c', '. "$1"; lan_address', 'sh', fn], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, ROUTE: route },
    });
  };

  it('is the same block in both installers', () => {
    expect(block(SCRIPTS[1])).toBe(block(SCRIPTS[0]));
  });

  for (const file of SCRIPTS) {
    it(`${file}: the default route's source address`, () => {
      expect(run(file, '192.0.2.1 via 10.0.1.1 dev eth0 src 10.0.1.30 uid 1000')).toBe('10.0.1.30');
    });
    it(`${file}: without a route, the first non-bridge address of hostname -I`, () => {
      expect(run(file, '')).toBe('10.0.1.20');
    });
  }

  it('the native installer prints the master URL with lan_address', () => {
    const text = readFileSync(join(ROOT, SCRIPTS[1]), 'utf8');
    expect(text).toContain('addr="$(lan_address)"');
    expect(text).not.toMatch(/hostname -I[^\n]*awk '\{print \$1\}'/);
  });
});
