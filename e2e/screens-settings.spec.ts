/**
 * The settings area (split from screens.spec.ts in VM-1428), one test per flow since VM-1430: each former test is a
 * step named after it. Desktop only; the screen sweeps render every settings screen at both widths and themes.
 */
import { expect, loadMs, test, type Page, type TestInfo } from './fixtures.js';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { accountAction, watch, settle, check, api, SHOTS, base, type Item, freshNode } from './helpers.js';

/** A screenshot with the overflow and raw-placeholder checks (from integrations.spec.ts, for its MCP step). */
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

test('settings: tools catalog', async ({ page }, info) => {
  test.setTimeout(120_000);
  await step(page, 'tools: run-image entries and package managers with their cache env (VM-90)', async () => {
    const w = watch(page);
    await page.goto(`${base()}/settings?section=tools`);
    await settle(page);
    const catalog = page.getByRole('list', { name: 'Tool catalog' });
    await page.getByRole('combobox', { name: 'Source' }).selectOption('image');
    await expect(catalog.getByText('pnpm', { exact: true })).toBeVisible();
    await expect(catalog.getByText('in the run image').first()).toBeVisible();
    await expect(catalog.getByRole('switch', { name: 'Preinstall pnpm' })).toHaveCount(0);
    await check(page, w, info, 'tools-image');
    await page.getByRole('combobox', { name: 'Source' }).selectOption('nix');
    const gradle = catalog.locator('li', { hasText: 'Gradle build tool' });
    await gradle.scrollIntoViewIfNeeded();
    await expect(gradle.getByText('cache: GRADLE_USER_HOME')).toBeVisible();
    await check(page, w, info, 'tools-package-managers');
  });

  await step(
    page,
    'tools section (VM-875): requests, catalog with node versions, drawer, by node, add any package, projects, Advanced (Nix), project and node Tools, old Packages links',
    async () => {
      const w = watch(page);
      const nodes = await api<{ items: Item[] }>(page, '/nodes');
      const id = nodes.items[0]!.id;
      const shop = (await api<{ items: (Item & { slug: string })[] }>(page, '/projects?limit=200')).items.find(
        (p) => p.slug === 'shop',
      )!;
      // The seeded node never connects: its tools, its Nix profile, an agent request and the search are played back here.
      await page.route(/\/api\/v1\/nodes(\/[^/?]+)?(\?.*)?$/, async (r) => {
        if (r.request().method() !== 'GET') return r.fallback();
        const res = await r.fetch();
        const body = (await res.json()) as { items?: Record<string, unknown>[] };
        const ready = (n: Record<string, unknown>) => ({ ...freshNode(n), status: 'ready' });
        await r.fulfill({ response: res, json: body.items ? { ...body, items: body.items.map(ready) } : ready(body) });
      });
      await page.route(`**/api/v1/nodes/${id}/tools`, (r) =>
        r.fulfill({
          json: {
            node_id: id,
            node_name: 'pi5-master',
            tools: [
              {
                name: 'claude',
                package: '@anthropic-ai/claude-code',
                current: '2.1.325',
                versions: ['2.1.318', '2.1.325'],
              },
              { name: 'codex', package: '@openai/codex', current: '0.141.0', versions: ['0.141.0'] },
            ],
          },
        }),
      );
      await page.route(/\/api\/v1\/packages(\?.*)?$/, async (r) => {
        if (r.request().method() !== 'GET') return r.fallback();
        const res = await r.fetch();
        const body = (await res.json()) as Record<string, unknown>;
        await r.fulfill({
          response: res,
          json: {
            ...body,
            pins: { jq: 'a'.repeat(40) },
            nodes: [
              {
                node_id: id,
                node_name: 'pi5-master',
                state: 'pending',
                bootstrapped: true,
                installed: [
                  { attr: 'ripgrep', version: '14.1.1', revision: null },
                  { attr: 'jq', version: '1.7.1', revision: null },
                ],
                missing: ['fd'],
                error: 'build of fd failed: «збірка не вдалася»',
              },
            ],
          },
        });
      });
      await page.route(/\/api\/v1\/inbox(\?.*)?$/, async (r) => {
        if (r.request().method() !== 'GET') return r.fallback();
        const res = await r.fetch();
        const body = (await res.json()) as { items: Record<string, unknown>[] };
        const request = {
          ...body.items[0],
          id: '01M9VM875REQUEST000000000A',
          project_id: shop.id,
          type: 'approval',
          gate: 'package_install',
          status: 'open',
          title: 'Install ffmpeg-headless for shop',
          context:
            '"Need ffprobe to read track durations in the import tests"\n\nShop · dev run · waiting 4 min · asks because it is not on the agent allowlist\n<!-- vibem:packages ffmpeg-headless -->',
          options: [
            { key: 'approve', label: 'Approve' },
            { key: 'reject', label: 'Reject' },
          ],
        };
        await r.fulfill({ response: res, json: { ...body, items: [request, ...body.items] } });
      });
      await page.route(/\/api\/v1\/packages\/search\?/, (r) =>
        r.fulfill({
          json: {
            revision: 'b'.repeat(40),
            items: [
              {
                attr: 'imagemagick',
                version: '7.1.2-3',
                description: 'Software suite to create, edit, compose or convert bitmap images',
              },
              { attr: 'graphicsmagick', version: '1.3.45', description: 'Swiss army knife of image processing' },
            ],
          },
        }),
      );

      // Tools: the agent request on top, the catalog with versions per node (a failed Nix package reads red).
      await page.goto(`${base()}/settings/tools`);
      await settle(page);
      await expect(page.getByRole('region', { name: 'Requests from agents' })).toContainText('ffmpeg-headless');
      const catalog = page.getByRole('list', { name: 'Tool catalog' });
      const claude = catalog.locator('li', { has: page.getByRole('button', { name: 'claude', exact: true }) });
      await expect(claude.getByText('2.1.325').filter({ visible: true }).first()).toBeVisible();
      await expect(catalog.getByText('failed on pi5-master').filter({ visible: true }).first()).toBeVisible();
      await check(page, w, info, 'vm875-tools');

      // Long groups collapse to their every-node rows plus a few (VM-1268); 'Show n more' opens one group.
      await expect(catalog.getByRole('button', { name: /^Show \d+ more in / }).first()).toBeVisible();
      const moreQuality = catalog.getByRole('button', { name: /^Show \d+ more in Code quality$/ });
      if (await moreQuality.count()) {
        await moreQuality.click();
        await expect(moreQuality).toHaveCount(0);
      }

      // A switch stages the every-node list into the Save bar.
      const hadolint = catalog.getByRole('switch', { name: 'Preinstall hadolint' });
      await hadolint.click();
      await expect(catalog.getByText('unsaved').first()).toBeVisible();
      await expect(page.getByText('1 unsaved change')).toBeVisible();
      await check(page, w, info, 'vm875-tools-staged');
      await page.getByRole('button', { name: 'Discard' }).click();

      // The drawer: install, versions per node with Roll back, policy, pin.
      await claude.getByRole('button', { name: 'claude', exact: true }).click();
      const drawer = page.getByRole('dialog', { name: 'Tool claude' });
      await expect(drawer).toBeVisible();
      await expect(page).toHaveURL(/[?&]tool=claude/);
      await expect(drawer.getByRole('button', { name: 'Roll back to 2.1.318' })).toBeVisible();
      await expect(drawer.getByRole('radiogroup', { name: 'Update policy of claude' })).toBeVisible();
      await expect(drawer.getByRole('button', { name: /Pin current \(2\.1\.325\)/ })).toBeVisible();
      // The registry's newest version (VM-1268): none checked on this seed; Check now is played back (no registry call).
      const newestLine = drawer.getByTestId('tool-newest');
      await expect(newestLine).toContainText('Newest version: not checked yet');
      await page.route('**/api/v1/tools/catalog/claude/latest', (r) =>
        r.request().method() === 'POST'
          ? r.fulfill({
              json: {
                name: 'claude',
                package: '@anthropic-ai/claude-code',
                latest: '2.1.330',
                checked_at: new Date().toISOString(),
                source: 'now',
                error: null,
              },
            })
          : r.fallback(),
      );
      await newestLine.getByRole('button', { name: 'Check now' }).click();
      await expect(newestLine).toContainText('Newest version 2.1.330');
      await expect(newestLine).toContainText('checked just now');
      await expect(newestLine.getByText('update', { exact: true })).toBeVisible();
      await check(page, w, info, 'vm875-drawer-tool');
      await drawer.getByRole('button', { name: 'Close' }).first().click();
      await expect(drawer).toHaveCount(0);

      // By node: the version matrix with policy and pin.
      await page.getByRole('radio', { name: 'By node' }).click();
      await expect(page.getByRole('table', { name: 'Versions by node' })).toBeVisible();
      await check(page, w, info, 'vm875-by-node');
      await page.getByRole('radio', { name: 'List' }).click();

      // Nothing in the catalog matches: search nixpkgs instead; results say what an add becomes.
      const results = page.getByRole('list', { name: 'Search results' });
      // Filled and searched again until the results show (VM-1375: on a loaded phone pass the search once never answered).
      await expect(async () => {
        await page.getByRole('textbox', { name: 'Filter the catalog' }).fill('bitmapzz');
        await page.getByRole('button', { name: 'Search nixpkgs for “bitmapzz”' }).click();
        await expect(results.getByText('new custom entry').first()).toBeVisible({ timeout: loadMs(5_000) });
      }).toPass({ timeout: loadMs(30_000) });
      await results.getByRole('button', { name: 'More places to add graphicsmagick' }).click();
      // Exact (VM-1411): another spec's project 'Swipe shop' on the worker's master adds "Swipe shop's list".
      await expect(page.getByRole('menuitem', { name: "Shop's list", exact: true })).toBeVisible();
      await check(page, w, info, 'vm875-add-package');
      await page.keyboard.press('Escape');

      // Projects and Advanced (Nix).
      await page.getByRole('button', { name: /^Projects/ }).click();
      await expect(page.getByRole('list', { name: 'Project tool lists' })).toContainText('Shop');
      await check(page, w, info, 'vm875-projects');
      await page.getByRole('button', { name: 'Advanced (Nix)' }).click();
      await expect(page).toHaveURL(/view=nix/);
      await expect(page.getByRole('heading', { name: 'nixpkgs revision' })).toBeVisible();
      await expect(page.getByRole('list', { name: 'Nix per node' })).toContainText('збірка не вдалася');
      await expect(page.getByRole('list', { name: 'Pinned packages' })).toContainText('jq');
      await page.getByRole('button', { name: 'Collect garbage…' }).click();
      await expect(page.getByRole('dialog', { name: 'Collect garbage' })).toBeVisible();
      await check(page, w, info, 'vm875-gc-dialog');
      await page.getByRole('button', { name: 'Cancel' }).click();
      await check(page, w, info, 'vm875-advanced-nix');

      // Old links: Settings › Packages → Advanced (Nix); a project's Packages → its Tools.
      await page.goto(`${base()}/settings?section=packages`);
      await expect(page).toHaveURL(/\/settings\/tools\?view=nix$/);
      await page.goto(`${base()}/projects/shop/settings?section=packages`);
      await expect(page).toHaveURL(/section=tools/);
      await settle(page);
      await expect(page.getByRole('heading', { name: "This project's tools" })).toBeVisible();
      await expect(page.getByRole('region', { name: 'Requests from agents' })).toContainText('ffmpeg-headless');
      await expect(page.getByRole('button', { name: /^Show the whole catalog \(\d+\)$/ })).toBeVisible();
      await page.getByRole('textbox', { name: 'Filter the catalog' }).fill('hadolint');
      await page.getByRole('button', { name: 'Add hadolint' }).click();
      await expect(page.getByRole('list', { name: 'Project tools' })).toContainText('hadolint');
      await check(page, w, info, 'vm875-project-tools');
      await page.getByRole('button', { name: 'Discard' }).click();

      // The node's Tools tab. VM-1267: the node's own Nix profiles (Shop's protobuf failed, with its log), Shop's nix
      // entries and a tool in the node's tool dir that no list names are played back.
      await page.route(/\/api\/v1\/tools\/list\?project=/, async (r) => {
        const res = await r.fetch();
        const body = (await res.json()) as { entries: Record<string, unknown>[] };
        if (new URL(r.request().url()).searchParams.get('project') !== shop.id) return r.fulfill({ response: res });
        const nixEntry = (attr: string) => ({
          entry: `nix:${attr}`,
          source: 'nix',
          attr,
          catalog: false,
          custom: false,
          category: 'custom',
          description: '',
        });
        await r.fulfill({
          response: res,
          json: { ...body, entries: [...body.entries, nixEntry('vm1267-gdb'), nixEntry('vm1267-protobuf')] },
        });
      });
      await page.route(`**/api/v1/nodes/${id}/tools`, (r) =>
        r.fulfill({
          json: {
            node_id: id,
            node_name: 'pi5-master',
            tools: [
              { name: 'claude', package: '@anthropic-ai/claude-code', current: '2.1.325', versions: ['2.1.325'] },
              { name: 'vm1267-aider', package: null, current: '0.86.1', versions: ['0.86.1'] },
            ],
          },
        }),
      );
      await page.route(`**/api/v1/nodes/${id}/packages`, (r) =>
        r.fulfill({
          json: {
            node_id: id,
            node_name: 'pi5-master',
            state: 'ok',
            bootstrapped: true,
            error: null,
            nixpkgs: 'c'.repeat(40),
            sync: {
              job_id: '01JJ0B00000000000000000777',
              status: 'failed',
              created_at: '2026-12-08T03:00:00Z',
              ended_at: null,
            },
            profiles: [
              {
                scope: 'shared',
                project_id: null,
                project_name: null,
                project_slug: null,
                generation: 47,
                state: 'ok',
                wanted: ['ripgrep'],
                installed: [{ attr: 'ripgrep', version: '14.1.1', revision: null }],
                missing: [],
                failed: [],
              },
              {
                scope: 'project',
                project_id: shop.id,
                project_name: 'Shop',
                project_slug: 'shop',
                generation: 12,
                state: 'failed',
                wanted: ['vm1267-gdb', 'vm1267-protobuf'],
                installed: [{ attr: 'vm1267-gdb', version: '16.3.1', revision: null }],
                missing: ['vm1267-protobuf'],
                failed: [
                  {
                    attr: 'vm1267-protobuf',
                    error: 'error: hash mismatch in fixed-output derivation',
                    log: 'error: hash mismatch in fixed-output derivation\n  specified: sha256-a\n  got:       sha256-b',
                    at: '2026-12-08T03:01:00Z',
                  },
                ],
              },
            ],
          },
        }),
      );
      await page.goto(`${base()}/nodes/${id}/tools`);
      await settle(page);
      const onNode = page.getByRole('list', { name: 'Tools on this node' });
      await expect(onNode).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Nix on this node' })).toBeVisible();
      await expect(onNode).toContainText('16.3.1');
      await expect(onNode).toContainText('On no list');
      await expect(onNode).toContainText('vm1267-aider');
      const profilesList = page.getByRole('list', { name: 'Nix profiles' });
      await expect(profilesList).toContainText('generation 47');
      await expect(profilesList).toContainText('project · Shop');
      await expect(profilesList).toContainText('1 failed');
      await expect(onNode.getByRole('button', { name: 'Retry nix:vm1267-protobuf' })).toBeVisible();
      await onNode.getByRole('button', { name: 'Show the log of nix:vm1267-protobuf' }).click();
      await expect(page.getByLabel('Log of nix:vm1267-protobuf', { exact: true })).toContainText('got:       sha256-b');
      // With Retry and Hide log the row wraps; the name stays whole (VM-1303: it was 'ni…' at 1280 px).
      const failedName = onNode.getByTestId('tool-name').filter({ hasText: 'vm1267-protobuf' });
      expect(await failedName.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      await check(page, w, info, 'vm875-node-tools');
      expect(w.problems).toEqual([]);
    },
  );

  await step(page, 'an own tool from a Nix package: search fills the form, edit, remove (VM-2844)', async () => {
    const w = watch(page);
    await page.route(/\/api\/v1\/packages\/search\?/, (r) =>
      r.fulfill({
        json: {
          revision: 'b'.repeat(40),
          items: [{ attr: 'python313Packages.vm2844', version: '25.1.0', description: 'Python code formatter' }],
        },
      }),
    );
    await page.goto(`${base()}/settings/tools`);
    await settle(page);
    await page.getByRole('button', { name: 'Add own tool' }).click();
    const add = page.getByRole('dialog', { name: 'Add own tool' });
    await add.getByRole('searchbox', { name: 'Search Nix packages' }).fill('vm2844');
    await add.getByRole('button', { name: 'Search', exact: true }).click();
    await add.getByRole('button', { name: /python313Packages\.vm2844/ }).click();
    await expect(add.getByLabel('Name', { exact: true })).toHaveValue('vm2844');
    await expect(add.getByLabel('Description')).toHaveValue('Python code formatter');
    await add.getByLabel('Check command').fill('vm2844 --version');
    await check(page, w, info, 'vm2844-add-own-tool');
    await add.getByRole('button', { name: 'Add tool' }).click();
    const drawer = page.getByRole('dialog', { name: 'Tool vm2844' });
    await expect(drawer).toContainText('vm2844 --version');
    await drawer.getByRole('button', { name: 'Edit…' }).click();
    const edit = page.getByRole('dialog', { name: 'Edit vm2844' });
    await edit.getByLabel('Check command').fill('vm2844 --help');
    await edit.getByRole('button', { name: 'Save' }).click();
    await expect(edit).toHaveCount(0);
    await expect(drawer).toContainText('vm2844 --help');
    await drawer.getByRole('button', { name: 'Remove from catalog…' }).click();
    const remove = page.getByRole('dialog', { name: 'Remove vm2844 from the catalog?' });
    await expect(remove).toContainText('In no project list.');
    await remove.getByRole('button', { name: 'Remove vm2844' }).click();
    await expect(drawer).toHaveCount(0);
  });
});

test('settings: MCP, skills and explain panel', async ({ page }, info) => {
  test.setTimeout(180_000);
  await step(
    page,
    'MCP for agents: switch on with a server, generated read-only entry in the MCP tab, off again (VM-1057)',
    async () => {
      const problems: string[] = [];
      page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
      page.on('response', (r) => {
        if (r.status() >= 500) problems.push(`HTTP ${r.status()} ${r.url()}`);
      });
      const name = `mcp-${info.project.name}`;
      await page.goto(`${base()}/integrations/git`);
      await page.getByRole('button', { name: 'Add git provider' }).click();
      const add = page.getByRole('dialog');
      await add.getByLabel('Provider').selectOption('fake');
      await add.getByLabel('Name').fill(name);
      await add.getByLabel('Token value').fill(`fake-e2e-mcp-token-${info.project.name}-0123456789`);
      await add.getByRole('button', { name: 'Add', exact: true }).click();
      await expect(add).toHaveCount(0);
      const card = page.getByRole('list', { name: 'Git integrations' }).getByRole('listitem').filter({ hasText: name });
      const mcp = card.getByRole('region', { name: `MCP for agents of ${name}` });
      const toggle = mcp.getByRole('switch', { name: `MCP for agents of ${name}` });
      // Off, it is one line in the card's menu (VM-2806).
      await expect(mcp).toHaveCount(0);
      const turnOn = async () => {
        await card.getByRole('button', { name: `More for ${name}` }).click();
        await card.getByRole('menuitem', { name: 'Turn on MCP for agents' }).click();
      };

      // Switching on asks for a server; Save turns it on with the given modes and tools.
      await turnOn();
      const dialog = page.getByRole('dialog', { name: `MCP for agents · ${name}` });
      await expect(dialog).toContainText(`integration-${name}`);
      await expect(dialog.getByRole('button', { name: 'Save' })).toBeDisabled();
      await dialog.getByLabel('MCP server URL').fill('https://mcp.example.com/mcp');
      await dialog.getByLabel('Credential header').fill('X-Api-Key');
      await dialog.getByLabel('Prefix').fill('');
      await dialog.getByRole('checkbox', { name: 'merge', exact: true }).check();
      await dialog.getByLabel('Tool allowlist').fill('list_issues, get_issue');
      await shot(page, info, 'integrations-mcp-dialog');
      await dialog.getByRole('button', { name: 'Save' }).click();
      await expect(dialog).toHaveCount(0);
      await expect(toggle).toHaveAttribute('aria-checked', 'true');
      await expect(mcp).toContainText(`integration-${name}`);
      await expect(mcp).toContainText('https://mcp.example.com/mcp');
      await expect(mcp).toContainText('list_issues, get_issue · read-only tools');
      await expect(mcp).toContainText('the credential stays on the master');
      await shot(page, info, 'integrations-mcp-card-on');

      // The MCP tab lists the generated entry read-only; its row opens the integration's card.
      await page.getByRole('navigation', { name: 'Integration kinds' }).getByRole('link', { name: /^MCP/ }).click();
      const servers = page.getByRole('list', { name: 'MCP servers' });
      const row = servers.getByRole('listitem').filter({ hasText: `integration-${name}` });
      await expect(row).toContainText('generated');
      await expect(row).toContainText(`From integration ${name}`);
      await expect(row.getByRole('switch')).toBeDisabled();
      await shot(page, info, 'integrations-mcp-generated');
      await row.getByRole('link', { name: `Open integration ${name}` }).click();
      await expect(page).toHaveURL(/\/integrations\/git#integration-/);
      await expect(toggle).toBeVisible();

      // Off again: the entry leaves the catalog; the server stays set for next time.
      await toggle.click();
      await expect(mcp).toHaveCount(0);
      await turnOn();
      await expect(dialog.getByLabel('MCP server URL')).toHaveValue('https://mcp.example.com/mcp');
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      await card.getByRole('button', { name: `Remove ${name}` }).click();
      const remove = page.getByRole('dialog');
      await remove.getByRole('checkbox').check();
      await remove.getByRole('button', { name: 'Remove' }).click();
      await expect(remove).toHaveCount(0);
      expect(problems).toEqual([]);
    },
  );

  await step(
    page,
    'MCP matrix: a mode column can be changed; on phones the matrix shows a scroll cue (VM-404)',
    async () => {
      const w = watch(page);
      const phone = info.project.name === 'phone';
      const table = page.getByRole('table', { name: 'MCP servers per mode' });
      // One theme since VM-1430: the screen sweeps render both.
      {
        const theme = 'light';
        await page.goto(`${base()}/`);
        await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
        await page.goto(`${base()}/projects/shop/settings?section=mcp`);
        await settle(page);
        await expect(table.locator('th', { hasText: 'test' })).toHaveCount(1);
        const testCol = table.getByRole('switch', { name: /^context7 in test$/ });
        await expect(testCol).toHaveCount(1);
        const before = await testCol.getAttribute('aria-checked');
        if (theme === 'light') {
          // Change it and back: a mode column saves its list (research and design left the modes, VM-1840).
          await testCol.click();
          await expect(testCol).toHaveAttribute('aria-checked', before === 'true' ? 'false' : 'true');
          await testCol.click();
          await expect(testCol).toHaveAttribute('aria-checked', before!);
          // Back to the global list (the seeded master is shared by the worker's tests).
          const testFoot = table.locator('tfoot td').nth(1 + 1);
          await testFoot.getByRole('button', { name: 'Reset' }).click();
          await expect(testFoot.getByRole('button', { name: 'Reset' })).toHaveCount(0);
        }
        const cue = page.getByTestId('scroll-cue');
        if (phone) {
          await expect(cue).toBeVisible();
          await check(page, w, info, `vm404-mcp-cue-${theme}`);
          await table.locator('xpath=..').evaluate((el) => (el.scrollLeft = el.scrollWidth));
          await expect(table.getByRole('switch', { name: /^context7 in chat$/ })).toBeInViewport();
          await expect(cue).toHaveCount(0);
        } else {
          await expect(table.getByRole('switch', { name: /^context7 in chat$/ })).toBeInViewport();
          await expect(cue).toHaveCount(0);
        }
        await check(page, w, info, `vm404-mcp-${theme}`);
      }
    },
  );

  await step(page, 'setting labels open the explain panel under their row (VM-405)', async () => {
    // Several settings pages in two themes: a budget of its own for the page loads (stretched by load; VM-588).
    const w = watch(page);
    // One theme since VM-1430: the screen sweeps render both.
    {
      const theme = 'light';
      for (const [name, path] of [
        ['global', '/settings?section=general'],
        ['project', '/projects/shop/settings'],
        // A custom section's card with setting rows (Registry was one until VM-1695 made it a role picker; VM-1708).
        ['updates', '/settings?section=updates'],
      ] as const) {
        await page.goto(`${base()}/`);
        await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
        await page.goto(`${base()}${path}`);
        await settle(page);
        const label = page.locator('[data-setting] [role="button"][aria-expanded]').filter({ visible: true }).first();
        await expect(label).toBeVisible();
        const key = await label.evaluate((el) => el.closest('[data-setting]')!.getAttribute('data-setting')!);
        const row = page.locator(`[data-setting="${key}"]`);
        await label.click();
        await expect(label).toHaveAttribute('aria-expanded', 'true');
        const panel = row.getByTestId('explain-panel');
        await expect(panel).toBeVisible();
        await expect(panel).toContainText('Where the value comes from');
        await check(page, w, info, `vm405-${name}-${theme}`);
        // Clicking again closes it.
        await label.click();
        await expect(row.getByTestId('explain-panel')).toHaveCount(0);
      }
    }
  });

  await step(
    page,
    'settings small bugs: Check for updates says why it is off, phone Skills list scrolls with the page, MCP drawer (VM-422)',
    async () => {
      const w = watch(page);
      const phone = info.project.name === 'phone';
      let noNode = true;
      await page.route('**/api/v1/nodes?*', async (r) => {
        const res = await r.fetch();
        const body = (await res.json()) as { items: unknown[] };
        await r.fulfill({ response: res, json: noNode ? { ...body, items: [] } : body });
      });
      // One theme since VM-1430: the screen sweeps render both.
      {
        const theme = 'light';
        // Tools: with no ready node the disabled button names the reason, beside it and on hover.
        noNode = true;
        await page.goto(`${base()}/settings?section=tools`);
        await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
        await page.reload();
        await settle(page);
        const update = page.getByRole('button', { name: 'Check for updates' });
        await expect(update).toBeDisabled();
        await expect(update).toHaveAttribute('title', /No node is ready/);
        await expect(page.getByTestId('no-ready-node').filter({ visible: true })).toContainText('No node is ready');
        await check(page, w, info, `vm422-tools-no-node-${theme}`);
        noNode = false;

        // Skills: the whole list, no inner scroller (phones stacked it above the editor in a 300 px box).
        await page.goto(`${base()}/settings?section=skills`);
        await settle(page);
        const list = page.getByRole('region', { name: 'Skills' }).getByRole('list').first();
        await expect(list.getByRole('listitem').first()).toBeVisible();
        const box = await list.evaluate((el) => ({
          overflow: getComputedStyle(el).overflowY,
          scroll: el.scrollHeight,
          client: el.clientHeight,
        }));
        expect(box.overflow, `${theme}: skills list overflow`).toBe('visible');
        expect(box.scroll, `${theme}: skills list cut`).toBeLessThanOrEqual(box.client + 1);
        if (phone) await check(page, w, info, `vm422-skills-phone-${theme}`);

        // MCP: the drawer is a modal dialog; a built-in's fixed facts are text, only editable fields are inputs (VM-2801).
        await page.goto(`${base()}/settings?section=mcp`);
        await settle(page);
        await page.getByRole('button', { name: 'Edit context7' }).first().click();
        const drawer = page.getByRole('dialog', { name: 'MCP server context7' });
        await expect(drawer).toHaveAttribute('aria-modal', 'true');
        const editable = drawer.getByLabel('Description');
        await expect(editable).toBeEnabled();
        await expect(drawer.getByRole('region', { name: 'Comes with VibeMachine' })).toContainText('Command');
        for (const label of ['Scope', 'Install kind', 'Command'])
          await expect(drawer.getByLabel(label, { exact: true })).toHaveCount(0);
        await check(page, w, info, `vm422-mcp-drawer-builtin-${theme}`);
        await drawer.getByRole('button', { name: 'Close' }).click();
      }
    },
  );

  await step(page, 'rename an MCP server in its drawer and a skill through its SKILL.md name (VM-104)', async () => {
    const w = watch(page);
    const tag = info.project.name === 'phone' ? 'p' : 'd';
    const post = async (path: string, data: object) => {
      const res = await page.request.post(`${base()}/api/v1${path}`, { data });
      expect(res.ok(), `POST ${path}: ${await res.text()}`).toBe(true);
      return (await res.json()) as { id?: string; name: string };
    };
    // Leftovers of a failed earlier attempt.
    for (const n of [`docs-${tag}`, `docs-renamed-${tag}`]) await page.request.delete(`${base()}/api/v1/mcp/${n}`);
    const leftover = await api<{ items: { id: string; name: string }[] }>(page, '/skills?limit=500');
    for (const s of leftover.items.filter(
      (x) => x.name.startsWith(`notes-${tag}`) || x.name.startsWith(`release-notes-${tag}`),
    ))
      await page.request.delete(`${base()}/api/v1/skills/${s.id}`);

    await post('/mcp', {
      name: `docs-${tag}`,
      transport: 'http',
      url: 'https://docs.example.com/mcp',
      providers: ['claude'],
    });
    await page.goto(`${base()}/settings?section=mcp`);
    await settle(page);
    await page
      .getByRole('button', { name: `Edit docs-${tag}` })
      .first()
      .click();
    const drawer = page.getByRole('dialog', { name: `MCP server docs-${tag}` });
    await expect(drawer).toBeVisible();
    await drawer.getByLabel('Server name').fill(`docs-renamed-${tag}`);
    await expect(drawer.getByText(`Renaming: projects and modes that enable docs-${tag} follow`)).toBeVisible();
    await check(page, w, info, 'mcp-rename');
    await drawer.getByRole('button', { name: 'Save' }).click();
    await expect(drawer).toBeHidden();
    await expect(page.getByRole('button', { name: `Edit docs-renamed-${tag}` }).first()).toBeVisible();
    // The old name still resolves on the API.
    expect((await api<{ name: string }>(page, `/mcp/docs-${tag}`)).name).toBe(`docs-renamed-${tag}`);
    // A built-in's name is locked.
    await page.getByRole('button', { name: 'Edit context7' }).first().click();
    const builtin = page.getByRole('dialog', { name: 'MCP server context7' });
    await expect(builtin.getByLabel('Server name')).toHaveCount(0); // facts as text (VM-2801)
    await expect(builtin.getByRole('region', { name: 'Comes with VibeMachine' })).toBeVisible();
    await builtin.getByRole('button', { name: 'Close' }).click();

    const md = (name: string) =>
      `---\nname: ${name}\ndescription: Release notes steps. Use when releasing.\n---\n\nSteps.\n`;
    await post('/skills', { content: md(`notes-${tag}`) });
    await page.goto(`${base()}/settings?section=skills`);
    await settle(page);
    await page.getByRole('region', { name: 'Skills' }).getByText(`notes-${tag}`, { exact: true }).first().click();
    const editor = page.getByRole('region', { name: `Skill notes-${tag}` });
    // A skill opens on its preview; Edit opens the file (VM-2792).
    await expect(editor.getByRole('article', { name: 'Preview' })).toBeVisible();
    await editor.getByRole('button', { name: 'Edit', exact: true }).click();
    await editor.getByLabel('SKILL.md').fill(md(`release-notes-${tag}`));
    await expect(page.getByText(`Saving renames notes-${tag} to release-notes-${tag}`)).toBeVisible();
    await check(page, w, info, 'skill-rename');
    await editor.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByRole('region', { name: `Skill release-notes-${tag}` })).toBeVisible();
    await check(page, w, info, 'skill-renamed');
    if (info.project.name === 'phone') {
      // The list and the skill are two views there.
      const list = page.getByRole('region', { name: 'Skills', exact: true });
      await expect(list).toBeHidden();
      await page.getByRole('button', { name: 'All skills' }).click();
      await expect(list).toBeVisible();
    }

    // Clean up (other screens list the catalog and the skills).
    await page.request.delete(`${base()}/api/v1/mcp/docs-renamed-${tag}`);
    const skills = await api<{ items: { id: string; name: string }[] }>(page, '/skills?limit=500');
    for (const s of skills.items.filter((x) => x.name === `release-notes-${tag}`))
      await page.request.delete(`${base()}/api/v1/skills/${s.id}`);
    expect(w.problems).toEqual([]);
  });
});

test('settings: about, updates and backups', async ({ page }, info) => {
  test.setTimeout(150_000);
  await step(page, "settings diagnostics: the master's own memory history over 24 h and 30 d (VM-723)", async () => {
    const w = watch(page);
    await page.goto(`${base()}/settings?section=diagnostics`);
    // Closed until opened (VM-2790).
    await page.getByRole('button', { name: 'Master memory', exact: true }).click();
    // The seeded buckets are a master without an in-process node in a 1 GB container; the test master's live samples
    // join the newest bucket (its role and container decide the wording and the limit there). Without a container
    // limit the live memory sample is the host's, in GB on a big machine (VM-767).
    const heap = page.getByRole('img', { name: /^Master( \+ node agent)? heap use, 24h: latest .*[MG]B/ });
    const mem = page.getByRole('img', { name: /^Master( \+ node agent)? memory use, 24h: latest .*[MG]B/ });
    await expect(heap).toBeVisible();
    await expect(mem).toBeVisible();
    // Restarted 20 minutes ago after 5 minutes down: the lines are broken there.
    expect(await heap.locator('path').count()).toBeGreaterThan(1);
    await expect(page.getByTestId('history-heap-legend')).toHaveText(/in use.*live/);
    // The card title is never cut at 390 px: the range switch wraps below it (VM-763).
    const title = page.getByRole('heading', { name: 'Master memory', exact: true });
    expect(await title.evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);
    // Hover an older bucket: the seeded values.
    await mem.scrollIntoViewIfNeeded();
    const box = (await mem.boundingBox())!;
    await mem.hover({ position: { x: box.width * 0.4, y: box.height / 2 } });
    await expect(page.getByTestId('history-at')).toHaveText(/^(yesterday )?\d{1,2}:\d{2}/);
    await expect(page.getByTestId('history-agent')).toHaveText(/^\d+% · \d+ MB \+ \d+ MB cache of 1\.0 GB$/);
    await expect(page.getByTestId('history-heap')).toHaveText(/^\d+% · \d+ MB of 768 MB · \d+ MB live · RSS \d+ MB$/);
    const value = (await page.getByTestId('history-heap').boundingBox())!;
    expect(value.x + value.width).toBeLessThanOrEqual(box.x + box.width + 1);
    await page.getByRole('region', { name: /^Master( \+ node agent)? memory history$/ }).screenshot({
      path: join(SHOTS, info.project.name, 'master-history-24h.png'),
    });
    await check(page, w, info, 'master-history-24h');
    // The database statistics have a range switch of its own (VM-1137), named apart (VM-1142).
    await page
      .getByRole('radiogroup', { name: 'Master memory history range', exact: true })
      .getByRole('radio', { name: '30d' })
      .click();
    await expect(page.getByRole('img', { name: /^Master( \+ node agent)? heap use, 30d: latest/ })).toBeVisible();
    await check(page, w, info, 'master-history-30d');
    expect(w.problems).toEqual([]);
  });

  await step(
    page,
    'settings diagnostics: database size, WAL, latency charts, tables, unbounded tables and slow statements (VM-1137)',
    async () => {
      const w = watch(page);
      await page.goto(`${base()}/settings?section=diagnostics`);
      await page.getByRole('button', { name: 'Database statistics', exact: true }).click();
      const card = page
        .getByRole('heading', { name: 'Database statistics', exact: true })
        .locator('xpath=ancestor::section[1]');
      await expect(card.getByTestId('db-size')).toContainText(/\d+(\.\d)? [KMG]?B/);
      // The title is never cut at 390 px: the range switch wraps below it.
      const title = card.getByRole('heading', { name: 'Database statistics', exact: true });
      expect(await title.evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);
      // The seeded 24 h: four small multiples with lines.
      for (const name of ['Database size', 'WAL (highest)', 'Write transaction p95', 'Read p95']) {
        const chart = card.getByRole('img', { name: new RegExp(`^${name.replace(/[()]/g, '\\$&')}, 24h: latest `) });
        await expect(chart).toBeVisible();
        expect(await chart.locator('path').count()).toBeGreaterThan(0);
      }
      // Hover the slow spell 6 hours ago: write p95 in the tens of ms.
      const write = card.getByRole('img', { name: /^Write transaction p95, 24h/ });
      await write.scrollIntoViewIfNeeded();
      const box = (await write.boundingBox())!;
      await write.hover({ position: { x: box.width * (1 - 6.25 / 24), y: box.height / 2 } });
      await expect(card.getByTestId('db-history-at')).toHaveText(/^\d{1,2}:\d{2}|^yesterday/);
      await expect(card.getByTestId('db-history-write')).toHaveText(/^\d+(\.\d+)? ms$/); // the newest point may be this master's own sample
      await card.getByRole('region', { name: 'Write transaction p95 history' }).screenshot({
        path: join(SHOTS, info.project.name, 'db-write-p95.png'),
      });
      // Tables, the unbounded ones with their setting link, and the slow statements of this master.
      // On phones the name cell also carries 'growth …' under the name (VM-1254).
      await expect(card.getByRole('cell', { name: /^events( growth\b.*)?$/ })).toBeVisible();
      const unbounded = card.getByTestId('db-unbounded');
      await expect(unbounded).toContainText('activity log');
      await expect(unbounded.getByRole('link', { name: 'history.retention_days' })).toHaveAttribute(
        'href',
        '/settings?setting=history.retention_days',
      );
      await expect(card.getByTestId('db-queries').locator('li').first()).toBeVisible();
      // Nothing in the card is wider than it (long SQL wraps on a phone).
      expect(await card.evaluate((e) => e.scrollWidth <= e.clientWidth + 1)).toBe(true);
      await check(page, w, info, 'settings-database-24h');
      await card.getByRole('radio', { name: '30d' }).click();
      await expect(card.getByRole('img', { name: /^Database size, 30d: latest / })).toBeVisible();
      await check(page, w, info, 'settings-database-30d');
      await card.getByRole('button', { name: 'Reset' }).click();
      await expect(card.getByText(/distinct statements/)).toBeVisible();
      expect(w.problems).toEqual([]);
    },
  );

  await step(
    page,
    'diagnostics: empty, Run now, failing checks with long fixes and non-Latin names; node card',
    async () => {
      const w = watch(page);
      const nodes = await api<{ items: (Item & { name?: string })[] }>(page, '/nodes');
      const node = nodes.items[0]!;
      const at = new Date().toISOString();
      const mk = (o: Record<string, unknown>) => ({
        scope: 'master',
        node_id: null,
        node_name: null,
        status: 'ok',
        fix: null,
        ...o,
      });
      const checks = [
        mk({ id: 'db', title: 'Database and migrations', detail: 'integrity ok, 62 migrations applied' }),
        mk({
          id: 'disk',
          title: 'Disk space of the data dir',
          status: 'fail',
          detail: '0.4 GB free of 29.1 GB (1 %) at /var/lib/vibemachine/master-data-directory-with-a-long-path/data',
          fix: 'Free space on that disk: `vibem node gc <node>` removes old images and caches, archive finished projects, delete old backups in <data dir>/backups — or move the data dir to a larger disk.',
        }),
        mk({
          id: 'tls.server',
          title: 'TLS certificate: server',
          status: 'warn',
          detail: `expires in 12 d (${new Date(Date.now() + 12 * 86_400_000).toISOString()})`,
          fix: 'Restart the master: it re-issues its server certificate from the internal CA when it expires soon.',
        }),
        mk({
          id: 'node.connection',
          title: 'Node connection',
          scope: 'node',
          node_id: node.id,
          node_name: node.name,
          status: 'fail',
          detail: `${node.name} is offline (last heartbeat 2026-11-29T08:00:00.000Z)`,
          fix: 'Check the machine is on and the node service runs (`docker logs vibem-node` on it); it reconnects by itself.',
        }),
        mk({
          id: 'node.clock',
          title: 'Node clock',
          scope: 'node',
          node_id: node.id,
          node_name: node.name,
          detail: '0.3 s ahead',
        }),
        mk({
          id: 'node.connection',
          title: 'Node connection',
          scope: 'node',
          node_id: 'N-cyr',
          node_name: 'вузол-бухгалтерії-з-дуже-довгою-назвою',
          status: 'warn',
          detail: 'вузол-бухгалтерії-з-дуже-довгою-назвою is cordoned (takes no new runs)',
          fix: 'Uncordon it when it should work again: `vibem node uncordon вузол-бухгалтерії-з-дуже-довгою-назвою`.',
        }),
      ];
      const report = {
        trigger: 'manual',
        vibem_version: '0.9.0',
        started_at: at,
        finished_at: at,
        status: 'fail',
        counts: { ok: 2, warn: 2, fail: 2 },
        checks,
      };
      let state: { report: unknown; running: boolean } = { report: null, running: false };
      await page.route('**/api/v1/doctor', (r) => r.fulfill({ json: state }));
      await page.route('**/api/v1/doctor/run', async (r) => {
        state = { report, running: false };
        await new Promise((res) => setTimeout(res, 300));
        await r.fulfill({ json: state });
      });
      await page.goto(`${base()}/settings/diagnostics`);
      await expect(page.getByText('No self-test yet', { exact: false })).toBeVisible();
      await check(page, w, info, 'settings-diagnostics-empty');
      await page.getByRole('button', { name: 'Run now' }).click();
      await expect(page.getByText('2 failing · 2 warnings · 2 ok')).toBeVisible();
      // Commands in fixes are mono code, never raw backticks (VM-369).
      await expect(page.locator('code', { hasText: 'docker logs vibem-node' })).toBeVisible();
      expect(await page.locator('main li').allInnerTexts()).not.toContainEqual(expect.stringContaining('`'));
      await expect(page.getByRole('link', { name: `Node ${node.name}` })).toBeVisible();
      // The last heartbeat is relative with the local time on hover, never a raw ISO timestamp (VM-547).
      const beat = page.locator('main time[datetime="2026-11-29T08:00:00.000Z"]');
      await expect(beat).toHaveText(/\d+ d ago/);
      await expect(beat).toHaveAttribute('title', /2026/);
      await check(page, w, info, 'settings-diagnostics-report');
      // Diagnose with controller (task VM-30): on failing checks only; a refusal shows inline, success opens the chat.
      const diagnose = page.getByRole('button', { name: 'Diagnose', exact: true });
      await expect(diagnose).toHaveCount(2);
      const asked: unknown[] = [];
      let diagnoseOk = false;
      await page.route('**/api/v1/diagnose', async (r) => {
        asked.push(r.request().postDataJSON());
        if (!diagnoseOk) {
          await r.fulfill({
            status: 409,
            json: { error: { code: 'conflict', message: 'no node can take the run: every node is offline' } },
          });
          return;
        }
        await r.fulfill({ json: { run_id: '01JZZZZZZZZZZZZZZZZZZZZZZZ', brief: '# Diagnose' } });
      });
      await diagnose.last().click();
      await expect(page.getByRole('alert').filter({ hasText: 'every node is offline' })).toBeVisible();
      await check(page, w, info, 'settings-diagnostics-diagnose-error');
      expect(asked[0]).toMatchObject({ kind: 'check' });
      diagnoseOk = true;
      await diagnose.first().click();
      await page.waitForURL(/\/controller$/);
      await page.goto(`${base()}/nodes/${node.id}`);
      await expect(page.getByRole('heading', { name: 'Self-test' })).toBeVisible();
      // The connection entry shows only while the node is online (VM-2786): timing decides, so nothing asserts it here.
      expect(await page.locator('main').innerText()).not.toMatch(/\d{4}-\d\d-\d\dT\d\d:/);
      await expect(page.getByRole('button', { name: 'Diagnose with controller' })).toBeVisible();
      await check(page, w, info, 'node-detail-self-test');
    },
  );

  await step(page, 'storage: clean up now shows the running job, then its result (VM-2836)', async () => {
    const w = watch(page);
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 860 });
      await page.goto(`${base()}/settings?advanced=1&group=retention`);
      const card = page.getByRole('region', { name: 'Clean up now' });
      const before = (await api<{ items: { id: string }[] }>(page, '/jobs?kind=gc&limit=100')).items.length;
      await card.getByRole('button', { name: 'Clean up now' }).click();
      await expect
        .poll(async () => (await api<{ items: { id: string }[] }>(page, '/jobs?kind=gc&limit=100')).items.length)
        .toBe(before + 1);
      await expect(card.getByRole('button', { name: 'Clean up now' })).toBeEnabled({ timeout: loadMs(30_000) });
      await expect(card).toContainText(/Removed .*:|nothing was past its limit/);
      await expect(card.getByRole('link', { name: 'Open job' })).toBeVisible();
      await check(page, w, info, `settings-clean-up-${width}`);
    }
    await page.setViewportSize({ width: 1280, height: 860 });
  });

  await step(page, 'diagnostics: the master log shows its lines, the errors filter works (VM-2821)', async () => {
    const w = watch(page);
    const at = new Date().toISOString();
    const lines = [
      { seq: 1, at, level: 'info', text: 'master listening on 0.0.0.0:3100' },
      { seq: 2, at, level: 'warn', text: `node «бухгалтерія» sent no heartbeat ${'/very/long/path'.repeat(12)}` },
      { seq: 3, at, level: 'error', text: 'job backup failed {"code":"ENOSPC"}' },
    ];
    await page.route('**/api/v1/system/logs?*', (r) => {
      const level = new URL(r.request().url()).searchParams.get('level');
      return r.fulfill({ json: { keep: 1000, lines: level ? lines.filter((l) => l.level === level) : lines } });
    });
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 860 });
      await page.goto(`${base()}/settings/diagnostics`);
      const log = page.getByRole('log', { name: 'Master log' });
      await expect(log.getByRole('listitem')).toHaveCount(3);
      await expect(log.getByRole('listitem').last()).toContainText('job backup failed');
      await check(page, w, info, `settings-diagnostics-log-${width}`);
      await page.getByRole('radio', { name: 'Errors' }).click();
      await expect(log.getByRole('listitem')).toHaveCount(1);
      await expect(log).toContainText('job backup failed');
    }
    await page.setViewportSize({ width: 1280, height: 860 });
  });

  await step(
    page,
    'diagnostics: a failing check opens its dialog from its button at 1280 and 390 px (VM-2820)',
    async () => {
      const w = watch(page);
      const node = (await api<{ items: { id: string; name: string }[] }>(page, '/nodes')).items.find(
        (n) => n.name === 'pi5-master',
      )!;
      const account = (await api<{ items: { id: string; name: string }[] }>(page, '/accounts')).items.find(
        (a) => a.name === 'codex-pi',
      )!;
      const at = new Date().toISOString();
      const command = `vibem account login ${account.name} --node ${node.name}`;
      const report = (fixed: boolean) => ({
        running: false,
        report: {
          trigger: 'manual',
          vibem_version: '0.9.0',
          started_at: at,
          finished_at: at,
          status: fixed ? 'ok' : 'fail',
          counts: { ok: fixed ? 1 : 0, warn: 0, fail: fixed ? 0 : 1 },
          checks: [
            {
              id: `account.${account.id}`,
              title: `Account ${account.name} (codex)`,
              scope: 'master',
              node_id: null,
              node_name: null,
              status: fixed ? 'ok' : 'fail',
              detail: fixed ? 'ok, logged in on 1 node' : `${account.name}'s login was refused on ${node.name}`,
              fix: fixed ? null : `Log in again on that node: \`${command}\`.`,
              ...(fixed
                ? {}
                : {
                    action: {
                      kind: 'login',
                      params: { account_id: account.id, node_id: node.id },
                      text: `Log in again on ${node.name}.`,
                      command,
                    },
                  }),
            },
          ],
        },
      });
      let fixed = false;
      await page.route('**/api/v1/doctor', (r) => r.fulfill({ json: report(fixed) }));
      await page.route('**/api/v1/doctor/run', (r) => {
        fixed = true;
        return r.fulfill({ json: report(true) });
      });
      await page.route('**/api/v1/accounts/*/login', (r) =>
        r.fulfill({
          json: {
            url: 'https://auth.example.com/device',
            code: 'ABCD-1234',
            expires_at: new Date(Date.now() + 600_000).toISOString(),
          },
        }),
      );
      for (const width of [1280, 390]) {
        fixed = false;
        await page.setViewportSize({ width, height: width === 390 ? 844 : 860 });
        await page.goto(`${base()}/settings/diagnostics`);
        const login = page.getByRole('button', { name: 'Log in again', exact: true });
        await expect(login).toBeVisible();
        if (width === 390) expect((await login.boundingBox())!.height).toBeGreaterThanOrEqual(44);
        await check(page, w, info, `settings-diagnostics-action-${width}`);
        await login.click();
        const dialog = page.getByRole('dialog', { name: `Log in ${account.name} on ${node.name}` });
        await expect(dialog.getByLabel('Login code')).toHaveValue('ABCD-1234');
        // Closing it runs the self-test again: the check shows its new state.
        await dialog.getByRole('button', { name: 'Close' }).last().click();
        await expect(page.getByText('0 failing · 0 warnings · 1 ok')).toBeVisible();
        await expect(login).toHaveCount(0);
      }
      await page.setViewportSize({ width: 1280, height: 860 });
      expect(w.problems).toEqual([]);
    },
  );

  await step(
    page,
    'settings › updates & backups: real Back up now, then empty, filled (long names, key not included), error (VM-579)',
    async () => {
      const w = watch(page);
      // The real thing first: the seeded master has a data dir, so Back up now takes a backup through the job.
      await page.goto(`${base()}/settings/updates`);
      await settle(page);
      // exact (VM-2111): the top bar's h1 'Settings / Updates & backups' contains it too.
      await expect(page.getByRole('heading', { name: 'Backups', exact: true })).toBeVisible();
      await expect(page.getByText('coming soon', { exact: false })).toHaveCount(0);
      await page.getByRole('button', { name: 'Back up now' }).click();
      await page
        .getByRole('dialog')
        .getByRole('button', { name: /^Back up/ })
        .click();
      await expect(page.getByTestId('backup-job')).toContainText('Backup taken.', { timeout: loadMs(60_000) });
      await expect(page.getByTestId('backup-row').first()).toBeVisible();
      const real = await api<{ items: { name: string; trigger: string }[] }>(page, '/backups');
      expect(real.items[0]?.trigger).toBe('manual');
      await expect(page.getByText(real.items[0]!.name, { exact: true })).toBeVisible();
      await expect(page.getByText('backups.interval_hours', { exact: true }).first()).toBeVisible();
      await check(page, w, info, 'settings-backups-taken');

      // Deterministic states over the API.
      const at = new Date(Date.now() - 3 * 3600_000).toISOString();
      const long = 'vibem-backup-20261203T120000Z-з-дуже-довгою-назвою-каталогу-резервних-копій-бухгалтерії';
      const item = (o: Record<string, unknown>) => ({
        name: 'vibem-backup-20261202T030000Z',
        path: '/data/backups/vibem-backup-20261202T030000Z',
        created_at: at,
        bytes: 1.4 * 1024 ** 3,
        migrations: 71,
        vibem_version: '0.9.0',
        trigger: 'scheduled',
        vault_key: 'included',
        // With the database: the restore commands name only such a backup (VM-2384).
        parts: ['database', 'tls', 'git', 'artifacts', 'transcripts'],
        sizes: ['database', 'tls', 'git', 'artifacts', 'transcripts'].map((part) => ({
          part,
          files: 3,
          bytes: 1024 ** 2,
        })),
        repos: null,
        sensitive: false,
        ...o,
      });
      let list: unknown = { dir: '/data/backups', interval_hours: null, keep: 7, items: [] };
      let status = 200;
      await page.route('**/api/v1/backups', (r) =>
        status === 200
          ? r.fulfill({ json: list })
          : r.fulfill({ status, json: { error: { code: 'forbidden', message: 'owner scope required' } } }),
      );
      await page.reload();
      await expect(page.getByTestId('backups-empty')).toBeVisible();
      await expect(page.getByText('No scheduled backups into /data/backups; the newest 7 kept.')).toBeVisible();
      await check(page, w, info, 'settings-backups-empty');

      list = {
        dir: '/mnt/външен-диск/vibemachine/резервни-копия',
        interval_hours: 24,
        keep: 7,
        items: [
          item({
            name: long,
            path: `/mnt/backups/${long}`,
            trigger: 'manual',
            vault_key: 'external',
            bytes: 52 * 1024 ** 2,
          }),
          item({ trigger: 'admin' }),
          item({ name: 'vibem-backup-20261201T030000Z', path: '/data/backups/vibem-backup-20261201T030000Z' }),
        ],
      };
      await page.reload();
      await expect(page.getByTestId('backup-row')).toHaveCount(3);
      await expect(page.getByText('key not included')).toHaveCount(1);
      await expect(page.getByText('vibem-master backup', { exact: true })).toBeVisible();
      await expect(page.getByText('1.4 GB').first()).toBeVisible();
      await expect(page.locator('pre', { hasText: `vibem-master restore /mnt/backups/${long} --force` })).toHaveCount(
        2,
      );
      await check(page, w, info, 'settings-backups-filled');

      // The backups.* keys sit under the list, as config rows.
      await page.getByText('backups.keep', { exact: true }).first().scrollIntoViewIfNeeded();
      await check(page, w, info, 'settings-backups-keys');

      status = 403;
      await page.reload();
      await expect(page.getByRole('alert').filter({ hasText: 'Only the owner sees and takes backups.' })).toBeVisible();
      await check(page, w, info, 'settings-backups-forbidden');
    },
  );

  await step(
    page,
    'settings › updates & backups: export the settings, import the same file at 1280 and 390 px, nothing changes (VM-2823)',
    async () => {
      const w = watch(page);
      const mode = (await api<{ ui_mode: string }>(page, '/preferences')).ui_mode;
      await page.request.patch(`${base()}/api/v1/preferences`, { data: { ui_mode: 'expert' } });
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 860 });
        await page.goto(`${base()}/settings/updates`);
        const card = page.getByTestId('move-master');
        const exportButton = card.getByRole('button', { name: 'Export settings' });
        const importButton = card.getByRole('button', { name: 'Import settings…' });
        if (width === 390) {
          for (const b of [exportButton, importButton])
            expect((await b.boundingBox())!.height).toBeGreaterThanOrEqual(44);
        }
        const downloading = page.waitForEvent('download');
        await exportButton.click();
        const file = await downloading;
        expect(file.suggestedFilename()).toBe('vibemachine.vibem-settings.json');
        await expect(card.getByRole('status')).toContainText('Secret values are not in it.');
        await check(page, w, info, `settings-move-exported-${width}`);

        await importButton.click();
        const dialog = page.getByRole('dialog', { name: 'Import settings' });
        await dialog.getByLabel('Settings file').setInputFiles({
          name: file.suggestedFilename(),
          mimeType: 'application/json',
          buffer: readFileSync(await file.path()),
        });
        await expect(dialog.getByTestId('settings-plan')).toContainText('Nothing changes');
        await expect(dialog.getByRole('button', { name: 'Import', exact: true })).toBeDisabled();
        await check(page, w, info, `settings-move-plan-${width}`);
        await dialog.getByRole('button', { name: 'Cancel' }).click();
        await expect(dialog).toHaveCount(0);
      }
      await page.setViewportSize({ width: 1280, height: 860 });
      await page.request.patch(`${base()}/api/v1/preferences`, { data: { ui_mode: mode } });
      expect(w.problems).toEqual([]);
    },
  );

  await step(
    page,
    "settings what's new: master updates with their tasks by milestone, the baseline, empty, smoke check (VM-1024, VM-1132)",
    async () => {
      const w = watch(page);
      const ID = (n: number) => `01M97Z${String(n).padStart(20, '0')}`;
      const at = new Date(Date.now() - 2 * 3600_000).toISOString();
      const baseline = {
        id: ID(1),
        at: new Date(Date.now() - 5 * 86400_000).toISOString(),
        from: null,
        to: { version: '0.4.0', commit: 'a1'.repeat(20), built_at: null },
        source: 'none',
        project: null,
        repo: null,
        merges: 0,
        tasks: [],
        inbox_id: null,
        smoke: null,
      };
      const t = (n: number, type: string, title: string, milestone: unknown = null) => ({
        id: ID(n),
        key: `SHOP-${n}`,
        title,
        type,
        priority: 2,
        status: 'review',
        milestone,
      });
      const M = { id: ID(900), key: 'M2', title: 'Checkout and payments with a long milestone name that wraps' };
      const update = {
        id: ID(2),
        at,
        from: baseline.to,
        to: { version: '0.4.1', commit: 'b2'.repeat(20), built_at: null },
        source: 'merges',
        project: { id: ID(901), slug: 'shop', name: 'Shop' },
        repo: 'workspace',
        merges: 4,
        tasks: [
          t(
            31,
            'bug',
            'Checkout total ignores the coupon when the cart has 日本語の商品名 and a very long product line',
            M,
          ),
          t(32, 'feature', 'Pay with a saved card', M),
          t(40, 'bug', 'Inbox badge counts resolved items'),
          t(41, 'chore', 'Bump dependencies'),
        ],
        inbox_id: null,
        smoke: null,
      };
      let items: unknown[] = [update, baseline];
      await page.route('**/api/v1/system/updates', (r) => r.fulfill({ json: { items } }));
      await page.goto(`${base()}/settings?section=updates`);
      await settle(page);
      const card = page.getByTestId('whats-new');
      await expect(card.getByTestId('whats-new-update')).toHaveCount(2);
      await expect(card).toContainText('0.4.0 (a1a1a1a1) → 0.4.1 (b2b2b2b2)');
      await expect(card).toContainText('4 tasks · 2 fixes · 4 merges');
      await expect(card.getByRole('link', { name: 'SHOP-31' })).toHaveAttribute(
        'href',
        '/projects/shop/board?task=SHOP-31',
      );
      await expect(card).toContainText('first recorded start');
      await check(page, w, info, 'vm1024-whats-new');
      // Dark too (the theme class of lib/theme.ts), then back.
      const was = await page.evaluate(() => document.documentElement.className);
      await page.evaluate(() => {
        document.documentElement.classList.remove('vm-dark', 'vm-light');
        document.documentElement.classList.add('vm-dark');
      });
      await check(page, w, info, 'vm1024-whats-new-dark');
      await page.evaluate((c) => (document.documentElement.className = c), was);

      items = [baseline];
      await page.reload();
      await settle(page);
      await expect(page.getByText('No update since this master first started on 0.4.0 (a1a1a1a1)')).toBeVisible();
      await check(page, w, info, 'vm1024-whats-new-empty');

      // The smoke check after the update (VM-1132): passed, then failed with why.
      const sc = (name: string, ok = true, error: string | null = null, status: number | null = 200) => ({
        name,
        path: name.split(' ')[1] ?? '/',
        ok,
        status,
        ms: 4,
        error,
      });
      const names = ['page /', 'page /inbox', 'page /projects', 'page /settings', 'asset /assets/index-x.js'];
      items = [
        {
          ...update,
          smoke: {
            ok: true,
            checks: [...names.map((n) => sc(n)), sc('api health'), sc('web build'), sc('api version')],
            web_build: 'f3c9a1e-mx9',
            at,
          },
        },
        baseline,
      ];
      await page.reload();
      await settle(page);
      await expect(card.getByTestId('whats-new-smoke-pill')).toHaveText('smoke passed');
      await expect(card.getByTestId('whats-new-smoke')).toContainText('8 of 8 checks passed');
      await expect(card.getByTestId('whats-new-smoke')).toContainText('web build f3c9a1e-mx9');
      await check(page, w, info, 'vm1132-whats-new-smoke-passed');

      items = [
        {
          ...update,
          smoke: {
            ok: false,
            checks: [
              sc('page /'),
              sc('page /inbox', false, 'HTTP 500', 500),
              sc('page /projects'),
              sc('page /settings', false, 'no answer within 15 s', null),
              sc('asset /assets/index-x.js'),
              sc('api health'),
              sc('web build', false, 'the UI has no build id (no build-id.json)'),
              sc('api version', false, 'reports 0.4.0 (a1a1a1a1), expected 0.4.1 (b2b2b2b2)'),
            ],
            web_build: null,
            at,
          },
        },
        baseline,
      ];
      await page.reload();
      await settle(page);
      await expect(card.getByTestId('whats-new-smoke-pill')).toHaveText('smoke failed');
      await expect(card.getByTestId('whats-new-smoke')).toContainText('4 of 8 checks failed');
      await expect(card.getByTestId('whats-new-smoke')).toContainText('no answer within 15 s');
      await check(page, w, info, 'vm1132-whats-new-smoke-failed');
    },
  );

  await step(
    page,
    'settings diagnostics: check the database and see the result, also after a reload (VM-2835)',
    async () => {
      const w = watch(page);
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 860 });
        await page.goto(`${base()}/settings?section=diagnostics`);
        await settle(page);
        const integrity = page.getByRole('region', { name: 'Integrity', exact: true });
        const button = integrity.getByRole('button', { name: 'Check integrity' });
        await button.scrollIntoViewIfNeeded();
        if (width === 390) expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
        const answered = page.waitForResponse((r) => r.url().endsWith('/admin/db/integrity'));
        await button.click();
        expect((await answered).ok()).toBe(true);
        await expect(integrity.getByText('No problems found.')).toBeVisible();
        await expect(button).toBeEnabled();
        await page.reload();
        await settle(page);
        await expect(integrity.getByText('No problems found.')).toBeVisible();
        await integrity.scrollIntoViewIfNeeded();
        await check(page, w, info, `diagnostics-database-${width}`);
      }
      await page.setViewportSize({ width: 1280, height: 860 });
    },
  );

  await step(page, 'settings diagnostics: SQL reads, a dry run, a confirmed change (VM-2842)', async () => {
    const w = watch(page);
    await page.goto(`${base()}/settings?section=diagnostics`);
    await settle(page);
    await page.getByRole('button', { name: 'SQL…', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: "SQL on the master's database" });
    const text = dialog.getByLabel('One statement');
    await text.fill('SELECT id, password_hash FROM owner');
    await dialog.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(dialog.getByRole('cell', { name: '[hidden]' })).toBeVisible();
    await text.fill("UPDATE projects SET description = 'by SQL' WHERE slug = 'shop'");
    await dialog.getByRole('switch', { name: 'Allow changes' }).click();
    await dialog.getByRole('button', { name: 'Dry run' }).click();
    await expect(dialog.getByText('Dry run: 1 row would change.')).toBeVisible();
    await dialog.getByRole('button', { name: 'Change 1 row…' }).click();
    await page.getByRole('dialog', { name: 'Change 1 row?' }).getByRole('button', { name: 'Copy and change' }).click();
    await expect(dialog.getByText('1 row changed.')).toBeVisible();
    await expect(dialog.getByText('Copy taken first:')).toBeVisible();
    await check(page, w, info, 'diagnostics-sql-changed');
    // Read only again after every opening.
    await dialog.getByRole('button', { name: 'Close', exact: true }).last().click();
    await page.getByRole('button', { name: 'SQL…', exact: true }).click();
    await expect(dialog.getByRole('switch', { name: 'Allow changes' })).not.toBeChecked();
    await dialog.getByRole('button', { name: 'Close', exact: true }).last().click();
  });
});

