import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// The macOS paths of install.sh (VM-2165) on Linux: scripts/install-macos-check.sh stands in for the macOS commands and
// a docker CLI; the `macOS installer` CI job runs the same script on real macOS runners.
describe('install.sh on macOS (VM-2165)', () => {
  it('passes every check of scripts/install-macos-check.sh', () => {
    const result = spawnSync('sh', [join(ROOT, 'scripts/install-macos-check.sh')], { encoding: 'utf8' });
    expect(result.stdout + result.stderr).toContain('all macOS installer checks passed');
    expect(result.status).toBe(0);
  });
});
