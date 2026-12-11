// The GitHub workflow triggers of the nightly flow (task VM-1386, docs/RELEASING.md "Branches"): no workflow runs on a
// develop push; ci.yml runs on main pushes, pull requests and by hand; the nightly gate runs on a schedule and by hand
// as the check `Nightly gate`; images.yml publishes on main pushes and v* tags. Read from the files' top-level `on:`
// block (no YAML dependency at the repo root): event names and their indented settings.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { GATE_CHECK } from './nightly.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dir = join(root, '.github', 'workflows');
const read = (f) => readFileSync(join(dir, f), 'utf8');

/** The text of job `name` (from its key to the next job). */
function job(text, name) {
  const start = text.indexOf(`\n  ${name}:\n`);
  if (start < 0) throw new Error(`no job ${name}`);
  const next = text.slice(start + 1).search(/\n {2}[a-z][\w-]*:\n/);
  return next < 0 ? text.slice(start) : text.slice(start, start + 1 + next);
}

/** The final job fails unless each needed job's result is success (failed, cancelled and skipped all fail it). */
function expectAllSucceeded(gate, names, stepIf) {
  const step = gate.slice(gate.indexOf('- name: Result of the gate jobs'));
  if (stepIf) expect(step).toMatch(stepIf);
  for (const name of names) {
    const v = name.toUpperCase();
    expect(step).toContain(`${v}: \${{ needs.${name}.result }}`);
    expect(step).toContain(`"${name}=$${v}"`);
  }
  expect(step).toContain('if [ "${r#*=}" != success ]; then');
  expect(step).toContain('exit $bad');
}

/** Gate step names of scripts/gate.sh (its `known` list). */
function gateSteps() {
  const m = /known=",([a-z0-9,-]+),"/.exec(readFileSync(join(root, 'scripts', 'gate.sh'), 'utf8'));
  return m[1].split(',');
}

/** Every gate step a workflow's jobs select, deduplicated. */
function stepsOf(text) {
  const out = new Set();
  for (const m of text.matchAll(/VIBEM_GATE_STEPS: ([a-z0-9,-]+)/g)) for (const s of m[1].split(',')) out.add(s);
  return [...out];
}

/** `{event: settings text}` of a workflow's top-level `on:` block. */
function triggers(file) {
  const lines = read(file).split('\n');
  const start = lines.indexOf('on:');
  if (start < 0) throw new Error(`${file}: no top-level on:`);
  const out = {};
  let current = null;
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break; // the next top-level key
    const ev = /^ {2}([a-z_]+):/.exec(line);
    if (ev) {
      current = ev[1];
      out[current] = '';
    } else if (current && /^ {4}/.test(line) && !/^\s*#/.test(line)) out[current] += `${line.trim()}\n`;
  }
  return out;
}

