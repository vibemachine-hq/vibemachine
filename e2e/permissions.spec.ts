/**
 * Settings › Permissions (task VM-901): the roles × capabilities matrix of the global layer and a project's layer —
 * plain cells that become a select on a click or Enter, the page opening on what was changed (VM-2881),
 * edit a cell and save, a dangerous grant asks for confirmation (with an expiry), the diff from the shipped defaults,
 * a preset, a project override over a global value and back to inherit. At 1280 px (the matrix) and 390 px (one role
 * at a time); screenshots in `permissions-*.png`.
 */
import { expect, loadMs, quiet, test, type Page, type TestInfo } from './fixtures.js';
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

// Matrix, save, dangerous grant, diff, preset, project override (VM-901); desktop only since VM-1430 (the sweep
// covers the phone layout).
test('settings: permissions matrix', { tag: '@smoke' }, async ({ page }, info) => {
  // Eight screens with a shot each (VM-1927 added the Sources view): ~9 s alone, ~35 s in a busy gate, over the 30 s
  // default (VM-1758's rejection timed out at the last step). The budget is stretched by the load like the default.
  test.setTimeout(2 * 30_000);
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
  // Nothing changed: every row, the cells plain text (VM-2881).
  const showing = (name: string) => expect(page.getByRole('radio', { name, exact: true })).toBeChecked();
  await showing('Matrix');
  const bulk = page.getByLabel('Dev runs: tasks.cancel', { exact: true });
  const bulkText = page.getByRole('button', { name: 'Dev runs: tasks.cancel: deny', exact: true });
  await expect(bulkText).toHaveText('deny');
  await expect(bulk).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Controller: system.manage: allow', exact: true })).toHaveCount(
    phone ? 0 : 1,
  );
  await shot(page, info, 'permissions-global');

  // At 768 px not every role column fits: a line and a fade say that more follow, until the table is scrolled.
  if (!phone) {
    const size = page.viewportSize()!;
    await page.setViewportSize({ width: 768, height: 1024 });
    const cue = page.getByTestId('scroll-cue');
    await expect(cue).toBeVisible();
    await expect(cue).toHaveText('Scroll the table sideways for more roles');
    await shot(page, info, 'permissions-768');
    await page.locator('[data-more-right]').evaluate((el) => el.scrollTo({ left: el.scrollWidth }));
    await expect(cue).toBeHidden();
    await page.setViewportSize(size);
  }

  // A click makes the cell a select and Escape text again, with the focus kept; Enter opens it from the keyboard.
  await bulkText.click();
  await expect(bulk).toBeFocused();
  await expect(async () => {
    // The first Escape may only close the open list.
    if (await bulk.count()) await page.keyboard.press('Escape');
    await expect(bulkText).toBeFocused({ timeout: loadMs(500) });
  }).toPass();
  await page.keyboard.press('Enter');
  await expect(bulk).toBeFocused();
  await expect(bulk).toHaveValue('deny');

  // A plain change: pending, then saved.
  await bulk.selectOption('allow');
  await expect(page.getByText('1 unsaved permission change')).toBeVisible();
  await bulk.scrollIntoViewIfNeeded();
  await shot(page, info, 'permissions-pending');
  // Another section and back: the change is still there (VM-2588).
  await page.goto(`${base()}/settings/security`);
  await page.goto(`${base()}/settings/permissions`);
  await expect(page.getByText('1 unsaved permission change')).toBeVisible();
  await expect(bulk).toHaveValue('allow');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('1 unsaved permission change')).toHaveCount(0);
  await expect(bulk).toHaveValue('allow');
  await expect(bulk.locator('option[value="inherit"]')).toHaveText('inherit (deny)');

  // A dangerous grant asks first; granted with an expiry. (secrets.read_value is owner-only since VM-1928: its cell is
  // read-only, so the grant uses another dangerous capability a layer may open.)
  await page.getByLabel('Filter capabilities').fill('host_exec');
  const hostExec = page.getByLabel('Dev runs: nodes.host_exec', { exact: true });
  await page.getByRole('button', { name: 'Dev runs: nodes.host_exec: deny', exact: true }).click();
  await hostExec.selectOption('allow');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Grant dangerous capabilities?' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText('nodes.host_exec (deny → allow)')).toBeVisible();
  await shot(page, info, 'permissions-danger-dialog');
  await dialog.getByRole('button', { name: 'Grant' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(hostExec).toHaveValue('allow');
  await page.getByLabel('Filter capabilities').fill('');

  // The diff from the shipped defaults: what the page opens on now, without the unchanged rows; one click shows all.
  await showing('Matrix');
  await page.goto(`${base()}/settings/permissions`);
  await showing('Changed from default');
  await expect(bulk).toHaveValue('allow');
  await expect(page.getByText('tasks.read', { exact: true })).toHaveCount(0);
  await expect(page.getByText('platform · nodes.host_exec').first()).toBeVisible();
  await expect(page.getByText(/until /).first()).toBeVisible();
  await shot(page, info, 'permissions-changed');

  // The rights table (VM-1927): value, source and expiry per role × capability.
  await page.getByRole('radio', { name: 'Sources' }).click();
  const source = page.locator('[data-cell="dev nodes.host_exec"]');
  await expect(source).toContainText('allow');
  await expect(source).toContainText('platform');
  await expect(source).toContainText('⏱');
  await expect(page.locator('[data-cell="dev tasks.cancel"]')).toContainText('platform');
  await source.scrollIntoViewIfNeeded();
  await shot(page, info, 'permissions-sources');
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
  await expect(page.getByRole('combobox', { name: 'Merge runs: git.push_own', exact: true })).toHaveValue('deny');

  // The project layer: the global allow shows as the platform's; changed here, then back to inherit.
  await page.goto(`${base()}/projects/shop/settings?section=permissions`);
  await expect(page.getByRole('heading', { name: 'Permissions of this project' })).toBeVisible();
  const pbulk = page.getByLabel('Dev runs: tasks.cancel', { exact: true });
  await showing('Changed from default');
  await expect(pbulk).toHaveValue('allow');
  await expect(page.locator('[title="Value from: platform"]').first()).toBeVisible();
  await page.getByRole('radio', { name: 'Matrix' }).click();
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
});