test('settings: danger zone', { tag: '@smoke' }, async ({ page }, info) => {
  test.setTimeout(210_000);
  await step(
    page,
    'settings security: Danger zone — allow_all with its own warning, on with time left and the banner, off (VM-264)',
    async () => {
      const w = watch(page);
      await page.goto(`${base()}/settings?section=security`);
      await settle(page);
      const row = page.getByRole('listitem').filter({ hasText: 'permissions_presets.allow_all' });
      await expect(row).toContainText('Controllers may do everything');
      await expect(row).toContainText('never these switches or the host root setup');
      await row.getByRole('switch', { name: 'Controllers may do everything' }).click();
      const dialog = page.getByRole('dialog');
      await expect(dialog).toContainText('This is the widest switch');
      await check(page, w, info, 'danger-allow-all-dialog');
      await dialog.getByLabel(/password/i).fill('e2e-owner-password');
      await dialog.getByRole('button', { name: /turn on/i }).click();
      try {
        await expect(row).toContainText(/on · (1 h 00|59) min left/);
        await expect(page.getByText('Controllers can change every owner-only setting').first()).toBeVisible();
        await check(page, w, info, 'danger-allow-all-on');
      } finally {
        await page.request.post(`${base()}/api/v1/config/danger`, { data: { switch: 'allow_all', on: false } });
      }
      await page.reload();
      await settle(page);
      await expect(page.getByRole('listitem').filter({ hasText: 'permissions_presets.allow_all' })).not.toContainText(
        'min left',
      );
      expect(w.problems).toEqual([]);
    },
  );

  await step(
    page,
    'project settings danger zone: a globally-on switch shows as inherited, its project toggle disabled (VM-621)',
    async () => {
      const w = watch(page);
      const on = await page.request.post(`${base()}/api/v1/config/danger`, {
        data: { switch: 'allow_approvals', on: true, password: 'e2e-owner-password', revert_after_minutes: 60 },
      });
      expect(on.ok(), 'turn allow_approvals on globally').toBe(true);
      try {
        await page.goto(`${base()}/projects/shop/settings?section=danger`);
        await settle(page);
        const card = page.locator('section').filter({ hasText: 'Danger zone (this project)' });
        await expect(card).toContainText('1 on globally');
        await expect(card).not.toContainText('1 switch on');
        const row = card.getByRole('listitem').filter({ hasText: 'permissions_presets.allow_approvals' });
        await expect(row).toContainText(/on globally · (1 h 00|59) min left/);
        await expect(row.getByTestId('danger-inherited')).toContainText('On for all projects');
        await expect(row.getByRole('switch', { name: 'Controllers may approve gated actions' })).toBeDisabled();
        await expect(row.getByRole('switch', { name: 'Controllers may approve gated actions' })).toBeChecked();
        // The other switches stay usable in the project.
        await expect(card.getByRole('switch', { name: 'Controllers may do everything' })).toBeEnabled();
        await check(page, w, info, 'project-danger-inherited');
        // The link leads to where it can be turned off: the global card shows it as its own.
        await row.getByRole('link', { name: 'Settings › Security' }).click();
        await expect(page).toHaveURL(/\/settings\?section=security/);
        await settle(page);
        const global = page.getByRole('listitem').filter({ hasText: 'permissions_presets.allow_approvals' });
        await expect(global).toContainText(/on · (1 h 00|59) min left/);
        await expect(global.getByRole('switch', { name: 'Controllers may approve gated actions' })).toBeEnabled();
      } finally {
        await page.request.post(`${base()}/api/v1/config/danger`, { data: { switch: 'allow_approvals', on: false } });
      }
      expect(w.problems).toEqual([]);
    },
  );

  await step(
    page,
    'settings security: danger mode — its own warning, duration and host, the banner and chat strip with Stop now (VM-471)',
    async () => {
      const w = watch(page);
      await page.goto(`${base()}/settings?section=security`);
      await settle(page);
      const row = page.getByRole('listitem').filter({ hasText: 'controllers.danger_mode' });
      await expect(row).toContainText('Danger mode: the Controller acts as you');
      await row.getByRole('switch', { name: 'Danger mode: the Controller acts as you' }).click();
      const dialog = page.getByRole('dialog');
      await expect(dialog).toContainText('Danger mode hands the Controller your host');
      await expect(dialog.getByLabel('Danger mode duration')).toHaveValue('120');
      await expect(dialog.getByLabel('Danger mode host')).toHaveValue('');
      await check(page, w, info, 'danger-mode-dialog');
      await dialog.getByLabel(/password/i).fill('e2e-owner-password');
      await dialog.getByRole('button', { name: /turn on/i }).click();
      try {
        await expect(row).toContainText(/on · (2 h 00|1 h 59) min left/);
        const banner = page
          .getByRole('alert')
          .filter({ hasText: 'Danger mode: the Controller acts as you on the host' });
        await expect(banner).toContainText("(the master's host)");
        await expect(banner.getByRole('button', { name: 'Stop now' })).toBeVisible();
        // A solid red bar with white text (VM-734).
        const [bannerBg, red, bannerColor] = await banner.evaluate((el) => {
          const probe = document.createElement('span');
          probe.style.color = 'var(--red)';
          document.body.append(probe);
          const r = getComputedStyle(probe).color;
          probe.remove();
          return [getComputedStyle(el).backgroundColor, r, getComputedStyle(el).color];
        });
        expect(bannerBg).toBe(red);
        expect(bannerColor).toBe('rgb(255, 255, 255)');
        await check(page, w, info, 'danger-mode-on');
        await page.goto(`${base()}/controller`);
        await settle(page);
        const strip = page.getByTestId('danger-mode-strip');
        await expect(strip).toContainText("Danger mode — this controller acts as you on the master's host");
        await check(page, w, info, 'danger-mode-chat');
        await strip.getByRole('button', { name: 'Stop now' }).click();
        await expect(strip).toHaveCount(0);
        await expect(page.getByRole('button', { name: 'Stop now' })).toHaveCount(0);
      } finally {
        await page.request.post(`${base()}/api/v1/config/danger`, { data: { switch: 'danger_mode', on: false } });
      }
      expect(w.problems).toEqual([]);
    },
  );

  await step(
    page,
    'danger mode workspace keys are editable in Settings; the switches stay read-only (VM-561)',
    async () => {
      const w = watch(page);
      const save = async () => {
        await expect(page.getByText('1 unsaved change')).toBeVisible();
        await page.getByRole('button', { name: 'Save', exact: true }).last().click();
        await expect(page.getByText('1 unsaved change')).toHaveCount(0);
      };
      // One theme since VM-1430: the screen sweeps render both.
      {
        const theme = 'light';
        await page.goto(`${base()}/`);
        await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
        await page.goto(`${base()}/settings?setting=controllers.danger_repos`);
        await settle(page);
        const repos = page.locator('[data-setting="controllers.danger_repos"]');
        await expect(repos).toBeInViewport();
        await expect(repos.getByRole('link', { name: 'Danger zone' })).toHaveCount(0);
        const chip = repos.getByRole('button', { name: 'shop', exact: true });
        await expect(chip).toHaveAttribute('aria-pressed', 'false');
        for (const path of ['danger_companion_remote', 'danger_companion_credential', 'danger_companion_branch']) {
          await expect(
            page.locator(`[data-setting="controllers.${path}"]`).getByRole('link', { name: 'Danger zone' }),
          ).toHaveCount(0);
        }
        // A danger switch stays read-only with its way to the Danger zone.
        await expect(
          page.locator('[data-setting="controllers.danger_mode"]').getByRole('link', { name: 'Danger zone' }),
        ).toBeVisible();
        await chip.click();
        await expect(chip).toHaveAttribute('aria-pressed', 'true');
        await save();
        await check(page, w, info, `settings561-danger-repos-${theme}`);
        mkdirSync(join(SHOTS, info.project.name), { recursive: true });
        await page
          .locator('[data-setting^="controllers."]')
          .first()
          .locator('xpath=..')
          .screenshot({ path: join(SHOTS, info.project.name, `settings561-controllers-${theme}.png`) });
        const saved = await page.evaluate(
          async () => (await (await fetch('/api/v1/config')).json()) as { controllers?: { danger_repos?: string[] } },
        );
        expect(JSON.stringify(saved)).toContain('"danger_repos":["shop"]');
        // Back to the default (other screens use the seeded config).
        await repos.getByRole('button', { name: 'Reset', exact: true }).click();
        await save();
        await expect(chip).toHaveAttribute('aria-pressed', 'false');
      }
    },
  );

  await step(
    page,
    'settings: full machine access — Danger zone card, confirm, project and node badges, refusal hint (VM-36)',
    async () => {
      const w = watch(page);
      const nodes = await api<{ items: { id: string }[] }>(page, '/nodes');
      const nodeId = nodes.items[0]!.id;
      const reset = async () => {
        await page.request.patch(`${base()}/api/v1/projects/shop/config`, { data: { full_access: null } });
        await page.request.patch(`${base()}/api/v1/nodes/${nodeId}`, {
          data: { settings: { 'runtime.allow_full_access': null } },
        });
      };
      try {
        await page.goto(`${base()}/projects/shop/settings?section=danger`);
        await settle(page);
        const card = page
          .locator('div')
          .filter({ has: page.getByRole('heading', { name: 'Full machine access' }) })
          .last();
        await expect(card).toContainText('prompt-injected');
        await expect(card).toContainText('unless you move them into .vibemachine/Dockerfile');
        await expect(card).toContainText('No node allows it yet');
        await check(page, w, info, 'full-access-off');
        await card.getByRole('switch', { name: 'Full machine access' }).click();
        const dialog = page.getByRole('dialog');
        await expect(dialog).toContainText('Full machine access for Shop?');
        await check(page, w, info, 'full-access-dialog');
        await dialog.getByRole('button', { name: 'Turn on' }).click();
        await expect(dialog).toHaveCount(0);
        // The project's badge: in the header's pills (on phones the pills row sits right under the sticky header).
        const head = info.project.name === 'phone' ? page.locator('#main') : page.getByTestId('project-head');
        await expect(head.getByText('full access', { exact: true }).first()).toBeVisible();
        await check(page, w, info, 'full-access-on');

        // The owner allows it on the node: the badge on the node list and page, and the card names the node.
        const r = await page.request.patch(`${base()}/api/v1/nodes/${nodeId}`, {
          data: { settings: { 'runtime.allow_full_access': true } },
        });
        expect(r.ok(), 'PATCH /nodes').toBe(true);
        await page.goto(`${base()}/nodes`);
        await settle(page);
        await expect(page.getByText('full access', { exact: true }).locator('visible=true').first()).toBeVisible();
        await check(page, w, info, 'full-access-nodes');
        await page.goto(`${base()}/nodes/pi5-master`);
        await settle(page);
        await expect(page.getByText('full access', { exact: true }).locator('visible=true').first()).toBeVisible();
        await check(page, w, info, 'full-access-node');
        await page.goto(`${base()}/projects/shop/settings?section=danger`);
        await settle(page);
        await expect(page.getByText('Runs go only there.')).toBeVisible();
      } finally {
        await reset();
      }
      expect(w.problems).toEqual([]);
    },
  );

  await step(
    page,
    'settings: test machines — node switch in Runtime & isolation, project switch in the Danger zone with the allowing nodes (VM-664)',
    async () => {
      const w = watch(page);
      const nodes = await api<{ items: { id: string; name: string }[] }>(page, '/nodes');
      const node = nodes.items[0]!;
      const reset = async () => {
        await page.request.patch(`${base()}/api/v1/projects/shop/config`, {
          data: { test_machines: { enabled: null } },
        });
        await page.request.patch(`${base()}/api/v1/nodes/${node.id}`, {
          data: { settings: { 'runtime.allow_test_machines': null } },
        });
      };
      try {
        // The project half: off is one line (VM-1740); Turn on asks first and says no node allows it yet.
        await page.goto(`${base()}/projects/shop/settings?section=danger`);
        await settle(page);
        const off = page.getByTestId('test-machines-off');
        await expect(off).toContainText('Test machines — off');
        await expect(page.getByText('systemd as PID 1')).toHaveCount(0);
        await check(page, w, info, 'vm664-test-machines-off');
        await off.getByRole('button', { name: 'Turn on test machines' }).click();
        await expect(page.getByRole('dialog')).toContainText('systemd as PID 1');
        await expect(page.getByTestId('test-machine-nodes-confirm')).toContainText('No node allows test machines yet');
        await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
        await expect(page.getByRole('dialog')).toHaveCount(0);

        // The node half: Node → Settings → Runtime & isolation, found by search, switched on through the save bar.
        await page.goto(`${base()}/nodes/${node.id}/settings`);
        await settle(page);
        const settings = page.getByTestId('node-settings');
        await settings.getByRole('searchbox', { name: 'Find a setting' }).fill('test machines');
        const row = settings.locator('[data-key="runtime.allow_test_machines"]');
        await expect(row).toBeVisible();
        await expect(settings.getByRole('region', { name: 'Runtime & isolation' })).toContainText(
          'Allow test machines',
        );
        await row.getByRole('switch', { name: 'Allow test machines' }).click();
        await check(page, w, info, 'vm664-node-allow-test-machines');
        await page
          .getByRole('region', { name: 'Unsaved changes' })
          .getByRole('button', { name: /^Save 1 change$/ })
          .click();
        await expect(page.getByRole('region', { name: 'Unsaved changes' })).toHaveCount(0);
        await expect
          .poll(
            async () =>
              (await api<{ effective_settings?: Record<string, unknown> }>(page, `/nodes/${node.id}`))
                .effective_settings?.['runtime.allow_test_machines'],
          )
          .toBe(true);

        // Back in the project: the node is listed; turning the switch on asks first.
        await page.goto(`${base()}/projects/shop/settings?section=danger`);
        await settle(page);
        await off.getByRole('button', { name: 'Turn on test machines' }).click();
        const dialog = page.getByRole('dialog');
        await expect(dialog).toContainText('Test machines for Shop?');
        await expect(dialog).toContainText('On the node (Allow test machines)');
        await expect(dialog.getByTestId('test-machine-nodes-confirm')).toContainText(
          `Nodes that allow test machines: ${node.name}`,
        );
        await check(page, w, info, 'vm664-test-machines-dialog');
        await dialog.getByRole('button', { name: 'Turn on' }).click();
        await expect(dialog).toHaveCount(0);
        const card = page
          .locator('div')
          .filter({ has: page.getByRole('heading', { name: 'Test machines', exact: true }) })
          .last();
        await expect(card).toContainText('Both switches must be on');
        await expect(card.getByTestId('test-machine-nodes')).toContainText(
          `Nodes that allow test machines: ${node.name}`,
        );
        await expect(card.getByRole('switch', { name: 'Test machines' })).toHaveAttribute('aria-checked', 'true');
        await expect(card.getByText('test machines', { exact: true })).toBeVisible();
        const config = await api<{ data: { test_machines?: { enabled?: boolean } } }>(page, '/projects/shop/config');
        expect(config.data.test_machines?.enabled).toBe(true);
        await check(page, w, info, 'vm664-test-machines-on');
        // Off again at once (no confirmation).
        await card.getByRole('switch', { name: 'Test machines' }).click();
        await expect(off).toBeVisible();
      } finally {
        await reset();
      }
      expect(w.problems).toEqual([]);
    },
  );
});

