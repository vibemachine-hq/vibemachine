import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  RELEASE_FILES,
  changelogEntries,
  changesBetween,
  compareVersions,
  dropReleased,
  insertSection,
  nightliesToPrune,
  parseSubject,
  previousTag,
  releaseAssets,
  renderSection,
  sectionOf,
  tagVersion,
  taskIndex,
  writeChangelog,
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

  it('keeps one entry per task, the first feature commit naming it, and folds test/CI-only work', () => {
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
      'fix(ci): images digest pattern (VM-24)',
      'docs(api): paging explained (VM-25)',
      'chore(release): v0.5.0 (VM-26)',
      'ci: cache pnpm',
      'Merge branch develop',
      'Update README',
    ];
    const e = changelogEntries(subjects);
    expect(e.Features).toEqual(['tasks API (VM-19)', 'vibem whoami']);
    expect(e.Fixes).toEqual(['board scroll (VM-20)']);
    expect(e.Security).toEqual(['redact tokens in logs (VM-22)']);
    expect(e.Other).toEqual(['paging explained (VM-25)', 'Update README', 'bump deps']);
    // VM-21 (test), VM-24 (fix of CI), VM-26 (release chore) and the keyless ci commit.
    expect(e.internal).toBe(4);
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
      Other: [],
      internal: 0,
    });
    // A task whose commits only touch tests stays out, whatever its type.
    const t = taskIndex({ items: [{ key: 'VM-30', title: 'Flaky spec', type: 'bug' }] });
    expect(changelogEntries(['test(e2e): flaky spec (VM-30)'], t)).toMatchObject({ Fixes: [], internal: 1 });
  });

  it('renders, finds and replaces a version section', () => {
    const section = renderSection('0.5.1', '2026-12-20', {
      Security: [],
      Features: ['Tasks API (VM-19)'],
      Fixes: ['Board scroll (VM-20)'],
      Other: [],
      internal: 0,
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

  it("this tree's CHANGELOG.md has the hand-written 0.5.0 section", () => {
    // Later versions get a generated section when they have none (VM-1477).
    expect(sectionOf(readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8'), '0.5.0')?.length).toBeGreaterThan(100);
  });

  it('puts a new version below Unreleased and drops the Unreleased notes a release carries', () => {
    const log = [
      '# Changelog',
      '',
      '## Unreleased',
      '',
      '### Removed',
      '',
      '- **Bundled Gitea**: gone (VM-1453). Installs keep',
      '  their repos.',
      '',
      '### Added',
      '',
      '- Written after the release (VM-99).',
      '',
      '## 0.5.0 — 2026-12-08',
      '',
      'First release.',
      '',
    ].join('\n');
    const released =
      '### Removed\n\n- **Bundled Gitea**: gone (VM-1453). Installs keep\n  their repos.\n\n### Fixes\n\n- x (VM-1)\n';
    const dropped = dropReleased(log, released);
    expect(sectionOf(dropped, 'Unreleased')).toBe('### Added\n\n- Written after the release (VM-99).');
    expect(dropReleased(dropped, '- Written after the release (VM-99).')).not.toContain('## Unreleased');
    const written = writeChangelog(log, '0.5.1', `## 0.5.1 — 2026-12-20\n\n${released}`);
    expect(written.indexOf('## Unreleased')).toBeLessThan(written.indexOf('## 0.5.1'));
    expect(written.indexOf('## 0.5.1')).toBeLessThan(written.indexOf('## 0.5.0'));
    expect(sectionOf(written, '0.5.1')).toContain('Installs keep\n  their repos.');
    expect(sectionOf(written, 'Unreleased')).not.toContain('Bundled Gitea');
  });
});

const fakeRoot = (version, changelog) => {
  const root = tmp();
  writeFileSync(join(root, 'package.json'), JSON.stringify({ version }));
  if (changelog !== null) writeFileSync(join(root, 'CHANGELOG.md'), changelog);
  for (const f of RELEASE_FILES) writeFileSync(join(root, f), `content of ${f}\n`);
  mkdirSync(join(root, 'docs'));
  writeFileSync(join(root, 'docs', 'CONFIG.md'), 'content of CONFIG.md\n');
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
      [...RELEASE_FILES, 'CONFIG.md'].map(
        (f) => `${createHash('sha256').update(`content of ${f}\n`).digest('hex')}  ${f}`,
      ),
    );
    expect(r.assets.map((f) => basename(f))).toEqual([...RELEASE_FILES, 'CONFIG.md', 'SHA256SUMS']);
    // The format sha256sum -c reads.
    const check = spawnSync('sha256sum', ['-c', 'SHA256SUMS'], { cwd: join(out, 'assets'), encoding: 'utf8' });
    if (check.error === undefined) expect(check.status).toBe(0);
  });

  it('refuses to publish without the generated configuration reference (VM-1742)', () => {
    const root = fakeRoot('0.5.0', '## 0.5.0\n\nNotes.\n');
    rmSync(join(root, 'docs', 'CONFIG.md'));
    expect(() => releaseAssets({ tag: 'v0.5.0', out: tmp(), root })).toThrow(
      /docs\/CONFIG\.md is missing.*pnpm docs:config/,
    );
  });

  it('refuses a tag that is not the package version', () => {
    const root = fakeRoot('0.5.0', '# Changelog\n\n## 0.4.0\n\nOld.\n');
    expect(() => releaseAssets({ tag: 'v0.5.1', out: tmp(), root })).toThrow(/expected v0\.5\.0/);
    expect(() => releaseAssets({ tag: '0.5.1-nightly.2026121', out: tmp(), root })).toThrow(/expected v0\.5\.0/);
    const rc = fakeRoot('0.6.0-rc.1', '## 0.6.0-rc.1\n\nCandidate.\n');
    expect(releaseAssets({ tag: 'v0.6.0-rc.1', out: tmp(), root: rc }).prerelease).toBe(true);
  });
});

