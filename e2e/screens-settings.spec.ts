/** Split from screens.spec.ts (VM-1428): the settings area. */
import { expect, loadMs, test, type Page, type TestInfo } from './fixtures.js';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { watch, settle, check, api, SHOTS, base, type Item, freshNode } from './helpers.js';

test(
  'tools: run-image entries and package managers with their cache env (VM-90)',
  { tag: '@both' },
  async ({ page }, info) => {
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
  },
);

test(
  'tools section (VM-875): requests, catalog with node versions, drawer, by node, add any package, projects, Advanced (Nix), project and node Tools, old Packages links',
  { tag: '@both' },
  async ({ page }, info) => {
    test.setTimeout(90_000);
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

test(
  'settings cosmetics: General, Notifications, Security, Git, Registry, Tools, Preview DNS, phone sections (VM-732)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const phone = info.project.name === 'phone';
    for (const theme of ['light', 'dark'] as const) {
      await page.goto(`${base()}/`);
      await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
      // General: the scheduler hint says only that it is off (the label says what off means).
      await page.goto(`${base()}/settings?setting=cluster.scheduler`);
      await settle(page);
      const scheduler = page.locator('[data-setting="cluster.scheduler"]');
      await expect(scheduler).toContainText('now off');
      await expect(scheduler).not.toContainText('runs start only manually');
      if (phone) {
        // Every section in one picker, the count labelled.
        const picker = page.getByRole('combobox', { name: 'Settings section' });
        await expect(picker).toBeVisible();
        // 15 since Git, Registry and MCP moved to Integrations (VM-1038, VM-1091).
        await expect(picker.locator('option')).toHaveCount(15);
        await expect(page.getByRole('navigation', { name: 'Settings sections' })).toBeHidden();
      }
      await check(page, w, info, `vm732-general-${theme}`);
      // Security: this device first; one 'owner-only' spelling.
      await page.goto(`${base()}/settings?section=security`);
      await settle(page);
      await expect(page.getByText('owner-only').first()).toBeVisible();
      await expect(page.getByText('owner only', { exact: true })).toHaveCount(0);
      await check(page, w, info, `vm732-security-${theme}`);
      // Git: '+ Provider' is the one primary button; Test connection is secondary.
      await page.goto(`${base()}/settings?section=git`);
      await settle(page);
      const testConnection = page.getByRole('button', { name: 'Test connection' });
      await expect(testConnection).not.toHaveClass(/bg-ac/);
      await check(page, w, info, `vm732-git-${theme}`);
      // Registry: the address error once, the cards point to it.
      await page.goto(`${base()}/settings?section=registry`);
      await settle(page);
      await expect(page.getByText(/address of the built-in registry is unknown/)).toHaveCount(1);
      await expect(page.getByText(/Needs a usable registry \(see Container registry above\)/)).toHaveCount(2);
      await check(page, w, info, `vm732-registry-${theme}`);
      // Tools: title-case chips with counts, category groups (VM-875: exclusions are per tool in its drawer).
      await page.goto(`${base()}/settings?section=tools`);
      await settle(page);
      const chips = page.getByRole('group', { name: 'Tool filters' });
      for (const label of ['All', 'On every node', 'Custom']) {
        await expect(chips.getByRole('button', { name: new RegExp(`^${label} \\d+$`) })).toBeVisible();
      }
      if (!phone) {
        // The chips stay on one row.
        const tops = await chips
          .getByRole('button')
          .evaluateAll((els) => els.map((e) => e.getBoundingClientRect().top));
        expect(new Set(tops.map(Math.round)).size).toBe(1);
      }
      await expect(page.getByTestId('tool-category').first()).toBeVisible();
      await check(page, w, info, `vm732-tools-${theme}`);
      // Preview DNS: no roadmap code.
      await page.goto(`${base()}/settings?section=preview`);
      await settle(page);
      await expect(page.getByText('(coming later)')).toBeVisible();
      await expect(page.getByText('(M9)')).toHaveCount(0);
      await check(page, w, info, `vm732-preview-${theme}`);
      // Notifications: the Telegram inputs line up (desktop: side by side; Integrations › Notifications, VM-1038).
      await page.goto(`${base()}/integrations/notifications`);
      await settle(page);
      if (!phone) {
        const token = await page.getByLabel('Bot token value').boundingBox();
        const chat = await page.getByLabel('Telegram chat id').boundingBox();
        expect(Math.abs(token!.y - chat!.y)).toBeLessThanOrEqual(2);
      }
      await check(page, w, info, `vm732-notifications-${theme}`);
    }
  },
);

test('settings cosmetics: MCP, Skills, Packages, Diagnostics (VM-735)', { tag: '@both' }, async ({ page }, info) => {
  const w = watch(page);
  const phone = info.project.name === 'phone';
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    // MCP: the intro reads as a sentence; unknown Tools/Tokens dashes in one muted colour; drawer inputs on --s1.
    await page.goto(`${base()}/settings?section=mcp`);
    await settle(page);
    await expect(page.getByText(/^MCP servers that runs and controllers can use\./)).toBeVisible();
    if (!phone) {
      const dashes = page.locator('span[title="Tools exposed"], span[title^="Estimated tokens"]').filter({
        hasText: /^–$/,
      });
      expect(await dashes.count()).toBeGreaterThan(0);
      const colours = new Set(await dashes.evaluateAll((els) => els.map((e) => getComputedStyle(e).color)));
      expect(colours.size, `${theme}: unknown dashes in one colour`).toBe(1);
    }
    await check(page, w, info, `vm735-mcp-${theme}`);
    await page.getByRole('button', { name: 'Add server' }).click();
    const drawer = page.getByRole('dialog', { name: /MCP server/ });
    const nameInput = drawer.getByLabel('Server name');
    await expect(nameInput).toBeVisible();
    const [inputBg, drawerBg] = await Promise.all([
      nameInput.evaluate((el) => getComputedStyle(el).backgroundColor),
      page.evaluate(() => {
        const probe = document.createElement('div');
        probe.style.background = 'var(--s1)';
        document.body.append(probe);
        const c = getComputedStyle(probe).backgroundColor;
        probe.remove();
        return c;
      }),
    ]);
    expect(inputBg, `${theme}: drawer input on --s1`).toBe(drawerBg);
    await check(page, w, info, `vm735-mcp-drawer-${theme}`);
    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();

    // Skills: one primary button; 'Enabled for' in view with the skill; a new skill says 'new' once.
    await page.goto(`${base()}/settings?section=skills`);
    await settle(page);
    const editor = page.locator('section[aria-label^="Skill "]').first();
    await expect(editor).toBeVisible();
    const enabledFor = editor.getByText(/^Enabled for · global$/);
    await expect(enabledFor).toBeVisible();
    if (!phone) {
      // Above the fold at 1280 (it landed ~1500 px down before).
      expect((await enabledFor.boundingBox())!.y).toBeLessThan(720);
    }
    await expect(page.locator('#main button.bg-ac')).toHaveCount(1);
    await check(page, w, info, `vm735-skills-${theme}`);
    await page.getByRole('button', { name: 'New skill' }).click();
    const fresh = page.getByRole('region', { name: 'New skill' });
    await expect(fresh).toBeVisible();
    await expect(fresh.getByText(/(^|\W)new(\W|$)/)).toHaveCount(1);
    await check(page, w, info, `vm735-skills-new-${theme}`);
    await fresh.getByRole('button', { name: 'Cancel' }).click();
    // An empty filter: one full-width empty state with its next action.
    await page
      .getByRole('group', { name: 'Kind' })
      .getByRole('button', { name: /^Overrides/ })
      .click();
    const empty = page.getByRole('heading', { name: 'No overrides yet' });
    if (await empty.count()) {
      await expect(page.getByRole('button', { name: 'Show built-in skills' })).toBeVisible();
      const width = (await empty.locator('xpath=..').boundingBox())!.width;
      expect(width).toBeGreaterThan(phone ? 300 : 600);
      await check(page, w, info, `vm735-skills-empty-${theme}`);
    }

    // Packages became Tools › Advanced (Nix) (VM-875): the old link redirects there.
    await page.goto(`${base()}/settings?section=packages`);
    await settle(page);
    await expect(page).toHaveURL(/\/settings\/tools\?view=nix$/);
    await expect(page.getByRole('heading', { name: 'Agent allowlist' })).toBeVisible();
    await check(page, w, info, `vm735-packages-${theme}`);

    // Diagnostics: no raw ISO timestamps; an account with a vault credential reads as fine.
    await page.goto(`${base()}/settings?section=diagnostics`);
    await settle(page);
    // The seed has no self-test yet: run one, so the check details (TLS, accounts) are on the page.
    const runNow = page.getByRole('button', { name: 'Run now' });
    if (await runNow.isVisible()) await runNow.click();
    await expect(page.getByText(/valid until \d{1,2} [A-Z][a-z]{2} \d{4}/).first()).toBeVisible({
      timeout: loadMs(30_000),
    });
    await expect(page.getByText(/claude-max.*vault credential, usable on every node/).first()).toBeVisible();
    await settle(page);
    const body = await page.locator('main, #main').first().innerText();
    expect(body).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
    expect(body).not.toMatch(/logged in on 0 nodes/);
    await check(page, w, info, `vm735-diagnostics-${theme}`);
  }
});

test(
  'settings shared rows: help icon kept with the label, keys wrap, Related links, human option labels, danger hint, commands wrap at spaces (VM-734)',
  { tag: '@both' },
  async ({ page }, info) => {
    // Two themes x five deep links, each settling after its ~2.5 s highlight: ~30 s alone, the whole default budget
    // (it timed out in 'pnpm e2e -g settings', VM-736 run). A budget of its own, stretched by load like the default.
    test.setTimeout(60_000);
    const w = watch(page);
    const phone = info.project.name === 'phone';
    for (const theme of ['light', 'dark'] as const) {
      await page.goto(`${base()}/`);
      await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
      await page.goto(`${base()}/settings?setting=modes.dev.model`);
      await settle(page);
      const row = page.locator('[data-setting="modes.dev.model"]');
      const help = row.getByRole('button', { name: /^Help: / });
      // The help icon stays on the label's last line, never alone on a line of its own (a long label).
      await page.goto(`${base()}/settings?setting=alternation.test_review_threshold`);
      await settle(page);
      const longHelp = page.locator('[data-setting="alternation.test_review_threshold"]').getByRole('button', {
        name: /^Help: /,
      });
      const [helpMid, lastLineMid] = await longHelp.evaluate((el) => {
        // The label's last word is the help icon's sibling inside its no-wrap group.
        const rects = el.previousElementSibling!.getClientRects();
        const last = rects[rects.length - 1]!;
        const own = el.getBoundingClientRect();
        return [own.top + own.height / 2, last.top + last.height / 2];
      });
      expect(Math.abs(helpMid - lastLineMid)).toBeLessThanOrEqual(6);
      await page.goto(`${base()}/settings?setting=modes.dev.model`);
      await settle(page);
      await help.click();
      const related = row.getByRole('link', { name: 'modes.dev.effort' });
      await expect(related).toHaveAttribute('href', /\?setting=modes\.dev\.effort$/);
      await check(page, w, info, `vm734-help-related-${theme}`);
      // Human option labels: notification channels and the send key.
      await page.goto(`${base()}/settings?setting=notifications.channels`);
      await settle(page);
      const channels = page.locator('[data-setting="notifications.channels"]');
      await expect(channels.getByRole('button', { name: 'Web push' })).toBeVisible();
      await expect(channels.getByText('webpush', { exact: true })).toHaveCount(0);
      await page.goto(`${base()}/settings?setting=ui.send_with`);
      await settle(page);
      await expect(
        page.locator('[data-setting="ui.send_with"]').getByText('Ctrl+Enter', { exact: true }),
      ).toBeVisible();
      await check(page, w, info, `vm734-send-with-${theme}`);
      // Danger zone: the hint is never squeezed beside the select.
      await page.goto(`${base()}/settings?section=security`);
      await settle(page);
      const hint = page.getByText(/Turning a switch on asks for your password/);
      await hint.scrollIntoViewIfNeeded();
      expect((await hint.boundingBox())!.width).toBeGreaterThan(phone ? 280 : 240);
      await check(page, w, info, `vm734-danger-zone-${theme}`);
      // Inline commands wrap only at spaces: no bare text inside a code span but spaces.
      await page.goto(`${base()}/settings?section=diagnostics`);
      await settle(page);
      const loose = await page
        .locator('code.bg-s2')
        .evaluateAll(
          (els) =>
            els.filter((el) =>
              [...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && (n.textContent ?? '').trim() !== ''),
            ).length,
        );
      expect(loose).toBe(0);
      await check(page, w, info, `vm734-diagnostics-${theme}`);
    }
  },
);