test('settings: general edits, budget, search, approvals, registry', { tag: '@smoke' }, async ({ page }, info) => {
  test.setTimeout(240_000);
  await step(
    page,
    'settings: Basic shows few settings, Advanced the rest, a preset stages its values, help (tasks 547, 548)',
    async () => {
      const w = watch(page);
      await page.goto(`${base()}/settings`);
      await settle(page);
      const rows = page.locator('[data-setting]');
      // The model table's cells are settings too (4 per row, rows grow with the task types, VM-1957): not counted.
      const table = await page.locator('[aria-label="Models per mode"] [data-setting]').count();
      expect(table).toBeGreaterThan(0);
      const basic = (await rows.count()) - table;
      expect(basic).toBeGreaterThan(5);
      expect(basic).toBeLessThan(40);
      await expect(page.locator('[data-setting="stall.cooldown_minutes"]')).toHaveCount(0);
      // VM-1758: about ten controls — the work cycle, the model table, the limit policy and budget, the run access
      // ladder, the verification and guard levels, timezone and quiet hours, one line for the notifications; nothing else.
      for (const key of [
        'workflow.mode',
        'verification.level',
        'limits.on_limit',
        'budget.daily_usd',
        'guards.level',
        'schedule.timezone',
        'schedule.quiet_hours',
      ])
        await expect(page.locator(`[data-setting="${key}"]`)).toHaveCount(1);
      for (const key of ['workflow.max_dev_runs', 'cycle.max_hours', 'notifications.digest', 'ui.send_with'])
        await expect(page.locator(`[data-setting="${key}"]`)).toHaveCount(0);
      await expect(page.getByRole('radiogroup', { name: 'Preset' })).toHaveCount(0);
      // The table is in the Notifications section only (VM-2804).
      await expect(page.getByTestId('notifications-line')).toContainText('Notifications: web push');
      await expect(page.getByRole('table', { name: 'Notification routing' })).toHaveCount(0);
      await expect(page.getByRole('region', { name: 'Interface' })).toHaveCount(0);
      await check(page, w, info, 'settings-general-basic');
      for (const width of [390, 1280]) {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 860 });
        await settle(page);
        await check(page, w, info, `vm1758-basic-${width}`);
      }
      // Each control's card links to its full section: the group in the Advanced view.
      await page.getByRole('link', { name: 'All Limits, accounts and budget settings' }).click();
      await expect(page).toHaveURL(/advanced=1&group=limits/);
      await settle(page);
      await expect(page.getByRole('region', { name: 'Limits, accounts and budget' })).toBeInViewport();
      await expect(page.locator('[data-setting="limits.wait.max_hours"]')).toHaveCount(1);
      // A preset stages its values; the slider follows; Discard drops them (nothing is saved by this test).
      await page.getByRole('radiogroup', { name: 'Preset' }).getByRole('radio', { name: 'Thorough' }).click();
      await expect(page.getByText(/^\d+ unsaved changes?$/)).toBeVisible();
      await expect(page.getByRole('spinbutton', { name: 'Longest dev phase' })).toHaveValue('2');
      await page.getByRole('button', { name: 'Discard' }).click();
      await expect(
        page.getByRole('radiogroup', { name: 'Settings shown' }).getByRole('radio', { name: 'Advanced' }),
      ).toBeChecked();
      await expect(page.locator('[data-setting="stall.cooldown_minutes"]')).toHaveCount(1);
      expect(await rows.count()).toBeGreaterThan(basic * 3);
      // Help opens the description and the default.
      await page.getByRole('button', { name: 'Help: Stall cooldown' }).click();
      await expect(page.locator('[data-setting="stall.cooldown_minutes"] section')).toContainText('Default');
      await check(page, w, info, 'settings-general-advanced');
    },
  );

  await step(page, 'settings: internal keys only in the closed Internal tuning section (VM-1731)', async () => {
    const w = watch(page);
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 860 });
      // Closed in the Basic and the Advanced view alike: no internal key anywhere else on the page.
      for (const url of ['/settings', '/settings?advanced=1']) {
        await page.goto(`${base()}${url}`);
        await settle(page);
        const section = page.getByRole('region', { name: 'Internal tuning' });
        await expect(section.getByRole('button', { name: /Internal tuning/ })).toHaveAttribute(
          'aria-expanded',
          'false',
        );
        for (const key of [
          'db_health.wal_mb',
          'placement.memory_mode',
          'git.proxy_max_active',
          'context.repo_map_tokens',
        ]) {
          await expect(page.locator(`[data-setting="${key}"]`)).toHaveCount(0);
        }
      }
      // Show opens it with every internal key.
      const section = page.getByRole('region', { name: 'Internal tuning' });
      await section.getByRole('button', { name: /Internal tuning/ }).click();
      for (const key of [
        'db_health.wal_mb',
        'doctor.watch.fail_after',
        'placement.memory_mode',
        'git.proxy_max_active',
        'integrations.secret_cache_seconds',
        'context.repo_map_tokens',
      ]) {
        await expect(section.locator(`[data-setting="${key}"]`)).toHaveCount(1);
      }
      await check(page, w, info, `vm1731-advanced-open-${width}`);
      // A deep link to one of its keys opens the section, not the Advanced view.
      await page.goto(`${base()}/settings?setting=db_health.wal_mb`);
      await settle(page);
      await expect(page.locator('[data-setting="db_health.wal_mb"]')).toBeInViewport();
      await expect(
        page.getByRole('radiogroup', { name: 'Settings shown' }).getByRole('radio', { name: 'Basic' }),
      ).toBeChecked();
    }
    await page.setViewportSize({ width: 1280, height: 860 });
  });

  await step(page, 'project settings: the repository map size of one project (VM-2840)', async () => {
    const w = watch(page);
    const config = `${base()}/api/v1/projects/shop/config`;
    const stored = async () =>
      ((await (await page.request.get(config)).json()) as { data: { context?: { repo_map_tokens?: number } } }).data
        .context?.repo_map_tokens;
    for (const [width, tokens] of [
      [1280, 4000],
      [390, 3000],
    ] as const) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 860 });
      await page.goto(`${base()}/projects/shop/settings`);
      await settle(page);
      const section = page.getByRole('region', { name: 'Internal tuning' });
      await section.getByRole('button', { name: /Internal tuning/ }).click();
      // Only the keys that work per project have a row.
      await expect(section.locator('[data-setting="preview.ports"]')).toHaveCount(1);
      await expect(section.locator('[data-setting="db_health.wal_mb"]')).toHaveCount(0);
      const row = section.locator('[data-setting="context.repo_map_tokens"]');
      await row.getByRole('spinbutton').fill(String(tokens));
      await row.getByRole('spinbutton').press('Tab');
      await page.getByRole('button', { name: 'Save', exact: true }).first().click();
      await expect.poll(stored).toBe(tokens);
      await expect(row.getByText('this project', { exact: true })).toBeVisible();
      await check(page, w, info, `vm2840-repo-map-${width}`);
    }
    await page.request.patch(config, { data: { context: { repo_map_tokens: null } } });
    await page.setViewportSize({ width: 1280, height: 860 });
  });

  await step(
    page,
    'settings: roles and issue intake on the Integrations page, scans under Safety (VM-1757)',
    async () => {
      const w = watch(page);
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 860 });
        // Advanced lists no role or intake key; the scans are rows of Safety and isolation.
        await page.goto(`${base()}/settings?advanced=1`);
        await settle(page);
        const advanced = page.getByRole('region', { name: 'Internal tuning' });
        await advanced.getByRole('button', { name: /Internal tuning/ }).click();
        for (const key of ['integrations.roles.repo_host', 'integrations.issue_intake.rules', 'security.vuln_scan'])
          await expect(advanced.locator(`[data-setting="${key}"]`)).toHaveCount(0);
        await expect(page.locator('[data-setting^="integrations.roles."]')).toHaveCount(0);
        const safety = page.getByRole('region', { name: 'Safety and isolation' });
        for (const key of ['security.secret_scan', 'security.vuln_scan', 'security.vuln_report'])
          await expect(safety.locator(`[data-setting="${key}"]`)).toHaveCount(1);
        await safety.locator('[data-setting="security.secret_scan"]').scrollIntoViewIfNeeded();
        await check(page, w, info, `vm1757-safety-scans-${width}`);
        // An old deep link to a role says where it is edited now.
        await page.goto(`${base()}/settings?setting=integrations.roles.registry`);
        await settle(page);
        await page.getByRole('link', { name: 'on the Integrations page' }).click();
        await expect(page).toHaveURL(/\/integrations\/registry$/);
        // The Trackers tab holds the issue intake.
        await page.goto(`${base()}/integrations/trackers`);
        await settle(page);
        const intake = page.getByRole('region', { name: 'Issue intake' });
        await expect(intake.locator('[data-setting="integrations.issue_intake.rules"]')).toHaveCount(1);
        await expect(intake.locator('[data-setting="integrations.issue_intake.close_on_done"]')).toHaveCount(1);
        await intake.scrollIntoViewIfNeeded();
        await check(page, w, info, `vm1757-issue-intake-${width}`);
        // A project edits its own intake in its Integrations section.
        await page.goto(`${base()}/projects/shop/settings?section=integrations`);
        await settle(page);
        await expect(
          page
            .getByRole('region', { name: 'Issue intake' })
            .locator('[data-setting="integrations.issue_intake.rules"]'),
        ).toHaveCount(1);
      }
      await page.setViewportSize({ width: 1280, height: 860 });
    },
  );

  await step(
    page,
    'settings: a per-mode group shows its default and only the modes that differ (VM-1682)',
    async () => {
      const w = watch(page);
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 860 });
        // A deep link to one mode keeps that row; the group's default row stands for the modes equal to it.
        await page.goto(`${base()}/settings?setting=run_as.merge`);
        await settle(page);
        const def = page.locator('[data-setting="run_as.default"]');
        await expect(def).toContainText('Container user (default)');
        await expect(page.locator('[data-setting="run_as.merge"]')).toHaveCount(1);
        await expect(page.locator('[data-setting="run_as.dev"]')).toHaveCount(0);
        // "+ exception for…" stages the mode with the default's value and shows its row with "Use the default".
        await def.getByRole('combobox', { name: 'Add an exception for a mode' }).selectOption('dev');
        const dev = page.locator('[data-setting="run_as.dev"]');
        await expect(dev).toHaveCount(1);
        await expect(dev.getByRole('button', { name: /Use the default/ })).toBeVisible();
        await expect(page.getByText('1 unsaved change')).toBeVisible();
        await check(page, w, info, `vm1682-mode-default-${width}`);
        await page.getByRole('button', { name: 'Discard' }).click();
        await expect(dev).toHaveCount(0);
      }
      await page.setViewportSize({ width: 1280, height: 860 });
    },
  );

  await step(page, 'settings: run access is one ladder over today’s keys; a step stages them (VM-1755)', async () => {
    const w = watch(page);
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 860 });
      await page.goto(`${base()}/settings`);
      await settle(page);
      const ladder = page.getByRole('radiogroup', { name: 'Run access' });
      await expect(ladder.getByRole('radio')).toHaveCount(5);
      await expect(ladder.locator('[data-step="container"]')).toHaveAttribute('aria-checked', 'true');
      // The keys it covers left the group's rows: one editor per key.
      await expect(page.locator('[data-setting="docker_in_run.enabled"]')).toHaveCount(0);
      await ladder.locator('[data-step="docker"]').click();
      await expect(ladder.locator('[data-step="docker"]')).toHaveAttribute('aria-checked', 'true');
      await expect(page.getByText('1 unsaved change')).toBeVisible();
      // A step that turns an owner-only key on asks first.
      await ladder.locator('[data-step="test_machines"]').click();
      const dialog = page.getByRole('dialog', { name: 'Test machines for every project?' });
      await expect(dialog).toBeVisible();
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      await page.getByRole('button', { name: /^Details:/ }).click();
      await expect(page.locator('[data-setting="docker_in_run.enabled"]')).toHaveCount(1);
      await check(page, w, info, `vm1755-run-access-${width}`);
      await page.getByRole('button', { name: 'Discard' }).click();
      await expect(ladder.locator('[data-step="container"]')).toHaveAttribute('aria-checked', 'true');
    }
    await page.setViewportSize({ width: 1280, height: 860 });
  });

  await step(page, 'settings: guard level and the run guards as exceptions only (VM-1684, VM-1729)', async () => {
    const w = watch(page);
    await page.goto(`${base()}/settings?setting=guards.level`);
    await settle(page);
    const level = page.locator('[data-setting="guards.level"]');
    await expect(level).toContainText('Guard level');
    await expect(
      level.getByRole('radio', { name: 'strict' }).or(level.getByRole('option', { name: 'strict' })),
    ).toHaveCount(1);
    // VM-1729, VM-2824: the level stands for every run guard number no layer sets (the seed sets none): Advanced lists
    // them as defaults under it, without an exception. The deep link to the Basic guards.level keeps Basic.
    await page.goto(`${base()}/settings?setting=guards.level&advanced=1`);
    await settle(page);
    await expect(level).toContainText('Guard level');
    const limits = page.getByRole('list', { name: 'Guard limits' });
    await expect(limits.locator('[data-limit]')).toHaveCount(6);
    await expect(limits.locator('[data-exception]')).toHaveCount(0);
    await check(page, w, info, 'vm1684-guard-level');
    // A deep link to one number shows its default.
    await page.goto(`${base()}/settings?setting=guards.run.merge.api_calls&advanced=1`);
    await settle(page);
    await expect(page.locator('[data-setting="guards.run.merge.api_calls"]')).toContainText('Merge runs 1,000');
  });

  await step(page, 'settings: add a gate webhook, reload, remove it at 1280 and 390 px (VM-2824)', async () => {
    const w = watch(page);
    const save = async () => {
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await expect(page.getByTestId('save-bar')).toHaveCount(0);
    };
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 860 });
      await page.goto(`${base()}/settings?setting=gate_hooks`);
      await settle(page);
      const hooks = page.locator('[data-setting="gate_hooks"]');
      await expect(hooks).toContainText('No webhooks (the default)');
      await hooks.getByRole('button', { name: 'Add webhook' }).click();
      const form = hooks.getByRole('form', { name: 'Add a gate webhook' });
      await form.getByLabel('Gate').selectOption('publish');
      await form.getByLabel('URL').fill('https://ci.example.com/hooks/publish');
      await form.getByLabel('Time limit in seconds').fill('60');
      const add = form.getByRole('button', { name: 'Add', exact: true });
      if (width === 390) expect((await add.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await check(page, w, info, `vm2824-gate-webhook-form-${width}`);
      await add.click();
      await save();
      await page.reload();
      await settle(page);
      await expect(hooks).toContainText('https://ci.example.com/hooks/publish');
      await expect(hooks).toContainText('Time limit 60 s');
      await check(page, w, info, `vm2824-gate-webhook-${width}`);
      await hooks.getByRole('button', { name: 'Remove the Publish webhook' }).click();
      await save();
      await expect(hooks).toContainText('No webhooks (the default)');
    }
    await page.setViewportSize({ width: 1280, height: 860 });
  });

  await step(
    page,
    'settings: Work cycle section — subgroups, the direct/parallel switch, live cycle line, derived run length, run limits, change the cycle size (VM-1646, VM-1724, VM-1739)',
    async () => {
      const w = watch(page);
      await page.goto(`${base()}/projects/shop/settings?advanced=1`);
      await settle(page);
      const section = page.getByRole('region', { name: 'Work cycle' });
      for (const title of ['Cycle', 'Verification', 'Parallelism', 'Run limits', 'Review and merge']) {
        await expect(section.getByRole('heading', { name: title, exact: true })).toBeVisible();
      }
      // VM-1739: every time limit in one block; the "Finish and stop" limit is one row (no per-mode copies).
      const limits = section.locator('[data-subgroup="run_limits"]');
      for (const key of ['cycle.max_hours', 'cluster.slice_hours', 'review.stale_after_hours']) {
        await expect(limits.locator(`[data-setting="${key}"]`)).toHaveCount(1);
      }
      await expect(limits.locator('[data-setting="modes.default.finish_timeout_minutes"]')).toHaveCount(1);
      await expect(limits.locator('[data-setting="modes.test.finish_timeout_minutes"]')).toHaveCount(0);
      await expect(section.getByTestId('cycle-live-line')).toHaveText(/^(Cycle \d+|No cycle yet)/);
      await expect(section.locator('[data-setting="workflow.max_dev_runs"]')).toHaveCount(1);
      // VM-2126: the review-queue limit beside the run limits of the cycle.
      await expect(section.locator('[data-subgroup="cycle"] [data-setting="workflow.max_review_tasks"]')).toHaveCount(
        1,
      );
      await expect(section.locator('[data-setting="modes.dev.max_run_minutes"]')).toContainText(
        /No new task in the last \d+ min, time warning \d+ min before the end/,
      );
      await expect(section.getByRole('link', { name: 'Board › Lanes' })).toBeVisible();
      await check(page, w, info, 'settings-work-cycle');
      // VM-1756: the verification level leads its block; the keys it stands for show only as exceptions or on request.
      const verification = section.locator('[data-subgroup="tests"]');
      const level = verification.locator('[data-setting="verification.level"]');
      await expect(level.getByRole('radiogroup')).toBeVisible();
      await expect(level.getByTestId('choice-hints')).toContainText('Also the full quality gate with e2e');
      await expect(verification.locator('[data-setting="merge.pre_gate.commands"]')).toHaveCount(0);
      // VM-1745: the checks by touched path are project data, always shown under the level.
      await expect(verification.locator('[data-setting="verification.paths"]')).toContainText('Checks by touched path');
      const all = verification.getByTestId('verification-all');
      await all.click();
      await expect(verification.locator('[data-setting="merge.pre_gate.commands"]')).toHaveCount(1);
      await expect(verification.locator('[data-setting="prompt_builder.dev.verification"]')).toHaveCount(1);
      await check(page, w, info, 'settings-verification-all');
      await all.click();
      await expect(verification.locator('[data-setting="merge.pre_gate.commands"]')).toHaveCount(0);
      type Lv = { data: { verification?: { level?: string } } };
      const lv = async () =>
        ((await (await page.request.get(`${base()}/api/v1/projects/shop/config`)).json()) as Lv).data.verification
          ?.level;
      await level.getByRole('radio', { name: 'Thorough', exact: true }).click();
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await expect.poll(lv).toBe('thorough');
      await check(page, w, info, 'settings-verification-level');
      {
        // Back to the seed (the seeded master is shared by the worker's tests).
        const r = await page.request.patch(`${base()}/api/v1/projects/shop/config`, { data: { verification: null } });
        expect(r.status()).toBe(200);
      }
      // VM-1724: the direct/parallel switch with a line per mode leads Cycle; Basic shows it without the numbers
      // (VM-1758: they are in the full section).
      await page.goto(`${base()}/settings`);
      await settle(page);
      const cycle = page.getByRole('region', { name: 'Work cycle' }).locator('[data-subgroup="cycle"]');
      const mode = cycle.locator('[data-setting="workflow.mode"]');
      await expect(mode.getByRole('radiogroup')).toBeVisible();
      await expect(mode.getByTestId('choice-hints')).toContainText('Dev, merge and test take turns');
      await expect(mode.getByTestId('choice-hints')).toContainText('Everything at once');
      for (const key of ['workflow.max_dev_runs', 'workflow.max_merge_test_runs']) {
        await expect(cycle.locator(`[data-setting="${key}"]`)).toHaveCount(0);
      }
      await check(page, w, info, 'settings-work-cycle-switch');
      type Wf = { version: number; data: { workflow?: { mode?: string } } };
      const wf = async () => (await (await page.request.get(`${base()}/api/v1/config`)).json()) as Wf;
      const was = (await wf()).data.workflow?.mode;
      await mode.getByRole('radio', { name: 'Parallel', exact: true }).click();
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await expect.poll(async () => (await wf()).data.workflow?.mode).toBe('parallel');
      {
        // Back to how the seed had it (the seeded master is shared by the worker's tests).
        const cur = await wf();
        const r = await page.request.patch(`${base()}/api/v1/config`, {
          data: { workflow: { mode: was ?? null } },
          headers: { 'if-match': `"${cur.version}"` },
        });
        expect(r.ok(), 'reset workflow.mode').toBe(true);
      }
      // The platform's longest dev phase: change, save, put back (cycle.size retired by VM-1786; Advanced, VM-1758).
      await page.goto(`${base()}/settings?advanced=1`);
      await settle(page);
      const size = page.getByRole('spinbutton', { name: 'Longest dev phase' });
      const before = await size.inputValue();
      const saved = (v: number) =>
        expect
          .poll(async () =>
            page.evaluate(async () => {
              const c = (await (await fetch('/api/v1/config')).json()) as { data: { cycle?: { max_hours?: unknown } } };
              return c.data.cycle?.max_hours ?? null;
            }),
          )
          .toBe(v);
      await size.fill('12');
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await saved(12);
      await expect(page.getByRole('button', { name: /^Sav(e|ing)/ })).toHaveCount(0);
      await size.fill(before);
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await saved(Number(before));
    },
  );

  await step(
    page,
    'settings: Recent changes shows who/when; Revert from the field line and from the panel (VM-1751)',
    async () => {
      const w = watch(page);
      const sizeOf = () =>
        page.evaluate(async () => {
          const c = (await (await fetch('/api/v1/config')).json()) as { data: { cycle?: { max_hours?: unknown } } };
          return c.data.cycle?.max_hours ?? null;
        });
      await page.goto(`${base()}/settings?advanced=1`);
      await settle(page);
      const size = page.getByRole('spinbutton', { name: 'Longest dev phase' });
      const before = await size.inputValue();
      const next = before === '9' ? '8' : '9';
      await size.fill(next);
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await expect.poll(sizeOf).toBe(Number(next));
      // The panel lists the change (key, before → after, who · when); the field shows the same under it.
      const panel = page.getByRole('list', { name: 'Recent changes' });
      const row = panel.locator('li', { hasText: 'cycle.max_hours' }).first();
      await expect(row).toContainText(`→ ${next} h`);
      await expect(row).toContainText('owner');
      const line = page.locator('[data-setting="cycle.max_hours"]').getByTestId('field-change');
      await expect(line).toContainText(/Changed .* by owner/);
      await check(page, w, info, 'vm1751-recent-changes');
      // Revert from the field line: a confirm dialog, then the value is back and a new change is listed.
      await line.getByRole('button', { name: 'Revert Longest dev phase' }).click();
      const dialog = page.getByRole('dialog');
      await expect(dialog).toContainText('Revert Longest dev phase?');
      await check(page, w, info, 'vm1751-revert-dialog');
      await dialog.getByRole('button', { name: 'Revert', exact: true }).click();
      await expect(dialog).toHaveCount(0);
      await expect.poll(sizeOf).toBe(Number(before));
      await expect(size).toHaveValue(before);
      await expect(panel.locator('li', { hasText: 'cycle.max_hours' }).first()).toContainText(
        `${next} h → ${before} h`,
      );

      // Project settings: a change made through the API, set back from the panel (the key leaves the layer).
      const cooldownOf = () =>
        page.evaluate(async () => {
          const c = (await (await fetch('/api/v1/projects/shop/config')).json()) as {
            data: { stall?: { cooldown_minutes?: unknown } };
          };
          return c.data.stall?.cooldown_minutes ?? null;
        });
      const patched = await page.request.patch(`${base()}/api/v1/projects/shop/config`, {
        data: { stall: { cooldown_minutes: 17 } },
      });
      expect(patched.ok(), 'PATCH /projects/shop/config').toBe(true);
      await page.goto(`${base()}/projects/shop/settings`);
      await settle(page);
      const projectRow = page
        .getByRole('list', { name: 'Recent changes' })
        .locator('li', { hasText: 'stall.cooldown_minutes' })
        .first();
      await expect(projectRow).toContainText('17');
      await check(page, w, info, 'vm1751-project-recent-changes');
      await projectRow.getByRole('button', { name: 'Revert Stall cooldown' }).click();
      await page.getByRole('dialog').getByRole('button', { name: 'Revert', exact: true }).click();
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await expect.poll(cooldownOf).toBe(null);
      expect(w.problems).toEqual([]);
    },
  );

  await step(
    page,
    'settings: the Daily budget is one line while off, Turn on gives a USD amount, saves, and off saves null (task 558, VM-1740)',
    async () => {
      const w = watch(page);
      await page.goto(`${base()}/settings`);
      await settle(page);
      const row = page.locator('[data-setting="budget.daily_usd"]');
      const toggle = row.getByRole('switch', { name: 'Daily budget: set' });
      await expect(row.locator('[data-feature="off"]')).toContainText('Off');
      await expect(toggle).toHaveCount(0);
      await check(page, w, info, 'settings-budget-off');
      await row.getByRole('button', { name: 'Turn on Daily budget' }).click();
      await expect(toggle).toHaveAttribute('aria-checked', 'true');
      await expect(row.getByRole('spinbutton', { name: 'Daily budget' })).toHaveValue('10');
      await expect(row).toContainText('USD');
      await expect(row.getByText(/Too small/)).toHaveCount(0);
      await check(page, w, info, 'settings-budget-on');
      const saved = (v: unknown) =>
        expect
          .poll(async () =>
            page.evaluate(async () => {
              const c = (await (await fetch('/api/v1/config')).json()) as {
                data: { budget?: { daily_usd?: unknown } };
              };
              return c.data.budget?.daily_usd ?? null;
            }),
          )
          .toBe(v);
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await saved(10);
      // The form's post-save state (VM-650): the controls stay disabled until the refetched document lands and the switch
      // never flips back to the old value in between, so the next click turns it off.
      await expect(toggle).toBeEnabled();
      await expect(toggle).toHaveAttribute('aria-checked', 'true');
      await expect(page.getByRole('button', { name: /^Sav(e|ing)/ })).toHaveCount(0);
      await toggle.click();
      await expect(row.getByRole('button', { name: 'Turn on Daily budget' })).toBeVisible();
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await saved(null);
    },
  );

  await step(
    page,
    'settings search: test cadence on the platform and in a project, jump with highlight; project search scoped (task 549, VM-1020)',
    async () => {
      const w = watch(page);
      const results = page.getByRole('list', { name: 'Settings search results' });
      const row = page.locator('[data-setting="cycle.max_hours"]');
      // /settings/git redirects to Integrations, which has no settings search (VM-1038, VM-1091).
      await page.goto(`${base()}/settings/general`);
      await settle(page);
      // Phones fold the search into an icon beside the section select, on both Settings pages (VM-2779, VM-2795).
      const find = page.getByRole('button', { name: 'Find a setting' });
      const openSearch = async () => {
        if (await find.isVisible()) await find.click();
      };
      await openSearch();
      await page.getByLabel('Search settings').fill('cycle');
      await expect(results).toContainText('Longest dev phase');
      await check(page, w, info, 'settings-search');
      await page.getByLabel('Search settings').fill('longest dev phase');
      await results
        .getByRole('link', { name: /longest dev phase/i })
        .first()
        .click();
      await expect(page).toHaveURL(/setting=cycle\.max_hours/);
      await expect(row).toBeInViewport();
      await expect(row).toHaveClass(/vm-flash/);
      await page.goto(`${base()}/projects/shop/settings?section=secrets`);
      await settle(page);
      await openSearch();
      await page.getByLabel('Search settings').fill('longest dev phase');
      await expect(results).toContainText('Work cycle');
      // Only this project's settings (VM-1020): only a changed key says where its value comes from, one link, no Platform.
      await expect(results.getByText('built-in', { exact: true })).toHaveCount(0);
      await expect(results.getByRole('link', { name: 'Platform', exact: true })).toHaveCount(0);
      await results
        .getByRole('link', { name: /longest dev phase/i })
        .first()
        .click();
      await expect(page).toHaveURL(/projects\/shop\/settings\?setting=cycle\.max_hours/);
      await expect(row).toBeInViewport();
      await expect(row).toHaveClass(/vm-flash/);
      // A platform-only section is not found in a project; the link takes the query to the platform's search.
      await openSearch();
      await page.getByLabel('Search settings').fill('telegram');
      // Nor are the notification keys: they work only for the whole master (VM-2840).
      await expect(results.getByText(/^notifications\.(approvals|routes)/)).toHaveCount(0);
      await expect(results.getByText('Settings section')).toHaveCount(0);
      await page.getByTestId('settings-search-platform').first().click();
      await expect(page).toHaveURL(/\/settings\?q=telegram$/);
      await expect(page.getByLabel('Search settings')).toHaveValue('telegram');
      await expect(
        results.getByRole('listitem').filter({ hasText: 'Settings section' }).filter({ hasText: 'Notifications' }),
      ).toHaveCount(1);
      await check(page, w, info, 'settings-search-platform-from-project');
    },
  );

  await step(
    page,
    'settings: notifications as one table — event rows, a column per connected channel, approve-from-here flags (VM-1734)',
    async () => {
      const w = watch(page);
      await page.goto(`${base()}/settings?section=notifications`);
      await settle(page);
      // A table at 1280 px, one card per event at 390 px: the same labelled checkboxes in both.
      const table = page
        .getByRole('table', { name: 'Notification routing' })
        .or(page.getByRole('list', { name: 'Notification routing' }));
      await expect(table).toBeVisible();
      const failed = page.getByRole('checkbox', { name: 'Run failed: web push' });
      await expect(failed).toBeChecked();
      await failed.click();
      await expect(failed).not.toBeChecked();
      await expect(page.getByRole('checkbox', { name: 'Milestone done: web push' })).not.toBeChecked();
      // Web push answers approvals by default (task 488): its flag is on, with the warning; off → links only.
      const note = page.getByRole('note').filter({ hasText: 'can answer approvals' });
      await expect(note).toContainText('Web push can answer approvals');
      await page.getByRole('checkbox', { name: 'Approve from Web push' }).click();
      await expect(note).toHaveCount(0);
      await expect(
        page.getByText('Approvals are answered in VibeMachine only; notifications link to them.'),
      ).toBeVisible();
      await check(page, w, info, 'settings-notifications-table');
      // Saved, the flag is the same key All keys shows.
      await page.getByRole('button', { name: 'Save', exact: true }).first().click();
      const stored = async () =>
        (
          (await (await page.request.get(`${base()}/api/v1/config`)).json()) as {
            data: { notifications?: { approvals?: Record<string, boolean>; routes?: Record<string, string[]> } };
          }
        ).data.notifications;
      await expect.poll(async () => (await stored())?.approvals?.webpush).toBe(false);
      expect((await stored())?.routes?.run_failed).toEqual([]);
      await page.goto(`${base()}/settings?section=advanced&setting=notifications.approvals.webpush`);
      await settle(page);
      // The flag is edited in the Notifications section only (VM-2804): General links to its cell there.
      await page.getByRole('status').getByRole('link', { name: 'in Settings › Notifications' }).click();
      await expect(page).toHaveURL(/\/settings\/notifications\?setting=notifications\.approvals\.webpush/);
      await settle(page);
      const row = page.locator('[data-setting="notifications.approvals.webpush"]').locator('visible=true').first();
      await expect(row.getByRole('checkbox', { name: 'Approve from Web push' })).not.toBeChecked();
      // Back as it was for the steps after this one.
      await page.request.patch(`${base()}/api/v1/config`, {
        data: { notifications: { approvals: { webpush: null }, routes: { run_failed: null } } },
      });
      expect(w.problems).toEqual([]);
    },
  );

  await step(
    page,
    'settings registry: the registry role picks an integration row, Save stores the role (VM-1695)',
    async () => {
      const w = watch(page);
      const role = async () =>
        (
          (await (await page.request.get(`${base()}/api/v1/config`)).json()) as {
            data: { integrations?: { roles?: { registry?: unknown } } };
          }
        ).data.integrations?.roles?.registry;
      // The role takes only a row that can log in (VM-2393).
      const secret = await page.request.post(`${base()}/api/v1/secrets`, {
        data: { name: 'E2E_REGISTRY_TOKEN', value: 'fake-registry-token' }, // secret-scan: allow (fake)
      });
      expect(secret.ok(), await secret.text()).toBe(true);
      const created = await page.request.post(`${base()}/api/v1/integrations`, {
        data: {
          name: 'ghcr-e2e',
          provider: 'oci',
          kinds: ['registry'],
          url: 'https://ghcr.io',
          auth: { method: 'basic', username: 'vm', secret: 'E2E_REGISTRY_TOKEN' },
          settings: { namespace: 'vm' },
        },
      });
      expect(created.ok(), await created.text()).toBe(true);
      const before = await role();
      try {
        await page.goto(`${base()}/settings?section=registry`);
        await settle(page);
        const pick = page.getByTestId('registry-role');
        await expect(pick).toBeVisible();
        await pick.selectOption('ghcr-e2e');
        // The picked row's address and namespace, and Test waits for the save.
        await expect(page.getByTestId('registry-row')).toContainText('https://ghcr.io');
        await expect(page.getByText('Save first: the test uses the saved setting.').first()).toBeVisible();
        const bar = page.getByTestId('save-bar');
        await expect(bar).toContainText('1 unsaved change');
        await page.screenshot({ path: join(SHOTS, info.project.name, 'settings-registry-role-picked.png') });
        await check(page, w, info, 'settings-registry-role');
        await bar.getByRole('button', { name: 'Save' }).click();
        await expect(bar).toHaveCount(0);
        expect(await role()).toBe('ghcr-e2e');
      } finally {
        await page.request.patch(`${base()}/api/v1/config`, {
          data: { integrations: { roles: { registry: before === undefined ? null : before } } },
        });
        await page.request.delete(`${base()}/api/v1/integrations/ghcr-e2e`);
      }
    },
  );

  await step(
    page,
    'settings: time inputs show the whole time in a 12-hour locale, global and project (VM-355) — at 390 px',
    async () => {
      await page.setViewportSize({ width: 390, height: 844 });
      await timeInputsFit(page, info, '');
      await page.setViewportSize({ width: 1280, height: 860 });
    },
  );

  await step(
    page,
    'settings: simple mode shows plain rows on Settings and Project settings › General, expert the keys (VM-2206) — 1280 and 390 px',
    async () => {
      // Task VM-2206 (research VM-2180 E): simple mode drops raw keys, provenance badges, careful pills, group notes,
      // Trusted networks and the versioned line; folds the rarer model kinds, access steps,
      // Recent changes and the project's template/export actions. Expert mode shows all of it as before.
      const w = watch(page);
      const setMode = async (mode: 'simple' | 'expert') => {
        const res = await page.request.patch(`${base()}/api/v1/preferences`, { data: { ui_mode: mode } });
        expect(res.ok(), `PATCH /preferences ${mode}`).toBe(true);
      };
      // Only what is on screen: a closed fold's content is not rendered text.
      const shown = () => page.locator('#main').innerText();
      const SIMPLE_HIDDEN = [
        'workflow.mode',
        'Trusted networks',
        'Every change is versioned',
        'Nodes decide too',
        'Details: runtime per mode',
        'A channel is on where a row ticks it',
        'from built-in',
      ];
      try {
        for (const [width, height] of [
          [1280, 860],
          [390, 844],
        ] as const) {
          await page.setViewportSize({ width, height });
          for (const mode of ['simple', 'expert'] as const) {
            await setMode(mode);
            await page.goto(`${base()}/settings`);
            await settle(page);
            await expect(page.locator('[data-setting="workflow.mode"]').first()).toBeVisible();
            const general = await shown();
            if (mode === 'simple') {
              for (const t of SIMPLE_HIDDEN) expect(general, `simple Settings shows "${t}"`).not.toContain(t);
              for (const t of ['More kinds of work', 'More access levels', 'Recent changes'])
                expect(general, `simple Settings lacks "${t}"`).toContain(t);
            } else {
              for (const t of ['workflow.mode', 'Trusted networks', 'Nodes decide too', 'Models and effort'])
                expect(general, `expert Settings lacks "${t}"`).toContain(t);
              expect(general).not.toContain('More kinds of work');
            }
            await check(page, w, info, `settings-general-${mode}-${width}`);

            await page.goto(`${base()}/projects/shop/settings`);
            await settle(page);
            await expect(page.getByText('Created', { exact: true }).first()).toBeVisible();
            const project = await shown();
            if (mode === 'simple') {
              for (const t of ['Slug · key prefix', 'Memory from data', 'Set in this project', 'workflow.mode'])
                expect(project, `simple Project settings shows "${t}"`).not.toContain(t);
              expect(project).toContain('More: save as template, export');
              expect(project).toMatch(/settings? set for this project|this project uses the platform settings/);
            } else {
              for (const t of ['Slug · key prefix', 'Set in this project', 'workflow.mode'])
                expect(project, `expert Project settings lacks "${t}"`).toContain(t);
              expect(project).not.toContain('More: save as template, export');
            }
            await check(page, w, info, `project-settings-general-${mode}-${width}`);
          }
        }
      } finally {
        await setMode('expert');
        await page.setViewportSize({ width: 1280, height: 860 });
      }
      expect(w.problems).toEqual([]);
    },
  );
});

