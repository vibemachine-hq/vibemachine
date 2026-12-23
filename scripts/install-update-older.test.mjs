// VM-2390: `install.sh --update` picks the newest release itself unless --version names one. On a nightly or release
// candidate ahead of the last stable release that pick is older: it is not installed, for Docker and native installs
// (the older master runs on the newer database, but its backup, which every update needs, refuses it).
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { dockerInstall } from './install-docker-fake.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const STABLE = 'v0.6.0';
const NIGHTLY = '0.6.1-nightly.20261221';
const NEXT_NIGHTLY = '0.6.1-nightly.20261222';
const NEXT = 'v0.7.0';

describe('install.sh --update without a version on a Docker install (VM-2390)', () => {
  let m;
  beforeEach(() => {
    m = dockerInstall([STABLE, NIGHTLY, NEXT_NIGHTLY, NEXT]);
    m.releases(STABLE, [NIGHTLY, STABLE]);
  });
  afterEach(() => m.remove());
  const on = (version) => expect(m.install('--version', version, '--host', '192.0.2.10').status).toBe(0);
  const update = (...args) => {
    const r = m.install('--update', ...args);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    return r.stdout;
  };

  it('a newer nightly stays, and the output names both ways on', () => {
    on(NIGHTLY);
    const out = update();
    expect(m.state()).toEqual({ runs: NIGHTLY, env: NIGHTLY, events: [] });
    expect(out).not.toContain('→');
    expect(out).toContain(`${NIGHTLY} is newer than the newest stable release (${STABLE}): nothing to do.`);
    expect(out).toContain('--channel prerelease');
    expect(out).toContain(`--version ${STABLE} goes back`);
    // --force re-installs a version, it does not choose an older one.
    update('--force');
    expect(m.state().runs).toBe(NIGHTLY);
  });

  it('a stable release ahead of the newest nightly stays with --version nightly', () => {
    on(NEXT);
    expect(update('--version', 'nightly')).toContain(`newer than the newest nightly release (${NIGHTLY})`);
    expect(m.state().runs).toBe(NEXT);
  });

  it('newer releases are installed: stable over stable and over a nightly, a nightly with --channel prerelease', () => {
    on(NIGHTLY);
    m.releases(STABLE, [NEXT_NIGHTLY, NIGHTLY, STABLE]);
    update('--channel', 'prerelease');
    expect(m.state().runs).toBe(NEXT_NIGHTLY);
    m.releases(NEXT);
    update();
    expect(m.state().runs).toBe(NEXT);
  });

  it('--version goes back when the owner asks for it', () => {
    on(NIGHTLY);
    update('--version', STABLE);
    expect(m.state().runs).toBe(STABLE);
  });
});

describe('install.sh --update without a version on a native install (VM-2390)', () => {
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'vibem-native-update-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** Runs --update on a master of `version` with STABLE as the newest release: what `vibem` was called with. */
  const update = (version, ...args) => {
    const at = (p) => join(dir, p);
    const bundle = `vibemachine-${STABLE.slice(1)}-linux-amd64.tar.gz`;
    for (const d of ['bin', 'app', 'api/releases', `rel/download/${STABLE}`]) mkdirSync(at(d), { recursive: true });
    writeFileSync(at('api/releases/latest'), `{\n  "tag_name": "${STABLE}"\n}\n`);
    writeFileSync(at(`rel/download/${STABLE}/${bundle}`), 'bundle');
    const sum = createHash('sha256').update('bundle').digest('hex');
    writeFileSync(at(`rel/download/${STABLE}/${bundle}.sha256`), `${sum}  ${bundle}\n`);
    writeFileSync(at('bin/vibem'), `#!/bin/sh\necho "$*" >>'${at('calls')}'\n`);
    chmodSync(at('bin/vibem'), 0o755);
    const conf = {
      PREFIX: at('app'),
      DATA: at('data'),
      BIN: at('bin'),
      ROLE: 'master',
      ARCH: 'amd64',
      VERSION: version,
    };
    writeFileSync(
      at('install.conf'),
      Object.entries(conf)
        .map(([k, v]) => `VIBEM_INSTALL_${k}=${v}\n`)
        .join(''),
    );
    const r = spawnSync('/bin/sh', [join(ROOT, 'install.sh'), '--update', '--native', ...args], {
      encoding: 'utf8',
      env: {
        PATH: '/usr/bin:/bin',
        HOME: dir,
        VIBEM_INSTALL_OS: 'Linux',
        VIBEM_INSTALL_UID: '0',
        VIBEM_INSTALL_CONF: at('install.conf'),
        VIBEM_INSTALL_API_URL: `file://${at('api')}`,
        VIBEM_INSTALL_RELEASES_URL: `file://${at('rel')}`,
      },
    });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    return existsSync(at('calls')) ? readFileSync(at('calls'), 'utf8') : '';
  };

  it('does not hand the older stable bundle to vibem self-update', () => {
    expect(update(NIGHTLY)).toBe('');
  });

  it('hands over a newer one, and an older one named with --version', () => {
    expect(update('0.5.9')).toContain('self-update --to ');
    rmSync(join(dir, 'calls'));
    expect(update(NIGHTLY, '--version', STABLE)).toContain('self-update --to ');
  });
});
