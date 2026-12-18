import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// The macOS (launchd) paths of images/native/install.sh (VM-2168) on Linux: scripts/native-macos-check.sh stands in for
// launchctl, dscl, id and chown and installs a stub darwin bundle as LaunchAgents and LaunchDaemons.
describe('native install on macOS (VM-2168)', () => {
  it('passes every check of scripts/native-macos-check.sh', () => {
    const result = spawnSync('sh', [join(ROOT, 'scripts/native-macos-check.sh')], { encoding: 'utf8' });
    expect(result.stdout + result.stderr).toContain('all native macOS installer checks passed');
    expect(result.status).toBe(0);
  }, 60_000);
});