/**
 * A git repo with a release history (oldest first): v0.5.0, two nightlies, v0.5.1 and a nightly after it, each step
 * with its own commits; package.json at `version`.
 */
function fixtureRepo(version = '0.5.1') {
  const root = fakeRoot(
    version,
    '# Changelog\n\n## Unreleased\n\n### Removed\n\n- **Old profile** removed (VM-5).\n\n## 0.5.0 — 2026-12-08\n\nFirst release.\n',
  );
  const g = (...args) =>
    execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 't',
        GIT_AUTHOR_EMAIL: 't@example.com',
        GIT_COMMITTER_NAME: 't',
        GIT_COMMITTER_EMAIL: 't@example.com',
      },
    });
  g('init', '-q', '-b', 'main');
  g('add', '.');
  g('commit', '-q', '-m', 'feat: first (VM-1)');
  const step = (subjects, tag, annotated = false) => {
    for (const m of subjects) g('commit', '-q', '--allow-empty', '-m', m);
    if (tag) g('tag', ...(annotated ? ['-a', tag, '-m', `VibeMachine ${tag}`] : [tag]));
  };
  step(['fix: early fix (VM-2)'], 'v0.5.0', true);
  step(['feat(web): board filters (VM-10)', 'test(e2e): board spec (VM-10)'], '0.5.1-nightly.20261211');
  step(['fix(master): runs survive a restart (VM-11)', 'ci: faster cache', 'Merge branch x'], '0.5.1-nightly.20261212');
  step(['docs: install guide (VM-12)'], 'v0.5.1', true);
  step(['feat(cli): vibem whoami (VM-13)'], '0.5.2-nightly.20261214');
  g('tag', 'nightly');
  step(['fix: after the last tag (VM-14)'], null);
  return root;
}

