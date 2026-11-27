/**
 * First-run setup wizard (task 379) against its own fresh master (no owner password yet; one per viewport project,
 * since setup succeeds only once): a wrong setup code returns to step 1, the right one plus a password and the
 * "Minimal" tools preset finish setup, sign in and store `tools.preinstall`. Screenshots of every step.
 */
import { expect, test } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { freeTestPort } from '../packages/master/test/ports.js';

const root = resolve(import.meta.dirname, '..');
const SHOTS = process.env.VIBEM_E2E_SHOTS ?? '/var/tmp/VibeMachine-shots/e2e';
const CODE = 'K7QM-2RXV-9TNA-H4PE';

let master: ChildProcess | null = null;
let dir = '';
let base = '';

test.use({ storageState: { cookies: [], origins: [] } });

test.beforeAll(async () => {
  dir = mkdtempSync(join(process.env.VIBEM_E2E_TMP ?? tmpdir(), 'vibem-e2e-setup-'));
  const port = await freeTestPort();
  base = `http://127.0.0.1:${port}`;
  master = spawn(process.execPath, [join(root, 'packages/master/dist/main.js')], {
    env: {
      ...process.env,
      VIBEM_DATA_DIR: dir,
      VIBEM_ROLE: 'master',
      VIBEM_SCHEDULER: '0',
      VIBEM_LOG_LEVEL: 'warn',
      VIBEM_SETUP_CODE: CODE,
      VIBEM_HOST: '127.0.0.1',
      VIBEM_PORT: String(port),
      // No trusted network: the browser must sign in through setup like a remote owner.
      VIBEM_TRUSTED_CIDRS: '',
    },
    stdio: 'ignore',
  });
  const deadline = Date.now() + 30_000;
  for (;;) {
    const ok = await fetch(`${base}/api/v1/health`).then(
      (r) => r.ok,
      () => false,
    );
    if (ok) break;
    if (Date.now() > deadline) throw new Error('fresh master did not start');
    await new Promise((r) => setTimeout(r, 300));
  }
});

test.afterAll(async () => {
  if (master && master.exitCode === null) {
    master.kill('SIGTERM');
    await new Promise((r) => master!.once('exit', r));
  }
  rmSync(dir, { recursive: true, force: true });
});

test('setup wizard: code → password → tools → git provider', async ({ page }, info) => {
  const shots = join(SHOTS, info.project.name);
  mkdirSync(shots, { recursive: true });
  const problems: string[] = [];
  page.on('pageerror', (e) => problems.push(e.message));
  const shot = async (name: string) => {
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    expect(overflow, `${name}: horizontal scrolling`).toBe(false);
    await page.screenshot({ path: join(shots, `${name}.png`), fullPage: true });
  };
  await page.goto(base);
  await expect(page.getByRole('heading', { name: 'Enter the setup code' })).toBeVisible();
  await shot('setup-1-code');
  const cont = page.getByRole('button', { name: /^Continue|^Finish/ });

  // A wrong code is only checked at the end: the wizard returns to step 1 with the error.
  await page.getByRole('textbox', { name: 'Setup code' }).fill('AAAA-BBBB-CCCC-DDDD');
  await cont.click();
  await page.getByLabel('Password', { exact: true }).fill('correct horse battery');
  await page.getByLabel('Repeat password').fill('correct horse battery');
  await shot('setup-2-password');
  await cont.click();
  await expect(page.getByRole('heading', { name: /Which tools/ })).toBeVisible();
  await expect(page.getByRole('radio', { name: 'Recommended' })).toHaveAttribute('aria-checked', 'true');
  await shot('setup-3-tools');
  await page.getByRole('radio', { name: 'Minimal (agents only)' }).click();
  await expect(page.getByRole('radio', { name: 'Minimal (agents only)' })).toHaveAttribute('aria-checked', 'true');
  await cont.click();
  await expect(page.getByRole('heading', { name: 'Git provider' })).toBeVisible();
  await shot('setup-4-git');
  await cont.click();
  await expect(page.getByText('Wrong setup code: copy it from the master log.')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Enter the setup code' })).toBeVisible();
  await shot('setup-1-wrong-code');

  // The right code: password and tools are kept, setup finishes and signs in.
  await page.getByRole('textbox', { name: 'Setup code' }).fill(CODE.toLowerCase());
  for (let i = 0; i < 3; i++) await cont.click();
  await expect(page.getByRole('heading', { name: 'Git provider' })).toBeVisible();
  await cont.click();
  // Signed in: the app shell (its navigation) replaces the wizard.
  await expect(page.getByRole('heading', { name: 'Set up VibeMachine' })).toHaveCount(0, { timeout: 10_000 });
  await expect(page.getByRole('heading', { name: 'Dashboard', level: 1 })).toBeVisible();
  const me = await (await page.request.get(`${base}/api/v1/auth/me`)).json();
  expect(me).toMatchObject({ setup_required: false, authenticated: true, via: 'session' });
  const catalog = await (await page.request.get(`${base}/api/v1/tools/catalog`)).json();
  expect([...catalog.preinstall].sort()).toEqual(['claude', 'codex']);
  expect((await page.request.get(`${base}/api/v1/auth/setup`)).status()).toBe(409);
  expect(problems).toEqual([]);
});
