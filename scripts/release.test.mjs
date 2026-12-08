import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  RELEASE_FILES,
  changelogEntries,
  insertSection,
  parseSubject,
  releaseAssets,
  renderSection,
  sectionOf,
  taskIndex,
} from './release.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const dirs = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'vibem-release-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('changelog', () => {
  it('parses conventional subjects and strips the trailing task keys', () => {
    expect(parseSubject('feat(master,web): tasks API (VM-19)')).toEqual({
      type: 'feat',
      scopes: ['master', 'web'],
      text: 'tasks API',
      keys: ['VM-19'],
    });
    expect(parseSubject('fix: two at once (VM-1, VM-2)')?.keys).toEqual(['VM-1', 'VM-2']);
    expect(parseSubject('fix: two at once (VM-1, VM-2)')?.text).toBe('two at once');
    expect(parseSubject('feat: stats (VM-802) (VM-892)')?.text).toBe('stats');
    expect(parseSubject('Merge branch main')).toBeNull();
  });

  it('keeps one entry per task, the first feature commit naming it, and drops docs/test-only work', () => {
    // git log order: newest first.
    const subjects = [
      'docs: tasks API in API.md (VM-19)',
      'fix(master): tasks API keeps the order (VM-19)',
      'feat(master): tasks API (VM-19)',
      'fix(web): board scroll (VM-20)',
      'test(e2e): flaky board spec (VM-21)',
      'fix(security): redact tokens in logs (VM-22)',
      'feat(cli): vibem whoami',
      'chore: bump deps',
    ];
    const e = changelogEntries(subjects);
    expect(e.Features).toEqual(['tasks API (VM-19)', 'vibem whoami']);
    expect(e.Fixes).toEqual(['board scroll (VM-20)']);
    expect(e.Security).toEqual(['redact tokens in logs (VM-22)']);
  });

  it('uses task titles, types and the security label when given', () => {
    const tasks = taskIndex({
      items: [
        { key: 'VM-19', title: 'Tasks API', type: 'feature', labels: [] },
        { key: 'VM-20', title: 'Board scrolls back to the top', type: 'bug', labels: [] },
        { key: 'VM-23', title: 'Login rate limit', type: 'feature', labels: ['security'] },
      ],
    });
    const e = changelogEntries(
      ['feat(web): board polish (VM-20)', 'feat(master): login limit (VM-23)', 'feat(master): tasks (VM-19)'],
      tasks,
    );
    expect(e).toEqual({
      Security: ['Login rate limit (VM-23)'],
      Features: ['Tasks API (VM-19)'],
      Fixes: ['Board scrolls back to the top (VM-20)'],
    });
  });

  it('renders, finds and replaces a version section', () => {
    const section = renderSection('0.5.1', '2026-12-20', {
      Security: [],
      Features: ['Tasks API (VM-19)'],
      Fixes: ['Board scroll (VM-20)'],
    });
    expect(section).toBe(
      '## 0.5.1 — 2026-12-20\n\n### Features\n\n- Tasks API (VM-19)\n\n### Fixes\n\n- Board scroll (VM-20)\n',
    );
    const log = '# Changelog\n\nIntro.\n\n## 0.5.0 — 2026-12-08\n\nFirst release.\n';
    const added = insertSection(log, '0.5.1', section);
    expect(added.indexOf('## 0.5.1')).toBeLessThan(added.indexOf('## 0.5.0'));
    expect(sectionOf(added, '0.5.1')).toContain('- Tasks API (VM-19)');
    expect(sectionOf(added, '0.5.0')).toBe('First release.');
    const replaced = insertSection(added, '0.5.1', '## 0.5.1 — 2026-12-21\n\nRedone.\n');
    expect(sectionOf(replaced, '0.5.1')).toBe('Redone.');
    expect(replaced.match(/## 0\.5\.1/g)).toHaveLength(1);
    expect(sectionOf(replaced, '0.5.0')).toBe('First release.');
    expect(sectionOf(log, '0.4.0')).toBeNull();
  });

  it("this tree's CHANGELOG.md has a section for package.json's version", () => {
    const version = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;
    expect(sectionOf(readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8'), version)?.length).toBeGreaterThan(100);
  });
});

const fakeRoot = (version, changelog) => {
  const root = tmp();
  writeFileSync(join(root, 'package.json'), JSON.stringify({ version }));
  if (changelog !== null) writeFileSync(join(root, 'CHANGELOG.md'), changelog);
  for (const f of RELEASE_FILES) writeFileSync(join(root, f), `content of ${f}\n`);
  return root;
};

describe('release assets', () => {
  it('writes notes, the release files and their SHA256SUMS', () => {
    const root = fakeRoot('0.5.0', '# Changelog\n\n## 0.5.0 — 2026-12-08\n\nFirst public release.\n');
    const out = join(tmp(), 'release');
    const r = releaseAssets({ tag: 'v0.5.0', out, root });
    expect(r.prerelease).toBe(false);
    const notes = readFileSync(r.notes, 'utf8');
    expect(notes).toMatch(/^First public release\.\n/);
    expect(notes).toContain('raw.githubusercontent.com/vibemachine-hq/vibemachine/v0.5.0/install.sh');
    expect(notes).toContain('ghcr.io/vibemachine-hq/vibemachine:v0.5.0');
    const sums = readFileSync(join(out, 'assets', 'SHA256SUMS'), 'utf8')
      .trim()
      .split('\n');
    expect(sums).toEqual(
      RELEASE_FILES.map((f) => `${createHash('sha256').update(`content of ${f}\n`).digest('hex')}  ${f}`),
    );
    // The format sha256sum -c reads.
    const check = spawnSync('sha256sum', ['-c', 'SHA256SUMS'], { cwd: join(out, 'assets'), encoding: 'utf8' });
    if (check.error === undefined) expect(check.status).toBe(0);
  });

  it('refuses a tag that is not the package version and a version without a changelog section', () => {
    const root = fakeRoot('0.5.0', '# Changelog\n\n## 0.4.0\n\nOld.\n');
    expect(() => releaseAssets({ tag: 'v0.5.1', out: tmp(), root })).toThrow(/expected v0\.5\.0/);
    expect(() => releaseAssets({ tag: 'v0.5.0', out: tmp(), root })).toThrow(/no section for 0\.5\.0/);
    const rc = fakeRoot('0.6.0-rc.1', '## 0.6.0-rc.1\n\nCandidate.\n');
    expect(releaseAssets({ tag: 'v0.6.0-rc.1', out: tmp(), root: rc }).prerelease).toBe(true);
  });
});

describe('github-release.sh', () => {
  /** A stub `gh` that logs its calls and answers `run list` with $GH_RUN and `release view` with $GH_VIEW. */
  const setup = () => {
    const root = fakeRoot('0.5.0', '## 0.5.0\n\nNotes.\n');
    const out = join(tmp(), 'release');
    releaseAssets({ tag: 'v0.5.0', out, root });
    const bin = join(tmp(), 'bin');
    mkdirSync(bin);
    const log = join(bin, 'calls.log');
    writeFileSync(
      join(bin, 'gh'),
      `#!/bin/sh\necho "gh $*" >>"${log}"\ncase "$1 $2" in\n  "run list") echo "$GH_RUN" ;;\n  "release view") exit "\${GH_VIEW:-1}" ;;\nesac\n`,
    );
    chmodSync(join(bin, 'gh'), 0o755);
    const run = (env) =>
      spawnSync('bash', [join(ROOT, 'scripts/github-release.sh'), out], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          TAG: 'v0.5.0',
          SHA: 'a'.repeat(40),
          VIBEM_RELEASE_POLL_S: '0',
          ...env,
        },
      });
    const calls = () => {
      try {
        return readFileSync(log, 'utf8').trim().split('\n');
      } catch {
        return [];
      }
    };
    return { run, calls, out };
  };

  it('creates a latest release with the assets once the images succeeded', () => {
    const { run, calls, out } = setup();
    const r = run({ GH_RUN: 'completed success https://github.example.com/run/1' });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    const create = calls().find((c) => c.startsWith('gh release create'));
    expect(create).toContain('gh release create v0.5.0 --latest --verify-tag --title VibeMachine v0.5.0');
    expect(create).toContain(`--notes-file ${out}/notes.md`);
    for (const f of [...RELEASE_FILES, 'SHA256SUMS']) expect(create).toContain(`${out}/assets/${f}`);
  });

  it('publishes nothing when the images failed, and replaces an existing release on a rerun', () => {
    const failed = setup();
    const r = failed.run({ GH_RUN: 'completed failure https://github.example.com/run/2' });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("ended 'failure'");
    expect(failed.calls().some((c) => c.startsWith('gh release'))).toBe(false);

    const rerun = setup();
    expect(rerun.run({ GH_RUN: 'completed success u', GH_VIEW: '0' }).status).toBe(0);
    expect(rerun.calls().some((c) => c.startsWith('gh release edit v0.5.0'))).toBe(true);
    expect(rerun.calls().some((c) => c.startsWith('gh release upload v0.5.0') && c.endsWith('--clobber'))).toBe(true);
    expect(rerun.calls().some((c) => c.startsWith('gh release create'))).toBe(false);
  });

  it('gives up after the wait and does nothing on a dry run', () => {
    const waiting = setup();
    const r = waiting.run({ GH_RUN: 'in_progress  u', VIBEM_RELEASE_WAIT_MIN: '0' });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('did not finish within 0 min');

    const dry = setup();
    const d = dry.run({ DRY_RUN: '1' });
    expect(d.status).toBe(0);
    expect(d.stdout).toContain('dry run, nothing is published');
    expect(d.stdout).toContain('SHA256SUMS');
    expect(dry.calls()).toEqual([]);
  });

  it('refuses a tag that is not vX.Y.Z', () => {
    const { run } = setup();
    const r = run({ TAG: 'release-1' });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('is not vX.Y.Z');
  });
});

describe('release.mjs CLI', () => {
  it('prints the notes of a version and fails for a missing one', () => {
    const ok = execFileSync('node', [join(ROOT, 'scripts/release.mjs'), 'notes'], { encoding: 'utf8' });
    expect(ok.length).toBeGreaterThan(100);
    const bad = spawnSync('node', [join(ROOT, 'scripts/release.mjs'), 'notes', '--version', '0.0.1'], {
      encoding: 'utf8',
    });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain('no section for 0.0.1');
  });
});