describe('notes between two refs (VM-1477)', () => {
  const TAGS = [
    'v0.4.0',
    'v0.5.0',
    '0.5.1-nightly.20261211',
    '0.5.1-nightly.20261212',
    'v0.5.1-rc.1',
    'v0.5.1',
    '0.5.2-nightly.20261214',
    'nightly',
    'something-else',
  ];

  it('orders release tags and finds the previous one of each kind', () => {
    expect(tagVersion('v0.5.0')).toBe('0.5.0');
    expect(tagVersion('v0.6.0-rc.1')).toBe('0.6.0-rc.1');
    expect(tagVersion('0.5.1-nightly.20261211')).toBe('0.5.1-nightly.20261211');
    expect(tagVersion('nightly')).toBeNull();
    expect(tagVersion('0.5.1')).toBeNull();
    expect(compareVersions('0.5.1-nightly.20261211', '0.5.0')).toBeGreaterThan(0);
    expect(compareVersions('0.5.1-nightly.20261211', '0.5.1')).toBeLessThan(0);
    expect(compareVersions('0.5.1-nightly.20261212', '0.5.1-nightly.20261211')).toBeGreaterThan(0);
    expect(compareVersions('0.5.1-rc.2', '0.5.1-rc.10')).toBeLessThan(0);
    expect(compareVersions('0.5.1-nightly.20261211', '0.5.1-rc.1')).toBeLessThan(0);
    expect(compareVersions('1.0.0+abc', '1.0.0')).toBe(0);
    // A later pre-release of the same day (VM-1949): after the day's first, before the next day's.
    expect(tagVersion('0.5.2-nightly.20261214.1')).toBe('0.5.2-nightly.20261214.1');
    expect(tagVersion('0.5.2-nightly.20261214.0')).toBeNull();
    expect(compareVersions('0.5.2-nightly.20261214.1', '0.5.2-nightly.20261214')).toBeGreaterThan(0);
    expect(compareVersions('0.5.2-nightly.20261214.1', '0.5.2-nightly.20261215')).toBeLessThan(0);
    expect(compareVersions('0.5.2-nightly.20261214.10', '0.5.2-nightly.20261214.9')).toBeGreaterThan(0);
    expect(previousTag('0.5.2-nightly.20261214.1', TAGS)).toBe('0.5.2-nightly.20261214');
    expect(previousTag('0.5.2-nightly.20261214.2', [...TAGS, '0.5.2-nightly.20261214.1'])).toBe(
      '0.5.2-nightly.20261214.1',
    );
    // A nightly: the previous nightly.
    expect(previousTag('0.5.1-nightly.20261212', TAGS)).toBe('0.5.1-nightly.20261211');
    // The first nightly after a release: that release.
    expect(previousTag('0.5.2-nightly.20261214', TAGS)).toBe('v0.5.1');
    expect(previousTag('0.5.1-nightly.20261211', TAGS)).toBe('v0.5.0');
    // A release: the previous release, all nightlies and rcs in between together.
    expect(previousTag('v0.5.1', TAGS)).toBe('v0.5.0');
    expect(previousTag('v0.6.0', TAGS)).toBe('v0.5.1');
    expect(previousTag('v0.5.1-rc.1', TAGS)).toBe('0.5.1-nightly.20261212');
    expect(previousTag('v0.4.0', TAGS)).toBeNull();
    expect(() => previousTag('main', TAGS)).toThrow(/not a release tag/);
  });

  it('generates the notes of a nightly since the previous nightly and of a release since the previous release', () => {
    const root = fixtureRepo();
    const nightly = changesBetween({ to: '0.5.1-nightly.20261212', root, repo: 'o/r' });
    expect(nightly.since).toBe('0.5.1-nightly.20261211');
    expect(nightly.notes).toBe(
      [
        'Changes since 0.5.1-nightly.20261211 ([compare](https://github.com/o/r/compare/0.5.1-nightly.20261211...0.5.1-nightly.20261212)).',
        '',
        '### Fixes',
        '',
        '- runs survive a restart (VM-11)',
        '',
        'Also 1 internal change (tests, CI, release tooling).',
        '',
      ].join('\n'),
    );
    const release = changesBetween({ to: 'v0.5.1', root });
    expect(release.since).toBe('v0.5.0');
    expect(release.entries).toEqual({
      Security: [],
      Features: ['board filters (VM-10)'],
      Fixes: ['runs survive a restart (VM-11)'],
      Other: ['install guide (VM-12)'],
      internal: 1,
    });
    expect(changesBetween({ to: '0.5.2-nightly.20261214', root }).since).toBe('v0.5.1');
    // HEAD (no tag): since the newest release; any two refs.
    expect(changesBetween({ root }).entries?.Features).toEqual(['vibem whoami (VM-13)']);
    expect(changesBetween({ from: 'v0.5.0', to: '0.5.1-nightly.20261211', root }).entries?.Features).toEqual([
      'board filters (VM-10)',
    ]);
    const titled = changesBetween({
      to: 'v0.5.1',
      root,
      tasks: taskIndex({ items: [{ key: 'VM-10', title: 'Board filters', type: 'feature' }] }),
    });
    expect(titled.entries?.Features).toEqual(['Board filters (VM-10)']);
  });

  it('writes a nightly pre-release and a release without a hand-written section from the generated notes', () => {
    const root = fixtureRepo();
    const out = join(tmp(), 'nightly');
    const n = releaseAssets({ tag: '0.5.1-nightly.20261212', out, root, repo: 'o/r' });
    expect(n).toMatchObject({ version: '0.5.1-nightly.20261212', prerelease: true, changelog: null });
    const notes = readFileSync(n.notes, 'utf8');
    expect(notes).toMatch(/^Changes since 0\.5\.1-nightly\.20261211 /);
    expect(notes).toContain('- runs survive a restart (VM-11)');
    expect(notes).not.toContain('Old profile');
    expect(notes).toContain(
      'raw.githubusercontent.com/o/r/0.5.1-nightly.20261212/install.sh | sh -s -- --version 0.5.1-nightly.20261212',
    );
    expect(notes).toContain('ghcr.io/vibemachine-hq/vibemachine:0.5.1-nightly.20261212');

    const rout = join(tmp(), 'release');
    const r = releaseAssets({ tag: 'v0.5.1', out: rout, root, repo: 'o/r', date: '2026-12-15' });
    expect(r.prerelease).toBe(false);
    const section = readFileSync(r.changelog, 'utf8');
    expect(section).toMatch(
      /^## 0\.5\.1 — 2026-12-15\n\n### Removed\n\n- \*\*Old profile\*\* removed \(VM-5\)\.\n\nChanges since v0\.5\.0 /,
    );
    expect(section).toContain('### Features\n\n- board filters (VM-10)\n');
    expect(readFileSync(r.notes, 'utf8')).toMatch(/^### Removed/);
    expect(readFileSync(r.notes, 'utf8')).toContain('install.sh | sh -s -- --version v0.5.1');
    // That section into CHANGELOG.md: below Unreleased (now empty, so gone), above 0.5.0.
    const log = writeChangelog(readFileSync(join(root, 'CHANGELOG.md'), 'utf8'), '0.5.1', section);
    expect(log).not.toContain('## Unreleased');
    expect(sectionOf(log, '0.5.1')).toContain('Old profile');
    expect(log.indexOf('## 0.5.1')).toBeLessThan(log.indexOf('## 0.5.0'));

    // A hand-written section wins and nothing is generated.
    writeFileSync(join(root, 'CHANGELOG.md'), '# Changelog\n\n## 0.5.1 — 2026-12-15\n\nBy hand.\n');
    const h = releaseAssets({ tag: 'v0.5.1', out: join(tmp(), 'hand'), root });
    expect(h.changelog).toBeNull();
    expect(readFileSync(h.notes, 'utf8')).toMatch(/^By hand\.\n/);
  });

  it('CLI: changes between two refs and the generated section into CHANGELOG.md', () => {
    const root = fixtureRepo();
    const cli = (...args) =>
      execFileSync('node', [join(ROOT, 'scripts/release.mjs'), ...args, '--root', root], { encoding: 'utf8' });
    expect(cli('changes', '--from', 'v0.5.0', '--to', '0.5.1-nightly.20261211')).toContain(
      '### Features\n\n- board filters (VM-10)',
    );
    expect(cli('changes', '--to', 'v0.5.1')).toMatch(/^Changes since v0\.5\.0 /);
    const out = join(tmp(), 'release');
    cli('assets', '--tag', 'v0.5.1', '--out', out);
    cli('changelog', '--version', '0.5.1', '--section', join(out, 'changelog-section.md'), '--write');
    const log = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
    expect(sectionOf(log, '0.5.1')).toContain('- runs survive a restart (VM-11)');
    expect(log).not.toContain('## Unreleased');
    expect(cli('changelog', '--version', '0.5.2', '--date', '2026-12-20')).toMatch(
      /^## 0\.5\.2 — 2026-12-20\n\nChanges since v0\.5\.1\.\n\n### Features\n\n- vibem whoami \(VM-13\)\n\n### Fixes\n\n- after the last tag \(VM-14\)\n/,
    );
  });
});

describe('changelog-develop.sh (VM-1477)', () => {
  it("commits a release's generated section to the branch once, and a rerun changes nothing", () => {
    const root = fixtureRepo();
    const out = join(tmp(), 'release');
    releaseAssets({ tag: 'v0.5.1', out, root, date: '2026-12-15' });
    const bare = join(tmp(), 'origin.git');
    execFileSync('git', ['clone', '-q', '--bare', root, bare]);
    const work = join(tmp(), 'develop');
    execFileSync('git', ['clone', '-q', bare, work]);
    const run = () =>
      spawnSync(join(ROOT, 'scripts/changelog-develop.sh'), [join(out, 'changelog-section.md'), work], {
        encoding: 'utf8',
        env: { ...process.env, TAG: 'v0.5.1', VIBEM_CHANGELOG_BRANCH: 'main' },
      });
    const first = run();
    expect(first.stderr).toContain('CHANGELOG.md: section 0.5.1');
    expect(first.status).toBe(0);
    expect(first.stdout).toContain('0.5.1 section committed to main');
    const pushed = execFileSync('git', ['--git-dir', bare, 'show', 'main:CHANGELOG.md'], { encoding: 'utf8' });
    expect(sectionOf(pushed, '0.5.1')).toContain('- board filters (VM-10)');
    expect(pushed).not.toContain('## Unreleased');
    expect(
      execFileSync('git', ['--git-dir', bare, 'log', '-1', '--format=%s', 'main'], { encoding: 'utf8' }).trim(),
    ).toBe('docs(changelog): v0.5.1 release notes');
    const again = run();
    expect(again.status).toBe(0);
    expect(again.stdout).toContain('has the 0.5.1 section already');
  });
});

/** The logged call that starts with `start`, with its continuation lines (a multi-line --jq filter). */
const readCall = (calls, start) => {
  const at = calls.findIndex((c) => c.startsWith(start));
  const next = calls.findIndex((c, i) => i > at && c.startsWith('gh '));
  return calls.slice(at, next < 0 ? undefined : next).join('\n');
};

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
      `#!/bin/sh\necho "gh $*" >>"${log}"\ncase "$1 $2" in\n  "run list") echo "$GH_RUN" ;;\n  "release view") exit "\${GH_VIEW:-1}" ;;\n  "run view") [ -n "$GH_JOBS" ] || exit 1; echo "$GH_JOBS" ;;\n  "run download") if [ "$4" = -p ]; then for a in \${GH_DARWIN:-amd64 arm64}; do mkdir -p "$7/native-bundles-darwin-$a"; echo "darwin $a" >"$7/native-bundles-darwin-$a/vibemachine-0.5.0-darwin-$a.tar.gz"; echo "x" >"$7/native-bundles-darwin-$a/vibemachine-0.5.0-darwin-$a.tar.gz.sha256"; done; else for a in amd64 arm64; do echo "bundle $a" >"$7/vibemachine-0.5.0-linux-$a.tar.gz"; echo "x" >"$7/vibemachine-0.5.0-linux-$a.tar.gz.sha256"; done; fi ;;\nesac\n`,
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
    for (const f of [...RELEASE_FILES, 'CONFIG.md', 'SHA256SUMS']) expect(create).toContain(`${out}/assets/${f}`);
  });

  it('publishes nothing when the images failed, and replaces an existing release on a rerun', () => {
    const failed = setup();
    const r = failed.run({ GH_RUN: 'completed failure https://github.example.com/run/2' });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("ended 'failure'");
    expect(r.stderr).toContain('its jobs could not be read');
    expect(failed.calls().some((c) => c.startsWith('gh release'))).toBe(false);

    const rerun = setup();
    expect(rerun.run({ GH_RUN: 'completed success u', GH_VIEW: '0' }).status).toBe(0);
    expect(rerun.calls().some((c) => c.startsWith('gh release edit v0.5.0'))).toBe(true);
    expect(rerun.calls().some((c) => c.startsWith('gh release upload v0.5.0') && c.endsWith('--clobber'))).toBe(true);
    expect(rerun.calls().some((c) => c.startsWith('gh release create'))).toBe(false);
  });

  describe('an Images run with failed jobs (VM-2391)', () => {
    const LINUX = { 'Release vibemachine': 'success', 'Native bundles': 'success', 'Nightly pre-release': 'skipped' };
    const release = (jobs) => {
      const s = setup();
      const GH_JOBS = JSON.stringify({
        jobs: Object.entries(jobs).map(([name, conclusion]) => ({ name, conclusion })),
      });
      const r = s.run({ GH_RUN: 'completed failure u 7', GH_JOBS, GH_DARWIN: 'arm64', VIBEM_RELEASE_BUNDLES: '1' });
      return { ...r, create: s.calls().find((c) => c.startsWith('gh release create')) };
    };

    it('only a macOS bundle job failed: the release goes out with the other bundles and a warning', () => {
      const r = release({
        ...LINUX,
        'Native bundle darwin (arm64)': 'success',
        'Native bundle darwin (amd64)': 'failure',
      });
      expect(r.status, r.stderr).toBe(0);
      for (const f of ['linux-amd64', 'linux-arm64', 'darwin-arm64']) expect(r.create).toContain(`${f}.tar.gz`);
      expect(r.create).not.toContain('darwin-amd64');
      expect(r.stderr).toContain('only macOS bundle jobs failed');
      expect(r.stderr).toContain('no darwin/amd64 bundle in run 7');
      expect(r.stderr).not.toContain('no darwin/arm64');
    });

    it.each([
      ['an image job failed', { ...LINUX, 'Release vibemachine-run': 'failure' }, 'Release vibemachine-run: failure'],
      ['the Linux bundles were cancelled', { ...LINUX, 'Native bundles': 'cancelled' }, 'Native bundles: cancelled'],
      ['the Linux bundles never ran', { 'Native bundles': 'skipped' }, 'Native bundles: did not run'],
    ])('%s: no release, and the message names the job', (_what, jobs, named) => {
      const r = release({ ...jobs, 'Native bundle darwin (arm64)': 'failure' });
      expect(r.status).toBe(1);
      expect(r.create).toBeUndefined();
      expect(r.stderr).toContain(named);
    });
  });

  it.skipIf(spawnSync('jq', ['--version']).status !== 0)(
    'takes a run started by hand on the tag, waits for an unfinished one first (VM-2219)',
    () => {
      const { run, calls } = setup();
      expect(run({ GH_RUN: 'completed success u 1' }).status).toBe(0);
      const listed = readCall(calls(), 'gh run list');
      expect(listed).not.toContain('--event');
      const filter = listed.slice(listed.indexOf('--jq ') + 5);
      const pick = (runs) =>
        execFileSync('jq', ['-r', filter], { input: JSON.stringify(runs), encoding: 'utf8' }).trim();
      const row = (databaseId, status, conclusion, extra = {}) => ({
        databaseId,
        status,
        conclusion,
        event: 'push',
        headBranch: 'v0.5.0',
        url: `u${databaseId}`,
        ...extra,
      });
      const hand = { event: 'workflow_dispatch' };
      const failed = row(1, 'completed', 'failure');
      expect(pick([row(2, 'completed', 'success', hand), failed])).toBe('completed success u2 2');
      expect(pick([row(2, 'in_progress', '', hand), failed])).toBe('in_progress - u2 2');
      expect(pick([row(3, 'completed', 'failure', hand), row(2, 'completed', 'success')])).toBe(
        'completed success u2 2',
      );
      expect(pick([row(2, 'completed', 'success', { headBranch: 'main' }), failed])).toBe('completed failure u1 1');
      expect(pick([])).toBe('');
    },
  );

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

  it('adds the native bundles (linux and darwin) of the Images run it waited for to the assets and SHA256SUMS (VM-1484, VM-2168)', () => {
    const { run, calls, out } = setup();
    const r = run({ GH_RUN: 'completed success https://github.example.com/run/7 4242', VIBEM_RELEASE_BUNDLES: '1' });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(calls()).toContain(`gh run download 4242 -n native-bundles -D ${out}/assets`);
    expect(calls()).toContain(`gh run download 4242 -p native-bundles-darwin-* -D ${out}/darwin`);
    const create = calls().find((c) => c.startsWith('gh release create'));
    for (const a of ['amd64', 'arm64']) {
      for (const os of ['linux', 'darwin']) {
        expect(create).toContain(`${out}/assets/vibemachine-0.5.0-${os}-${a}.tar.gz `);
        expect(create).toContain(`${out}/assets/vibemachine-0.5.0-${os}-${a}.tar.gz.sha256`);
      }
    }
    expect(existsSync(join(out, 'darwin'))).toBe(false);
    const sums = readFileSync(join(out, 'assets', 'SHA256SUMS'), 'utf8')
      .trim()
      .split('\n');
    expect(sums).toHaveLength(RELEASE_FILES.length + 5); // + CONFIG.md, two linux and two darwin bundles
    expect(sums.at(-3)).toBe(
      `${createHash('sha256').update('bundle arm64\n').digest('hex')}  vibemachine-0.5.0-linux-arm64.tar.gz`,
    );
    expect(sums.at(-1)).toBe(
      `${createHash('sha256').update('darwin arm64\n').digest('hex')}  vibemachine-0.5.0-darwin-arm64.tar.gz`,
    );
    // sums again (a rerun) adds nothing.
    execFileSync(join(ROOT, 'scripts/release-bundles.sh'), ['sums', join(out, 'assets')]);
    expect(
      readFileSync(join(out, 'assets', 'SHA256SUMS'), 'utf8')
        .trim()
        .split('\n'),
    ).toEqual(sums);
  });

  it('publishes a nightly as a pre-release, never latest, without waiting when the images are done (VM-1476)', () => {
    const { run, calls, out } = setup();
    const r = run({ TAG: '0.5.1-nightly.20261211', VIBEM_RELEASE_IMAGES_DONE: '1' });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('published before this step');
    expect(calls().some((c) => c.startsWith('gh run list'))).toBe(false);
    const create = calls().find((c) => c.startsWith('gh release create'));
    expect(create).toContain(
      'gh release create 0.5.1-nightly.20261211 --prerelease --latest=false --verify-tag --title VibeMachine 0.5.1-nightly.20261211',
    );
    expect(create).toContain(`${out}/assets/SHA256SUMS`);
    // A second nightly of the day replaces the notes and assets, still a pre-release.
    const again = setup();
    expect(again.run({ TAG: '0.5.1-nightly.20261211', VIBEM_RELEASE_IMAGES_DONE: '1', GH_VIEW: '0' }).status).toBe(0);
    expect(again.calls().find((c) => c.startsWith('gh release edit'))).toContain('--prerelease --latest=false');
    expect(run({ TAG: '0.5.1-nightly.2026121' }).stderr).toContain('is not vX.Y.Z or X.Y.Z-nightly.YYYYMMDD');
    // A later pre-release of the day (VM-1949).
    const later = setup();
    expect(later.run({ TAG: '0.5.1-nightly.20261211.1', VIBEM_RELEASE_IMAGES_DONE: '1' }).status).toBe(0);
    expect(later.calls().find((c) => c.startsWith('gh release create'))).toContain(
      'gh release create 0.5.1-nightly.20261211.1 --prerelease --latest=false',
    );
    expect(run({ TAG: '0.5.1-nightly.20261211.x' }).stderr).toContain('is not vX.Y.Z or X.Y.Z-nightly.YYYYMMDD');
  });
});

