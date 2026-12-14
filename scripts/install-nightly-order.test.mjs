// Same-day pre-releases (VM-1949): the installers know X.Y.Z-nightly.YYYYMMDD.N, a later pre-release of the same day,
// as newer than the day's first and older than the next day's. Runs the functions of install.sh (ver_gt, the nightly
// lookup of --version nightly / --update) and of images/native/install.sh (run_tag_of) on their own.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** The definition of shell function `name` in `file`: from `name() {` to the first `}` at the start of a line. */
const fn = (file, name) => {
  const m = new RegExp(`^${name}\\(\\) \\{.*?^\\}$`, 'ms').exec(readFileSync(join(ROOT, file), 'utf8'));
  if (!m) throw new Error(`${file}: no function ${name}`);
  return m[0];
};

describe('nightly versions of the installers (VM-1949)', () => {
  let dir;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'vibem-install-nightly-'));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /** Runs `body` with install.sh's functions `names` (and a `fetch` that copies $FIXTURE) defined. */
  const sh = (file, names, body, env = {}) => {
    const lib = join(dir, 'lib.sh');
    writeFileSync(lib, ['fetch() { cp "$FIXTURE" "$2"; }', ...names.map((n) => fn(file, n)), ''].join('\n'));
    return spawnSync('sh', ['-c', `. "$1"; ${body}`, 'sh', lib], {
      encoding: 'utf8',
      env: { ...process.env, ...env },
    });
  };
  const gt = (a, b) => sh('install.sh', ['ver_gt'], 'ver_gt "$A" "$B"', { A: a, B: b }).status === 0;

  it('ver_gt: a later pre-release of the day is newer than the first, older than the next day', () => {
    expect(gt('0.5.2-nightly.20261214.1', '0.5.2-nightly.20261214')).toBe(true);
    expect(gt('0.5.2-nightly.20261214', '0.5.2-nightly.20261214.1')).toBe(false);
    expect(gt('0.5.2-nightly.20261215', '0.5.2-nightly.20261214.1')).toBe(true);
    expect(gt('0.5.2-nightly.20261214.1', '0.5.2-nightly.20261215')).toBe(false);
    // N as a number, not as text.
    expect(gt('0.5.2-nightly.20261214.10', '0.5.2-nightly.20261214.9')).toBe(true);
    expect(gt('0.5.2-nightly.20261214.9', '0.5.2-nightly.20261214.10')).toBe(false);
    expect(gt('0.5.2-nightly.20261214.1', '0.5.2-nightly.20261214.1')).toBe(false);
    // As before: a nightly is older than its release and newer than the previous one; rc numbers as numbers.
    expect(gt('v0.5.2', '0.5.2-nightly.20261214.3')).toBe(true);
    expect(gt('0.5.2-nightly.20261214.3', 'v0.5.1')).toBe(true);
    expect(gt('v0.6.0-rc.10', 'v0.6.0-rc.2')).toBe(true);
    expect(gt('v0.6.0-rc.1', '0.6.0-nightly.20261214.1')).toBe(true);
    expect(gt('0.5.2+abc', 'v0.5.2')).toBe(false);
  });

  it('--version nightly and --update pick the newest nightly pre-release, a .N one too', () => {
    const fixture = join(dir, 'releases.json');
    const release = (tag) => `  {\n    "tag_name": "${tag}",\n    "prerelease": true\n  }`;
    const latest = (tags) => {
      writeFileSync(fixture, `[\n${tags.map(release).join(',\n')}\n]\n`);
      return sh('install.sh', ['release_tag'], 'release_tag nightly', { FIXTURE: fixture, API_URL: 'x' }).stdout.trim();
    };
    // GitHub lists releases newest first.
    expect(latest(['0.5.2-nightly.20261214.1', '0.5.2-nightly.20261214', 'v0.5.1'])).toBe('0.5.2-nightly.20261214.1');
    expect(latest(['v0.6.0-rc.1', '0.5.2-nightly.20261214.12', '0.5.2-nightly.20261214'])).toBe(
      '0.5.2-nightly.20261214.12',
    );
    expect(latest(['0.5.2-nightly.20261215', '0.5.2-nightly.20261214.1'])).toBe('0.5.2-nightly.20261215');
  });

  it('the native installer runs the run image of a .N nightly', () => {
    const tag = (v) => sh('images/native/install.sh', ['run_tag_of'], 'run_tag_of "$V"', { V: v }).stdout.trim();
    expect(tag('0.5.2-nightly.20261214.1')).toBe('0.5.2-nightly.20261214.1');
    expect(tag('0.5.2-nightly.20261214')).toBe('0.5.2-nightly.20261214');
    expect(tag('v0.5.2')).toBe('v0.5.2');
    expect(tag('0.5.2-rc.1')).toBe('v0.5.2-rc.1');
    expect(tag('0.5.2-nightly.20261214.0')).toBe('');
    expect(tag('0.5.2-dev')).toBe('');
  });

  it('both installers parse as POSIX sh', () => {
    for (const f of ['install.sh', 'images/native/install.sh']) execFileSync('sh', ['-n', join(ROOT, f)]);
  });
});