describe('workflow triggers of the nightly flow (VM-1386)', () => {
  it('ci.yml: main pushes, pull requests, by hand and as a called workflow; never a develop push', () => {
    const t = triggers('ci.yml');
    expect(Object.keys(t).sort()).toEqual(['pull_request', 'push', 'workflow_call', 'workflow_dispatch']);
    expect(t.push).toBe('branches: [main]\n');
  });

  it('nightly.yml: a schedule and by hand, its final job is the check nightly-promote waits for', () => {
    const t = triggers('nightly.yml');
    expect(Object.keys(t).sort()).toEqual(['schedule', 'workflow_dispatch']);
    expect(t.schedule).toMatch(/cron: '\d+ \d+ \* \* \*'/);
    const text = read('nightly.yml');
    expect(text).toMatch(/VIBEM_GATE_E2E: all/);
    expect(text).toMatch(/VIBEM_GATE_PERF: '0'/);
    // The gate jobs run only when the decision says so (VM-1497); the final job needs all of them.
    for (const name of ['static', 'test', 'e2e']) {
      expect(job(text, name)).toMatch(/^ {4}needs: decide\n {4}if: needs\.decide\.outputs\.run == 'true'$/m);
      expect(job(text, name)).not.toContain(`name: ${GATE_CHECK}\n`);
    }
    // Never skipped (GitHub counts a skipped check as green, VM-1388): it always runs and, without a gate tonight,
    // passes only after an earlier green gate; with one, only when every gate job succeeded.
    const gate = job(text, 'gate');
    expect(gate).toContain(`name: ${GATE_CHECK}\n`);
    expect(gate).toMatch(/^ {4}needs: \[decide, static, test, e2e\]$/m);
    expect(gate).toMatch(/^\s+if: always\(\) && github\.repository == 'vibemachine-hq\/vibemachine'$/m);
    expect(gate).toMatch(
      /if: needs\.decide\.outputs\.run != 'true'\n[^]*?if \[ "\$TESTED" = success \]; then [^\n]*exit 0; fi\n[^]*?exit 1\n/,
    );
    expectAllSucceeded(gate, ['static', 'test', 'e2e'], /if: needs\.decide\.outputs\.run == 'true'/);
    // No images and no tags any more: those follow main pushes (images.yml).
    const code = text
      .split('\n')
      .filter((l) => !/^\s*#/.test(l))
      .join('\n');
    expect(code).not.toMatch(/images\.yml|git push|packages: write|contents: write/);
  });

  it('ci.yml: static checks + build and unit tests in parallel behind the check Gate (VM-1497)', () => {
    const text = read('ci.yml');
    for (const name of ['static', 'test']) expect(job(text, name)).not.toMatch(/^ {4}needs:/m);
    const gate = job(text, 'gate');
    expect(gate).toMatch(/^ {4}name: Gate\n {4}needs: \[static, test\]\n {4}if: always\(\)$/m);
    expectAllSucceeded(gate, ['static', 'test']);
  });

  it('the gate jobs together run every gate step: CI without e2e and perf, the Nightly without perf (VM-1497)', () => {
    const all = gateSteps();
    expect(all).toEqual(expect.arrayContaining(['install', 'test', 'build', 'e2e', 'audit', 'perf']));
    expect(stepsOf(read('ci.yml')).sort()).toEqual(all.filter((s) => s !== 'e2e' && s !== 'perf').sort());
    expect(stepsOf(read('nightly.yml')).sort()).toEqual(all.filter((s) => s !== 'perf').sort());
    // The e2e suite needs the build in its own job.
    expect(job(read('nightly.yml'), 'e2e')).toMatch(/VIBEM_GATE_STEPS: install,build,e2e\n/);
  });

  it('nightly.yml: the e2e job keeps the full suite and keeps its JSON reports every night (VM-1437)', () => {
    const e2e = job(read('nightly.yml'), 'e2e');
    expect(e2e).toMatch(/VIBEM_GATE_E2E: all\n/);
    expect(e2e).toMatch(/VIBEM_E2E_REPORTS_DIR: \/var\/tmp\/VibeMachine-shots\/e2e-reports\n/);
    expect(e2e).toMatch(
      /- name: e2e JSON reports\n\s+if: always\(\)\n[^]*?path: \/var\/tmp\/VibeMachine-shots\/e2e-reports\n/,
    );
  });

  it('gate.sh: VIBEM_GATE_STEPS runs only the named steps; an unknown name fails (VM-1497)', () => {
    const run = (steps) =>
      spawnSync('bash', [join(root, 'scripts', 'gate.sh')], {
        cwd: root,
        encoding: 'utf8',
        env: { ...process.env, VIBEM_GATE_STEPS: steps, VIBEM_GATE_CI: '0', GITHUB_ACTIONS: '' },
      });
    const bad = run('files,nope');
    expect(bad.status).toBe(2);
    expect(bad.stderr).toMatch(/unknown step 'nope'/);
    const ok = run('files');
    expect(ok.status, ok.stdout + ok.stderr).toBe(0);
    const summary = ok.stdout.slice(ok.stdout.indexOf('gate summary'));
    expect(summary).toMatch(/ok {4}files/);
    expect(summary).not.toMatch(/install|audit|perf|lint/);
  });

  it('images.yml: main pushes and v* tags publish; pull requests only build; no develop push, no workflow_call', () => {
    const t = triggers('images.yml');
    expect(Object.keys(t).sort()).toEqual(['pull_request', 'push', 'workflow_dispatch']);
    expect(t.push).toBe("branches: [main]\ntags: ['v*.*.*']\n");
    const text = read('images.yml');
    // The git tags of the pre-release move only after the publish job, only for a main push.
    expect(text).toMatch(
      /needs: \[meta, merge, bundles\]\n\s+if: needs\.meta\.outputs\.push == 'true' && needs\.meta\.outputs\.nightly != ''/,
    );
  });

  it('images.yml: each publish job downloads exactly its own two digests (VM-1474)', () => {
    const text = read('images.yml');
    const images = /^\s+image: \[([^\]]+)\]$/m
      .exec(text)[1]
      .split(',')
      .map((s) => s.trim());
    const arches = [...text.matchAll(/^\s+- \{ arch: (\w+), runner:/gm)].map((m) => m[1]);
    expect(images).toEqual(['vibemachine', 'vibemachine-run']);
    expect(arches).toEqual(['amd64', 'arm64']);
    const upload = /^\s+name: (digests.+)$/m.exec(text)[1];
    const pattern = /^\s+pattern: (.+)$/m.exec(text)[1];
    const fill = (tpl, image, arch) =>
      tpl.replaceAll('${{ matrix.image }}', image).replaceAll('${{ matrix.platform.arch }}', arch);
    const names = images.flatMap((image) => arches.map((arch) => fill(upload, image, arch)));
    expect(new Set(names).size).toBe(4);
    // download-artifact's pattern is a glob; '*' never matches '/', artifact names have none.
    const glob = (p) => new RegExp(`^${p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*')}$`);
    for (const image of images) {
      const re = glob(fill(pattern, image, 'unused'));
      expect(names.filter((n) => re.test(n)).sort(), image).toEqual(arches.map((arch) => fill(upload, image, arch)));
    }
  });

  it('images.yml: the runs of one commit are serialised; a release tag retags the main build, nothing built (VM-1589)', () => {
    const text = read('images.yml');
    expect(text).toMatch(
      /^concurrency:\n {2}group: images-\$\{\{ github\.event_name == 'pull_request' && github\.ref \|\| github\.sha \}\}\n {2}cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}$/m,
    );
    expect(text).toMatch(
      /run: node scripts\/image-release\.mjs \$\{\{ github\.ref == 'refs\/heads\/main' && '--release-tags-from origin' \|\| '' \}\}/,
    );
    expect(text).not.toMatch(/outputs\.skip/);
    expect(text).toMatch(/^ {6}retag: \$\{\{ steps\.release\.outputs\.retag \}\}$/m);
    expect(text).toMatch(/^ {4}needs: meta\n {4}if: needs\.meta\.outputs\.retag != 'true'$/m);
    expect(text).toMatch(
      /^ {4}needs: \[meta, build\]\n {4}if: needs\.meta\.outputs\.push == 'true' && needs\.meta\.outputs\.retag != 'true'$/m,
    );
    const job = text.slice(text.indexOf('\n  retag:\n'), text.indexOf('\n  bundles:\n'));
    expect(job).toMatch(
      /^ {4}needs: meta\n {4}if: needs\.meta\.outputs\.push == 'true' && needs\.meta\.outputs\.retag == 'true'$/m,
    );
    expect(job).toMatch(/^ {6}packages: write$/m);
    expect(job).toContain('git merge-base --is-ancestor "$COMMIT" origin/main');
    expect(job).toContain('node scripts/image-retag.mjs "$IMAGE" "$SOURCE" $TAGS --commit "$COMMIT"');
    // No build, no buildx in the release.
    expect(job).not.toMatch(/build-push-action|imagetools create|setup-buildx/);
  });

  it('images.yml: a published nightly becomes a GitHub pre-release with notes, old ones pruned (VM-1476)', () => {
    const text = read('images.yml');
    const job = text.slice(text.indexOf('\n  prerelease:\n'));
    expect(job).toMatch(
      /^ {4}needs: \[meta, merge, bundles\]\n {4}if: needs\.meta\.outputs\.push == 'true' && needs\.meta\.outputs\.nightly != ''$/m,
    );
    expect(job).toMatch(/^ {6}contents: write$/m);
    expect(job).toMatch(/^ {10}fetch-depth: 0$/m);
    const order = [
      'git push origin "refs/tags/$TAG"',
      'node scripts/release.mjs assets --tag "$TAG" --out release --repo "$GITHUB_REPOSITORY"',
      'run: scripts/github-release.sh release',
      "VIBEM_RELEASE_IMAGES_DONE: '1'",
      'run: scripts/prune-nightlies.sh',
    ].map((s) => job.indexOf(s));
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // Nightly tags are immutable (VM-1588): never forced.
    expect(job).not.toMatch(/git tag -f|git push -f|--force/);
    // The moving git tag `nightly` is only removed, never pushed again.
    expect(job).not.toMatch(/git tag -f nightly|refs\/tags\/nightly(?!\s*>|;)/);
    expect(job).toContain('git push origin :refs/tags/nightly');
  });

  it('images.yml: native bundles of a release or nightly, before its pre-release (VM-1484)', () => {
    const text = read('images.yml');
    const job = text.slice(text.indexOf('\n  bundles:\n'), text.indexOf('\n  prerelease:\n'));
    expect(job).toMatch(
      /^ {4}needs: \[meta, merge, retag\]\n {4}if: >-\n {6}!cancelled\(\) && !failure\(\) && needs\.meta\.outputs\.push == 'true' &&\n {6}\(needs\.meta\.outputs\.release == 'true' \|\| needs\.meta\.outputs\.nightly != ''\)$/m,
    );
    expect(job).toContain(
      'run: scripts/release-bundles.sh build "$NAMESPACE/vibemachine:$IMAGE_TAG" "$VERSION" bundles',
    );
    expect(job).toMatch(/name: native-bundles\n {10}path: bundles\/\*/);
    const pre = text.slice(text.indexOf('\n  prerelease:\n'));
    expect(pre).toMatch(/^ {4}needs: \[meta, merge, bundles\]$/m);
    expect(pre.indexOf('name: native-bundles')).toBeLessThan(pre.indexOf('run: scripts/github-release.sh release'));
    expect(pre).toContain('run: scripts/release-bundles.sh sums release/assets');
    expect(read('release.yml')).toContain("VIBEM_RELEASE_BUNDLES: '1'");
  });

  it('release.yml: notes since the previous release need the whole history; a generated section goes to develop (VM-1477)', () => {
    const text = read('release.yml');
    expect(text).toMatch(/^ {10}fetch-depth: 0$/m);
    expect(text).toContain('run: scripts/changelog-develop.sh release/changelog-section.md develop');
    expect(text).toMatch(/^ {10}ref: develop\n {10}path: develop$/m);
  });

  it('no workflow runs on a develop push', () => {
    for (const f of ['ci.yml', 'nightly.yml', 'images.yml', 'release.yml']) {
      const push = triggers(f).push ?? '';
      expect(push, f).not.toMatch(/develop/);
      if (push) expect(push, f).toMatch(/branches: \[main\]|tags:/);
    }
  });
});
