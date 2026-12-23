// VM-2222: `install.sh --update` without `--version` takes the newest *stable* release and only checks that it is not the
// installed version. On a nightly or release candidate, which is newer than the last stable release, it installs that older
// release over it, for Docker and native installs. Nothing stops the older master: it starts on the database the newer one
// migrated (packages/master/src/db/database.ts runMigrations ignores unknown rows). But `vibem-master backup` refuses such a
// database, and every later update needs that backup first: the way forward is closed as well.
// Expected (docs/INSTALL.md › Updating, "It prints from → to first; already on the target, it does nothing"; DECISIONS
// VM-590: self-update takes the newest, "never downgrading on its own"; the master's own update check offers only newer
// versions): nothing is installed; `--version` still goes back on purpose.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runAdmin } from '../../../../packages/master/src/admin.js';
import { createMasterDatabase } from '../../../../packages/master/src/db/index.js';
import { dockerInstall } from '../../../../scripts/install-docker-fake.mjs';

const STABLE = 'v0.6.0';
const NIGHTLY = '0.6.1-nightly.20261221';

describe('install.sh --update on an install that is newer than the last stable release (VM-2222)', () => {
  let m: ReturnType<typeof dockerInstall>;
  beforeEach(() => {
    m = dockerInstall([STABLE, NIGHTLY, 'v0.7.0']);
    m.releases(STABLE, [NIGHTLY, STABLE]);
  });
  afterEach(() => m.remove());

  it('control: an older stable install goes to the newest stable release', () => {
    expect(m.install('--version', STABLE, '--host', '192.0.2.10').status).toBe(0);
    m.releases('v0.7.0');
    const r = m.install('--update');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(m.state().runs).toBe('v0.7.0');
  });

  it('control: --version goes back when the owner asks for it', () => {
    expect(m.install('--version', NIGHTLY, '--host', '192.0.2.10').status).toBe(0);
    const r = m.install('--update', '--version', STABLE);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(m.state().runs).toBe(STABLE);
  });

  it('a plain --update leaves the newer nightly in place', () => {
    expect(m.install('--version', NIGHTLY, '--host', '192.0.2.10').status).toBe(0);
    const r = m.install('--update');
    // While the bug is there: "0.6.1-nightly.20261221 → v0.6.0" … "Updated", exit 0, and v0.6.0 runs.
    expect({ runs: m.state().runs, out: /→ v0\.6\.0/.exec(r.stdout)?.[0] ?? null }).toEqual({ runs: NIGHTLY, out: null });
  });
});

describe('the same with a native install (VM-2222)', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'vibem-rel-native-update-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('a plain --update does not hand the older stable bundle to vibem self-update', () => {
    const at = (p: string) => join(dir, p);
    const bundle = `vibemachine-${STABLE.slice(1)}-linux-amd64.tar.gz`;
    for (const d of ['bin', 'app', 'api/releases', `rel/download/${STABLE}`]) mkdirSync(at(d), { recursive: true });
    writeFileSync(at('api/releases/latest'), `{\n  "tag_name": "${STABLE}"\n}\n`);
    writeFileSync(at(`rel/download/${STABLE}/${bundle}`), 'bundle');
    const sum = spawnSync('sha256sum', [bundle], { cwd: at(`rel/download/${STABLE}`), encoding: 'utf8' }).stdout;
    writeFileSync(at(`rel/download/${STABLE}/${bundle}.sha256`), sum);
    writeFileSync(at('bin/vibem'), `#!/bin/sh\necho "$*" >>'${at('calls')}'\n`);
    chmodSync(at('bin/vibem'), 0o755);
    const conf = { PREFIX: at('app'), DATA: at('data'), ETC: dir, BIN: at('bin'), UNITDIR: dir, ROLE: 'master', ARCH: 'amd64', VERSION: NIGHTLY };
    writeFileSync(at('install.conf'), Object.entries(conf).map(([k, v]) => `VIBEM_INSTALL_${k}=${v}\n`).join(''));
    const r = spawnSync('/bin/sh', [resolve('install.sh'), '--update', '--native'], {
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
    const calls = existsSync(at('calls')) ? readFileSync(at('calls'), 'utf8') : '';
    // While the bug is there: "self-update --to …/vibemachine-0.6.0-linux-amd64.tar.gz --sha256 …".
    expect(calls, r.stdout + r.stderr).toBe('');
  });

  it('why it matters: the older master opens the newer database, but its backup command refuses it', async () => {
    const path = join(dir, 'vibem.db');
    createMasterDatabase({ path }).close();
    const newer = createMasterDatabase({ path });
    newer.sqlite.prepare('INSERT INTO "__drizzle_migrations" ("hash", "created_at") VALUES (?, ?)').run('of-the-nightly', 4e12);
    newer.close();
    createMasterDatabase({ path }).close(); // starts
    const err: string[] = [];
    const env = { VIBEM_DATA_DIR: dir, VIBEM_DB_PATH: path };
    const code = await runAdmin(['backup'], { readStdin: () => Promise.resolve(''), out: () => {}, err: (l) => err.push(l), env });
    expect(code).toBe(1);
    expect(err.join('\n')).toContain('does not match this master');
  });
});