test(
  'native checkboxes and radios use the accent colour, not the browser blue (VM-625)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    // Every visible native checkbox/radio: its accent-color must be the theme's --ac (computed, so light and dark differ).
    const offAccent = () =>
      page.evaluate(() => {
        const probe = document.createElement('div');
        probe.style.color = 'var(--ac)';
        document.body.append(probe);
        const ac = getComputedStyle(probe).color;
        probe.remove();
        const boxes = [
          ...document.querySelectorAll<HTMLInputElement>('input[type=checkbox], input[type=radio]'),
        ].filter((e) => e.getClientRects().length > 0);
        return {
          count: boxes.length,
          off: boxes.map((e) => getComputedStyle(e).accentColor).filter((c) => c !== ac),
        };
      });
    for (const theme of ['light', 'dark'] as const) {
      await page.goto(`${base()}/`);
      await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
      // Prompt builder › Allowed actions: the boxes the audit saw in blue.
      await page.goto(`${base()}/projects/shop/settings?section=prompts`);
      await settle(page);
      const res = await offAccent();
      expect(res.count, 'the prompt builder has native checkboxes').toBeGreaterThan(0);
      expect(res.off, `${theme}: checkboxes off the accent`).toEqual([]);
      await check(page, w, info, `vm625-prompts-${theme}`);
    }
  },
);

test(
  'project settings cosmetics: danger zone, risk pills, settings search, MCP names, Skills override (VM-731)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    for (const theme of ['light', 'dark'] as const) {
      await page.goto(`${base()}/`);
      await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);

      // Danger zone: a bold red warning on a 7 % red tint.
      await page.goto(`${base()}/projects/shop/settings?section=danger`);
      await settle(page);
      const card = page.locator('section').filter({ hasText: 'Danger zone (this project)' }).first();
      await expect(card).toBeVisible();
      expect(await card.getAttribute('class')).toContain('_7%');
      const warning = card.locator('p.text-red').first();
      expect(Number(await warning.evaluate((e) => getComputedStyle(e).fontWeight))).toBeGreaterThanOrEqual(600);
      await check(page, w, info, `vm731-danger-${theme}`);

      // Risk pills sit at the same place in every row, whatever the label length.
      await page.goto(`${base()}/projects/shop/settings`);
      await settle(page);
      const offsets: number[] = [];
      for (const mode of ['dev', 'test', 'merge', 'research']) {
        const row = page.locator(`[data-setting="network.${mode}.policy"]`);
        const pill = row.getByText('dangerous', { exact: true });
        await expect(pill).toBeVisible();
        offsets.push((await pill.boundingBox())!.y - (await row.boundingBox())!.y);
      }
      expect(Math.max(...offsets) - Math.min(...offsets), `pill offsets ${offsets.join(', ')}`).toBeLessThan(2);
      await check(page, w, info, `vm731-rows-${theme}`);

      // Settings search: a short placeholder; no 'Advanced · Advanced'.
      const search = page.getByLabel('Search settings');
      await expect(search).toHaveAttribute('placeholder', 'Search settings…');
      await search.fill('Dynamic context budget');
      const results = page.getByRole('list', { name: 'Settings search results' });
      await expect(results.getByText('Dynamic context budget').first()).toBeVisible();
      await expect(results).not.toContainText('Advanced · Advanced');
      await check(page, w, info, `vm731-search-${theme}`);
      await search.fill('');

      // MCP matrix: server names on one line.
      await page.goto(`${base()}/projects/shop/settings?section=mcp`);
      await settle(page);
      const matrix = page.getByRole('table', { name: 'MCP servers per mode' });
      const name = matrix.locator('td span.font-mono', { hasText: 'chrome-devtools' }).first();
      await expect(name).toBeVisible();
      expect((await name.boundingBox())!.height, 'chrome-devtools on one line').toBeLessThan(24);
      await check(page, w, info, `vm731-mcp-${theme}`);

      // Skills: the project's override button does not name the slug.
      await page.goto(`${base()}/projects/shop/settings?section=skills`);
      await settle(page);
      const editor = page.locator('section[aria-label^="Skill "]').first();
      await expect(editor).toBeVisible();
      await expect(editor.getByText(/^Enabled for · Shop$/)).toBeVisible();
      await expect(page.getByText(/Override in shop\b/)).toHaveCount(0);
      await check(page, w, info, `vm731-skills-${theme}`);
    }
  },
);

