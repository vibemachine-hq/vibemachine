/**
 * Settings › Permissions (task VM-901): the roles × capabilities matrix of the global layer and a project's layer —
 * edit a cell and save, a dangerous grant asks for confirmation (with an expiry), the diff from the shipped defaults,
 * a preset, a project override over a global value and back to inherit. At 1280 px (the matrix) and 390 px (one role
 * at a time); screenshots in `permissions-*.png`.
 */
import { expect, quiet, test, type Page, type TestInfo } from './fixtures.js';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const SHOTS = process.env.VIBEM_E2E_SHOTS ?? '/var/tmp/VibeMachine-shots/e2e';
const base = () => process.env.VIBEM_E2E_BASE!;

async function shot(page: Page, info: TestInfo, name: string): Promise<void> {
  await quiet(page);
  const overflow = await page.evaluate(() => {
    const els = [document.documentElement, document.getElementById('main')].filter(Boolean) as HTMLElement[];
    return els.some((e) => e.scrollWidth > e.clientWidth + 1);
  });
  expect(overflow, `${name}: horizontal scrolling`).toBe(false);
  const text = await page.locator('body').innerText();
  expect(text, `${name}: raw placeholder`).not.toMatch(/\bundefined\b|\bNaN\b|\[object Object\]/);
  const dir = join(SHOTS, info.project.name);
  mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: join(dir, `${name}.png`), fullPage: false });
}

/** Both layers back to the shipped defaults (desktop and phone share a worker's master). */
async function reset(page: Page): Promise<void> {
  const body = { permissions: null, permissions_until: null };
  const projects = (await (await page.request.get(`${base()}/api/v1/projects?limit=100`)).json()) as {
    items: { id: string; slug: string }[];
  };
  const shop = projects.items.find((p) => p.slug === 'shop')!;
  for (const path of ['/config', `/projects/${shop.id}/config`]) {
    const res = await page.request.patch(`${base()}/api/v1${path}`, { data: body });
    expect(res.ok(), `reset ${path}: ${res.status()} ${await res.text()}`).toBe(true);
  }
}

test(
  'Settings › Permissions: matrix, save, dangerous grant, diff, preset, project override (VM-901)',
  { tag: '@both' },
  async ({ page }, info) => {
    const phone = info.project.name === 'phone';
    const problems: string[] = [];
    page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
    page.on('console', (m) => {
      // The dangerous grant's first save answers 409 on purpose (the browser logs it).
      if (m.type() === 'error' && !m.text().includes('status of 409')) problems.push(`console: ${m.text()}`);
    });
    page.on('response', (r) => {
      if (r.status() >= 500) problems.push(`HTTP ${r.status()} ${r.url()}`);
    });
    await reset(page);

    // Global layer: the matrix (desktop) or one role (phone), the warning, owner-only.
    await page.goto(`${base()}/settings/permissions`);
    await expect(page.getByRole('heading', { name: 'Permissions', exact: true })).toBeVisible();
    await expect(page.getByText('owner-only').first()).toBeVisible();
    await expect(page.getByText(/prompt-injected/).first()).toBeVisible();
    const bulk = page.getByLabel('Dev runs: tasks.cancel', { exact: true });
    await expect(bulk).toHaveValue('deny');
    if (!phone) await expect(page.getByLabel('Global controller: system.manage')).toHaveValue('allow');
    else await expect(page.getByLabel('Global controller: system.manage')).toHaveCount(0);
    await shot(page, info, 'permissions-global');

    // A plain change: pending, then saved.
    await bulk.selectOption('allow');
    await expect(page.getByText('1 unsaved permission change')).toBeVisible();
    await bulk.scrollIntoViewIfNeeded();
    await shot(page, info, 'permissions-pending');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('1 unsaved permission change')).toHaveCount(0);
    await expect(bulk).toHaveValue('allow');
    await expect(bulk.locator('option[value="inherit"]')).toHaveText('inherit (deny)');

    // A dangerous grant asks first; granted with an expiry.
    await page.getByLabel('Filter capabilities').fill('secret');
    const secret = page.getByLabel('Dev runs: secrets.read_value');
    await secret.selectOption('allow');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Grant dangerous capabilities?' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText('secrets.read_value (deny → allow)')).toBeVisible();
    await shot(page, info, 'permissions-danger-dialog');
    await dialog.getByRole('button', { name: 'Grant' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(secret).toHaveValue('allow');
    await page.getByLabel('Filter capabilities').fill('');

    // The diff from the shipped defaults.
    await page.getByRole('radio', { name: 'Changed from default' }).click();
    await expect(page.getByText('global · secrets.read_value').first()).toBeVisible();
    await expect(page.getByText(/until /).first()).toBeVisible();
    await shot(page, info, 'permissions-changed');
    await page.getByRole('radio', { name: 'Matrix' }).click();

    // A preset: Merge runs without git push.
    await page.getByRole('button', { name: 'Apply preset…' }).click();
    const preset = page.getByRole('dialog', { name: 'Apply a preset' });
    await preset.getByLabel('Preset role').selectOption('merge');
    await preset.getByText('No git push', { exact: true }).click();
    await shot(page, info, 'permissions-preset');
    await preset.getByRole('button', { name: 'Apply No git push' }).click();
    await expect(preset).toHaveCount(0);
    await page.getByLabel('Role', { exact: true }).selectOption('merge');
    await expect(page.getByLabel('Merge runs: git.push_own')).toHaveValue('deny');

    // The project layer: the global allow shows as set globally; overridden here, then back to inherit.
    await page.goto(`${base()}/projects/shop/settings?section=permissions`);
    await expect(page.getByRole('heading', { name: 'Permissions of this project' })).toBeVisible();
    const pbulk = page.getByLabel('Dev runs: tasks.cancel', { exact: true });
    await expect(pbulk).toHaveValue('allow');
    await expect(page.locator('[title="Set globally"]').first()).toBeVisible();
    await pbulk.selectOption('deny');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText(/unsaved permission change/)).toHaveCount(0);
    await expect(pbulk.locator('option[value="inherit"]')).toHaveText('inherit (allow)');
    await pbulk.scrollIntoViewIfNeeded();
    await shot(page, info, 'permissions-project');
    await pbulk.selectOption('inherit');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText(/unsaved permission change/)).toHaveCount(0);
    await expect(pbulk).toHaveValue('allow');

    await reset(page);
    expect(problems).toEqual([]);
  },
);
