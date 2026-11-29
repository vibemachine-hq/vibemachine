/**
 * Inline secrets (tasks VM-66, VM-43): add a Gitea provider by pasting its admin token — no visit to Settings ›
 * Secrets — and the vault lists the auto-created secret as used by the provider; the edit dialog shows where the
 * token is stored; removing the provider offers deleting the secret. At 1280 px and 390 px (projects desktop/phone).
 */
import { expect, test, type Page, type TestInfo } from '@playwright/test';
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

test('a Gitea provider added by pasting its token; the vault shows it used by the provider (VM-66)', async ({
  page,
}, info) => {
  const problems: string[] = [];
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('response', (r) => {
    if (r.status() >= 500) problems.push(`HTTP ${r.status()} ${r.url()}`);
  });
  const responses: string[] = [];
  page.on('response', (r) => {
    if (r.url().includes('/api/v1/') && r.request().method() !== 'OPTIONS') {
      void r.text().then(
        (t) => responses.push(t),
        () => undefined,
      );
    }
  });
  const name = `gitea-${info.project.name}`;
  const host = `${info.project.name}.gitea.test`;
  const secretName = `GITEA_TOKEN_${host.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;
  const token = `pasted-e2e-token-${info.project.name}-0123456789`;

  // A hand-made secret, so the "Use existing secret" picker has something to show and search.
  const shared = `SHARED_ADMIN_TOKEN_${info.project.name.toUpperCase()}`;
  const put = await page.request.post(`${base()}/api/v1/secrets`, {
    data: { name: shared, value: 'shared-0123456789' },
  });
  expect(put.ok()).toBe(true);

  await page.goto(`${base()}/settings?section=git`);
  await expect(
    page.getByRole('heading', { name: 'Git providers' }).or(page.getByText('Git providers')).first(),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Provider' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByPlaceholder('gitea-home').fill(name);
  await dialog.getByPlaceholder('http://gitea.lan:3000').fill(`http://${host}:3000`);
  // "Paste value" is the default: a password field.
  const input = dialog.getByLabel('Admin token value');
  await expect(input).toHaveAttribute('type', 'password');
  await input.fill(token);
  await shot(page, info, 'inline-secret-add-provider');
  // "Use existing secret" shows the searchable picker; switching back clears the half-typed value.
  await dialog.getByRole('radio', { name: 'Use existing secret' }).click();
  await expect(dialog.getByRole('listbox', { name: /Vault secrets/ })).toBeVisible();
  await dialog.getByLabel(/Search vault secrets/).fill('shared');
  await expect(dialog.getByRole('option')).toHaveCount(1);
  await dialog.getByRole('option', { name: new RegExp(shared) }).click();
  await expect(dialog.getByRole('option', { name: new RegExp(shared) })).toHaveAttribute('aria-selected', 'true');
  await shot(page, info, 'inline-secret-pick-existing');
  await dialog.getByRole('radio', { name: 'Paste value' }).click();
  await dialog.getByLabel('Admin token value').fill(token);
  await dialog.getByRole('button', { name: 'Add provider' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('list', { name: 'Git providers' }).getByText(name, { exact: true })).toBeVisible();

  // The edit dialog says where the token is stored and who uses it.
  await page.getByRole('button', { name: `Edit ${name}` }).click();
  await expect(page.getByTestId('secret-stored-in')).toContainText(`Stored in vault as ${secretName}`);
  await expect(page.getByTestId('secret-stored-in')).toContainText(`used by git provider ${name}`);
  await shot(page, info, 'inline-secret-edit-provider');
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();

  // Settings › Secrets lists it as used by the provider — and the value never came back from the API.
  await page.goto(`${base()}/settings?section=secrets`);
  const row = page.getByRole('row').filter({ hasText: secretName });
  await expect(row).toContainText(`git provider ${name}`);
  await row.scrollIntoViewIfNeeded();
  await shot(page, info, 'inline-secret-vault-list');
  const listed = await page.request.get(`${base()}/api/v1/secrets`);
  expect(await listed.text()).not.toContain(token);

  // Removing the provider offers deleting its now unused token secret.
  await page.goto(`${base()}/settings?section=git`);
  await page.getByRole('button', { name: `Remove ${name}` }).click();
  const remove = page.getByRole('dialog');
  await expect(remove.getByRole('checkbox')).toBeChecked();
  await expect(remove).toContainText(secretName);
  await shot(page, info, 'inline-secret-remove-provider');
  await remove.getByRole('button', { name: 'Remove' }).click();
  await expect(remove).toHaveCount(0);
  const after = (await (await page.request.get(`${base()}/api/v1/secrets`)).json()) as { items: { name: string }[] };
  expect(after.items.map((s) => s.name)).not.toContain(secretName);

  expect((await page.request.delete(`${base()}/api/v1/secrets/${shared}`)).ok()).toBe(true);
  expect(responses.join('\n')).not.toContain(token);
  expect(problems).toEqual([]);
});
