/**
 * Integrations page (task VM-1037, SPEC §17.44.7): every tab opens; on Git a `fake` integration (the test-only
 * adapter, `VIBEM_TEST_FAKE_INTEGRATIONS`) is added with a pasted token, tested, edited, disabled and removed; the
 * migrated built-in rows show where they are managed. Light and dark, at 1280 px and 390 px (projects desktop/phone).
 */
import { expect, test, type Page, type TestInfo } from './fixtures.js';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const SHOTS = process.env.VIBEM_E2E_SHOTS ?? '/var/tmp/VibeMachine-shots/e2e';
const base = () => process.env.VIBEM_E2E_BASE!;

async function shot(page: Page, info: TestInfo, name: string): Promise<void> {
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

test('integrations: tabs, add/test/edit/remove a fake integration (VM-1037)', async ({ page }, info) => {
  const problems: string[] = [];
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('response', (r) => {
    if (r.status() >= 500) problems.push(`HTTP ${r.status()} ${r.url()}`);
  });
  const responses: string[] = [];
  page.on('response', (r) => {
    if (r.url().includes('/api/v1/'))
      void r.text().then(
        (t) => responses.push(t),
        () => undefined,
      );
  });
  const name = `fake-${info.project.name}`;
  const token = `fake-e2e-token-${info.project.name}-0123456789`;

  // /integrations opens Git; every tab is reachable and says what it is for.
  await page.goto(`${base()}/integrations`);
  await expect(page).toHaveURL(/\/integrations\/git$/);
  const tabs = page.getByRole('navigation', { name: 'Integration kinds' });
  for (const t of ['Registry', 'Notifications', 'AI', 'Trackers', 'Deploy', 'Secrets', 'MCP', 'Git']) {
    await tabs.getByRole('link', { name: new RegExp(`^${t}`) }).click();
    await expect(tabs.getByRole('link', { name: new RegExp(`^${t}`) })).toHaveAttribute('aria-current', 'page');
  }
  // The migrated built-in host is listed and fixed.
  const git = page.getByRole('list', { name: 'Git integrations' });
  await expect(git.getByText('Built in: cannot be changed or removed.').first()).toBeVisible();
  await shot(page, info, 'integrations-git');

  // Add the fake provider with a pasted token; the card shows it tested ok.
  await page.getByRole('button', { name: 'Add' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Provider').selectOption('fake');
  await dialog.getByLabel('Name').fill(name);
  await dialog.getByLabel('Token value').fill(token);
  await shot(page, info, 'integrations-add');
  await dialog.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const card = git.getByRole('listitem').filter({ hasText: name });
  await expect(card).toBeVisible();
  await card.getByRole('button', { name: `Test ${name}` }).click();
  await expect(card.getByRole('status')).toContainText('ok · version 1.0.0-fake');
  await expect(card.getByLabel('Capabilities')).toContainText('repos.read');
  await shot(page, info, 'integrations-card-tested');

  // Edit: rename keeps the card; disable shows it disabled.
  await card.getByRole('button', { name: `Edit ${name}` }).click();
  await page.getByRole('dialog').getByLabel('Name').fill(`${name}-2`);
  await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const renamed = git.getByRole('listitem').filter({ hasText: `${name}-2` });
  await renamed.getByLabel(`${name}-2 enabled`).uncheck();
  await expect(renamed).toContainText('disabled');

  // Both themes render the page.
  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.reload();
    await expect(renamed).toContainText('disabled');
    await shot(page, info, `integrations-git-${theme}`);
  }

  // Remove with its pasted secret.
  await renamed.getByRole('button', { name: `Remove ${name}-2` }).click();
  const remove = page.getByRole('dialog');
  await remove.getByRole('checkbox').check();
  await shot(page, info, 'integrations-remove');
  await remove.getByRole('button', { name: 'Remove' }).click();
  await expect(remove).toHaveCount(0);
  await expect(git.getByRole('listitem').filter({ hasText: `${name}-2` })).toHaveCount(0);

  expect(responses.join('\n')).not.toContain(token);
  expect(problems).toEqual([]);
});
