/**
 * UI e2e suite (task 73, ROADMAP M4 acceptance): every M4 screen at 1280 px and 390 px against a throwaway master
 * seeded with demo data (`scripts/seed-ui.mjs`: long Cyrillic names, every inbox kind, live and ended runs).
 * Run: `pnpm e2e` (needs `pnpm build`). Screenshots go to `$VIBEM_E2E_SHOTS` (default
 * /var/tmp/VibeMachine-shots/e2e), never into git. Headless Chromium on the Pi; one worker (shared host).
 * `VIBEM_E2E_SCHEME=dark` runs everything in the dark theme (design audits, task 372; pair it with another
 * `VIBEM_E2E_SHOTS` directory).
 */
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, defineConfig } from '@playwright/test';

// The owner's login state of this run (task 554): one file per run, so two concurrent `pnpm e2e` runs (two agents on
// the host) never delete each other's state. Set once in the main process; the workers inherit it.
process.env.VIBEM_E2E_STATE ??= join(process.env.VIBEM_E2E_TMP ?? tmpdir(), `vibem-e2e-state-${process.pid}.json`);

/**
 * The Chromium to launch (task VM-92): `VIBEM_E2E_CHROMIUM`, else the pinned revision when it is installed, else the
 * newest headless shell (or full Chromium) found in `PLAYWRIGHT_BROWSERS_PATH` or a node's Playwright tools — a run
 * container has the node's Playwright version, not this pin. Undefined = Playwright's own lookup (and its error).
 */
function chromiumPath(): string | undefined {
  if (process.env.VIBEM_E2E_CHROMIUM) return process.env.VIBEM_E2E_CHROMIUM;
  try {
    if (existsSync(chromium.executablePath())) return undefined;
  } catch {
    // no pinned browser registered: look around
  }
  const roots = [process.env.PLAYWRIGHT_BROWSERS_PATH, '/vibem/tools/.browsers', '/vibem/tools']
    .filter((r): r is string => !!r && existsSync(r))
    .flatMap((r) => [r, ...readdirSync(r).map((d) => join(r, d))]);
  const candidates: { rev: number; path: string }[] = [];
  const seen = new Set<string>();
  const scan = (dir: string, depth: number) => {
    if (depth > 3 || seen.has(dir) || !existsSync(dir)) return;
    seen.add(dir);
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const e of entries) {
      const m = /^(chromium_headless_shell|chromium)-(\d+)$/.exec(e);
      if (!m) {
        if (e === 'browsers' || e === 'current') scan(join(dir, e), depth + 1);
        continue;
      }
      const shell = m[1] === 'chromium_headless_shell';
      for (const arch of ['linux-arm64', 'linux64', 'linux']) {
        const exe = shell
          ? join(dir, e, `chrome-headless-shell-${arch}`, 'chrome-headless-shell')
          : join(dir, e, `chrome-${arch}`, 'chrome');
        // Headless shells first (what headless Playwright launches), then the newest revision.
        if (existsSync(exe)) candidates.push({ rev: Number(m[2]) * 2 + (shell ? 1 : 0), path: exe });
      }
    }
  };
  for (const r of roots) scan(r, 0);
  return candidates.sort((a, b) => b.rev - a.rev)[0]?.path;
}
const executablePath = chromiumPath();

export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.ts',
  globalSetup: './global-setup.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 30_000,
  expect: { timeout: 8_000 },
  reporter: [['list']],
  outputDir: '/var/tmp/VibeMachine-shots/e2e-results',
  use: {
    headless: true,
    storageState: process.env.VIBEM_E2E_STATE,
    trace: 'off',
    colorScheme: process.env.VIBEM_E2E_SCHEME === 'dark' ? 'dark' : 'light',
    // Another cached Chromium than the pinned one (e.g. inside a run container), see chromiumPath().
    ...(executablePath ? { launchOptions: { executablePath } } : {}),
  },
  projects: [
    { name: 'desktop', use: { viewport: { width: 1280, height: 860 } } },
    { name: 'phone', use: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } },
  ],
});