test(
  'MCP matrix: research can be changed; on phones the matrix shows a scroll cue (VM-404)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const phone = info.project.name === 'phone';
    const table = page.getByRole('table', { name: 'MCP servers per mode' });
    for (const theme of ['light', 'dark'] as const) {
      await page.goto(`${base()}/`);
      await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
      await page.goto(`${base()}/projects/shop/settings?section=mcp`);
      await settle(page);
      await expect(table.locator('th', { hasText: 'research' })).toHaveCount(1);
      const research = table.getByRole('switch', { name: /^context7 in research$/ });
      await expect(research).toHaveCount(1);
      const before = await research.getAttribute('aria-checked');
      if (theme === 'light') {
        // Change it and back: research is saved like any other mode.
        await research.click();
        await expect(research).toHaveAttribute('aria-checked', before === 'true' ? 'false' : 'true');
        await research.click();
        await expect(research).toHaveAttribute('aria-checked', before!);
        // Back to the global list (the seeded master is shared by the worker's tests).
        const researchFoot = table.locator('tfoot td').nth(1 + 3);
        await researchFoot.getByRole('button', { name: 'Reset' }).click();
        await expect(researchFoot.getByRole('button', { name: 'Reset' })).toHaveCount(0);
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

test('setting labels open the explain panel under their row (VM-405)', { tag: '@both' }, async ({ page }, info) => {
  // Several settings pages in two themes: a budget of its own for the page loads (stretched by load; VM-588).
  test.setTimeout(60_000);
  const w = watch(page);
  for (const theme of ['light', 'dark'] as const) {
    for (const [name, path] of [
      ['global', '/settings?section=general'],
      ['project', '/projects/shop/settings'],
      ['registry', '/settings?section=registry'],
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

test(
  "settings about: the master's own memory history over 24 h and 30 d (VM-723)",
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    await page.goto(`${base()}/settings?section=about`);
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
    // The Database card below has a range switch of its own (VM-1137), named apart (VM-1142).
    await page
      .getByRole('radiogroup', { name: 'Master memory history range', exact: true })
      .getByRole('radio', { name: '30d' })
      .click();
    await expect(page.getByRole('img', { name: /^Master( \+ node agent)? heap use, 30d: latest/ })).toBeVisible();
    await check(page, w, info, 'master-history-30d');
    expect(w.problems).toEqual([]);
  },
);

test(
  'settings about: database size, WAL, latency charts, tables, unbounded tables and slow statements (VM-1137)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    await page.goto(`${base()}/settings?section=about`);
    const card = page.getByRole('heading', { name: 'Database', exact: true }).locator('xpath=ancestor::section[1]');
    await expect(card.getByTestId('db-size')).toContainText(/\d+(\.\d)? [KMG]?B/);
    // The title is never cut at 390 px: the range switch wraps below it.
    const title = card.getByRole('heading', { name: 'Database', exact: true });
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
    await expect(card.getByTestId('db-history-write')).toHaveText(/^\d{2} ms$/);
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

test(
  'settings tools: the filter chips never run under the header buttons (VM-356)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const widths = info.project.name === 'phone' ? [390] : [1280, 1440, 900];
    for (const width of widths) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${base()}/settings?section=tools`);
      await settle(page);
      const chips = page.getByRole('group', { name: 'Tool filters' }).getByRole('button');
      await expect(chips.last()).toBeVisible();
      const buttons = [page.getByRole('button', { name: 'Check for updates' })];
      const boxes = await Promise.all(buttons.map((b) => b.boundingBox()));
      for (const chip of await chips.all()) {
        const c = (await chip.boundingBox())!;
        for (const b of boxes) {
          const overlap =
            c.x < b!.x + b!.width && b!.x < c.x + c.width && c.y < b!.y + b!.height && b!.y < c.y + c.height;
          expect(overlap, `${width} px: chip "${await chip.textContent()}" under a header button`).toBe(false);
        }
      }
      await check(page, w, info, `settings-tools-chips-${width}`);
    }
    expect(w.problems).toEqual([]);
  },
);

test(
  'settings all keys: one account-order editor whose text matches the order shown (VM-361)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    await page.goto(`${base()}/settings?section=advanced`);
    await settle(page);
    // The generic row of limits.account_order is gone; the Account order card is its editor.
    await expect(page.getByText('no order — by priority')).toHaveCount(0);
    await expect(page.locator('[data-setting="limits.account_order"]')).toHaveCount(1);
    const card = page.locator('[data-setting="limits.account_order"]');
    await expect(card.getByRole('list', { name: 'Account order' }).getByRole('listitem').first()).toBeVisible();
    const order = await page.evaluate(async () => {
      const c = (await (await fetch('/api/v1/config')).json()) as { data: { limits?: { account_order?: string[] } } };
      return c.data.limits?.account_order ?? [];
    });
    if (order.length === 0) await expect(card).toContainText("No order set: this is the accounts' priority order.");
    else await expect(card).not.toContainText('No order set');
    await card.scrollIntoViewIfNeeded();
    await check(page, w, info, 'settings-account-order');
    mkdirSync(join(SHOTS, info.project.name), { recursive: true });
    await card.screenshot({ path: join(SHOTS, info.project.name, 'settings-account-order-card.png') });
    // A search jump to the key lands on the card.
    await page.goto(`${base()}/settings?section=advanced&setting=limits.account_order`);
    await settle(page);
    await expect(card).toBeInViewport();
    expect(w.problems).toEqual([]);
  },
);

test(
  "Settings › Secrets: the master's generated keys are system secrets with Rotate as the only action (VM-1248)",
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    // The key exists once Web Push was used (generated on first use).
    expect((await page.request.get(`${base()}/api/v1/push/key`)).ok()).toBe(true);
    await page.goto(`${base()}/settings/secrets`);
    await settle(page);
    const row = page.locator('tr', { hasText: 'VIBEM_VAPID_KEYS' }).filter({ visible: true });
    await expect(row).toContainText('system · Web Push keys');
    await expect(row).toContainText('Web Push notifications');
    await expect(row.getByRole('button')).toHaveCount(1);
    await expect(row.getByRole('button', { name: 'Rotate VIBEM_VAPID_KEYS' })).toBeVisible();
    await check(page, w, info, 'vm1248-secrets');
    // The dialog says what rotating does; cancelled here (the worker's master keeps its keys for the other tests).
    await row.getByRole('button', { name: 'Rotate VIBEM_VAPID_KEYS' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('Rotate VIBEM_VAPID_KEYS?');
    await expect(dialog).toContainText('Every device then has to enable notifications again');
    await check(page, w, info, 'vm1248-rotate-dialog');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toHaveCount(0);
    expect(w.problems).toEqual([]);
  },
);

test(
  'Settings › About › Database: biggest tables show whole names, no hidden Growth column on phones (VM-1254)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    await page.goto(`${base()}/settings/about`);
    await settle(page);
    const table = page.getByTestId('db-tables');
    await table.scrollIntoViewIfNeeded();
    const m = await table.evaluate((el) => ({
      overflow: el.parentElement!.scrollWidth - el.parentElement!.clientWidth,
      cut: [...el.querySelectorAll<HTMLElement>('tbody td:first-child')]
        .filter((td) => td.scrollWidth > td.clientWidth + 1)
        .map((td) => td.title),
      rows: el.querySelectorAll('tbody tr').length,
    }));
    expect(m.rows).toBeGreaterThan(0);
    expect(m.cut, 'table names cut').toEqual([]);
    expect(m.overflow, 'the table scrolls sideways').toBeLessThanOrEqual(1);
    if (info.project.name === 'phone') {
      await expect(table.getByRole('columnheader', { name: 'Growth' })).toBeHidden();
      await expect(table.locator('tbody tr').first()).toContainText('growth ');
    } else {
      await expect(table.getByRole('columnheader', { name: 'Growth' })).toBeVisible();
    }
    await check(page, w, info, 'vm1254-db-tables');
    expect(w.problems).toEqual([]);
  },
);

test(
  'settings: time inputs show the whole time in a 12-hour locale, global and project (VM-355)',
  { tag: '@both' },
  async ({ page }, info) => {
    await timeInputsFit(page, info, '');
  },
);

test.describe('24-hour locale', () => {
  test.use({ locale: 'de-DE' });
  test(
    'settings: time inputs show the whole time in a 24-hour locale (VM-355)',
    { tag: '@both' },
    async ({ page }, info) => {
      await timeInputsFit(page, info, '-24h');
      expect(await page.evaluate(() => navigator.language)).toBe('de-DE');
    },
  );
});

test(
  'settings registry: a plain-HTTP registry URL shows the insecure-registries note (VM-291)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const set = (registry: unknown) => page.request.patch(`${base()}/api/v1/config`, { data: { registry } });
    expect((await set({ kind: 'external', url: 'http://10.0.1.5:3000', namespace: 'vibemachine' })).ok()).toBe(true);
    try {
      await page.goto(`${base()}/settings?section=registry`);
      await settle(page);
      const note = page.getByTestId('registry-http-note');
      await expect(note).toContainText('add "10.0.1.5:3000" to "insecure-registries"');
      await check(page, w, info, 'settings-registry-http');
    } finally {
      await set(null);
    }
  },
);

test(
  'settings registry: an invalid typed value stays in its box and blocks Save, naming the field (VM-282)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const set = (registry: unknown) => page.request.patch(`${base()}/api/v1/config`, { data: { registry } });
    const stored = async () =>
      ((await (await page.request.get(`${base()}/api/v1/config`)).json()) as { data: { registry?: unknown } }).data
        .registry as Record<string, unknown> | undefined;
    expect((await set({ kind: 'external', url: 'https://ghcr.io', namespace: 'vm', username: 'pusher' })).ok()).toBe(
      true,
    );
    try {
      await page.goto(`${base()}/settings?section=registry`);
      await settle(page);
      const urlRow = page.locator('[data-setting="registry.url"]');
      const nsRow = page.locator('[data-setting="registry.namespace"]');
      const url = urlRow.getByRole('textbox', { name: 'Registry URL' });
      const ns = nsRow.getByRole('textbox', { name: 'Registry namespace' });
      await url.fill('registry.example.com');
      await ns.fill('очень-длинное');
      const user = page
        .locator('[data-setting="registry.username"]')
        .getByRole('textbox', { name: 'Registry username' });
      await user.fill('robot');
      await user.blur();
      // The typed text stays in its box after the focus moves on, with the schema's message under it.
      await expect(url).toHaveValue('registry.example.com');
      await expect(ns).toHaveValue('очень-длинное');
      await expect(urlRow.getByText('Invalid URL')).toBeVisible();
      await expect(nsRow.getByText('a lower-case registry namespace')).toBeVisible();
      // The Save bar names the field and refuses to save.
      const bar = page.getByTestId('save-bar');
      await expect(bar).toContainText('Registry URL (registry.url) is not valid: Invalid URL (+1 more)');
      await expect(bar.getByRole('button', { name: 'Save' })).toBeDisabled();
      // The viewport with the Save bar first: check() lets #main grow for its full-page shot.
      await page.screenshot({ path: join(SHOTS, info.project.name, 'settings-registry-invalid-bar.png') });
      await check(page, w, info, 'settings-registry-invalid');
      expect((await stored())?.username).toBe('pusher');
      // Fixed and undone: Save stores the username and the fixed URL.
      await url.fill('https://registry.example.com');
      await nsRow.getByRole('button', { name: 'Undo' }).click();
      await expect(bar).toContainText('2 unsaved changes');
      await bar.getByRole('button', { name: 'Save' }).click();
      await expect(bar).toHaveCount(0);
      const after = await stored();
      expect(after).toMatchObject({ url: 'https://registry.example.com', namespace: 'vm', username: 'robot' });
    } finally {
      await set(null);
    }
  },
);

test(
  'settings: dangling references show as missing with Remove and a fix link, global and project (VM-235)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const setGlobal = (registry: unknown) => page.request.patch(`${base()}/api/v1/config`, { data: { registry } });
    const setShop = (registry: unknown) =>
      page.request.patch(`${base()}/api/v1/projects/shop/config`, { data: { registry } });
    // Unknown secret names are saved with a warning (onUnknown: warn); GET /config/check reports them.
    expect(
      (
        await setGlobal({
          kind: 'external',
          url: 'https://registry.example.com',
          namespace: 'vm',
          username: 'puller',
          secret: 'REGISTRY_TOKEN_GONE',
        })
      ).ok(),
    ).toBe(true);
    expect((await setShop({ pull_secret: 'SHOP_PULL_TOKEN_GONE' })).ok()).toBe(true);
    try {
      await page.goto(`${base()}/settings?setting=registry.secret`);
      await settle(page);
      const row = page.locator('[data-setting="registry.secret"]');
      const list = row.getByRole('list', { name: 'Missing references' });
      await expect(list).toContainText('missing secret');
      await expect(list).toContainText('REGISTRY_TOKEN_GONE');
      await expect(list.getByRole('link', { name: 'Add secret' })).toHaveAttribute('href', '/settings/secrets');
      await row.scrollIntoViewIfNeeded();
      await row.screenshot({ path: join(SHOTS, info.project.name, 'settings-dangling-row.png') });
      // Remove stages the setting without the name: the row shows as edited and the list goes away.
      await list.getByRole('button', { name: 'Remove REGISTRY_TOKEN_GONE' }).click();
      await expect(row.getByRole('list', { name: 'Missing references' })).toHaveCount(0);
      await expect(row.getByRole('button', { name: 'Undo' })).toBeVisible();
      await check(page, w, info, 'settings-dangling-global');
      // The project page shows the project's own dangling names only.
      await page.goto(`${base()}/projects/shop/settings?setting=registry.pull_secret`);
      await settle(page);
      const pull = page.locator('[data-setting="registry.pull_secret"]');
      await expect(pull.getByRole('list', { name: 'Missing references' })).toContainText('SHOP_PULL_TOKEN_GONE');
      await expect(
        page.locator('[data-setting="registry.secret"]').getByRole('list', { name: 'Missing references' }),
      ).toHaveCount(0);
      await check(page, w, info, 'settings-dangling-project');
    } finally {
      await setShop(null);
      await setGlobal(null);
    }
  },
);

test(
  'settings registry: Node images card — not configured, every state, Build on a node (task VM-279)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    // Kind none (the default is the built-in registry since VM-292): the card explains it.
    const setRegistry = (registry: unknown) => page.request.patch(`${base()}/api/v1/config`, { data: { registry } });
    expect((await setRegistry({ kind: 'none' })).ok()).toBe(true);
    const card = page.locator('section', { hasText: 'Node images' }).filter({ hasText: 'per architecture' });
    try {
      await page.goto(`${base()}/settings?section=registry`);
      await settle(page);
      await expect(card.getByText(/Needs a usable registry \(see Container registry above\)/)).toBeVisible();
      await card.scrollIntoViewIfNeeded();
      await card.screenshot({ path: join(SHOTS, info.project.name, 'registry-node-images-none-card.png') });
    } finally {
      await setRegistry(null);
    }

    // A configured registry (fixture): every state; the seeded node (arm64) is a build candidate once it is current.
    const nodes = await api<{ items: (Item & { name: string })[] }>(page, '/nodes');
    const pi = nodes.items[0]!;
    await page.route('**/api/v1/nodes?*', async (r) => {
      const res = await r.fetch();
      const body = (await res.json()) as {
        items: { status: string; last_heartbeat: { at: string; system: { vibem: { protocol: number } } } }[];
      };
      for (const n of body.items) {
        n.status = 'ready';
        n.last_heartbeat.at = new Date().toISOString();
        n.last_heartbeat.system.vibem.protocol = 30;
      }
      await r.fulfill({ response: res, json: body });
    });
    const repo = 'gitea.example.com/vibemachine-hq/vibemachine';
    const none = { digest: null, size_bytes: null, error: null, built_on: null, built_at: null, job: null, nodes: [] };
    const job = (id: string, status: string, error: string | null) => ({
      id,
      status,
      node_id: 'N9',
      node_name: 'steam-deck-in-the-living-room',
      created_at: new Date().toISOString(),
      ended_at: status === 'running' ? null : new Date().toISOString(),
      error,
    });
    await page.route('**/api/v1/registry/node-images', (r) =>
      r.fulfill({
        json: {
          configured: true,
          reason: null,
          message: null,
          version: '0.5.0',
          repository: repo,
          manifest: { image: `${repo}:0.5.0`, state: 'missing', error: null },
          arches: [
            {
              ...none,
              arch: 'amd64',
              image: `${repo}:0.5.0-amd64`,
              state: 'failed',
              job: job(
                '01JOB0000000000000000FAIL1',
                'failed',
                'build_failed: RUN pnpm --filter @vibem/web build exited 1',
              ),
              nodes: [{ id: 'N9', name: 'steam-deck-in-the-living-room' }],
            },
            {
              ...none,
              arch: 'arm64',
              image: `${repo}:0.5.0-arm64`,
              state: 'missing',
              nodes: [{ id: pi.id, name: pi.name }],
            },
            {
              ...none,
              arch: 'riscv64',
              image: `${repo}:0.5.0-riscv64`,
              state: 'building',
              job: job('01JOB0000000000000000BUILD', 'running', null),
            },
            {
              ...none,
              arch: 'ppc64le',
              image: `${repo}:0.5.0-ppc64le`,
              state: 'current',
              digest: `sha256:3f9a${'0'.repeat(56)}d07e`,
              size_bytes: 412_000_000,
              built_on: 'power-box',
              built_at: new Date(Date.now() - 2 * 86_400_000).toISOString(),
            },
            {
              // Only the moving alias of another build (VM-533): never current.
              ...none,
              arch: 'arm',
              image: `${repo}:0.5.0-arm`,
              state: 'older',
              commit: 'b21eccb8',
              digest: `sha256:b21e${'0'.repeat(56)}ccb8`,
              size_bytes: 398_000_000,
              built_on: 'old-board',
            },
            {
              ...none,
              arch: 's390x',
              image: null,
              state: 'unknown',
              error: 'gitea.example.com is not reachable: ETIMEDOUT',
            },
          ],
        },
      }),
    );
    await page.reload();
    await settle(page);
    await expect(card.getByText('failed', { exact: true }).filter({ visible: true })).toBeVisible();
    await expect(card.getByText('No amd64 node has joined.').filter({ visible: true }).first()).toBeVisible();
    await expect(card.getByText('older build (b21eccb8)').filter({ visible: true })).toBeVisible();
    const build = card.getByRole('button', { name: `Build on ${pi.name}` }).filter({ visible: true });
    await expect(build).toBeEnabled();
    await card.scrollIntoViewIfNeeded();
    await check(page, w, info, 'registry-node-images');
    await card.screenshot({ path: join(SHOTS, info.project.name, 'registry-node-images-card.png') });
    // The seeded master has no build context: the 409 shows under the button.
    await build.click();
    await expect(card.getByText(/no build context/).filter({ visible: true })).toBeVisible();
    await card.screenshot({ path: join(SHOTS, info.project.name, 'registry-node-images-error-card.png') });

    // Run images (VM-314): the master's vibemachine-run tag per architecture, a missing one builds on a node of it.
    const runRepo = 'gitea.example.com/vibemachine-hq/vibemachine-run';
    const runCard = page.locator('section', { hasText: 'Run images' }).filter({ hasText: 'Nodes pull it' });
    await page.route('**/api/v1/registry/node-images?target=run', (r) =>
      r.fulfill({
        json: {
          configured: true,
          kind: 'builtin',
          reason: null,
          message: null,
          version: 'prod-3f9a2c1d0e7b',
          repository: runRepo,
          manifest: { image: `${runRepo}:prod-3f9a2c1d0e7b`, state: 'missing', error: null },
          arches: [
            {
              ...none,
              arch: 'amd64',
              image: `${runRepo}:prod-3f9a2c1d0e7b-amd64`,
              state: 'missing',
              nodes: [{ id: 'N9', name: 'steam-deck-in-the-living-room' }],
            },
            {
              ...none,
              arch: 'arm64',
              image: `${runRepo}:prod-3f9a2c1d0e7b-arm64`,
              state: 'current',
              digest: `sha256:9c1e${'0'.repeat(56)}aa01`,
              size_bytes: 1_310_000_000,
              built_on: pi.name,
              built_at: new Date(Date.now() - 3_600_000).toISOString(),
              nodes: [{ id: pi.id, name: pi.name }],
            },
          ],
        },
      }),
    );
    await page.reload();
    await settle(page);
    await expect(runCard.getByText('vibemachine-run:prod-3f9a2c1d0e7b').first()).toBeVisible();
    await expect(runCard.getByText('current', { exact: true }).filter({ visible: true })).toBeVisible();
    // The owner's build line is for node images only.
    await expect(runCard.getByRole('button', { name: 'Build on a machine…' })).toHaveCount(0);
    await runCard.scrollIntoViewIfNeeded();
    await check(page, w, info, 'registry-run-images');
    await runCard.screenshot({ path: join(SHOTS, info.project.name, 'registry-run-images-card.png') });
  },
);

test(
  'settings registry: Usage and cleanup — usage per project, last cleanup, Prune with the preview (task VM-318)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    // Kind none (the default is the built-in registry since VM-292): the card explains it.
    const setRegistry = (registry: unknown) => page.request.patch(`${base()}/api/v1/config`, { data: { registry } });
    expect((await setRegistry({ kind: 'none' })).ok()).toBe(true);
    const card = page.locator('section', { hasText: 'Usage and cleanup' });
    try {
      await page.goto(`${base()}/settings?section=registry`);
      await settle(page);
      await expect(card.getByText(/Needs a usable registry \(see Container registry above\)/)).toBeVisible();
      await card.scrollIntoViewIfNeeded();
      await card.screenshot({ path: join(SHOTS, info.project.name, 'registry-usage-none-card.png') });
    } finally {
      await setRegistry(null);
    }

    // A configured registry (fixture): a long list with long and non-Latin names, a failed last cleanup.
    const names = [
      'Shop',
      'Sync Music',
      'Квартирна бухгалтерія',
      'Garden sensors firmware build (ESP32 and the long name of the project)',
      'Сімейний бюджет — довга назва проєкту для перевірки переносу',
      ...Array.from({ length: 11 }, (_, i) => `Project ${i + 1}`),
    ];
    const projects = names.map((name, i) => ({
      project_id: `01P${String(i).padStart(23, '0')}`,
      slug: i === 0 ? 'shop' : `p-${i}`,
      name,
      registry: 'gitea.example.com',
      images: 1 + (i % 3),
      versions: 2 + (i % 4),
      size_bytes: (20 - i) * 110_000_000,
      beyond_policy: i % 4 === 3 ? 1 : 0,
      beyond_policy_bytes: i % 4 === 3 ? 90_000_000 : 0,
    }));
    await page.route('**/api/v1/registry/usage*', (r) =>
      r.fulfill({
        json: {
          configured: true,
          reason: null,
          message: null,
          keep: 2,
          projects,
          total_bytes: projects.reduce((s, p) => s + p.size_bytes, 0),
          checked_at: new Date(Date.now() - 8 * 60_000).toISOString(),
          error: null,
          last_cleanup: {
            id: '01JOB0000000000000000CLEAN',
            status: 'failed',
            created_at: new Date().toISOString(),
            ended_at: new Date().toISOString(),
            error: 'the registry could not be listed: 401 from the registry, the token was refused',
            deleted: null,
            freed_bytes: null,
          },
        },
      }),
    );
    const preview = (keep: number) =>
      Array.from({ length: keep === 1 ? 7 : 16 }, (_, i) => ({
        repository: `vibemachine-hq/${i % 2 ? 'shop' : 'p-4'}-run`,
        digest: `sha256:${String(i).padStart(64, 'a')}`,
        tags: [`k${i}`, ...(i === 0 ? ['latest'] : [])],
        size_bytes: 120_000_000 + i,
        created: new Date(Date.now() - (i + 1) * 86_400_000).toISOString(),
      }));
    const posts: unknown[] = [];
    await page.route('**/api/v1/registry/cleanup', async (r) => {
      const body = r.request().postDataJSON() as { keep?: number; confirm_prune?: boolean };
      posts.push(body);
      if ((body.keep ?? 2) < 2 && !body.confirm_prune) {
        const pv = preview(body.keep!);
        return r.fulfill({
          status: 409,
          json: {
            error: {
              code: 'conflict',
              message: 'keeping fewer deletes versions; confirm to delete',
              details: {
                reason: 'confirmation_required',
                keep: body.keep,
                versions: pv.length,
                bytes: pv.reduce((s, v) => s + v.size_bytes, 0),
                preview: pv,
              },
            },
          },
        });
      }
      return r.fulfill({
        status: 202,
        json: {
          job_id: '01JOB0000000000000000PRUNE',
          job: { id: '01JOB0000000000000000PRUNE', kind: 'registry.cleanup' },
        },
      });
    });
    await page.reload();
    await settle(page);
    await expect(card.getByText(/16 projects · \d+ images · \d+ versions/)).toBeVisible();
    await expect(card.getByText(/401 from the registry, the token was refused · nothing deleted/)).toBeVisible();
    await expect(card.getByText('Квартирна бухгалтерія').filter({ visible: true })).toBeVisible();
    const p11 = card.getByRole('link', { name: 'Project 11', exact: true }).filter({ visible: true });
    await expect(p11).toHaveCount(0);
    await card.getByRole('button', { name: 'Show all 16' }).click();
    await expect(p11).toBeVisible();
    await card.scrollIntoViewIfNeeded();
    await check(page, w, info, 'registry-usage');
    await card.screenshot({ path: join(SHOTS, info.project.name, 'registry-usage-card.png') });

    // Prune: the preview first, nothing deleted until the danger button.
    await card.getByRole('button', { name: 'Prune…' }).click();
    const dialog = page.getByRole('dialog', { name: 'Prune registry beyond the policy' });
    await expect(dialog.getByText('7 versions · frees ≈')).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Delete 7 versions' })).toBeEnabled();
    await check(page, w, info, 'registry-prune-preview');
    await dialog.getByRole('radio', { name: 'Nothing' }).click();
    await expect(dialog.getByRole('button', { name: 'Delete 16 versions' })).toBeEnabled();
    expect(posts.every((p) => !(p as { confirm_prune?: boolean }).confirm_prune)).toBe(true);
    await dialog.getByRole('button', { name: 'Delete 16 versions' }).click();
    await expect(dialog.getByRole('link', { name: 'Prune queued — open job' })).toBeVisible();
    expect(posts.at(-1)).toEqual({ keep: 0, confirm_prune: true });
    await check(page, w, info, 'registry-prune-queued');
    await dialog.getByRole('button', { name: 'Close' }).last().click();
  },
);

test(
  'settings security: Danger zone — allow_all with its own warning, on with time left and the banner, off (VM-264)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    await page.goto(`${base()}/settings?section=security`);
    await settle(page);
    const row = page.getByRole('listitem').filter({ hasText: 'controllers.allow_all' });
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
    await expect(page.getByRole('listitem').filter({ hasText: 'controllers.allow_all' })).not.toContainText('min left');
    expect(w.problems).toEqual([]);
  },
);

test(
  'project settings danger zone: a globally-on switch shows as inherited, its project toggle disabled (VM-621)',
  { tag: '@both' },
  async ({ page }, info) => {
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
      const row = card.getByRole('listitem').filter({ hasText: 'controllers.allow_approvals' });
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
      const global = page.getByRole('listitem').filter({ hasText: 'controllers.allow_approvals' });
      await expect(global).toContainText(/on · (1 h 00|59) min left/);
      await expect(global.getByRole('switch', { name: 'Controllers may approve gated actions' })).toBeEnabled();
    } finally {
      await page.request.post(`${base()}/api/v1/config/danger`, { data: { switch: 'allow_approvals', on: false } });
    }
    expect(w.problems).toEqual([]);
  },
);

test(
  'settings security: danger mode — its own warning, duration and host, the banner and chat strip with Stop now (VM-471)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    await page.goto(`${base()}/settings?section=security`);
    await settle(page);
    const row = page.getByRole('listitem').filter({ hasText: 'controllers.danger_mode' });
    await expect(row).toContainText('Danger mode: the global controller acts as you');
    await row.getByRole('switch', { name: 'Danger mode: the global controller acts as you' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('Danger mode hands the global controller your host');
    await expect(dialog.getByLabel('Danger mode duration')).toHaveValue('120');
    await expect(dialog.getByLabel('Danger mode host')).toHaveValue('');
    await check(page, w, info, 'danger-mode-dialog');
    await dialog.getByLabel(/password/i).fill('e2e-owner-password');
    await dialog.getByRole('button', { name: /turn on/i }).click();
    try {
      await expect(row).toContainText(/on · (2 h 00|1 h 59) min left/);
      const banner = page
        .getByRole('alert')
        .filter({ hasText: 'Danger mode: the global controller acts as you on the host' });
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

test(
  'settings: the host setup script field — multi-line, dangerous, readable on phones (VM-33)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    await page.goto(`${base()}/settings?setting=host_setup`);
    await settle(page);
    const row = page.locator('[data-setting="host_setup"]');
    await expect(row).toBeVisible();
    await expect(row).toContainText('Host setup script');
    await expect(row).toContainText('dangerous');
    await row.screenshot({ path: join(SHOTS, info.project.name, 'settings-host-setup.png') });
    await check(page, w, info, 'settings-host-setup-page');
  },
);

test(
  'settings: test sessions beside dev — owner-only switch, default off (VM-183)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    await page.goto(`${base()}/settings?setting=parallel.concurrent_test`);
    await settle(page);
    const row = page.locator('[data-setting="parallel.concurrent_test"]');
    await expect(row).toBeVisible();
    await expect(row).toContainText('Test sessions beside dev');
    await expect(row.getByRole('switch')).not.toBeChecked();
    await row.screenshot({ path: join(SHOTS, info.project.name, 'settings-concurrent-test.png') });
    await check(page, w, info, 'settings-concurrent-test-page');
  },
);

test(
  'settings: parallel test sessions — owner-only slider, default 1 (VM-333)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    await page.goto(`${base()}/settings?setting=parallel.max_test_sessions`);
    await settle(page);
    const row = page.locator('[data-setting="parallel.max_test_sessions"]');
    await expect(row).toBeVisible();
    await expect(row).toContainText('Parallel test sessions');
    await expect(row.getByRole('slider')).toHaveValue('1');
    await row.screenshot({ path: join(SHOTS, info.project.name, 'settings-max-test-sessions.png') });
    await check(page, w, info, 'settings-max-test-sessions-page');
  },
);

test(
  'project settings: the host root setup field sits in Safety next to the host setup script (VM-35)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    await page.goto(`${base()}/projects/shop/settings?setting=host_root_setup`);
    await settle(page);
    const row = page.locator('[data-setting="host_root_setup"]');
    await expect(row).toBeInViewport();
    await expect(row).toContainText('Host root setup script');
    await expect(row).toContainText('dangerous');
    const section = page.getByRole('region', { name: 'Safety and isolation' });
    await expect(section.locator('[data-setting="host_setup"]')).toBeVisible();
    await expect(section.locator('[data-setting="host_root_setup"]')).toBeVisible();
    await row.screenshot({ path: join(SHOTS, info.project.name, 'settings-host-root-setup.png') });
    await check(page, w, info, 'settings-host-root-setup-page');
  },
);

test(
  'settings: approvals from notifications — switch, per-channel override, warning (task 488)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    await page.goto(`${base()}/settings?section=notifications`);
    await settle(page);
    const card = page
      .locator('section, div')
      .filter({ has: page.getByText('Approvals from notifications', { exact: true }) })
      .last();
    const note = page.getByRole('note').filter({ hasText: 'can answer approvals' });
    // Slack answers approvals too since VM-840 (VM-1199).
    await expect(note).toContainText('Web push, Telegram, ntfy, Slack can answer approvals');
    await card.getByRole('radiogroup', { name: 'Approvals from Telegram' }).getByRole('radio', { name: 'Off' }).click();
    await expect(note).toContainText('Web push, ntfy, Slack can answer approvals');
    await card.getByRole('switch', { name: 'Approve or reject from a notification' }).click();
    await expect(note).toHaveCount(0);
    await expect(
      page.getByText('Approvals are answered in VibeMachine only; notifications link to them.'),
    ).toBeVisible();
    await check(page, w, info, 'settings-notifications-approvals');
    expect(w.problems).toEqual([]);
  },
);

test(
  'settings: add a secret in the dialog, see it in the table, delete it (task 386)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const name = `E2E_${info.project.name.toUpperCase()}_TOKEN`;
    await page.goto(`${base()}/settings?section=secrets`);
    await settle(page);
    await page.getByRole('button', { name: 'Add secret' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Secret name').fill(name);
    await dialog.getByLabel('Secret value').fill('not-a-real-secret');
    await dialog.getByLabel('Add a project').selectOption({ label: 'shop' });
    await dialog.getByRole('button', { name: 'Save secret' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole('cell', { name, exact: true })).toBeVisible();
    await check(page, w, info, 'settings-secrets-filled');
    await page.getByRole('button', { name: `Delete ${name}` }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
    await expect(page.getByRole('cell', { name, exact: true })).toHaveCount(0);
  },
);

test(
  'settings: Basic shows few settings, Advanced the rest, a preset stages its values, help (tasks 547, 548)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    await page.goto(`${base()}/settings`);
    await settle(page);
    const rows = page.locator('[data-setting]');
    const basic = await rows.count();
    expect(basic).toBeGreaterThan(5);
    expect(basic).toBeLessThan(40);
    await expect(page.locator('[data-setting="stall.cooldown_minutes"]')).toHaveCount(0);
    await check(page, w, info, 'settings-general-basic');
    // A preset stages its values; the slider follows; Discard drops them (nothing is saved by this test).
    await page.getByRole('radiogroup', { name: 'Preset' }).getByRole('radio', { name: 'Thorough' }).click();
    await expect(page.getByText('2 unsaved changes')).toBeVisible();
    await expect(page.getByRole('spinbutton', { name: 'Test when this many tasks wait in review' })).toHaveValue('3');
    await page.getByRole('button', { name: 'Discard' }).click();
    await page.getByRole('radiogroup', { name: 'Settings shown' }).getByRole('radio', { name: 'Advanced' }).click();
    await expect(page).toHaveURL(/advanced=1/);
    await expect(page.locator('[data-setting="stall.cooldown_minutes"]')).toHaveCount(1);
    expect(await rows.count()).toBeGreaterThan(basic * 3);
    // Help opens the description and the default.
    await page.getByRole('button', { name: 'Help: Stall cooldown' }).click();
    await expect(page.locator('[data-setting="stall.cooldown_minutes"] section')).toContainText('Default');
    await check(page, w, info, 'settings-general-advanced');
  },
);

test(
  'settings: the Daily budget switch turns on with a USD amount, saves, and off saves null (task 558)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    await page.goto(`${base()}/settings`);
    await settle(page);
    const row = page.locator('[data-setting="budget.daily_usd"]');
    const toggle = row.getByRole('switch', { name: 'Daily budget: set' });
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
    await expect(row.getByRole('spinbutton', { name: 'Daily budget' })).toHaveValue('10');
    await expect(row).toContainText('USD');
    await expect(row.getByText(/Too small/)).toHaveCount(0);
    await check(page, w, info, 'settings-budget-on');
    const saved = (v: unknown) =>
      expect
        .poll(async () =>
          page.evaluate(async () => {
            const c = (await (await fetch('/api/v1/config')).json()) as { data: { budget?: { daily_usd?: unknown } } };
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
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await saved(null);
  },
);

test(
  "Git providers count only the owner's projects, not the internal global-controller one (VM-421)",
  { tag: '@both' },
  async ({ page }, info) => {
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
    for (const theme of ['light', 'dark'] as const) {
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

test(
  'settings search: test cadence on the platform and in a project, jump with highlight; project search scoped (task 549, VM-1020)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const results = page.getByRole('list', { name: 'Settings search results' });
    const row = page.locator('[data-setting="alternation.test_max_hours"]');
    // /settings/git redirects to Integrations, which has no settings search (VM-1038, VM-1091).
    await page.goto(`${base()}/settings/general`);
    await settle(page);
    await page.getByLabel('Search settings').fill('test');
    await expect(results).toContainText('Test when this many tasks wait in review');
    await check(page, w, info, 'settings-search');
    await page.getByLabel('Search settings').fill('test at least');
    await results.getByRole('link', { name: 'Open' }).first().click();
    await expect(page).toHaveURL(/setting=alternation\.test_max_hours/);
    await expect(row).toBeInViewport();
    await expect(row).toHaveClass(/vm-flash/);
    await page.goto(`${base()}/projects/shop/settings?section=secrets`);
    await settle(page);
    await page.getByLabel('Search settings').fill('test at least');
    await expect(results).toContainText('Testing and merging cadence');
    // Only this project's settings (VM-1020): each key says where its value comes from, one Open link, no Platform.
    await expect(results.getByTestId('settings-search-source').first()).toHaveText(/^(inherited|set here)$/);
    await expect(results.getByRole('link', { name: 'Platform' })).toHaveCount(0);
    await results.getByRole('link', { name: 'Open', exact: true }).first().click();
    await expect(page).toHaveURL(/projects\/shop\/settings\?setting=alternation\.test_max_hours/);
    await expect(row).toBeInViewport();
    await expect(row).toHaveClass(/vm-flash/);
    // A platform-only section is not found in a project; the link takes the query to the platform's search.
    await page.getByLabel('Search settings').fill('telegram');
    // The project's notification keys are found; the platform's Notifications section is not.
    await expect(results).toContainText('notifications.telegram.chat_id');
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

test(
  'danger mode workspace keys are editable in Settings; the switches stay read-only (VM-561)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const save = async () => {
      await expect(page.getByText('1 unsaved change')).toBeVisible();
      await page.getByRole('button', { name: 'Save', exact: true }).last().click();
      await expect(page.getByText('1 unsaved change')).toHaveCount(0);
    };
    for (const theme of ['light', 'dark'] as const) {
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

test(
  'model picker: search, custom id with a warning, saved; New chat lists the chosen provider (task 560)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    await page.goto(`${base()}/settings`);
    await settle(page);
    const row = page.locator('[data-setting="modes.test.model"]');
    const box = row.getByRole('combobox', { name: 'Model (test runs)' });
    await box.click();
    const list = row.getByRole('listbox');
    // Opening lists every model of the provider, the current one marked.
    await expect(list.getByRole('option')).toHaveCount(4);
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
              data: { modes?: { test?: { model?: unknown } } };
            };
            return c.data.modes?.test?.model ?? null;
          }),
        )
        .toBe(v);
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await saved('claude-sonnet-6-preview');
    // Back to the catalog model with the keyboard: search, Enter picks the first match.
    await box.fill('sonnet');
    await box.press('Enter');
    await expect(box).toHaveValue('claude-sonnet-5-5');
    await expect(row).toContainText('Claude Sonnet 5.5');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await saved('claude-sonnet-5-5');

    // The New chat dialog uses the same picker, limited to the chosen provider.
    await page.goto(`${base()}/projects/shop/chats`);
    await settle(page);
    await page.getByRole('button', { name: 'New chat' }).first().click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('radio', { name: 'Codex' }).click();
    const model = dialog.getByRole('combobox', { name: 'Model' });
    await model.click();
    await expect(dialog.getByRole('listbox').getByRole('option')).toHaveText([/gpt-6-luna/, /gpt-5\.5/]);
    await dialog.getByRole('option', { name: /gpt-5\.5/ }).click();
    await expect(model).toHaveValue('gpt-5.5');
    expect(w.problems, 'model picker: errors').toEqual([]);
  },
);

test(
  'rename an account and a git provider inline; the pool order and the old names follow (VM-46)',
  { tag: '@both' },
  async ({ page }, info) => {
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
    // Account: rename from the row's pencil (the Edit dialog, VM-348), then back (other screens use the seeded name).
    await page.goto(`${base()}/accounts`);
    await settle(page);
    await page.getByRole('button', { name: 'Edit claude-max' }).first().click();
    const dialog = page.getByRole('dialog');
    const input = dialog.getByRole('textbox', { name: 'Name' });
    await input.fill('codex-pi');
    await expect(dialog.getByText('Another account has this name.')).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Save' })).toBeDisabled();
    await input.fill(`claude-renamed-${tag}`);
    await check(page, w, info, 'account-rename');
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole('button', { name: `Edit claude-renamed-${tag}` }).first()).toBeVisible();
    const order = await page.evaluate(async () => {
      const c = (await (await fetch('/api/v1/config')).json()) as { data: { limits?: { account_order?: string[] } } };
      return c.data.limits?.account_order ?? null;
    });
    if (order) expect(order).not.toContain('claude-max');
    const old = await page.evaluate(
      async () => (await (await fetch('/api/v1/accounts/claude-max')).json()) as { name: string },
    );
    expect(old).toMatchObject({ name: `claude-renamed-${tag}` });
    await page
      .getByRole('button', { name: `Edit claude-renamed-${tag}` })
      .first()
      .click();
    await page.getByRole('dialog').getByRole('textbox', { name: 'Name' }).fill('claude-max');
    await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
    await expect(page.getByRole('button', { name: 'Edit claude-max' }).first()).toBeVisible();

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
    await expect(edit).toHaveCount(0);
    await expect(page.getByRole('button', { name: `Edit gitea-home-${tag}` })).toBeVisible();
    await expect(page.getByRole('button', { name: `Edit home-gitea-${tag}` })).toHaveCount(0);
    const removed = await post(`/git/providers/gitea-home-${tag}?delete_secret=true`, undefined, 'DELETE');
    expect(removed.status).toBe(200);
    expect(w.problems, 'rename: errors').toEqual([]);
  },
);

test(
  'rename a vault secret (its users follow) and an API token from Settings (VM-105)',
  { tag: '@both' },
  async ({ page }, info) => {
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
  },
);

test(
  'model picker in policy rules, provider profiles and a task’s model override (VM-100)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const config = () =>
      page.evaluate(async () => {
        const c = (await (await fetch('/api/v1/config')).json()) as {
          data: {
            model_policy?: { rules?: { set: { model?: string } }[]; providers?: Record<string, { model: string }> };
          };
        };
        return c.data.model_policy ?? null;
      });
    await page.goto(`${base()}/settings?setting=model_policy.rules`);
    await settle(page);
    const rules = page.locator('[data-setting="model_policy.rules"]');
    await expect(rules).toBeInViewport();
    const model = rules.getByRole('combobox', { name: 'Model policy rules 2: model' });
    await expect(model).toHaveValue('claude-opus-5-5');
    await model.fill('son');
    await expect(rules.getByRole('option', { name: /claude-sonnet-5-5/ })).toBeVisible();
    await model.press('Enter');
    await expect(model).toHaveValue('claude-sonnet-5-5');
    const profile = page.locator('[data-setting="model_policy.providers.codex.model"]');
    const codex = profile.getByRole('combobox', { name: 'Model when switching to codex' });
    await expect(codex).toHaveValue('gpt-6-luna');
    await codex.click();
    // Only Codex models: the provider is the key.
    await expect(profile.getByRole('option', { name: /claude/ })).toHaveCount(0);
    await codex.fill('gpt-5.5');
    await codex.press('Enter');
    await check(page, w, info, 'settings-policy-models');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect.poll(async () => (await config())?.rules?.[1]?.set.model).toBe('claude-sonnet-5-5');
    expect((await config())?.providers?.codex?.model).toBe('gpt-5.5');
    // Back to the defaults (other screens show them).
    const reset = await page.evaluate(async () => {
      const r = await fetch('/api/v1/config', {
        method: 'PATCH',
        headers: { 'content-type': 'application/merge-patch+json' },
        body: JSON.stringify({ model_policy: null }),
      });
      return r.status;
    });
    expect(reset).toBe(200);

    // A task's model override: the drawer's field, the same picker per work mode.
    await page.goto(`${base()}/projects/shop/board`);
    await settle(page);
    await page.getByText('Cart badge shows stale count after login').first().click();
    const drawer = page.locator('[aria-label="Task details"]').first();
    await drawer.getByRole('button', { name: 'Edit the model override' }).click();
    const dialog = page.getByRole('dialog').filter({ hasText: 'Dev runs' });
    const dev = dialog.getByRole('combobox', { name: 'Model for dev runs' });
    await dev.fill('opus');
    await dev.press('Enter');
    await expect(dev).toHaveValue('claude-opus-5-5');
    await check(page, w, info, 'task-model-override');
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(drawer).toContainText('claude-opus-5-5');
    // Clear it again.
    await drawer.getByRole('button', { name: 'Edit the model override' }).click();
    const devAgain = page.getByRole('dialog').getByRole('combobox', { name: 'Model for dev runs' });
    await devAgain.fill('');
    await devAgain.press('Escape'); // the open list would cover Save
    await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
    await expect(drawer).toContainText("none — the mode's model");
    expect(w.problems, 'policy models: errors').toEqual([]);
  },
);

// Settings › Diagnostics and the node page's self-test card (task VM-123). The self-test is mocked: a real run on
// the shared seeded master would raise inbox items other screens count.
test(
  'diagnostics: empty, Run now, failing checks with long fixes and non-Latin names; node card',
  { tag: '@both' },
  async ({ page }, info) => {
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
    await expect(page.getByText(`${node.name} is offline`, { exact: false })).toBeVisible();
    // The last heartbeat is relative with the local time on hover, never a raw ISO timestamp (VM-547).
    const beat = page.locator('main time[datetime="2026-11-29T08:00:00.000Z"]');
    await expect(beat).toHaveText(/\d+ d ago/);
    await expect(beat).toHaveAttribute('title', /2026/);
    expect(await page.locator('main').innerText()).not.toMatch(/\d{4}-\d\d-\d\dT\d\d:/);
    await expect(page.getByRole('button', { name: 'Diagnose with controller' })).toBeVisible();
    await check(page, w, info, 'node-detail-self-test');
  },
);

test(
  'diagnostics git proxy card (VM-857): idle from the real master, busy with long and non-Latin names, error',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    // The seeded master's own proxy: nothing running yet.
    await page.goto(`${base()}/settings/diagnostics`);
    const card = page.locator('section', { has: page.getByRole('heading', { name: 'Git proxy' }) });
    await expect(card).toBeVisible();
    await expect(card.getByText('free slots')).toBeVisible();
    await expect(card.getByText('0 / 4', { exact: true })).toBeVisible();
    await expect(card.getByText('0 / 50', { exact: true })).toBeVisible();
    await check(page, w, info, 'settings-diagnostics-git-proxy-idle');
    const now = Date.now();
    const op = (
      id: number,
      state: 'active' | 'queued',
      project: string,
      repo: string,
      seconds: number,
      service = 'upload-pack',
    ) => ({
      id,
      run_id: `01JRUN00000000000000000${String(id).padStart(3, '0')}`,
      project,
      repo,
      service,
      state,
      since: new Date(now - seconds * 1000).toISOString(),
      seconds,
      bytes_down: state === 'active' ? id * 7_340_032 : 0,
      bytes_up: state === 'active' ? 2048 : 0,
    });
    const busy = {
      limits: { max_active: 4, max_queued: 50, queue_wait_s: 600, op_timeout_min: 30 },
      active: 4,
      queued: 3,
      peak_active: 4,
      peak_queued: 6,
      wait_ms: { last: 4200, max: 95_000 },
      bytes_down: 1_932_735_283,
      bytes_up: 5_242_880,
      totals: {
        served: 1284,
        errors: 2,
        queued: 77,
        rejected_full: 1,
        wait_timeouts: 0,
        op_timeouts: 1,
        aborted_waiting: 3,
      },
      since: new Date(now - 3 * 86_400_000).toISOString(),
      operations: [
        op(1, 'active', 'vibe-machine', 'workspace', 42),
        op(
          2,
          'active',
          'облік-складу-з-дуже-довгою-назвою-проєкту',
          'репозиторій-з-дуже-довгою-назвою-для-перевірки-переносу',
          3725,
        ),
        op(3, 'active', 'shop', 'internal', 7, 'receive-pack'),
        op(4, 'active', 'shop', 'docs-site-with-a-rather-long-repository-name-that-keeps-going', 95),
        op(5, 'queued', 'vibe-machine', 'internal', 12),
        op(6, 'queued', 'shop', 'workspace', 9),
        op(7, 'queued', 'shop', 'docs', 2),
      ],
    };
    let answer: { status: number; json: unknown } = { status: 200, json: busy };
    await page.route('**/api/v1/system/git-proxy', (r) => r.fulfill(answer));
    await page.reload();
    await expect(card.getByText('3 waiting')).toBeVisible();
    await expect(card.getByText('4 / 4', { exact: true })).toBeVisible();
    await expect(card.getByText('1.80 GiB')).toBeVisible();
    await expect(card.locator('li')).toHaveCount(7);
    await expect(card.locator('li').nth(2)).toContainText('push');
    await expect(card.getByText('1 h 2 min', { exact: false })).toBeVisible();
    await expect(card.getByRole('link', { name: '00000001' })).toHaveAttribute(
      'href',
      '/runs/01JRUN00000000000000000001',
    );
    await check(page, w, info, 'settings-diagnostics-git-proxy-busy');
    answer = { status: 403, json: { error: { code: 'forbidden', message: 'owner or global controller only' } } };
    await page.reload();
    await expect(card.getByText('Owner or global controller only.')).toBeVisible({ timeout: loadMs(20_000) });
    await check(page, w, info, 'settings-diagnostics-git-proxy-error');
  },
);

test(
  'settings small bugs: Check for updates says why it is off, phone Skills list scrolls with the page, MCP drawer (VM-422)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const phone = info.project.name === 'phone';
    let noNode = true;
    await page.route('**/api/v1/nodes?*', async (r) => {
      const res = await r.fetch();
      const body = (await res.json()) as { items: unknown[] };
      await r.fulfill({ response: res, json: noNode ? { ...body, items: [] } : body });
    });
    for (const theme of ['light', 'dark'] as const) {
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

      // MCP: the drawer is a modal dialog; a built-in's locked selects look disabled next to an editable field.
      await page.goto(`${base()}/settings?section=mcp`);
      await settle(page);
      await page.getByRole('button', { name: 'Edit context7' }).first().click();
      const drawer = page.getByRole('dialog', { name: 'MCP server context7' });
      await expect(drawer).toHaveAttribute('aria-modal', 'true');
      const editable = drawer.getByLabel('Description');
      await expect(editable).toBeEnabled();
      for (const label of ['Scope', 'Install kind']) {
        const sel = drawer.getByLabel(label, { exact: true });
        await expect(sel).toBeDisabled();
        const [off, on] = await Promise.all([
          sel.evaluate((el) => ({ bg: getComputedStyle(el).backgroundColor, fg: getComputedStyle(el).color })),
          editable.evaluate((el) => ({ bg: getComputedStyle(el).backgroundColor, fg: getComputedStyle(el).color })),
        ]);
        expect(off.bg, `${theme}: ${label} background like an editable field`).not.toBe(on.bg);
        expect(off.fg, `${theme}: ${label} text like an editable field`).not.toBe(on.fg);
      }
      await check(page, w, info, `vm422-mcp-drawer-builtin-${theme}`);
      await drawer.getByRole('button', { name: 'Close' }).click();
    }
  },
);

test(
  'rename an MCP server in its drawer and a skill through its SKILL.md name (VM-104)',
  { tag: '@both' },
  async ({ page }, info) => {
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
    await expect(builtin.getByLabel('Server name')).toBeDisabled();
    await expect(builtin.getByText('Built-in servers keep their name.')).toBeVisible();
    await builtin.getByRole('button', { name: 'Close' }).click();

    const md = (name: string) =>
      `---\nname: ${name}\ndescription: Release notes steps. Use when releasing.\n---\n\nSteps.\n`;
    await post('/skills', { content: md(`notes-${tag}`) });
    await page.goto(`${base()}/settings?section=skills`);
    await settle(page);
    await page.getByRole('region', { name: 'Skills' }).getByText(`notes-${tag}`, { exact: true }).first().click();
    const editor = page.getByRole('region', { name: `Skill notes-${tag}` });
    await editor.getByLabel('SKILL.md').fill(md(`release-notes-${tag}`));
    await expect(page.getByText(`Saving renames notes-${tag} to release-notes-${tag}`)).toBeVisible();
    await check(page, w, info, 'skill-rename');
    await editor.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByRole('region', { name: `Skill release-notes-${tag}` })).toBeVisible();
    await check(page, w, info, 'skill-renamed');

    // Clean up (other screens list the catalog and the skills).
    await page.request.delete(`${base()}/api/v1/mcp/docs-renamed-${tag}`);
    const skills = await api<{ items: { id: string; name: string }[] }>(page, '/skills?limit=500');
    for (const s of skills.items.filter((x) => x.name === `release-notes-${tag}`))
      await page.request.delete(`${base()}/api/v1/skills/${s.id}`);
    expect(w.problems).toEqual([]);
  },
);

test(
  'settings: full machine access — Danger zone card, confirm, project and node badges, refusal hint (VM-36)',
  { tag: '@both' },
  async ({ page }, info) => {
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

test(
  'settings: test machines — node switch in Runtime & isolation, project switch in the Danger zone with the allowing nodes (VM-664)',
  { tag: '@both' },
  async ({ page }, info) => {
    test.setTimeout(60_000);
    const w = watch(page);
    const nodes = await api<{ items: { id: string; name: string }[] }>(page, '/nodes');
    const node = nodes.items[0]!;
    const reset = async () => {
      await page.request.patch(`${base()}/api/v1/projects/shop/config`, { data: { test_machines: { enabled: null } } });
      await page.request.patch(`${base()}/api/v1/nodes/${node.id}`, {
        data: { settings: { 'runtime.allow_test_machines': null } },
      });
    };
    try {
      // The project half: off, no node allows it yet.
      await page.goto(`${base()}/projects/shop/settings?section=danger`);
      await settle(page);
      const card = page
        .locator('div')
        .filter({ has: page.getByRole('heading', { name: 'Test machines', exact: true }) })
        .last();
      await expect(card).toContainText('systemd as PID 1');
      await expect(card).toContainText('Both switches must be on');
      await expect(card.getByTestId('test-machine-nodes')).toContainText('No node allows test machines yet');
      await check(page, w, info, 'vm664-test-machines-off');

      // The node half: Node → Settings → Runtime & isolation, found by search, switched on through the save bar.
      await page.goto(`${base()}/nodes/${node.id}/settings`);
      await settle(page);
      const settings = page.getByTestId('node-settings');
      await settings.getByRole('searchbox', { name: 'Find a setting' }).fill('test machines');
      const row = settings.locator('[data-key="runtime.allow_test_machines"]');
      await expect(row).toBeVisible();
      await expect(settings.getByRole('region', { name: 'Runtime & isolation' })).toContainText('Allow test machines');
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
      await expect(card.getByTestId('test-machine-nodes')).toContainText(
        `Nodes that allow test machines: ${node.name}`,
      );
      await card.getByRole('switch', { name: 'Test machines' }).click();
      const dialog = page.getByRole('dialog');
      await expect(dialog).toContainText('Test machines for Shop?');
      await expect(dialog).toContainText('On the node (Allow test machines)');
      await check(page, w, info, 'vm664-test-machines-dialog');
      await dialog.getByRole('button', { name: 'Turn on' }).click();
      await expect(dialog).toHaveCount(0);
      await expect(card.getByRole('switch', { name: 'Test machines' })).toHaveAttribute('aria-checked', 'true');
      await expect(card.getByText('test machines', { exact: true })).toBeVisible();
      const config = await api<{ data: { test_machines?: { enabled?: boolean } } }>(page, '/projects/shop/config');
      expect(config.data.test_machines?.enabled).toBe(true);
      await check(page, w, info, 'vm664-test-machines-on');
      // Off again at once (no confirmation).
      await card.getByRole('switch', { name: 'Test machines' }).click();
      await expect(card.getByRole('switch', { name: 'Test machines' })).toHaveAttribute('aria-checked', 'false');
    } finally {
      await reset();
    }
    expect(w.problems).toEqual([]);
  },
);

test(
  'settings: research runs — provider, model and effort rows; research in the prompt builder (VM-262)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    await page.goto(`${base()}/settings?setting=modes.research.provider`);
    await settle(page);
    for (const key of ['modes.research.provider', 'modes.research.model', 'modes.research.effort']) {
      await expect(page.locator(`[data-setting="${key}"]`)).toBeVisible();
    }
    await expect(page.locator('[data-setting="modes.research.model"]')).toContainText('Model (research runs)');
    await page.locator('[data-setting="modes.research.model"]').scrollIntoViewIfNeeded();
    for (const key of ['provider', 'model', 'effort']) {
      await page
        .locator(`[data-setting="modes.research.${key}"]`)
        .screenshot({ path: join(SHOTS, info.project.name, `settings-research-row-${key}.png`) });
    }
    await check(page, w, info, 'settings-research-model');
    // The prompt builder: research beside dev/test/merge, its options and the preview of the research harness.
    await page.goto(`${base()}/settings/prompts`);
    await settle(page);
    const modes = page.getByRole('radiogroup', { name: 'Mode' });
    await modes.getByRole('radio', { name: 'research' }).click();
    await expect(page.getByText('# Research run').first()).toBeVisible();
    await expect(page.getByText('research runs only')).toBeVisible();
    // The generated permissions section of the mode's role after the harness blocks (VM-922).
    const perms = page.getByLabel('Block permissions (generated)');
    await expect(perms).toContainText('## Your permissions (Research runs)');
    await expect(perms.getByRole('link', { name: 'Permissions' })).toHaveAttribute('href', '/settings/permissions');
    await perms.scrollIntoViewIfNeeded();
    await perms.screenshot({ path: join(SHOTS, info.project.name, 'prompts-research-permissions.png') });
    await check(page, w, info, 'prompts-research');
    // Per-mode lists (one shared list of session modes): research has its MCP and skills column in a project.
    await page.goto(`${base()}/projects/shop/settings?section=mcp`);
    await settle(page);
    await expect(page.getByText('research', { exact: true }).first()).toBeVisible();
    await check(page, w, info, 'project-mcp-research');
    await page.goto(`${base()}/projects/shop/settings?section=skills`);
    await settle(page);
    await expect(page.getByText('research', { exact: true }).first()).toBeVisible();
    await check(page, w, info, 'project-skills-research');
  },
);

test(
  'prompt builder: the dev Testing group shows and saves verification and allow e2e (VM-1123)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    type Doc = { data: { prompt_builder?: { dev?: { verification?: string; allow_e2e?: boolean } } } };
    const project = async () => (await (await page.request.get(`${base()}/api/v1/projects/shop/config`)).json()) as Doc;
    const before = (await project()).data.prompt_builder?.dev ?? {};
    await page.goto(`${base()}/projects/shop/settings?section=prompts`);
    await settle(page);
    await page.getByRole('radiogroup', { name: 'Mode' }).getByRole('radio', { name: 'dev' }).click();
    const verification = page.getByRole('combobox', { name: 'What the run verifies' });
    const e2e = page.getByRole('switch', { name: /^Allow e2e tests/ });
    await expect(verification).toBeVisible();
    await expect(e2e).toHaveAttribute('aria-checked', 'false');
    await verification.selectOption('full');
    await e2e.click();
    await verification.scrollIntoViewIfNeeded();
    await check(page, w, info, 'prompts-dev-testing');
    const versions = page.getByRole('list', { name: 'Prompt builder versions' });
    const entries = versions.locator(':scope > li');
    await expect(versions).toBeVisible();
    const saved = await entries.count();
    const saveButton = page.getByRole('button', { name: 'Save new version' });
    await saveButton.click();
    await expect
      .poll(async () => (await project()).data.prompt_builder?.dev)
      .toMatchObject({
        verification: 'full',
        allow_e2e: true,
      });
    // Back to the seeded project layer: the first Revert must be the version before this save, so wait until the
    // list shows the new version and the page has the saved document (no unsaved edits left; VM-1140).
    await expect(entries).toHaveCount(saved + 1);
    await expect(page.getByTestId('save-bar')).toBeHidden();
    await versions.getByRole('button', { name: 'Revert' }).first().click();
    await page.getByRole('dialog').getByRole('button', { name: 'Revert' }).click();
    await expect.poll(async () => (await project()).data.prompt_builder?.dev?.allow_e2e).toBe(before.allow_e2e);
    expect(w.problems).toEqual([]);
  },
);

test(
  'settings: review-queue gate switch next to the test threshold, default on (VM-305)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    await page.goto(`${base()}/settings?setting=alternation.review_gate`);
    await settle(page);
    const row = page.locator('[data-setting="alternation.review_gate"]');
    await expect(row).toBeVisible();
    await expect(row).toContainText('Stop dev runs at a full review queue');
    await expect(row.getByRole('switch')).toBeChecked();
    await row.screenshot({ path: join(SHOTS, info.project.name, 'settings-review-gate-row.png') });
    await check(page, w, info, 'settings-review-gate');
  },
);

test(
  'design side mode: settings rows that save, the design prompt per project with revert, runs list, task screenshots (VM-522)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    type Doc = { version: number; data: { modes?: { design?: { effort?: string } } } };
    const global = async () => (await (await page.request.get(`${base()}/api/v1/config`)).json()) as Doc;
    const project = async () =>
      (await (await page.request.get(`${base()}/api/v1/projects/shop/config`)).json()) as Doc & {
        data: { prompt_builder?: { design?: { extra?: string | null } } };
      };
    // Settings: provider, model and effort of design runs, saved from the row.
    await page.goto(`${base()}/settings?setting=modes.design.provider`);
    await settle(page);
    for (const key of ['modes.design.provider', 'modes.design.model', 'modes.design.effort']) {
      await expect(page.locator(`[data-setting="${key}"]`)).toBeVisible();
    }
    const effort = page.locator('[data-setting="modes.design.effort"]');
    await expect(effort).toContainText('design runs');
    await effort.locator('select').selectOption('medium');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect.poll(async () => (await global()).data.modes?.design?.effort).toBe('medium');
    await check(page, w, info, 'settings-design-effort');
    {
      const cur = await global();
      const r = await page.request.patch(`${base()}/api/v1/config`, {
        data: { modes: { design: { effort: null } } },
        headers: { 'if-match': `"${cur.version}"` },
      });
      expect(r.ok(), 'reset modes.design.effort').toBe(true);
    }
    // The project's prompt builder: design runs only, saved as a project override, then reverted.
    const before = await project();
    await page.goto(`${base()}/projects/shop/settings?section=prompts`);
    await settle(page);
    await page.getByRole('radiogroup', { name: 'Mode' }).getByRole('radio', { name: 'design' }).click();
    await expect(page.getByText('# Design run').first()).toBeVisible();
    await page.getByLabel('Additional instructions: design runs only').fill('Use the shop palette.');
    await page.getByRole('button', { name: 'Save new version' }).click();
    await expect.poll(async () => (await project()).data.prompt_builder?.design?.extra).toBe('Use the shop palette.');
    await expect(page.getByText('Use the shop palette.').first()).toBeVisible();
    await check(page, w, info, 'prompts-design-project');
    const versions = page.getByRole('list', { name: 'Prompt builder versions' });
    await versions.getByRole('button', { name: 'Revert' }).first().click();
    await page.getByRole('dialog').getByRole('button', { name: 'Revert' }).click();
    await expect
      .poll(async () => (await project()).data.prompt_builder?.design?.extra ?? null)
      .toBe(before.data.prompt_builder?.design?.extra ?? null);
    // Runs list: design is a mode of the select; the seeded design run of Sync Music shows.
    await page.goto(`${base()}/projects/sync-music/runs`);
    await settle(page);
    await page.getByLabel('Mode').selectOption('design');
    await expect(page).toHaveURL(/mode=design/);
    await settle(page);
    // A table row on the desktop, a card on the phone.
    await expect(page.getByRole('link', { name: /^design run / }).first()).toBeVisible();
    await check(page, w, info, 'runs-design-filter');
    // The design task shows the run's screenshots in its drawer.
    const tasks = await api<{ items: { key: string; title: string }[] }>(page, '/projects/sync-music/tasks?limit=200');
    const design = tasks.items.find((t) => t.title === 'Design the playlist export page')!;
    await page.goto(`${base()}/projects/sync-music/board?task=${design.key}&type=design`);
    await settle(page);
    await expect(page.getByRole('button', { name: 'View playlist-export-1280.png' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'View playlist-export-390.png' })).toBeVisible();
    await page.getByRole('button', { name: 'View playlist-export-1280.png' }).scrollIntoViewIfNeeded();
    await check(page, w, info, 'task-design-screenshots');
  },
);

test(
  'prompt builder cosmetics: provenance edge, block header, reflowed text, runtime pill, inputs on s1, merge label (VM-733)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    for (const theme of ['light', 'dark'] as const) {
      await page.goto(`${base()}/`);
      await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
      await page.goto(`${base()}/settings/prompts`);
      await settle(page);
      const blocks = page.getByRole('region', { name: /^Block / });
      const first = page.locator('section[data-layer]').first();
      await expect(first).toBeVisible();
      expect(await first.evaluate((el) => getComputedStyle(el).borderLeftWidth)).toBe('3px');
      await expect(first.locator('header')).toContainText(/^## \S+ · (default|global|project) · \d+ tokens/);
      // Hard-wrapped source lines are joined: the protocol's first sentence is one line.
      const protocol = page.locator('section[data-layer]', { hasText: '## protocol' }).locator('pre');
      await expect(protocol).toContainText('a fresh session per run');
      expect(await blocks.count()).toBeGreaterThan(0);
      await expect(page.getByText('enforced by runtime').first()).toBeVisible();
      // Inputs on --s1, not the page background.
      const [bg, s1] = await page
        .locator('textarea')
        .first()
        .evaluate((el) => {
          const probe = document.createElement('span');
          probe.style.backgroundColor = 'var(--s1)';
          document.body.append(probe);
          const v = getComputedStyle(probe).backgroundColor;
          probe.remove();
          return [getComputedStyle(el).backgroundColor, v];
        });
      expect(bg).toBe(s1);
      await check(page, w, info, `vm733-prompts-${theme}`);
      // Merge: the long label stays on at most two lines; the select wraps below instead.
      await page.getByRole('radiogroup', { name: 'Mode' }).getByRole('radio', { name: 'merge' }).click();
      const label = page.getByText('Ask the owner about conflicts', { exact: true });
      await expect(label).toBeVisible();
      const box = await label.boundingBox();
      expect(box!.height).toBeLessThanOrEqual(40);
      await check(page, w, info, `vm733-prompts-merge-${theme}`);
    }
  },
);

test(
  'prompt builder: merge runs take every pending branch — Merge tasks per run, plan-first steps (VM-327)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    await page.goto(`${base()}/settings/prompts`);
    await settle(page);
    await page.getByRole('radiogroup', { name: 'Mode' }).getByRole('radio', { name: 'merge' }).click();
    await expect(page.getByText('Merge tasks per run')).toBeVisible();
    await expect(page.getByText(/Plan first/).first()).toBeVisible();
    await check(page, w, info, 'prompts-merge-batch');
  },
);

test(
  'prompt builder: Reset to global deletes the project prompt, the preview follows the global one (VM-151)',
  { tag: '@both' },
  async ({ page }, info) => {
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

test(
  'prompt builder: project prompt overrides beyond builder modes — controller reset, merge-rules deleted (VM-563)',
  { tag: '@both' },
  async ({ page }, info) => {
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

test(
  'settings on phones: Save bar on the tab bar, long token/secret names keep their actions on the card, danger time off the key (VM-407)',
  { tag: '@both' },
  async ({ page }, info) => {
    test.setTimeout(120_000);
    const w = watch(page);
    const phone = info.project.name === 'phone';
    const box = async (sel: string) =>
      page.evaluate((s) => {
        // The last match: the phone tab bar comes after the (hidden) sidebar nav.
        const all = document.querySelectorAll(s);
        const r = all[all.length - 1]!.getBoundingClientRect();
        return { top: r.top, bottom: r.bottom, left: r.left, right: r.right };
      }, sel);
    /** The Save bar touches the tab bar while scrolling and hides nothing at the end of the scroll. */
    const saveBar = async (name: string) => {
      const bar = page.getByTestId('save-bar');
      await expect(bar).toBeVisible();
      await page.evaluate(() => document.getElementById('main')!.scrollTo(0, 0));
      await page.waitForTimeout(100);
      const b = await box('[data-testid="save-bar"]');
      const main = await box('#main');
      if (phone) {
        const tabs = await box('nav[aria-label="Main"]');
        expect(
          Math.abs(b.bottom - tabs.top),
          `${name}: bar ends at ${b.bottom}, tab bar at ${tabs.top}`,
        ).toBeLessThanOrEqual(1);
      } else {
        expect(b.bottom).toBeLessThanOrEqual(main.bottom);
        expect(main.bottom - b.bottom).toBeLessThanOrEqual(24);
      }
      await page.evaluate(() => {
        const m = document.getElementById('main')!;
        m.scrollTo(0, m.scrollHeight);
      });
      await page.waitForTimeout(100);
      const end = await page.evaluate(() => {
        const bar = document.querySelector('[data-testid="save-bar"]')!;
        const prev = bar.previousElementSibling!.getBoundingClientRect();
        return {
          prevBottom: prev.bottom,
          barTop: bar.getBoundingClientRect().top,
          barBottom: bar.getBoundingClientRect().bottom,
        };
      });
      expect(end.prevBottom, `${name}: the last card ends under the bar`).toBeLessThanOrEqual(end.barTop + 1);
      if (phone) expect(end.barBottom).toBeLessThanOrEqual((await box('nav[aria-label="Main"]')).top + 1);
    };
    /** Every button of the row stays inside its card (no sideways scroll inside the table either). */
    const onCard = async (row: ReturnType<Page['getByRole']>, name: string) => {
      const r = await row.evaluate((tr) => {
        const scroller = tr.closest('.overflow-x-auto') as HTMLElement;
        const card = scroller.parentElement!.getBoundingClientRect();
        return {
          scrolls: scroller.scrollWidth > scroller.clientWidth + 1,
          card: { left: card.left, right: card.right },
          buttons: [...tr.querySelectorAll('button')].map((b) => {
            const x = b.getBoundingClientRect();
            return { label: b.textContent || b.getAttribute('aria-label'), left: x.left, right: x.right };
          }),
        };
      });
      expect(r.scrolls, `${name}: the table scrolls sideways`).toBe(false);
      expect(r.buttons.length).toBeGreaterThan(0);
      for (const b of r.buttons) {
        expect(b.right, `${name}: ${b.label} past the card`).toBeLessThanOrEqual(r.card.right + 0.5);
        expect(b.left).toBeGreaterThanOrEqual(r.card.left - 0.5);
      }
    };
    const suffix = info.project.name.toUpperCase();
    const tokenName = `ci-deploy-token-for-the-kvartyrna-bukhhalteriia-nightly-builds-${suffix}`
      .slice(0, 70)
      .padEnd(70, 'x');
    const secretName = `KVARTYRNA_BUKHHALTERIIA_NIGHTLY_DEPLOY_TOKEN_FOR_THE_CI_${suffix}`.padEnd(70, 'X');
    const tok = await page.request.post(`${base()}/api/v1/tokens`, { data: { scope: 'owner', name: tokenName } });
    expect(tok.ok(), 'create token').toBe(true);
    const tokenId = ((await tok.json()) as { token: { id: string } }).token.id;
    const sec = await page.request.post(`${base()}/api/v1/secrets`, {
      data: { name: secretName, value: 'long-name-0123456789' },
    });
    expect(sec.ok(), 'create secret').toBe(true);
    const on = await page.request.post(`${base()}/api/v1/config/danger`, {
      data: { switch: 'allow_approvals', on: true, password: 'e2e-owner-password' },
    });
    expect(on.ok(), 'danger switch on').toBe(true);
    try {
      for (const theme of ['light', 'dark'] as const) {
        // General: one staged preset.
        await page.goto(`${base()}/settings`);
        await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
        await page.reload();
        await settle(page);
        await page.getByRole('radiogroup', { name: 'Preset' }).getByRole('radio', { name: 'Thorough' }).click();
        await saveBar(`general-${theme}`);
        await page.screenshot({ path: join(SHOTS, info.project.name, `vm407-savebar-general-end-${theme}.png`) });
        await page.getByRole('button', { name: 'Discard' }).click();
        // Prompt builder: one unsaved instruction.
        await page.goto(`${base()}/settings?section=prompts`);
        await settle(page);
        await page
          .getByRole('textbox', { name: /^Additional instructions/ })
          .first()
          .fill('VM-407 unsaved line');
        await saveBar(`prompts-${theme}`);
        await page.screenshot({ path: join(SHOTS, info.project.name, `vm407-savebar-prompts-end-${theme}.png`) });
        await page.getByRole('button', { name: 'Discard' }).click();
        // Tokens and secrets with 70-character names.
        await page.goto(`${base()}/settings?section=tokens`);
        await settle(page);
        await onCard(page.getByRole('row').filter({ hasText: tokenName }), `token-${theme}`);
        await check(page, w, info, `vm407-tokens-long-name-${theme}`);
        await page.goto(`${base()}/settings?section=secrets`);
        await settle(page);
        await onCard(page.getByRole('row').filter({ hasText: secretName }), `secret-${theme}`);
        await check(page, w, info, `vm407-secrets-long-name-${theme}`);
        // Danger zone: the remaining time never overlaps the key.
        await page.goto(`${base()}/settings?section=security`);
        await settle(page);
        const row = page.getByRole('listitem').filter({ hasText: 'controllers.allow_approvals' });
        const time = row.getByTestId('danger-time').filter({ visible: true });
        await expect(time).toHaveCount(1);
        await expect(time).toHaveText(/on · (1 h 00|59|58) min left/);
        const key = row.getByText('controllers.allow_approvals', { exact: true });
        const [k, t] = [(await key.boundingBox())!, (await time.boundingBox())!];
        const overlap = k.x < t.x + t.width && t.x < k.x + k.width && k.y < t.y + t.height && t.y < k.y + k.height;
        expect(overlap, `danger-${theme}: time over the key`).toBe(false);
        if (phone) expect(t.y).toBeGreaterThanOrEqual(k.y + k.height - 0.5);
        await row.scrollIntoViewIfNeeded();
        await row.screenshot({ path: join(SHOTS, info.project.name, `vm407-danger-row-${theme}.png`) });
        await check(page, w, info, `vm407-danger-on-${theme}`);
      }
    } finally {
      await page.request.post(`${base()}/api/v1/config/danger`, { data: { switch: 'allow_approvals', on: false } });
      await page.request.delete(`${base()}/api/v1/tokens/${tokenId}`);
      await page.request.delete(`${base()}/api/v1/secrets/${encodeURIComponent(secretName)}`);
    }
  },
);

test(
  'settings: notifications — each key is edited in one place; Other notification keys skips what the cards edit (VM-360)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    await page.goto(`${base()}/settings?section=notifications`);
    await settle(page);
    await expect(page.getByText('Other notification keys').first()).toBeVisible();
    const keys = await page
      .locator('[data-setting^="notifications."]')
      .evaluateAll((els) =>
        els.filter((e) => (e as HTMLElement).offsetParent).map((e) => e.getAttribute('data-setting')),
      );
    // Every key the generic list shows once; the cards' keys (channels, routes, approvals, Telegram, ntfy, UI address) not.
    expect([...keys].sort()).toEqual([
      'notifications.digest',
      'notifications.digest_inbox',
      'notifications.urgent_bypass_quiet',
      'notifications.watchdog.after_minutes',
      'notifications.watchdog.enabled',
    ]);
    // The second, differently labelled copies are gone.
    await expect(page.getByText('Approve from notifications', { exact: true })).toHaveCount(0);
    await expect(page.getByText('Telegram chat id', { exact: true })).toHaveCount(0);
    await check(page, w, info, 'settings-notifications-keys-once');
  },
);

test(
  'settings: All keys and Notifications agree on the per-channel approval overrides (null = Default (on)) (VM-406)',
  { tag: '@both' },
  async ({ page }, info) => {
    // Two themes × four page loads plus a full-page shot of the very tall All keys page each: 13–22 s alone, past the
    // default 30 s under load. A budget of its own (stretched by load; VM-629, as VM-588).
    test.setTimeout(60_000);
    const w = watch(page);
    for (const theme of ['light', 'dark'] as const) {
      await page.goto(`${base()}/settings?section=notifications`);
      await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
      await page.reload();
      await settle(page);
      for (const ch of ['Web push', 'Telegram', 'ntfy']) {
        await expect(
          page.getByRole('radiogroup', { name: `Approvals from ${ch}` }).getByRole('radio', { checked: true }),
        ).toHaveText('Default (on)');
      }
      for (const ch of ['webpush', 'telegram', 'ntfy']) {
        const path = `notifications.allow_approvals_channels.${ch}`;
        await page.goto(`${base()}/settings?section=advanced&setting=${path}`);
        await settle(page);
        const row = page.locator(`[data-setting="${path}"]`).locator('visible=true').first();
        await expect(row.getByRole('radio', { checked: true })).toHaveText('Default (on)');
        await expect(row.getByRole('switch')).toHaveCount(0);
        await row.screenshot({ path: join(SHOTS, info.project.name, `settings-nullable-switch-${ch}-${theme}.png`) });
      }
      await check(page, w, info, `settings-all-keys-nullable-switch-${theme}`);
    }
  },
);

test(
  'settings › updates & backups: real Back up now, then empty, filled (long names, key not included), error (VM-579)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    // The real thing first: the seeded master has a data dir, so Back up now takes a backup through the job.
    await page.goto(`${base()}/settings/updates`);
    await settle(page);
    await expect(page.getByRole('heading', { name: 'Backups' })).toBeVisible();
    await expect(page.getByText('coming soon', { exact: false })).toHaveCount(0);
    await page.getByRole('button', { name: 'Back up now' }).click();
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
      parts: ['tls', 'git', 'artifacts', 'transcripts'],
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
    await expect(page.locator('pre', { hasText: `vibem-master restore /mnt/backups/${long} --force` })).toHaveCount(2);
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

test(
  'skill preview: nested lists render nested, wrapped lines join (VM-370)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    for (const theme of ['light', 'dark'] as const) {
      await page.goto(`${base()}/settings?section=skills`);
      await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
      await page.reload();
      await settle(page);
      const editor = page.locator('section[aria-label="Skill inbox-triage"]').filter({ visible: true });
      if (!(await editor.count())) {
        await page
          .getByRole('button', { name: /inbox-triage/ })
          .filter({ visible: true })
          .first()
          .click();
        await settle(page);
      }
      const preview = page.locator('article').filter({ hasText: 'Inbox triage' }).filter({ visible: true }).first();
      const nested = preview.locator('ol > li ul > li').filter({ hasText: 'Answerable from what exists' });
      await expect(nested).toBeVisible();
      await expect(nested.locator('strong')).toHaveText('Answerable from what exists');
      const texts = await preview.locator('li').allTextContents();
      expect(
        texts.filter((t) => /^\s*- /.test(t)),
        `${theme}: literal "- " items`,
      ).toEqual([]);
      await expect(preview.locator('ol > li').first()).toContainText('for options, linked tasks and the thread.');
      await check(page, w, info, `vm370-skill-preview-${theme}`);
    }
  },
);

test(
  "settings what's new: master updates with their tasks by milestone, the baseline, empty, smoke check (VM-1024, VM-1132)",
  { tag: '@both' },
  async ({ page }, info) => {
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