test('settings: model picker and renames', async ({ page }, info) => {
  await step(page, 'settings templates: copy a built-in and rename the copy (VM-2843)', async () => {
    const w = watch(page);
    try {
      for (const [width, height] of [
        [1280, 860],
        [390, 844],
      ] as const) {
        const name = `rust-${width}`;
        await page.setViewportSize({ width, height });
        await page.goto(`${base()}/settings/templates`);
        await settle(page);
        await page.getByRole('button', { name: 'Copy rust', exact: true }).click();
        const copy = page.getByRole('dialog', { name: 'New template' });
        await copy.getByLabel('Name', { exact: true }).fill(name);
        await copy.getByRole('button', { name: 'Create template' }).click();
        await expect(copy).toBeHidden();
        await page.getByRole('button', { name: `Edit ${name}` }).click();
        const edit = page.getByRole('dialog', { name: `Edit template ${name}` });
        await edit.getByLabel('Title', { exact: true }).first().fill(`Our Rust ${width}`);
        await shot(page, info, `settings-template-edit-${width}`);
        await edit.getByRole('button', { name: 'Save', exact: true }).click();
        await expect(edit).toBeHidden();
        await expect(page.getByText(`Our Rust ${width}`, { exact: true })).toBeVisible();
        await check(page, w, info, `settings-templates-${width}`);
      }
    } finally {
      await page.setViewportSize({ width: 1280, height: 860 });
      await page.request.delete(`${base()}/api/v1/templates/rust-1280`);
      await page.request.delete(`${base()}/api/v1/templates/rust-390`);
    }
    expect(w.problems).toEqual([]);
  });

  test.setTimeout(120_000);
  await step(
    page,
    'model picker: search, custom id with a warning, saved; New chat lists the chosen provider (task 560)',
    async () => {
      const w = watch(page);
      // A cell of the model table (VM-1675) outside the Basic rows: the link opens it.
      await page.goto(`${base()}/settings?setting=models.test.claude.model`);
      await settle(page);
      const row = page.locator('[data-setting="models.test.claude.model"]');
      const box = row.getByRole('combobox', { name: 'Model (test, Claude)' });
      await box.click();
      const list = row.getByRole('listbox');
      // Opening lists every model of the provider, the current one marked.
      await expect(list.getByRole('option')).toHaveCount(6);
      await box.fill('son');
      await expect(list.getByRole('option', { name: /claude-sonnet-5-5/ })).toBeVisible();
      await expect(list.getByRole('option', { name: /opus/ })).toHaveCount(0);
      await check(page, w, info, 'settings-model-picker');
      await box.fill('claude-sonnet-6-preview');
      await box.press('Enter');
      await expect(list).toHaveCount(0);
      await expect(row.getByRole('status')).toContainText('Not in the model catalog');
      const saved = (v: unknown) =>
        expect
          .poll(async () =>
            page.evaluate(async () => {
              const c = (await (await fetch('/api/v1/config')).json()) as {
                data: { models?: { test?: { claude?: { model?: unknown } } } };
              };
              return c.data.models?.test?.claude?.model ?? null;
            }),
          )
          .toBe(v);
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await saved('claude-sonnet-6-preview');
      // Back to the catalog model with the keyboard: search, Enter picks the first match.
      await box.fill('sonnet');
      await box.press('Enter');
      await expect(box).toHaveValue('claude-sonnet-5-6');
      await expect(box).toHaveAttribute('title', /^Claude Sonnet 5\.6/);
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await saved('claude-sonnet-5-6');

      // The New chat dialog uses the same picker, limited to the chosen provider.
      await page.goto(`${base()}/projects/shop/chats`);
      await settle(page);
      await page.getByRole('button', { name: 'New chat' }).first().click();
      const dialog = page.getByRole('dialog');
      await dialog.getByRole('combobox', { name: 'Provider' }).selectOption('codex');
      const model = dialog.getByRole('combobox', { name: 'Model' });
      await model.click();
      await expect(dialog.getByRole('listbox').getByRole('option')).toHaveText([
        /gpt-6\.3-astra/,
        /gpt-6\.2-sol/,
        /gpt-6\.1-terra/,
        /gpt-6-luna/,
      ]);
      await dialog.getByRole('option', { name: /gpt-6\.2-sol/ }).click();
      await expect(model).toHaveValue('gpt-6.2-sol');
      expect(w.problems, 'model picker: errors').toEqual([]);
    },
  );

  await step(page, 'limit an account to dev runs, and back (VM-2845)', async () => {
    const w = watch(page);
    const size = page.viewportSize()!;
    // The settings flows run on desktop only: the phone width is set here.
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: size.height });
      await page.goto(`${base()}/integrations/ai`);
      await settle(page);
      const only = page.getByText('only dev', { exact: true }).filter({ visible: true });
      const dialog = page.getByRole('dialog', { name: 'Edit claude-max' });
      await accountAction(page, 'claude-max', 'Edit claude-max');
      await dialog.getByRole('checkbox', { name: 'dev', exact: true }).check();
      await check(page, w, info, `vm2845-use-for-${width}`);
      await dialog.getByRole('button', { name: 'Save' }).click();
      await expect(dialog).toHaveCount(0);
      await expect(only).toBeVisible();
      await check(page, w, info, `vm2845-pool-${width}`);
      // Other steps use the seeded account for every kind of run.
      await accountAction(page, 'claude-max', 'Edit claude-max');
      await dialog.getByRole('checkbox', { name: 'dev', exact: true }).uncheck();
      await dialog.getByRole('button', { name: 'Save' }).click();
      await expect(dialog).toHaveCount(0);
      await expect(only).toHaveCount(0);
    }
    await page.setViewportSize(size);
  });

  await step(
    page,
    'rename an account and a git provider inline; the pool order and the old names follow (VM-46)',
    async () => {
      const w = watch(page);
      const tag = info.project.name;
      const post = (path: string, body: unknown, method = 'POST') =>
        page.evaluate(
          async ([p, b, m]) => {
            const r = await fetch(`/api/v1${p}`, {
              method: m,
              ...(b === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }),
            });
            return { status: r.status, body: (await r.json()) as Record<string, unknown> };
          },
          [path, body, method] as const,
        );
      // Account: rename from the row's menu (the Edit dialog, VM-348), then back (other screens use the seeded name).
      await page.goto(`${base()}/accounts`);
      await settle(page);
      await accountAction(page, 'claude-max', 'Edit claude-max');
      const dialog = page.getByRole('dialog');
      const input = dialog.getByRole('textbox', { name: 'Name' });
      await input.fill('codex-pi');
      await expect(dialog.getByText('Another account has this name.')).toBeVisible();
      await expect(dialog.getByRole('button', { name: 'Save' })).toBeDisabled();
      await input.fill(`claude-renamed-${tag}`);
      await check(page, w, info, 'account-rename');
      await dialog.getByRole('button', { name: 'Save' }).click();
      await expect(dialog).toHaveCount(0);
      await expect(
        page.getByRole('button', { name: `Actions of claude-renamed-${tag}` }).filter({ visible: true }),
      ).toBeVisible();
      const old = await page.evaluate(
        async () => (await (await fetch('/api/v1/accounts/claude-max')).json()) as { name: string },
      );
      expect(old).toMatchObject({ name: `claude-renamed-${tag}` });
      await accountAction(page, `claude-renamed-${tag}`, `Edit claude-renamed-${tag}`);
      await page.getByRole('dialog').getByRole('textbox', { name: 'Name' }).fill('claude-max');
      await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
      await expect(page.getByRole('button', { name: 'Actions of claude-max' }).filter({ visible: true })).toBeVisible();

      // Git provider: the Edit dialog renames; reserved and taken names are refused before saving.
      const added = await post('/git/providers', {
        name: `home-gitea-${tag}`,
        kind: 'gitea',
        url: 'http://gitea.invalid:3000',
        token_secret: { value: 'e2e-token-0123456789abcdef' },
      });
      expect(added.status, JSON.stringify(added.body)).toBe(201);
      await page.goto(`${base()}/settings/git`);
      await settle(page);
      await page.getByRole('button', { name: `Edit home-gitea-${tag}` }).click();
      const edit = page.getByRole('dialog');
      const name = edit.getByRole('textbox', { name: 'Name' });
      await name.fill('gitea');
      await expect(edit.getByText('gitea is reserved for a built-in provider; choose another name.')).toBeVisible();
      await name.fill('builtin');
      await expect(edit.getByText('This name is taken.')).toBeVisible();
      await expect(edit.getByRole('button', { name: 'Save' })).toBeDisabled();
      await name.fill(`gitea-home-${tag}`);
      await expect(edit.getByText(/projects using it follow/)).toBeVisible();
      await check(page, w, info, 'git-provider-rename');
      await edit.getByRole('button', { name: 'Save' }).click();
      // The host does not exist: the dialog says that the test failed.
      await edit.getByRole('button', { name: 'Done' }).click();
      await expect(edit).toHaveCount(0);
      await expect(page.getByRole('button', { name: `Edit gitea-home-${tag}` })).toBeVisible();
      await expect(page.getByRole('button', { name: `Edit home-gitea-${tag}` })).toHaveCount(0);
      const removed = await post(`/git/providers/gitea-home-${tag}?delete_secret=true`, undefined, 'DELETE');
      expect(removed.status).toBe(200);
      expect(w.problems, 'rename: errors').toEqual([]);
    },
  );

  await step(page, 'rename a vault secret (its users follow) and an API token from Settings (VM-105)', async () => {
    const w = watch(page);
    const tag = info.project.name.toUpperCase();
    const call = (path: string, body: unknown, method = 'POST') =>
      page.evaluate(
        async ([p, b, m]) => {
          const r = await fetch(`/api/v1${p}`, {
            method: m,
            ...(b === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }),
          });
          return { status: r.status, body: (await r.json()) as Record<string, unknown> };
        },
        [path, body, method] as const,
      );
    await page.goto(`${base()}/settings/secrets`);
    const from = `E2E_RENAME_ME_WITH_A_RATHER_LONG_SECRET_NAME_${tag}`;
    const to = `E2E_RENAMED_${tag}`;
    expect((await call('/secrets', { name: from, value: 'e2e-rename-value-0123456789' })).status).toBe(201);
    expect((await call('/secrets', { name: `E2E_TAKEN_${tag}`, value: 'e2e-taken-value-0123456789' })).status).toBe(
      201,
    );
    const provider = await call('/git/providers', {
      name: `rename-gitea-${tag.toLowerCase()}`,
      kind: 'gitea',
      url: 'http://gitea.invalid:3000',
      token_secret: from,
    });
    expect(provider.status, JSON.stringify(provider.body)).toBe(201);
    await page.reload();
    await settle(page);

    // The pencil opens the dialog; taken and invalid names are refused before saving; the users that follow are listed.
    await page.getByRole('button', { name: `Rename ${from}` }).click();
    const dialog = page.getByRole('dialog');
    const input = dialog.getByRole('textbox', { name: 'New secret name' });
    await expect(dialog.getByText(`git provider rename-gitea-${tag.toLowerCase()}`)).toBeVisible();
    await input.fill(`E2E_TAKEN_${tag}`);
    await expect(dialog.getByText('Another secret has this name.')).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Rename' })).toBeDisabled();
    await input.fill('1 bad name');
    await expect(dialog.getByText('Letters, digits and _ ; not starting with a digit.')).toBeVisible();
    await input.fill(to);
    await check(page, w, info, 'secret-rename');
    await dialog.getByRole('button', { name: 'Rename' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole('button', { name: `Rename ${to}` })).toBeVisible();
    await expect(page.getByRole('button', { name: `Rename ${from}` })).toHaveCount(0);
    const providers = (await call('/git/providers', undefined, 'GET')).body.items as {
      name: string;
      token_secret: string | null;
    }[];
    expect(providers.find((p) => p.name === `rename-gitea-${tag.toLowerCase()}`)?.token_secret).toBe(to);
    await check(page, w, info, 'secret-renamed');
    expect((await call(`/git/providers/rename-gitea-${tag.toLowerCase()}`, undefined, 'DELETE')).status).toBe(200);
    for (const name of [to, `E2E_TAKEN_${tag}`])
      expect((await call(`/secrets/${name}`, undefined, 'DELETE')).status).toBe(200);

    // API token: the display name only.
    const token = await call('/tokens', { name: `e2e laptop ${tag}`, scope: 'owner' });
    expect(token.status).toBe(201);
    const id = (token.body.token as { id: string }).id;
    await page.goto(`${base()}/settings/tokens`);
    await settle(page);
    await page.getByRole('button', { name: `Rename e2e laptop ${tag}` }).click();
    const rename = page.getByRole('dialog');
    await expect(rename.getByRole('button', { name: 'Rename' })).toBeDisabled();
    await rename.getByRole('textbox', { name: 'New token name' }).fill(`e2e work laptop — 東京 ${tag}`);
    await check(page, w, info, 'token-rename');
    await rename.getByRole('button', { name: 'Rename' }).click();
    await expect(rename).toHaveCount(0);
    await expect(page.getByRole('button', { name: `Rename e2e work laptop — 東京 ${tag}` })).toBeVisible();
    await check(page, w, info, 'token-renamed');
    expect((await call(`/tokens/${id}`, undefined, 'DELETE')).status).toBe(200);
    expect(w.problems, 'secret/token rename: errors').toEqual([]);
  });

  await step(page, 'model picker in policy rules, the model table and a task’s model override (VM-100)', async () => {
    const w = watch(page);
    const config = () =>
      page.evaluate(async () => {
        const c = (await (await fetch('/api/v1/config')).json()) as {
          data: {
            model_policy?: { rules?: { set: { model?: string } }[] };
            models?: { dev?: Record<string, { model?: string }> };
          };
        };
        return { rules: c.data.model_policy?.rules, dev: c.data.models?.dev };
      });
    await page.goto(`${base()}/settings?setting=model_policy.rules`);
    await settle(page);
    const rules = page.locator('[data-setting="model_policy.rules"]');
    await expect(rules).toBeInViewport();
    // Rule 3 is the built-in size S rule (the research/design rules became model table rows, VM-1957).
    const model = rules.getByRole('combobox', { name: 'Model rules 3: model' });
    await expect(model).toHaveValue('claude-sonnet-5-6');
    await model.fill('opus-5-5');
    await expect(rules.getByRole('option', { name: /claude-opus-5-5/ })).toBeVisible();
    await model.press('Enter');
    await expect(model).toHaveValue('claude-opus-5-5');
    // Research and design tasks have rows of their own under Dev runs (VM-1957), with the built-in stronger model.
    for (const row of ['research', 'design']) {
      await expect(page.getByRole('combobox', { name: `Model (${row} tasks, Claude)` })).toHaveValue('claude-opus-5-6');
    }
    // The Codex column of the model table's dev row (VM-1675).
    const profile = page.locator('[data-setting="models.dev.codex.model"]');
    const codex = profile.getByRole('combobox', { name: 'Model (dev, Codex)' });
    await expect(codex).toHaveValue('gpt-6-luna');
    await codex.click();
    // Only Codex models: the provider is the column.
    await expect(profile.getByRole('option', { name: /claude/ })).toHaveCount(0);
    await codex.fill('gpt-6.2-sol');
    await codex.press('Enter');
    await check(page, w, info, 'settings-policy-models');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect.poll(async () => (await config())?.rules?.[2]?.set.model).toBe('claude-opus-5-5');
    expect((await config())?.dev?.codex?.model).toBe('gpt-6.2-sol');
    // Back to the defaults (other screens show them).
    const reset = await page.evaluate(async () => {
      const r = await fetch('/api/v1/config', {
        method: 'PATCH',
        headers: { 'content-type': 'application/merge-patch+json' },
        body: JSON.stringify({ model_policy: null, models: null }),
      });
      return r.status;
    });
    expect(reset).toBe(200);

    // A task's model override: the drawer's field, the same picker per work mode.
    await page.goto(`${base()}/projects/shop/board`);
    await settle(page);
    await page.getByText('Cart badge shows stale count after login').first().click();
    const drawer = page.locator('[aria-label="Task details"]').first();
    await drawer.locator('details[data-fold="All fields"] > summary').click();
    await drawer.getByRole('button', { name: 'Edit the model override' }).click();
    const dialog = page.getByRole('dialog').filter({ hasText: 'Dev runs' });
    const dev = dialog.getByRole('combobox', { name: 'Model for dev runs' });
    await dev.fill('opus');
    await dev.press('Enter');
    await expect(dev).toHaveValue('claude-opus-5-6');
    await check(page, w, info, 'task-model-override');
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(drawer).toContainText('claude-opus-5-6');
    // Clear it again.
    await drawer.getByRole('button', { name: 'Edit the model override' }).click();
    const devAgain = page.getByRole('dialog').getByRole('combobox', { name: 'Model for dev runs' });
    await devAgain.fill('');
    await devAgain.press('Escape'); // the open list would cover Save
    await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
    await expect(drawer).not.toContainText('claude-opus-5-6');
    expect(w.problems, 'policy models: errors').toEqual([]);
  });
});

