/**
 * Inline secrets (tasks VM-66, VM-43): add a Gitea provider by pasting its admin token — no visit to Settings ›
 * Secrets — and the vault lists the auto-created secret as used by the provider; the edit dialog shows where the
 * token is stored; removing the provider offers deleting the secret. At 1280 px and 390 px (projects desktop/phone).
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

test(
  'a Gitea provider added by pasting its token; the vault shows it used by the provider (VM-66)',
  { tag: '@both' },
  async ({ page }, info) => {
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
  },
);

test(
  'an MCP env var and the Telegram bot token pasted inline become vault secrets (VM-67)',
  { tag: '@both' },
  async ({ page }, info) => {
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
    const server = `search-${info.project.name}`;
    const key = `mcp-e2e-key-${info.project.name}-0123456789`;
    const bot = `123456:e2e-telegram-${info.project.name}-abcdef`;
    const secretName = `MCP_SEARCH_${info.project.name.toUpperCase()}_API_KEY`;

    // MCP: a new server with a secret env var pasted in the drawer.
    await page.goto(`${base()}/settings?section=mcp`);
    await page.getByRole('button', { name: 'Add server' }).click();
    await page.getByLabel('Server name').fill(server);
    await page.getByLabel('Command', { exact: true }).fill('search-mcp');
    await page.getByRole('button', { name: 'Add a secret variable' }).click();
    await page.getByLabel('Secret environment variable name').fill('API_KEY');
    await page.getByLabel('Secret value').fill(key);
    await page.getByRole('button', { name: 'Add environment variable' }).click();
    await expect(page.getByRole('list', { name: 'Secret environment variables to store' })).toContainText(
      `API_KEY · pasted value, stored in the vault on save as ${secretName}`,
    );
    await page.getByRole('list', { name: 'Secret environment variables to store' }).scrollIntoViewIfNeeded();
    await shot(page, info, 'inline-secret-mcp-env');
    await page.locator('aside').getByRole('button', { name: 'Add server' }).click();
    await expect(page.locator('aside')).toHaveCount(0);
    const mcp = (await (await page.request.get(`${base()}/api/v1/mcp/${server}`)).json()) as { env: object };
    expect(mcp.env).toEqual({ API_KEY: `{{secret:${secretName}}}` });

    // Telegram: paste the bot token, save, and see where it is stored (Integrations › Notifications since VM-1038).
    await page.goto(`${base()}/integrations/notifications`);
    await page.getByLabel('Bot token value').fill(bot);
    await shot(page, info, 'inline-secret-telegram-pasted');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText(/unsaved change/)).toHaveCount(0);
    await expect(page.getByTestId('secret-stored-in').first()).toContainText(
      'Stored in vault as TELEGRAM_BOT_TOKEN · used by setting Telegram bot token',
    );
    await shot(page, info, 'inline-secret-telegram-saved');

    // The vault lists both as used; no response ever carried a pasted value.
    await page.goto(`${base()}/settings?section=secrets`);
    await expect(page.getByRole('row').filter({ hasText: secretName })).toContainText(`MCP server ${server}`);
    await expect(page.getByRole('row').filter({ hasText: 'TELEGRAM_BOT_TOKEN' })).toContainText(
      'setting Telegram bot token',
    );
    await shot(page, info, 'inline-secret-vault-list-2');
    expect(responses.join('\n')).not.toContain(key);
    expect(responses.join('\n')).not.toContain(bot);

    // Clean up for the other viewport: the server (with its secret) and the Telegram token.
    expect((await page.request.delete(`${base()}/api/v1/mcp/${server}?delete_secret=true`)).ok()).toBe(true);
    await page.request.patch(`${base()}/api/v1/config`, {
      data: { notifications: { telegram: { bot_token_secret: null } } },
    });
    await page.request.delete(`${base()}/api/v1/secrets/TELEGRAM_BOT_TOKEN`);
    expect(problems).toEqual([]);
  },
);

test(
  'a repo credential pasted in the repo dialog; removing the repo offers deleting it (VM-68)',
  { tag: '@both' },
  async ({ page }, info) => {
    const problems: string[] = [];
    page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
    page.on('response', (r) => {
      if (r.status() >= 500) problems.push(`HTTP ${r.status()} ${r.url()}`);
    });
    const name = `cred-${info.project.name}`;
    const secretName = `REPO_SHOP_CRED_${info.project.name.toUpperCase()}`;
    const value = `bob:e2e-repo-${info.project.name}-0123456789`;

    await page.goto(`${base()}/projects/shop/repos`);
    await page.getByRole('button', { name: 'Add repo' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Repo name').fill(name);
    await dialog.getByLabel('Remote').fill(`https://git.example.test/team/${name}.git`);
    await dialog.getByLabel('Credential value').fill(value);
    await dialog.getByLabel('Credential value').scrollIntoViewIfNeeded();
    await shot(page, info, 'inline-secret-repo-add');
    await dialog.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(dialog).toHaveCount(0);

    await page.getByRole('button', { name: `Edit ${name}` }).click();
    await expect(page.getByTestId('secret-stored-in')).toContainText(`Stored in vault as ${secretName}`);
    await expect(page.getByTestId('secret-stored-in')).toContainText(`used by repo shop/${name}`);
    await page.getByTestId('secret-stored-in').scrollIntoViewIfNeeded();
    await shot(page, info, 'inline-secret-repo-edit');
    await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();

    await page.getByRole('button', { name: `Remove ${name}` }).click();
    const remove = page.getByRole('dialog');
    await expect(remove).toContainText(secretName);
    await expect(remove.getByRole('checkbox')).toBeChecked();
    await shot(page, info, 'inline-secret-repo-remove');
    await remove.getByRole('button', { name: 'Remove' }).click();
    await expect(remove).toHaveCount(0);
    const after = (await (await page.request.get(`${base()}/api/v1/secrets`)).json()) as { items: { name: string }[] };
    expect(after.items.map((s) => s.name)).not.toContain(secretName);
    expect(problems).toEqual([]);
  },
);

test(
  'GitHub and GitLab providers added from Settings › Git: kind picker, default URLs, token secrets (VM-16)',
  { tag: '@both' },
  async ({ page }, info) => {
    const problems: string[] = [];
    page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
    page.on('response', (r) => {
      if (r.status() >= 500) problems.push(`HTTP ${r.status()} ${r.url()}`);
    });
    const p = info.project.name;
    // A GitHub Enterprise host per viewport, so the auto-named secrets of the two projects never collide.
    const ghHost = `ghe-${p}.example.test`;
    const ghSecret = `GITHUB_TOKEN_${ghHost.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;

    await page.goto(`${base()}/settings?section=git`);
    await page.getByRole('button', { name: 'Provider' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('radio', { name: 'Gitea' })).toHaveAttribute('aria-checked', 'true');
    // Picking GitHub fills its URL; GitLab replaces the untouched default with its own.
    await dialog.getByRole('radio', { name: 'GitHub' }).click();
    await expect(dialog.getByPlaceholder('https://github.com')).toHaveValue('https://github.com');
    await dialog.getByRole('radio', { name: 'GitLab' }).click();
    await expect(dialog.getByPlaceholder('https://gitlab.com')).toHaveValue('https://gitlab.com');
    await expect(dialog).toContainText('Group or user');
    await shot(page, info, 'git-provider-add-gitlab');
    await dialog.getByRole('radio', { name: 'GitHub' }).click();
    await dialog.getByPlaceholder('github', { exact: true }).fill(`gh-${p}`);
    await dialog.getByPlaceholder('https://github.com').fill(`https://${ghHost}`);
    await dialog.getByLabel('Personal access token value').fill(`ghp_e2e_${p}_0123456789`);
    await expect(dialog).toContainText('delete_repo');
    await shot(page, info, 'git-provider-add-github');
    await dialog.getByRole('button', { name: 'Add provider' }).click();
    await expect(dialog).toHaveCount(0);
    const row = page
      .getByRole('list', { name: 'Git providers' })
      .getByRole('listitem')
      .filter({ hasText: `gh-${p}` });
    await expect(row).toContainText('GitHub');
    await expect(row).toContainText(`https://${ghHost}`);
    await row.scrollIntoViewIfNeeded();
    await shot(page, info, 'git-provider-github-listed');

    // GitLab through the dialog too, with a group owner.
    await page.getByRole('button', { name: 'Provider' }).click();
    await page.getByRole('dialog').getByRole('radio', { name: 'GitLab' }).click();
    await page.getByRole('dialog').getByPlaceholder('gitlab', { exact: true }).fill(`gl-${p}`);
    await page.getByRole('dialog').getByPlaceholder('https://gitlab.com').fill(`https://gitlab-${p}.example.test`);
    await page
      .getByRole('dialog')
      .getByLabel(/Group or user/)
      .fill('team/sub');
    await page.getByRole('dialog').getByLabel('Access token value').fill(`glpat-e2e-${p}-0123456789`);
    await page.getByRole('dialog').getByRole('button', { name: 'Add provider' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    const glRow = page
      .getByRole('list', { name: 'Git providers' })
      .getByRole('listitem')
      .filter({ hasText: `gl-${p}` });
    await expect(glRow).toContainText('GitLab');

    const list = (await (await page.request.get(`${base()}/api/v1/git/providers`)).json()) as {
      items: { name: string; kind: string; token_secret: string | null; owner: string | null }[];
    };
    expect(list.items.find((g) => g.name === `gh-${p}`)).toMatchObject({ kind: 'github', token_secret: ghSecret });
    expect(list.items.find((g) => g.name === `gl-${p}`)).toMatchObject({ kind: 'gitlab', owner: 'team/sub' });

    // Removing says which server keeps its repos.
    await page
      .getByRole('list', { name: 'Git providers' })
      .getByRole('button', { name: `Remove gh-${p}` })
      .click();
    await expect(page.getByRole('dialog')).toContainText('Its repos on the GitHub server are not touched.');
    await page.getByRole('dialog').getByRole('button', { name: 'Remove' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await page
      .getByRole('list', { name: 'Git providers' })
      .getByRole('button', { name: `Remove gl-${p}` })
      .click();
    await page.getByRole('dialog').getByRole('button', { name: 'Remove' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(problems).toEqual([]);
  },
);
