/**
 * The first self-test of a fresh install (task VM-415) against its own empty master whose
 * start-up self-test runs at once (`VIBEM_DOCTOR_DELAY_S=0`): Activity, the Dashboard's recent activity and Settings ›
 * Diagnostics call it "first start" (not an upgrade), count warnings with correct plurals, say "no lag" for the outbox
 * and show no raw ISO timestamps — light and dark, at both viewports.
 */
import { LOAD, expect, loadMs, quiet, startMaster, stopProcess, test } from './fixtures.js';
import { spawnSync, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Page, TestInfo } from '@playwright/test';

const SHOTS = process.env.VIBEM_E2E_SHOTS ?? '/var/tmp/VibeMachine-shots/e2e';
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const PASSWORD = 'fresh-selftest-e2e-password';

let master: ChildProcess | null = null;
let dir = '';
let base = '';

test.use({ storageState: { cookies: [], origins: [] } });
test.describe.configure({ timeout: Math.round(90_000 * LOAD) }); // stretched by the load like the default (VM-1202)

test.beforeAll(async () => {
  dir = mkdtempSync(join(process.env.VIBEM_E2E_TMP ?? tmpdir(), 'vibem-e2e-fresh-'));
  const env = {
    ...process.env,
    VIBEM_DATA_DIR: dir,
    VIBEM_ROLE: 'master',
    // The run scheduler stays off; the self-test schedule starts anyway (server.ts).
    VIBEM_SCHEDULER: '0',
    VIBEM_DOCTOR_DELAY_S: '0',
    VIBEM_LOG_LEVEL: 'warn',
    VIBEM_TRUSTED_CIDRS: '',
  };
  // A first start creates the database (stopped before its self-test is due), then the owner password is set.
  const init = await startMaster({ ...env, VIBEM_DOCTOR_DELAY_S: '3600' });
  await stopProcess(init.proc);
  const reset = spawnSync(process.execPath, [join(root, 'packages/master/dist/main.js'), 'reset-password'], {
    env,
    input: `${PASSWORD}\n`,
    encoding: 'utf8',
  });
  if (reset.status !== 0) throw new Error(`reset-password failed: ${reset.stderr}`);
  const started = await startMaster(env);
  master = started.proc;
  base = started.base;
});

test.afterAll(async () => {
  if (master) await stopProcess(master);
  rmSync(dir, { recursive: true, force: true });
});

async function shot(page: Page, info: TestInfo, name: string, problems: string[]): Promise<void> {
  await quiet(page);
  await expect(page.getByText('Loading…', { exact: true })).toHaveCount(0);
  const overflow = await page.evaluate(() => {
    const els = [document.documentElement, document.getElementById('main')].filter(Boolean) as HTMLElement[];
    return els.some((e) => e.scrollWidth > e.clientWidth + 1);
  });
  expect(overflow, `${name}: horizontal scrolling`).toBe(false);
  const text = await page.locator('body').innerText();
  expect(text, `${name}: raw placeholder`).not.toMatch(/\bundefined\b|\bNaN\b|\[object Object\]/);
  expect(text, `${name}: raw ISO timestamp`).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
  expect(text, `${name}: called an upgrade`).not.toMatch(/upgrade/i);
  expect(text, `${name}: wrong plural`).not.toMatch(/\b1 warnings\b|\b1 events\b/);
  const out = join(SHOTS, info.project.name);
  mkdirSync(out, { recursive: true });
  await page.screenshot({ path: join(out, `${name}.png`), fullPage: true });
  expect(problems, `${name}: errors`).toEqual([]);
}

test(
  'fresh install: first self-test reads "first start" on Activity, Dashboard and Diagnostics (VM-415)',
  { tag: '@both' },
  async ({ page }, info) => {
    const problems: string[] = [];
    page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
    page.on('response', (r) => {
      if (r.status() >= 500) problems.push(`HTTP ${r.status()} ${r.url()}`);
    });
    const login = await page.request.post(`${base}/api/v1/auth/login`, { data: { password: PASSWORD } });
    expect(login.ok(), 'login').toBe(true);
    // The start-up self-test runs at once (VIBEM_DOCTOR_DELAY_S=0): wait for its report.
    await expect
      .poll(
        async () =>
          ((await (await page.request.get(`${base}/api/v1/doctor`)).json()) as { report: { trigger: string } | null })
            .report?.trigger ?? null,
        { timeout: loadMs(30_000) },
      )
      .toBe('first');

    for (const theme of ['light', 'dark'] as const) {
      await page.goto(`${base}/`);
      await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);

      await page.goto(`${base}/activity`);
      await expect(page.getByText(/self-test \(first start\): 0 failing, \d+ warnings?, \d+ ok/).first()).toBeVisible();
      await shot(page, info, `vm415-activity-${theme}`, problems);

      await page.goto(`${base}/`);
      await expect(page.getByText(/self-test \(first start\)/).first()).toBeVisible();
      await shot(page, info, `vm415-dashboard-${theme}`, problems);

      await page.goto(`${base}/settings?section=diagnostics`);
      await expect(page.getByText(/Last self-test .*\(first start, version /)).toBeVisible();
      await expect(page.getByText(/\d+ failing · \d+ warnings? · \d+ ok/).first()).toBeVisible();
      await expect(page.getByText(/valid until \d{1,2} [A-Z][a-z]{2} \d{4}/).first()).toBeVisible();
      const outbox = page.getByText('Event outbox lag', { exact: true });
      if (await outbox.count()) await expect(page.getByText('no lag', { exact: true })).toBeVisible();
      await expect(page.getByText(/largest lag: —/)).toHaveCount(0);
      await shot(page, info, `vm415-diagnostics-${theme}`, problems);
    }
  },
);