test('settings: prompt builder', async ({ page }, info) => {
  test.setTimeout(150_000);
  await step(
    page,
    'settings: research task rules under task_types; the research harness in the prompt builder (VM-262, VM-1840)',
    async () => {
      const w = watch(page);
      await page.goto(`${base()}/settings?setting=task_types.research.write_paths`);
      await settle(page);
      for (const key of ['task_types.research.write_paths', 'task_types.research.max_tasks']) {
        await expect(page.locator(`[data-setting="${key}"]`)).toBeVisible();
      }
      await expect(page.locator('[data-setting="modes.research.model"]')).toHaveCount(0);
      await page
        .locator('[data-setting="task_types.research.write_paths"]')
        .screenshot({ path: join(SHOTS, info.project.name, 'settings-research-write-paths.png') });
      await check(page, w, info, 'settings-research-task-type');
      // The prompt builder: research beside dev/test/merge, its options and the preview of the research harness.
      await page.goto(`${base()}/settings/prompts`);
      await settle(page);
      const modes = page.getByRole('radiogroup', { name: 'Mode' });
      await modes.getByRole('radio', { name: 'research' }).click();
      await expect(page.getByText('# Research run').first()).toBeVisible();
      // No options of its own (VM-1840): research tasks run in dev runs with the dev options.
      await expect(page.getByTestId('dev-options-note')).toContainText('the dev options');
      await expect(page.getByText('research runs only')).toHaveCount(0);
      // The generated permissions section of the mode's role after the harness blocks (VM-922): research tasks run as
      // dev runs with the dev role (VM-1890).
      const perms = page.getByLabel('Block permissions (generated)');
      await expect(perms).toContainText('## Your permissions (Dev runs)');
      await expect(perms.getByRole('link', { name: 'Permissions' })).toHaveAttribute('href', '/settings/permissions');
      await perms.scrollIntoViewIfNeeded();
      await perms.screenshot({ path: join(SHOTS, info.project.name, 'prompts-research-permissions.png') });
      await check(page, w, info, 'prompts-research');
    },
  );

  await step(
    page,
    'prompt builder: the dev Testing group shows and saves the verification level (VM-1123, VM-1602)',
    async () => {
      const w = watch(page);
      type Doc = { data: { prompt_builder?: { dev?: { verification?: string } } } };
      const project = async () =>
        (await (await page.request.get(`${base()}/api/v1/projects/shop/config`)).json()) as Doc;
      const before = (await project()).data.prompt_builder?.dev ?? {};
      await page.goto(`${base()}/projects/shop/settings?section=prompts`);
      await settle(page);
      await page.getByRole('radiogroup', { name: 'Mode' }).getByRole('radio', { name: 'dev' }).click();
      const verification = page.getByRole('combobox', { name: 'What the run verifies before review' });
      await expect(verification).toBeVisible();
      await expect(page.getByRole('switch', { name: /^Allow e2e tests/ })).toHaveCount(0);
      await verification.selectOption('full');
      await verification.scrollIntoViewIfNeeded();
      await check(page, w, info, 'prompts-dev-testing');
      const versions = page.getByRole('list', { name: 'Prompt builder versions' });
      const entries = versions.locator(':scope > li');
      await expect(versions).toBeVisible();
      const saved = await entries.count();
      const saveButton = page.getByRole('button', { name: 'Save new version' });
      await saveButton.click();
      await expect.poll(async () => (await project()).data.prompt_builder?.dev).toMatchObject({ verification: 'full' });
      // Back to the seeded project layer: the first Revert must be the version before this save, so wait until the
      // list shows the new version and the page has the saved document (no unsaved edits left; VM-1140).
      await expect(entries).toHaveCount(saved + 1);
      await expect(page.getByTestId('save-bar')).toBeHidden();
      await versions.getByRole('button', { name: 'Revert' }).first().click();
      await page.getByRole('dialog').getByRole('button', { name: 'Revert' }).click();
      await expect.poll(async () => (await project()).data.prompt_builder?.dev?.verification).toBe(before.verification);
      expect(w.problems).toEqual([]);
    },
  );

  await step(page, 'rules: a project rule per mode, versions, the preview names its source (VM-1735)', async () => {
    const w = watch(page);
    type P = { version: number; body: string };
    const rule = async () => {
      const res = await page.request.get(`${base()}/api/v1/projects/shop/prompts/rules.test`);
      return res.ok() ? ((await res.json()) as P) : null;
    };
    const before = await rule();
    await page.goto(`${base()}/projects/shop/settings?section=rules`);
    await settle(page);
    const card = page.locator('[data-rule="rules.test"]');
    const text = card.getByRole('textbox', { name: 'Rules: Test runs' });
    await text.fill('Run the checkout flow by hand.\nПеревірте оплату.');
    await card.getByRole('button', { name: 'Save Test runs' }).click();
    await expect.poll(async () => (await rule())?.body).toBe('Run the checkout flow by hand.\nПеревірте оплату.');
    const saved = (await rule())!;
    await card.getByRole('button', { name: 'Versions of Test runs' }).click();
    await expect(card.getByRole('list', { name: 'Versions' }).locator(':scope > li').first()).toContainText(
      `v${saved.version}`,
    );
    await check(page, w, info, 'rules-project');
    // The prompt builder's preview names the rule's prompt, layer and version.
    await page.goto(`${base()}/projects/shop/settings?section=prompts`);
    await settle(page);
    await page.getByRole('radiogroup', { name: 'Mode' }).getByRole('radio', { name: 'test' }).click();
    await expect(page.getByLabel('Harness blocks')).toContainText(`## rules.test · this project v${saved.version}`);
    // Back to how the seed had it: an empty version adds no block.
    await page.goto(`${base()}/projects/shop/settings?section=rules`);
    await settle(page);
    await text.fill(before?.body ?? '');
    await card.getByRole('button', { name: 'Save Test runs' }).click();
    await expect.poll(async () => (await rule())?.body.trim() ?? '').toBe((before?.body ?? '').trim());
    expect(w.problems).toEqual([]);
  });

  await step(
    page,
    'design tasks: the approval row saves under task_types, the design harness, runs list, task screenshots (VM-522, VM-1840)',
    async () => {
      const w = watch(page);
      type Doc = { version: number; data: { task_types?: { design?: { approval?: string } } } };
      const global = async () => (await (await page.request.get(`${base()}/api/v1/config`)).json()) as Doc;
      // Settings: who approves a finished design, saved from the row.
      await page.goto(`${base()}/settings?setting=task_types.design.approval`);
      await settle(page);
      const approval = page.locator('[data-setting="task_types.design.approval"]');
      await expect(approval).toContainText('Design approval');
      await approval.getByRole('radio', { name: 'controller', exact: true }).click();
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await expect.poll(async () => (await global()).data.task_types?.design?.approval).toBe('controller');
      await check(page, w, info, 'settings-design-approval');
      {
        const cur = await global();
        const r = await page.request.patch(`${base()}/api/v1/config`, {
          data: { task_types: { design: { approval: null } } },
          headers: { 'if-match': `"${cur.version}"` },
        });
        expect(r.ok(), 'reset task_types.design.approval').toBe(true);
      }
      // The project's prompt builder: the design harness, no options of its own (the dev ones apply).
      await page.goto(`${base()}/projects/shop/settings?section=prompts`);
      await settle(page);
      await page.getByRole('radiogroup', { name: 'Mode' }).getByRole('radio', { name: 'design' }).click();
      await expect(page.getByText('# Design run').first()).toBeVisible();
      await expect(page.getByTestId('dev-options-note')).toBeVisible();
      await check(page, w, info, 'prompts-design-project');
      // Runs list (VM-1841): design is no mode of the select any more, but a saved ?mode=design link still filters
      // the old design runs, and the select shows that mode while it is chosen.
      await page.goto(`${base()}/projects/sync-music/runs`);
      await settle(page);
      await expect(page.getByLabel('Mode', { exact: true }).locator('option[value="design"]')).toHaveCount(0);
      await page.goto(`${base()}/projects/sync-music/runs?mode=design`);
      await settle(page);
      await expect(page.getByLabel('Mode', { exact: true })).toHaveValue('design');
      // A table row on the desktop, a card on the phone.
      await expect(page.getByRole('link', { name: /^design run / }).first()).toBeVisible();
      await check(page, w, info, 'runs-design-filter');
      // The design task shows the run's screenshots in its drawer.
      const tasks = await api<{ items: { key: string; title: string }[] }>(
        page,
        '/projects/sync-music/tasks?limit=200',
      );
      const design = tasks.items.find((t) => t.title === 'Design the playlist export page')!;
      await page.goto(`${base()}/projects/sync-music/board?task=${design.key}&type=design`);
      await settle(page);
      // Attachments are folded in the drawer (VM-2755).
      await page.locator('details[data-fold="Attachments"] > summary').click();
      await expect(page.getByRole('button', { name: 'View playlist-export-1280.png' })).toBeVisible();
      await expect(page.getByRole('button', { name: 'View playlist-export-390.png' })).toBeVisible();
      await page.getByRole('button', { name: 'View playlist-export-1280.png' }).scrollIntoViewIfNeeded();
      await check(page, w, info, 'task-design-screenshots');
    },
  );

  await step(
    page,
    'prompt builder: Reset to global deletes the project prompt, the preview follows the global one (VM-151)',
    async () => {
      const w = watch(page);
      const put = await page.request.put(`${base()}/api/v1/projects/shop/prompts/research`, {
        data: { body: '# Shop research harness\nОсобливі правила для дослідження магазину.\n' },
      });
      expect(put.ok(), 'create the project research prompt').toBe(true);
      await page.goto(`${base()}/projects/shop/settings?section=prompts`);
      await settle(page);
      await page.getByRole('radiogroup', { name: 'Mode' }).getByRole('radio', { name: 'research' }).click();
      await expect(page.getByText('Base: the edited project research prompt v1')).toBeVisible();
      const reset = page.getByRole('button', { name: 'Reset to global' });
      await expect(reset).toBeVisible();
      await check(page, w, info, 'prompts-project-override');
      await reset.click();
      const dialog = page.getByRole('dialog');
      await expect(dialog).toContainText('Reset the research prompt to global?');
      await check(page, w, info, 'prompts-reset-dialog');
      await dialog.getByRole('button', { name: 'Reset to global' }).click();
      await expect(dialog).toBeHidden();
      await expect(page.getByText('Base: the edited project research prompt v1')).toBeHidden();
      await expect(page.getByRole('button', { name: 'Reset to global' })).toBeHidden();
      const prompt = await api<{ scope: string }>(page, '/projects/shop/prompts/research');
      expect(prompt.scope).toBe('global');
      await check(page, w, info, 'prompts-reset-done');
      // Modes running with the global prompt have no reset.
      await page.getByRole('radiogroup', { name: 'Mode' }).getByRole('radio', { name: 'dev' }).click();
      await expect(page.getByRole('button', { name: 'Reset to global' })).toBeHidden();
    },
  );

  await step(
    page,
    'prompt builder: project prompt overrides beyond builder modes — controller reset, merge-rules deleted (VM-563)',
    async () => {
      const w = watch(page);
      for (const [name, body] of [
        ['controller', '# Shop controller\nКонтролер магазину: плануй спершу оплату.\n'],
        ['merge-rules', '# Merge rules\nKeep the lockfile of main.\n'],
      ]) {
        const put = await page.request.put(`${base()}/api/v1/projects/shop/prompts/${name}`, { data: { body } });
        expect(put.ok(), `create the project ${name} prompt`).toBe(true);
      }
      await page.goto(`${base()}/projects/shop/settings?section=prompts`);
      await settle(page);
      const list = page.getByRole('list', { name: 'Prompt overrides' });
      await list.scrollIntoViewIfNeeded();
      await expect(list).toContainText('controller');
      await expect(list).toContainText('merge-rules');
      await expect(list).toContainText('project only');
      await check(page, w, info, 'prompt-overrides');
      // controller: a global one exists, so the project follows it again.
      await list.getByRole('button', { name: 'Reset controller to global' }).click();
      const dialog = page.getByRole('dialog');
      await expect(dialog).toContainText('Reset the controller prompt to global?');
      await check(page, w, info, 'prompt-overrides-reset-dialog');
      await dialog.getByRole('button', { name: 'Reset to global' }).click();
      await expect(dialog).toBeHidden();
      await expect(list.getByRole('button', { name: 'Reset controller to global' })).toBeHidden();
      expect((await api<{ scope: string }>(page, '/projects/shop/prompts/controller')).scope).toBe('global');
      // merge-rules: no global prompt of that name, so it is deleted.
      await list.getByRole('button', { name: 'Delete merge-rules' }).click();
      await expect(dialog).toContainText('Delete the merge-rules prompt?');
      await expect(dialog).toContainText('nothing replaces it');
      await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
      await expect(dialog).toBeHidden();
      await expect(page.getByText('this project runs with the global prompts')).toBeVisible();
      const r = await page.request.get(`${base()}/api/v1/projects/shop/prompts/merge-rules`);
      expect(r.status()).toBe(404);
      await check(page, w, info, 'prompt-overrides-empty');
    },
  );
});

