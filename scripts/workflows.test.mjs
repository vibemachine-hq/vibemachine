// The GitHub workflow triggers of the nightly flow (task VM-1386, docs/RELEASING.md "Branches"): no workflow runs on a
// develop push; ci.yml runs on main pushes, pull requests and by hand; the nightly gate runs on a schedule and by hand
// as the check `Nightly gate`; images.yml publishes on main pushes and v* tags. Read from the files' top-level `on:`
// block (no YAML dependency at the repo root): event names and their indented settings.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { GATE_CHECK } from './nightly.mjs';

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', '.github', 'workflows');
const read = (f) => readFileSync(join(dir, f), 'utf8');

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

  it('nightly.yml: a schedule and by hand, its gate job is the check nightly-promote waits for', () => {
    const t = triggers('nightly.yml');
    expect(Object.keys(t).sort()).toEqual(['schedule', 'workflow_dispatch']);
    expect(t.schedule).toMatch(/cron: '\d+ \d+ \* \* \*'/);
    const text = read('nightly.yml');
    expect(text).toContain(`name: ${GATE_CHECK}\n`);
    expect(text).toMatch(/VIBEM_GATE_E2E: all/);
    expect(text).toMatch(/VIBEM_GATE_PERF: '0'/);
    // Never skipped (GitHub counts a skipped check as green, VM-1388): it always runs and, without a gate tonight,
    // passes only after an earlier green gate.
    const gate = text.slice(text.indexOf(`name: ${GATE_CHECK}\n`));
    expect(gate).toMatch(/^\s+if: always\(\) && github\.repository == 'vibemachine-hq\/vibemachine'$/m);
    expect(gate).toMatch(
      /if: needs\.decide\.outputs\.run != 'true'\n[^]*?if \[ "\$TESTED" = success \]; then [^\n]*exit 0; fi\n[^]*?exit 1\n/,
    );
    const steps = gate.split(/\n {6}- name: /).slice(1);
    expect(steps.length).toBeGreaterThan(5);
    for (const step of steps.slice(1)) expect(step).toMatch(/\n {8}if: [^\n]*needs\.decide\.outputs\.run == 'true'/);
    // No images and no tags any more: those follow main pushes (images.yml).
    const code = text
      .split('\n')
      .filter((l) => !/^\s*#/.test(l))
      .join('\n');
    expect(code).not.toMatch(/images\.yml|git push|packages: write|contents: write/);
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

  it("images.yml: the runs of one commit are serialised and a release commit's main push skips (VM-1474)", () => {
    const text = read('images.yml');
    expect(text).toMatch(
      /^concurrency:\n {2}group: images-\$\{\{ github\.event_name == 'pull_request' && github\.ref \|\| github\.sha \}\}\n {2}cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}$/m,
    );
    expect(text).toMatch(
      /run: node scripts\/image-release\.mjs \$\{\{ github\.ref == 'refs\/heads\/main' && '--release-tags-from origin' \|\| '' \}\}/,
    );
    expect(text).toMatch(/^ {6}skip: \$\{\{ steps\.release\.outputs\.skip \}\}$/m);
    expect(text).toMatch(/^ {4}needs: meta\n {4}if: needs\.meta\.outputs\.skip != 'true'$/m);
    expect(text).toMatch(/^ {4}needs: \[meta, build\]\n {4}if: needs\.meta\.outputs\.push == 'true'$/m);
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
      'git push -f origin "refs/tags/$TAG"',
      'node scripts/release.mjs assets --tag "$TAG" --out release --repo "$GITHUB_REPOSITORY"',
      'run: scripts/github-release.sh release',
      "VIBEM_RELEASE_IMAGES_DONE: '1'",
      'run: scripts/prune-nightlies.sh',
    ].map((s) => job.indexOf(s));
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // The moving git tag `nightly` is only removed, never pushed again.
    expect(job).not.toMatch(/git tag -f nightly|refs\/tags\/nightly(?!\s*>|;)/);
    expect(job).toContain('git push origin :refs/tags/nightly');
  });

  it('images.yml: native bundles of a release or nightly, before its pre-release (VM-1484)', () => {
    const text = read('images.yml');
    const job = text.slice(text.indexOf('\n  bundles:\n'), text.indexOf('\n  prerelease:\n'));
    expect(job).toMatch(
      /^ {4}needs: \[meta, merge\]\n {4}if: needs\.meta\.outputs\.push == 'true' && \(needs\.meta\.outputs\.release == 'true' \|\| needs\.meta\.outputs\.nightly != ''\)$/m,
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
