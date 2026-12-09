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
    for (const step of steps.slice(1))
      expect(step).toMatch(/\n {8}if: [^\n]*needs\.decide\.outputs\.run == 'true'/);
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
      /needs: \[meta, merge\]\n\s+if: needs\.meta\.outputs\.push == 'true' && needs\.meta\.outputs\.nightly != ''/,
    );
  });

  it('no workflow runs on a develop push', () => {
    for (const f of ['ci.yml', 'nightly.yml', 'images.yml', 'release.yml']) {
      const push = triggers(f).push ?? '';
      expect(push, f).not.toMatch(/develop/);
      if (push) expect(push, f).toMatch(/branches: \[main\]|tags:/);
    }
  });
});