// Settings › Diagnostics and the node page's self-test card (task VM-123). The self-test is mocked: a real run on
// the shared seeded master would raise inbox items other screens count.

/** Every time input on the global and project General settings shows its whole value (VM-355). */
async function timeInputsFit(page: Page, info: TestInfo, suffix: string): Promise<void> {
  const w = watch(page);
  for (const [path, shot] of [
    ['/settings', `settings-time-inputs${suffix}`],
    ['/projects/shop/settings', `project-settings-time-inputs${suffix}`],
  ] as const) {
    await page.goto(`${base()}${path}`);
    await settle(page);
    const from = page.getByLabel('Quiet hours from');
    // Some value, so the field shows a time (the seed may leave quiet hours off).
    if (!(await from.inputValue())) await from.fill('23:00');
    await from.scrollIntoViewIfNeeded();
    const inputs = page.locator('input[type="time"]');
    expect(await inputs.count()).toBeGreaterThan(1);
    // Chromium draws the time fields in the shadow DOM (scrollWidth does not see a clipped "11:00 P"); with
    // `width: auto` a time input takes the width its value needs: a clone that way must not be wider.
    const clipped = await inputs.evaluateAll((els) =>
      els
        .filter((e) => e.getBoundingClientRect().width > 0)
        .filter((e) => {
          const probe = e.cloneNode() as HTMLInputElement;
          probe.value = '23:00';
          probe.style.width = 'auto';
          probe.style.position = 'absolute';
          probe.style.visibility = 'hidden';
          e.parentElement!.append(probe);
          const need = probe.getBoundingClientRect().width;
          probe.remove();
          return need > e.getBoundingClientRect().width + 0.5;
        })
        .map((e) => e.getAttribute('aria-label')),
    );
    expect(clipped, `${path}: clipped time inputs`).toEqual([]);
    await check(page, w, info, shot);
  }
  expect(w.problems).toEqual([]);
}
