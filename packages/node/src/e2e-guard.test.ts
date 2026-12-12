// The run image's e2e guard (task VM-1031): with VIBEM_E2E_GUARD=1 the entrypoint preloads it into every Node process,
// which ends `playwright test` / `cypress run` with the "only in test runs" message; other commands run as before.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const IMAGE = join(import.meta.dirname, '..', '..', '..', 'images', 'vibemachine-run');
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-e2e-guard-'));
  // Fake CLIs where the real ones live: each prints what it was asked.
  for (const cli of ['@playwright/test/cli.js', 'playwright/cli.js', 'cypress/bin/cypress']) {
    const file = join(dir, 'node_modules', cli);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, "console.log('ran', process.argv.slice(2).join(' '));\n");
  }
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function run(cli: string, args: string[], env: Record<string, string> = {}) {
  const r = spawnSync('sh', [join(IMAGE, 'entrypoint.sh'), process.execPath, join(dir, 'node_modules', cli), ...args], {
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: dir,
      VIBEM_E2E_GUARD_FILE: join(IMAGE, 'e2e-guard.cjs'),
      ...env,
    },
    encoding: 'utf8',
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

describe('e2e guard of dev runs (VM-1031)', () => {
  it('ends playwright test and cypress run with the message when the guard is on', () => {
    for (const [cli, args] of [
      ['@playwright/test/cli.js', ['test']],
      ['playwright/cli.js', ['test', '--grep', 'inbox']],
      ['@playwright/test/cli.js', ['--config', 'e2e/playwright.config.ts', 'test']],
      ['cypress/bin/cypress', ['run']],
    ] as const) {
      const r = run(cli, [...args], { VIBEM_E2E_GUARD: '1' });
      expect(r.code, `${cli} ${args.join(' ')}`).toBe(1);
      expect(r.err).toContain('e2e tests run only in test runs (VM-1031)');
      expect(r.err).toContain('prompt_builder.dev.verification=full');
      expect(r.out).not.toContain('ran');
    }
  });

  it('leaves other commands of the same CLIs and every command without the guard alone', () => {
    expect(run('@playwright/test/cli.js', ['--version'], { VIBEM_E2E_GUARD: '1' })).toMatchObject({
      code: 0,
      out: 'ran --version\n',
    });
    expect(run('@playwright/test/cli.js', ['install', 'chromium'], { VIBEM_E2E_GUARD: '1' }).code).toBe(0);
    expect(run('@playwright/test/cli.js', ['test'])).toMatchObject({ code: 0, out: 'ran test\n' });
    expect(run('@playwright/test/cli.js', ['test'], { VIBEM_E2E_GUARD: '0' }).code).toBe(0);
    // An image without the guard file runs as before.
    expect(
      run('@playwright/test/cli.js', ['test'], { VIBEM_E2E_GUARD: '1', VIBEM_E2E_GUARD_FILE: join(dir, 'missing.cjs') })
        .code,
    ).toBe(0);
  });

  it('keeps NODE_OPTIONS the run already has', () => {
    const r = spawnSync('sh', [join(IMAGE, 'entrypoint.sh'), 'sh', '-c', 'printf "%s" "$NODE_OPTIONS"'], {
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: dir,
        NODE_OPTIONS: '--max-old-space-size=300',
        VIBEM_E2E_GUARD: '1',
        VIBEM_E2E_GUARD_FILE: join(IMAGE, 'e2e-guard.cjs'),
      },
      encoding: 'utf8',
    });
    expect(r.stdout).toBe(`--max-old-space-size=300 --require ${join(IMAGE, 'e2e-guard.cjs')}`);
  });
});