describe('release.mjs CLI', () => {
  it('prints the notes of a version and fails for a missing one', () => {
    const ok = execFileSync('node', [join(ROOT, 'scripts/release.mjs'), 'notes', '--version', '0.5.0'], {
      encoding: 'utf8',
    });
    expect(ok.length).toBeGreaterThan(100);
    const bad = spawnSync('node', [join(ROOT, 'scripts/release.mjs'), 'notes', '--version', '0.0.1'], {
      encoding: 'utf8',
    });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain('no section for 0.0.1');
  });
});

describe('nightly pruning (VM-1476)', () => {
  it('keeps the newest nightlies by version and never touches releases', () => {
    const tags = [
      'v0.5.0',
      'v0.6.0-rc.1',
      'nightly',
      '0.5.1-nightly.20261209',
      '0.5.1-nightly.20261210',
      '0.5.1-nightly.20261211',
      '0.5.2-nightly.20261201',
      '0.5.1-nightly.20261210',
      '',
    ];
    expect(nightliesToPrune(tags, 2)).toEqual(['0.5.1-nightly.20261209', '0.5.1-nightly.20261210']);
    expect(nightliesToPrune(tags, 14)).toEqual([]);
    const many = Array.from({ length: 20 }, (_, i) => `0.5.1-nightly.202612${String(i + 1).padStart(2, '0')}`);
    expect(nightliesToPrune(many)).toEqual(many.slice(0, 6));
    // A day's later pre-releases (VM-1949) are nightlies of their own, ordered after the day's first.
    const sameDay = ['0.5.2-nightly.20261214.1', '0.5.2-nightly.20261215', '0.5.2-nightly.20261214', 'v0.5.1'];
    expect(nightliesToPrune(sameDay, 1)).toEqual(['0.5.2-nightly.20261214', '0.5.2-nightly.20261214.1']);
    expect(nightliesToPrune(sameDay, 2)).toEqual(['0.5.2-nightly.20261214']);
  });

  it('prune-nightlies.sh deletes old pre-releases with their tags and old bare nightly tags', () => {
    const root = fixtureRepo();
    const bare = join(tmp(), 'origin.git');
    execFileSync('git', ['clone', '-q', '--bare', root, bare]);
    const work = join(tmp(), 'work');
    execFileSync('git', ['clone', '-q', bare, work]);
    // A run's global gitconfig sets push.negotiate (VM-2959): git 2.39 then prints "fatal:" on a delete-only push.
    execFileSync('git', ['-C', work, 'config', 'push.negotiate', 'false']);
    // Nightlies on GitHub: 0.5.1-nightly.20261212 and 0.5.2-nightly.20261214 have a pre-release; the 1211 one only a tag.
    const bin = join(tmp(), 'bin');
    mkdirSync(bin);
    const log = join(bin, 'calls.log');
    writeFileSync(
      join(bin, 'gh'),
      `#!/bin/sh\necho "gh $*" >>"${log}"\ncase "$1 $2" in\n  "release list") printf 'v0.5.1\\n0.5.2-nightly.20261214\\n0.5.1-nightly.20261212\\n' ;;\nesac\n`,
    );
    chmodSync(join(bin, 'gh'), 0o755);
    const run = (env) =>
      spawnSync('bash', [join(ROOT, 'scripts/prune-nightlies.sh')], {
        cwd: work,
        encoding: 'utf8',
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...env },
      });
    const remoteTags = () =>
      execFileSync('git', ['--git-dir', bare, 'tag', '-l'], { encoding: 'utf8' }).trim().split('\n').sort();
    const dry = run({ VIBEM_NIGHTLY_KEEP: '1', DRY_RUN: '1' });
    expect(dry.status).toBe(0);
    expect(dry.stdout).toContain('would delete the tag 0.5.1-nightly.20261211');
    expect(dry.stdout).toContain('would delete the pre-release and tag 0.5.1-nightly.20261212: gh release delete');
    expect(remoteTags()).toContain('0.5.1-nightly.20261211');

    const r = run({ VIBEM_NIGHTLY_KEEP: '1' });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    const calls = readFileSync(log, 'utf8').trim().split('\n');
    expect(calls).toContain('gh release delete 0.5.1-nightly.20261212 --cleanup-tag --yes');
    expect(calls.some((c) => c.includes('0.5.2-nightly.20261214') && c.includes('delete'))).toBe(false);
    expect(remoteTags()).not.toContain('0.5.1-nightly.20261211');
    expect(remoteTags()).toEqual(expect.arrayContaining(['v0.5.0', 'v0.5.1', '0.5.2-nightly.20261214', 'nightly']));
    expect(run({}).stdout).toContain('nothing to prune (keeping the newest 14)');
  });
});
