/**
 * Integrations page (task VM-1037, SPEC §17.44.7): every tab opens; on Git a `fake` integration (the test-only
 * adapter, `VIBEM_TEST_FAKE_INTEGRATIONS`) is added with a pasted token, tested, edited, disabled and removed; the
 * migrated built-in rows show where they are managed (1280 px and 390 px); the git provider dialog flow (desktop).
 * One test per flow since VM-1430, each former test a step named after it.
 */
import { expect, test, type Page, type TestInfo } from './fixtures.js';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { api, check, settle, watch } from './helpers.js';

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

/** A former test as one step of its flow; the routes it played back end with it (VM-1430). */
async function step(page: Page, title: string, body: () => Promise<void>): Promise<void> {
  await test.step(title, body);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
}

test(
  'integrations: add, test, edit, remove; old URLs; project roles',
  { tag: ['@smoke', '@both'] },
  async ({ page }, info) => {
    test.setTimeout(90_000);
    await step(page, 'integrations: tabs, add/test/edit/remove a fake integration (VM-1037)', async () => {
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
      // The Git tab hosts the git providers panel (VM-1038): the migrated built-in host is listed there, not as a card.
      await expect(
        page.getByRole('list', { name: 'Git providers' }).getByText('builtin', { exact: true }),
      ).toBeVisible();
      await shot(page, info, 'integrations-git');

      // Add the fake provider with a pasted token; the card shows it tested ok.
      await page.getByRole('button', { name: 'Add git provider' }).click();
      const dialog = page.getByRole('dialog');
      await dialog.getByLabel('Provider').selectOption('fake');
      await dialog.getByLabel('Name').fill(name);
      await dialog.getByLabel('Token value').fill(token);
      await shot(page, info, 'integrations-add');
      await dialog.getByRole('button', { name: 'Add', exact: true }).click();
      await expect(dialog).toHaveCount(0);
      const git = page.getByRole('list', { name: 'Git integrations' });
      const card = git.getByRole('listitem').filter({ hasText: name });
      await expect(card).toBeVisible();
      // A notify integration (the fake one is too) has Check where others have Test (VM-2800).
      await card.getByRole('button', { name: `Check ${name}` }).click();
      await expect(card.getByRole('status')).toContainText('Ok · version 1.0.0-fake'); // a sentence since VM-1250
      await expect(card.getByLabel('Capabilities')).toContainText('repos.read');
      await shot(page, info, 'integrations-card-tested');

      // Used for (VM-1757): the card sets a global role and clears it again. New projects cannot get their repos on
      // this provider, so that switch is not offered (VM-3101).
      const usedFor = card.getByRole('group', { name: `${name} used for` });
      const notify = usedFor.getByRole('switch', { name: 'Use for notifications' });
      await expect(usedFor.getByRole('switch', { name: 'Use for repos of new projects' })).toHaveCount(0);
      await notify.click();
      await expect(notify).toBeChecked();
      await expect(notify).toBeEnabled();
      await shot(page, info, 'integrations-card-used-for');
      await notify.click();
      await expect(notify).not.toBeChecked();
      await expect(notify).toBeEnabled();

      // Edit: rename keeps the card; disable shows it disabled.
      await card.getByRole('button', { name: `Edit ${name}` }).click();
      await page.getByRole('dialog').getByLabel('Name').fill(`${name}-2`);
      await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
      await expect(page.getByRole('dialog')).toHaveCount(0);
      const renamed = git.getByRole('listitem').filter({ hasText: `${name}-2` });
      await renamed.getByRole('switch', { name: `${name}-2 enabled` }).click();
      await expect(renamed).toContainText('disabled');

      // Both themes render the page.
      // One theme since VM-1430: the screen sweeps render both.
      {
        const theme = 'light';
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

    await step(
      page,
      'old URLs land on the Integrations tabs; Settings keeps notification routing (VM-1038)',
      async () => {
        const problems: string[] = [];
        page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
        for (const [from, to] of [
          ['/accounts?view=logins', /\/integrations\/ai\?view=logins$/],
          ['/settings?section=git', /\/integrations\/git$/],
          ['/settings/registry', /\/integrations\/registry$/],
          ['/settings?section=mcp', /\/integrations\/mcp$/],
        ] as const) {
          await page.goto(`${base()}${from}`);
          await expect(page, from).toHaveURL(to);
        }
        // AI hosts the accounts page, MCP the catalog.
        await page.goto(`${base()}/integrations/ai`);
        await expect(page.getByText('claude-max').locator('visible=true').first()).toBeVisible();
        await shot(page, info, 'integrations-ai');
        await page.goto(`${base()}/integrations/mcp`);
        await expect(
          page.getByRole('list', { name: 'MCP servers' }).or(page.getByLabel('MCP servers')).first(),
        ).toBeVisible();
        await shot(page, info, 'integrations-mcp');
        // Notifications: channels here, routing in Settings with a link back.
        await page.goto(`${base()}/integrations/notifications`);
        // A channel that is set up is a card; one line of buttons adds the others (VM-2800), each opening the dialog
        // on its provider. Server, credentials and destination are the integration's fields, e.g. Telegram's chat id.
        const kinds = page.getByRole('group', { name: 'Add a channel' });
        for (const c of ['Telegram', 'ntfy', 'Discord', 'Slack', 'Matrix', 'Email', 'Webhook'])
          await expect(kinds.getByRole('button', { name: `Add ${c} channel` })).toBeVisible();
        await expect(page.getByText('not set up')).toHaveCount(0);
        await kinds.getByRole('button', { name: 'Add Telegram channel' }).click();
        const add = page.getByRole('dialog');
        await expect(add.getByLabel('Provider')).toHaveValue('telegram');
        await expect(add.getByRole('textbox', { name: /Chat id/ })).toBeVisible();
        await expect(add.getByRole('checkbox', { name: 'Chat with the Controller' })).toBeVisible();
        await add.getByRole('button', { name: 'Cancel' }).click();
        await expect(add).toHaveCount(0);
        await shot(page, info, 'integrations-notifications');
        await page.goto(`${base()}/settings?section=notifications`);
        // The event × channel table (VM-1734); phones get one row per event with a labelled checkbox per channel.
        if (info.project.name === 'phone')
          await expect(
            page
              .getByRole('list', { name: 'Notification routing' })
              .getByRole('checkbox', { name: /: web push$/i })
              .first(),
          ).toBeVisible();
        else
          await expect(
            page.getByRole('table', { name: 'Notification routing' }).getByRole('columnheader', { name: 'Web push' }),
          ).toBeVisible();
        await expect(page.getByLabel('Bot token value')).toHaveCount(0);
        await page.getByRole('link', { name: 'Integrations › Notifications' }).click();
        await expect(page).toHaveURL(/\/integrations\/notifications$/);
        // Settings no longer lists Git, Registry or MCP; the sidebar has no Accounts entry.
        await page.goto(`${base()}/settings`);
        const sub = page.getByRole('navigation', { name: 'Settings sections' });
        for (const gone of ['Git', 'Registry', 'MCP'])
          await expect(sub.getByText(gone, { exact: true })).toHaveCount(0);
        await expect(page.getByRole('link', { name: 'Accounts', exact: true })).toHaveCount(0);
        expect(problems).toEqual([]);
      },
    );

    await step(
      page,
      'project settings: integration roles with source, set and back to the default (VM-1039)',
      async () => {
        const problems: string[] = [];
        page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
        page.on('response', (r) => {
          if (r.status() >= 500) problems.push(`HTTP ${r.status()} ${r.url()}`);
        });
        await page.goto(`${base()}/projects/shop/settings?section=integrations`);
        const roles = page.getByRole('list', { name: 'Integration roles' });
        await expect(roles).toBeVisible();
        // Roles read as their Integrations tab since VM-1250: notify is 'Notifications'.
        const notify = roles.getByRole('listitem').filter({ hasText: /^Notifications/ });
        await shot(page, info, 'project-integration-roles');
        // The source pill alone: the row's text also holds the sr-only legend "notify for this project" (VM-1089: matching
        // the whole row passed before the save landed and could never fail to contain it afterwards).
        const fromProject = notify.getByText('this project', { exact: true });
        const saveBar = page.getByTestId('save-bar');
        // Pick web push for this project only, save: the source says so.
        await notify.getByRole('checkbox', { name: 'webpush' }).check();
        await page.getByRole('button', { name: 'Save', exact: true }).click();
        await expect(fromProject).toBeVisible();
        await expect(saveBar).toHaveCount(0);
        await expect(notify.getByRole('checkbox', { name: 'webpush' })).toBeChecked();
        await expect(notify.getByRole('checkbox', { name: 'Use the default' })).not.toBeChecked();
        await shot(page, info, 'project-integration-roles-set');
        // Back to the default.
        await notify.getByRole('checkbox', { name: 'Use the default' }).check();
        await page.getByRole('button', { name: 'Save', exact: true }).click();
        await expect(fromProject).toHaveCount(0);
        await expect(saveBar).toHaveCount(0);
        expect(problems).toEqual([]);
      },
    );
  },
);

test('integrations: git provider dialog', async ({ page }, info) => {
  test.setTimeout(150_000);
  await step(
    page,
    'GitHub and GitLab providers added on the Git tab: provider list, default URLs, token secrets (VM-16)',
    async () => {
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
      // One form with the full provider list (VM-2784); picking a provider replaces the untouched default URL.
      await page.getByRole('button', { name: 'Add git provider' }).click();
      const dialog = page.getByRole('dialog');
      await dialog.getByLabel('Provider').selectOption('gitlab.com');
      await expect(dialog.getByLabel('URL', { exact: true })).toHaveValue('https://gitlab.com');
      await expect(dialog.getByLabel(/^Group/)).toBeVisible();
      await shot(page, info, 'git-provider-add-gitlab');
      await dialog.getByLabel('Provider').selectOption('github');
      await expect(dialog.getByLabel('URL', { exact: true })).toHaveValue('https://github.com');
      await dialog.getByLabel(/^Name/).fill(`gh-${p}`);
      await dialog.getByLabel('URL', { exact: true }).fill(`https://${ghHost}`);
      await dialog.getByLabel('Token value').fill(`ghp_e2e_${p}_0123456789`);
      await expect(dialog).toContainText('delete_repo');
      await shot(page, info, 'git-provider-add-github');
      await dialog.getByRole('button', { name: 'Add', exact: true }).click();
      // The host does not exist: the dialog says that the test failed.
      await dialog.getByRole('button', { name: 'Done' }).click();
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
      await page.getByRole('button', { name: 'Add git provider' }).click();
      await dialog.getByLabel('Provider').selectOption('gitlab.com');
      await dialog.getByLabel(/^Name/).fill(`gl-${p}`);
      await dialog.getByLabel('URL', { exact: true }).fill(`https://gitlab-${p}.example.test`);
      await dialog.getByLabel(/^Group/).fill('team/sub');
      await dialog.getByLabel('Token value').fill(`glpat-e2e-${p}-0123456789`);
      await dialog.getByRole('button', { name: 'Add', exact: true }).click();
      await dialog.getByRole('button', { name: 'Done' }).click();
      await expect(dialog).toHaveCount(0);
      const glRow = page
        .getByRole('list', { name: 'Git providers' })
        .getByRole('listitem')
        .filter({ hasText: `gl-${p}` });
      await expect(glRow).toContainText('GitLab');

      // A Forgejo has no provider record: the same list holds it, once, and no card (VM-3178).
      await page.getByRole('button', { name: 'Add git provider' }).click();
      await dialog.getByLabel('Provider').selectOption('forgejo');
      await dialog.getByLabel(/^Name/).fill(`fj-${p}`);
      await dialog.getByLabel('URL', { exact: true }).fill(`https://forgejo-${p}.example.test`);
      await dialog.getByLabel('Token value').fill(`fj-e2e-${p}-0123456789`);
      await dialog.getByRole('button', { name: 'Add', exact: true }).click();
      await dialog.getByRole('button', { name: 'Done' }).click();
      const fjRow = page
        .getByRole('list', { name: 'Git providers' })
        .getByRole('listitem')
        .filter({ hasText: `fj-${p}` });
      await expect(fjRow).toContainText('Forgejo');
      await expect(page.getByRole('list', { name: 'Git integrations' }).getByText(`fj-${p}`)).toHaveCount(0);
      await fjRow.getByRole('button', { name: `Remove fj-${p}` }).click();
      await dialog.getByRole('button', { name: 'Remove' }).click();
      await expect(fjRow).toHaveCount(0);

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

  await step(page, 'GitHub App sign-in: App id and owner read as required with App wording (VM-1232)', async () => {
    await page.goto(`${base()}/integrations/git`);
    await page.getByRole('button', { name: 'Add git provider' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Provider').selectOption('github');
    await dialog.getByRole('radio', { name: 'GitHub App' }).click();
    const appId = dialog.locator('label', { hasText: 'GitHub App id' });
    await expect(appId).toContainText('(required)');
    await expect(appId).toContainText('private key is above');
    await expect(appId).not.toContainText('Only for MCP servers');
    const owner = dialog.locator('label', { hasText: /^Owner/ });
    await expect(owner).toContainText('(required)');
    await expect(owner).not.toContainText("the token's own user");
    await shot(page, info, 'integrations-github-app');
    // Token sign-in folds the App's fields and keeps their token-mode hints.
    await dialog.getByRole('radio', { name: 'Token' }).click();
    await expect(dialog.getByLabel('GitHub App id')).toBeHidden();
    await dialog.getByText('More options').click();
    await expect(dialog.getByLabel('GitHub App id')).toBeVisible();
    await expect(dialog.locator('label', { hasText: 'GitHub App id' })).toContainText('Only for MCP servers');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toHaveCount(0);
  });

  await step(
    page,
    'a token-signed GitHub row switched to App sign-in asks for a new key, never the stored token (VM-1304)',
    async () => {
      const name = `gh-token-${info.project.name}`;
      const created = await page.request.post(`${base()}/api/v1/integrations`, {
        data: {
          name,
          provider: 'github',
          url: 'https://github.com',
          auth: {
            method: 'token',
            secret: { value: `ghp_e2e${info.project.name.replace(/\W/g, '')}0123456789abcdef` },
          },
          settings: { owner: 'acme' },
        },
      });
      expect(created.ok(), await created.text()).toBe(true);
      await page.goto(`${base()}/integrations/git`);
      const card = page.getByRole('list', { name: 'Git integrations' }).getByRole('listitem').filter({ hasText: name });
      await card.getByRole('button', { name: `Edit ${name}` }).click();
      const dialog = page.getByRole('dialog');
      // Token sign-in: the stored token is shown and kept.
      await expect(dialog).toContainText('Stored in vault as');
      await dialog.getByRole('radio', { name: 'GitHub App' }).click();
      await expect(dialog).not.toContainText('Stored in vault as');
      await expect(dialog).not.toContainText('Leave empty to keep the stored value');
      await expect(dialog).toContainText('Required: the stored token');
      await expect(dialog).toContainText('App private key');
      await dialog.getByLabel('GitHub App id').fill('12345');
      await expect(dialog.getByRole('button', { name: 'Save' })).toBeDisabled();
      await shot(page, info, 'integrations-github-token-to-app');
      // Back to Token: the stored token is offered again.
      await dialog.getByRole('radio', { name: 'Token' }).click();
      await expect(dialog).toContainText('Stored in vault as');
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      const removed = await page.request.delete(`${base()}/api/v1/integrations/${name}`);
      expect(removed.ok(), await removed.text()).toBe(true);
    },
  );

  await step(
    page,
    'git providers: Projects in the provider dialog limit the integration, kept after a reload (VM-1358)',
    async () => {
      const problems: string[] = [];
      page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
      page.on('response', (r) => {
        if (r.status() >= 500) problems.push(`HTTP ${r.status()} ${r.url()}`);
      });
      const name = `gitea-limited-${info.project.name}`;
      await page.goto(`${base()}/integrations/git`);
      // Add a Gitea for Shop only (the record has no projects: they live on its mirrored integration).
      await page.getByRole('button', { name: 'Add git provider' }).click();
      const dialog = page.getByRole('dialog');
      await dialog.getByLabel('Provider').selectOption('gitea');
      await expect(dialog.getByLabel(/^Name/)).toHaveValue(/^gitea-home/);
      await dialog.getByLabel(/^Name/).fill(name);
      await dialog.getByLabel('URL', { exact: true }).fill('http://gitea.invalid:3000');
      await dialog.getByLabel(/token value/i).fill('fake-gitea-token-0123456789abcdef'); // secret-scan: allow (fake)
      // Selected with nothing chosen would mean every project: it cannot be saved (VM-2812).
      await dialog.getByRole('radio', { name: 'Selected' }).click();
      await expect(dialog.getByText('No project chosen: add one, or pick All projects.')).toBeVisible();
      await expect(dialog.getByRole('button', { name: 'Add', exact: true })).toBeDisabled();
      await dialog.getByRole('combobox', { name: 'Add a project' }).fill('shop');
      await dialog.getByRole('option', { name: 'Shop', exact: true }).click();
      await shot(page, info, 'git-provider-projects');
      await dialog.getByRole('button', { name: 'Add', exact: true }).click();
      await dialog.getByRole('button', { name: 'Done' }).click();
      await expect(dialog).toHaveCount(0);
      await page.reload();
      const row = page.getByRole('list', { name: 'Git providers' }).getByRole('listitem').filter({ hasText: name });
      await expect(row).toContainText('Only for Shop');
      const integration = async () =>
        (
          (await (await page.request.get(`${base()}/api/v1/integrations?limit=200`)).json()) as {
            items: { name: string; allowed_projects: string[] }[];
          }
        ).items.find((i) => i.name === name);
      const shop = (await (await page.request.get(`${base()}/api/v1/projects/shop`)).json()) as { id: string };
      expect((await integration())?.allowed_projects).toEqual([shop.id]);
      await shot(page, info, 'git-provider-limited');
      // A click on the row opens its details with the test (VM-2789).
      await row.getByRole('button', { name: `Details of ${name}` }).click();
      await expect(row.getByRole('list', { name: 'Capabilities' })).toBeVisible();
      await expect(row.getByRole('button', { name: `Test ${name}` })).toBeVisible();
      await row.getByRole('button', { name: `Details of ${name}` }).click();
      // Edit: the stored choice is shown; back to all projects.
      await row.getByRole('button', { name: `Edit ${name}` }).click();
      await expect(dialog.getByRole('button', { name: 'Remove Shop', exact: true })).toBeVisible();
      await dialog.getByRole('radio', { name: 'All projects' }).click();
      await dialog.getByRole('button', { name: 'Save', exact: true }).click();
      await dialog.getByRole('button', { name: 'Done' }).click();
      await expect(dialog).toHaveCount(0);
      await page.reload();
      await expect(row).toBeVisible();
      await expect(row).not.toContainText('Only for');
      expect((await integration())?.allowed_projects).toEqual([]);
      // Clean up for the other viewport.
      await row.getByRole('button', { name: `Remove ${name}` }).click();
      await page.getByRole('dialog').getByRole('button', { name: 'Remove', exact: true }).click();
      await expect(row).toHaveCount(0);
      expect(problems).toEqual([]);
    },
  );

  await step(
    page,
    "Git providers count only the owner's projects, not the internal global-controller one (VM-421)",
    async () => {
      const w = watch(page);
      const visible = await api<{ items: { git_provider: string | null }[] }>(page, '/projects');
      const builtin = (items: { git_provider: string | null }[]) =>
        items.filter((p) => p.git_provider === 'builtin').length;
      // At least the seed's 4: earlier specs in this worker's master may have added projects (VM-1098); the count below
      // takes whatever is there.
      expect(builtin(visible.items), 'seed: visible builtin projects').toBeGreaterThanOrEqual(4);
      const all = await api<{ items: unknown[] }>(page, '/projects?internal=true');
      expect(all.items.length, 'seed has the internal project').toBe(visible.items.length + 1);
      // Trashed projects still use their provider (a restore brings them back; removing the provider is refused): earlier
      // specs in this worker's master trash some (VM-677's), and the count includes them (VM-742).
      const trashed = await api<{ items: { git_provider: string | null }[] }>(page, '/projects?filter[status]=deleted');
      const n = builtin(visible.items) + builtin(trashed.items);
      // One theme since VM-1430: the screen sweeps render both.
      {
        const theme = 'light';
        await page.goto(`${base()}/settings/git`);
        await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
        await page.reload();
        await settle(page);
        const row = page
          .getByRole('list', { name: 'Git providers' })
          .getByRole('listitem')
          .filter({ hasText: 'builtin' });
        if (info.project.name === 'phone') await expect(row).toContainText(`Built-in · ${n} projects`);
        else await expect(row.locator('span.text-right')).toHaveText(String(n));
        await check(page, w, info, `settings-git-provider-count-${theme}`);
      }
    },
  );
});
