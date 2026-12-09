/**
 * Every M4 screen at both viewports (projects `desktop` 1280 px / `phone` 390 px): renders without page errors,
 * server errors, raw `undefined`/`NaN`/`[object Object]`, or horizontal scrolling; a screenshot of each is saved for
 * review. Plus the key interactions (command palette, task drawer, inbox detail, dialogs) and the empty, error and
 * long-non-ASCII-name states.
 */
import { expect, loadMs, quiet, test, type Page, type Route, type TestInfo, type WebSocketRoute } from './fixtures.js';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { NODE_RUN_MODES } from '../packages/shared/src/schemas/node-settings-meta.js';
import { chatRequestMessage } from '../packages/shared/src/schemas/chat-request.js';
import { collectSystemInfo } from '../packages/node/src/system-info.js';

const SHOTS = process.env.VIBEM_E2E_SHOTS ?? '/var/tmp/VibeMachine-shots/e2e';
const base = () => process.env.VIBEM_E2E_BASE!;
// Tests that need the seeded running shop run name it, so a lost seed fails here and not on a later locator (VM-491;
// the node-lost grace that ended it mid-suite is lifted in fixtures.ts, VM-518).
const LIVE_SHOP_RUN = 'the seeded running shop run is still running (not lost)';

interface Watch {
  problems: string[];
}

/** Collects page errors, 5xx responses and console errors other than expected failed-resource lines. */
function watch(page: Page): Watch {
  const w: Watch = { problems: [] };
  page.on('pageerror', (e) => w.problems.push(`pageerror: ${e.message}`));
  page.on('response', (r) => {
    if (r.status() >= 500) w.problems.push(`HTTP ${r.status()} ${r.request().method()} ${r.url()}`);
  });
  page.on('console', (m) => {
    // 4xx answers the UI handles (e.g. the monitor of a seeded run whose node is not connected) log a
    // "Failed to load resource" line; those are covered by the response check above (5xx only).
    if (m.type() === 'error' && !m.text().startsWith('Failed to load resource'))
      w.problems.push(`console: ${m.text()}`);
  });
  return w;
}

/**
 * Waits until the screen settled: the shell is up, the requests it made have answered and rendered, transitions are
 * over (quiet(), no fixed sleep: VM-560) and no "Loading…" placeholder is left.
 */
async function settle(page: Page): Promise<void> {
  await page.waitForLoadState('domcontentloaded');
  await expect(page.locator('#main, main').first()).toBeVisible();
  await quiet(page);
  await expect(page.getByText('Loading…', { exact: true })).toHaveCount(0);
}

/**
 * `keepLayout` (VM-769): screenshot the viewport as it is, without the full-page override. The override and the
 * full-page capture change the layout under a stationary pointer, so Chromium re-hit-tests it and fires
 * pointerleave/pointerenter: a test that holds hover state (a live list holding items) must not lose it to the check.
 */
async function check(
  page: Page,
  w: Watch,
  info: TestInfo,
  name: string,
  { keepLayout = false }: { keepLayout?: boolean } = {},
): Promise<void> {
  await settle(page);
  const overflow = await page.evaluate(() => {
    const els = [document.documentElement, document.getElementById('main')].filter(Boolean) as HTMLElement[];
    return els.some((e) => e.scrollWidth > e.clientWidth + 1);
  });
  expect(overflow, `${name}: horizontal scrolling`).toBe(false);
  // The built-in UI-check prompt (Prompt builder) itself mentions "raw keys or `undefined`".
  const text = (await page.locator('body').innerText()).replace(/raw keys\s+or `undefined`/g, '');
  expect(text, `${name}: raw placeholder in the page`).not.toMatch(/\bundefined\b|\bNaN\b|\[object Object\]/);
  const dir = join(SHOTS, info.project.name);
  mkdirSync(dir, { recursive: true });
  // The shell scrolls inside #main; when the screen is taller than the viewport, let it grow so the full-page
  // screenshot shows all of it (short screens keep the real layout: the override would shorten the sidebar).
  const tall = keepLayout
    ? false
    : await page.evaluate(() => {
        const m = document.getElementById('main');
        return !!m && m.scrollHeight > m.clientHeight + 1;
      });
  const grow = tall
    ? await page.addStyleTag({
        content: 'html,body,#root{height:auto!important;overflow:visible!important} #main{overflow:visible!important}',
      })
    : null;
  await page.screenshot({ path: join(dir, `${name}.png`), fullPage: !keepLayout });
  // Back to the real layout: with the override left in, the window scrolls instead of #main and the phone's sticky
  // Save bars (offset onto the tab bar inside #main) end up under the tab bar for the clicks that follow (VM-518).
  if (grow) await grow.evaluate((el) => (el as Element).remove());
  expect(w.problems, `${name}: errors`).toEqual([]);
}

async function api<T>(page: Page, path: string): Promise<T> {
  const res = await page.request.get(`${base()}/api/v1${path}`);
  expect(res.ok(), `GET ${path}`).toBe(true);
  return (await res.json()) as T;
}

type Item = { id: string; status?: string; project_id?: string };

const STATIC: [string, string][] = [
  ['dashboard', '/'],
  ['inbox', '/inbox'],
  ['activity', '/activity'],
  ['projects', '/projects'],
  ['project-controller', '/projects/shop/controller'],
  ['project-board', '/projects/shop/board'],
  ['project-chats', '/projects/shop/chats'],
  ['project-automations', '/projects/shop/automations'],
  ['global-controller', '/controller'],
  ['project-milestones', '/projects/shop/milestones'],
  ['project-runs', '/projects/shop/runs'],
  ['project-workbench', '/projects/shop/workbench'],
  ['project-containers-empty', '/projects/shop/containers'],
  ['project-memory', '/projects/shop/memory'],
  ['project-repos', '/projects/shop/repos'],
  ['project-settings', '/projects/shop/settings'],
  ['project-settings-secrets', '/projects/shop/settings?section=secrets'],
  ['project-settings-tools', '/projects/shop/settings?section=tools'],
  ['project-settings-registry', '/projects/shop/settings?section=registry'],
  ['project-settings-permissions', '/projects/shop/settings?section=permissions'],
  ['workshop-chat', '/projects/tcl-tv-cleanup'],
  ['workshop-runbooks', '/projects/tcl-tv-cleanup/runbooks'],
  ['long-name-board', '/projects/kvartyrna-bukhhalteriia/board'],
  ['lanes-board', '/projects/sync-music/board'],
  ['lanes-swimlanes', '/projects/sync-music/board?view=lanes'],
  ['long-name-memory', '/projects/kvartyrna-bukhhalteriia/memory'],
  ['nodes', '/nodes'],
  ['node-detail', '/nodes/pi5-master'],
  ['accounts', '/accounts'],
  ['jobs', '/jobs'],
  ['usage', '/usage'],
  ['usage-tokens-30d-models', '/usage?range=30d&metric=tokens&by=model'],
  ['usage-tasks-24h', '/usage?range=24h&by=task'],
  ['usage-accounts', '/usage?by=account'],
  ['usage-workshop-project', '/usage?project=tcl-tv-cleanup'],
  ['more', '/more'],
  ['settings-general', '/settings'],
  ['settings-limits', '/settings?section=limits'],
  ['settings-secrets', '/settings?section=secrets'],
  ['settings-git', '/settings?section=git'],
  ['settings-registry', '/settings?section=registry'],
  ['settings-security', '/settings?section=security'],
  ['settings-permissions', '/settings/permissions'],
  ['settings-about', '/settings?section=about'],
  ['settings-mcp', '/settings?section=mcp'],
  ['settings-automations', '/settings?section=automations'],
  ['settings-prompts', '/settings?section=prompts'],
  ['settings-packages', '/settings?section=packages'],
  ['settings-tools-projects', '/settings/tools?view=projects'],
  ['settings-tools-nix', '/settings/tools?view=nix'],
  ['settings-tokens', '/settings?section=tokens'],
  ['settings-notifications', '/settings?section=notifications'],
  ['settings-tools', '/settings?section=tools'],
  ['settings-preview-dns', '/settings?section=preview'],
  ['settings-all-keys', '/settings?section=advanced'],
  ['settings-skills', '/settings?section=skills'],
  ['history-config', '/history'],
  ['history-project', '/history?entity=project&project=shop'],
  ['history-task', '/history?entity=task&project=shop'],
  ['search-cyrillic', '/search?q=%D0%BB%D1%96%D1%87%D0%B8%D0%BB%D1%8C%D0%BD%D0%B8%D0%BA'],
  ['search-empty', '/search?q=zzzz-no-such-thing'],
  ['search-files-no-project', '/search?q=readme&in=files'],
  ['search-date', '/search?q=checkout&since=7d'],
  ['not-found', '/no-such-page'],
  ['project-not-found', '/projects/no-such-project/board'],
];

for (const [name, path] of STATIC) {
  test(`screen ${name}`, async ({ page }, info) => {
    const w = watch(page);
    await page.goto(`${base()}${path}`);
    await check(page, w, info, name);
  });
}

test('tools: run-image entries and package managers with their cache env (VM-90)', async ({ page }, info) => {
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

test('tools section (VM-875): requests, catalog with node versions, drawer, by node, add any package, projects, Advanced (Nix), project and node Tools, old Packages links', async ({
  page,
}, info) => {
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
  await expect(page.getByRole('menuitem', { name: "Shop's list" })).toBeVisible();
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
});

test('settings cosmetics: General, Notifications, Security, Git, Registry, Tools, Preview DNS, phone sections (VM-732)', async ({
  page,
}, info) => {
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
      const tops = await chips.getByRole('button').evaluateAll((els) => els.map((e) => e.getBoundingClientRect().top));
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
});

test('settings cosmetics: MCP, Skills, Packages, Diagnostics (VM-735)', async ({ page }, info) => {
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

test('settings shared rows: help icon kept with the label, keys wrap, Related links, human option labels, danger hint, commands wrap at spaces (VM-734)', async ({
  page,
}, info) => {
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
    await expect(page.locator('[data-setting="ui.send_with"]').getByText('Ctrl+Enter', { exact: true })).toBeVisible();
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
});

test('screen run page: transcript, live, details', async ({ page }, info) => {
  const w = watch(page);
  const shop = await api<Item>(page, '/projects/shop');
  const runs = (await api<{ items: Item[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
  const live = runs.find((r) => r.status === 'running') ?? runs[0]!;
  const ended = runs.find((r) => r.status !== 'running' && r.status !== 'queued') ?? runs[0]!;
  await page.goto(`${base()}/projects/shop/runs/${live.id}`);
  await check(page, w, info, 'run-transcript');
  await page.goto(`${base()}/projects/shop/runs/${live.id}?tab=live`);
  await check(page, w, info, 'run-live');
  await page.goto(`${base()}/projects/shop/runs/${ended.id}?tab=details`);
  await check(page, w, info, 'run-details');
});

test('account choice: the run details explain the account, the Accounts page names the strategy (VM-968)', async ({
  page,
}, info) => {
  const w = watch(page);
  const shop = await api<Item>(page, '/projects/shop');
  const runs = (await api<{ items: Item[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
  const live = runs.find((r) => r.status === 'running');
  expect(live, LIVE_SHOP_RUN).toBeTruthy();
  await page.goto(`${base()}/projects/shop/runs/${live!.id}?tab=details`);
  await settle(page);
  const row = page.getByText(/^claude-max by balanced: claude-max 0\.34/);
  await row.scrollIntoViewIfNeeded();
  await expect(row).toBeVisible();
  await expect(page.getByText('Account choice', { exact: true })).toBeVisible();
  // The long reason wraps inside the card instead of widening the page.
  const viewport = page.viewportSize()!.width;
  expect((await row.boundingBox())!.x + (await row.boundingBox())!.width).toBeLessThanOrEqual(viewport);
  await check(page, w, info, 'vm968-run-account-choice');
  await page.goto(`${base()}/accounts`);
  await settle(page);
  await expect(page.getByRole('link', { name: 'balanced by headroom · order breaks ties' })).toBeVisible();
  // What a provider window holds (VM-969): the seeded claude-max has its usage aligned with the provider's windows.
  await expect(
    page
      .getByText(/holds about \$\d+/)
      .locator('visible=true')
      .first(),
  ).toBeVisible();
  await check(page, w, info, 'vm968-accounts-strategy');
  // The note links to the setting (Settings › Limits).
  await page.getByRole('link', { name: 'balanced by headroom · order breaks ties' }).click();
  await settle(page);
  await expect(page.locator('[data-setting="limits.account_strategy"]').first()).toBeVisible();
  await check(page, w, info, 'vm968-setting');
});

test('account plan: shown in place of "subscription", set in the Edit dialog (VM-970)', async ({ page }, info) => {
  const w = watch(page);
  await page.goto(`${base()}/accounts`);
  await settle(page);
  // The seeded claude-max reported Max 20x from its login; codex-pi has no plan yet.
  await expect(page.getByText('claude · Max 20x').locator('visible=true').first()).toBeVisible();
  await expect(page.getByText('codex · subscription').locator('visible=true').first()).toBeVisible();
  await check(page, w, info, 'vm970-accounts-plan');
  await page.getByRole('button', { name: 'Edit claude-max' }).locator('visible=true').first().click();
  const dialog = page.getByRole('dialog');
  const plan = dialog.getByLabel('Plan');
  await expect(plan).toHaveValue('');
  await expect(plan.locator('option').first()).toHaveText('From its login (Max 20x)');
  await check(page, w, info, 'vm970-edit-plan');
  await plan.selectOption('max_5x');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await settle(page);
  await expect(page.getByText('claude · Max 5x').locator('visible=true').first()).toBeVisible();
  const a = await api<{ plan: string; plan_source: string }>(page, '/accounts/claude-max');
  expect(a).toMatchObject({ plan: 'max_5x', plan_source: 'owner' });
  // Back to the login's plan (the seeded master has no node to report it again, so it stays unknown).
  await page.getByRole('button', { name: 'Edit claude-max' }).locator('visible=true').first().click();
  await page.getByRole('dialog').getByLabel('Plan').selectOption('');
  await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
  await settle(page);
  await expect(page.getByText('claude · subscription').locator('visible=true').first()).toBeVisible();
});

test('run page layout: no overflow at 1280/1440/2000, transcript box ends above the pinned composer, fits at 1280×800 (VM-937, VM-1235)', async ({
  page,
}, info) => {
  const w = watch(page);
  const shop = await api<Item>(page, '/projects/shop');
  const runs = (
    await api<{ items: (Item & { mode: string; session_ref?: string | null })[] }>(
      page,
      `/runs?project=${shop.id}&limit=50`,
    )
  ).items;
  const live = runs.find((r) => r.status === 'running' && r.mode === 'dev' && r.session_ref)!;
  expect(live, LIVE_SHOP_RUN).toBeTruthy();
  // A long run: 90 messages, one with an unbreakable path, and a long image reference in the header.
  const at = (i: number) => new Date(Date.now() - (90 - i) * 20_000).toISOString();
  const entries = Array.from({ length: 90 }, (_, i) => ({
    seq: i + 1,
    at: at(i),
    events: [
      {
        kind: 'text',
        text:
          i === 40
            ? `cd /var/lib/vibemachine/node/workspaces/vibe-machine/sessions/${'X'.repeat(80)}/ws && timeout 600 pnpm vitest`
            : `Step ${i + 1}: must run vitest from the repo root (root config); then commit and go on with the next part.`,
      },
    ],
  }));
  await page.route(`**/api/v1/runs/${live.id}/transcript**`, async (r) => {
    const after = Number(new URL(r.request().url()).searchParams.get('after_seq') ?? 0);
    await r.fulfill({
      json: {
        run_id: live.id,
        format: 'normalized',
        items: entries.filter((e) => e.seq > after),
        last_seq: entries.length,
        next_after_seq: null,
      },
    });
  });
  await page.route(`**/api/v1/runs/${live.id}`, async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const res = await r.fetch();
    const run = (await res.json()) as { stamps: Record<string, unknown>; image_digest: string | null };
    run.stamps = {
      ...run.stamps,
      image: `vibemachine-run:prod-4250c6c459f1@10.0.1.140:3200/${'vibemachine/'.repeat(4)}run`,
    };
    run.image_digest = `sha256:${'4250c6c459f1'.repeat(5)}`;
    await r.fulfill({ response: res, json: run });
  });
  // 1280×800 is the desktop reference size (VM-1235): the compact project header and the read-only banner in the
  // side column leave the transcript room there too.
  const sizes: [number, number][] =
    info.project.name === 'phone'
      ? [[390, 844]]
      : [
          [1280, 800],
          [1280, 900],
          [1440, 900],
          [2000, 900],
        ];
  mkdirSync(join(SHOTS, info.project.name), { recursive: true });
  for (const [width, height] of sizes) {
    await page.setViewportSize({ width, height });
    await page.goto(`${base()}/projects/shop/runs/${live.id}`);
    await settle(page);
    const main = page.locator('#main');
    const box = page.getByTestId('transcript-box');
    const composer = page.getByTestId('composer-box');
    await expect(page.getByText('Step 90: must run vitest')).toBeVisible();
    // 1. No horizontal overflow; the header's actions and the right column end inside the main area.
    const overflow = await page.evaluate(() => {
      const els = [document.documentElement, document.getElementById('main')!];
      return els.some((e) => e.scrollWidth > e.clientWidth + 1);
    });
    expect(overflow, `run page ${width}: horizontal scrolling`).toBe(false);
    const right = await main.evaluate((m) => m.getBoundingClientRect().left + m.clientWidth);
    const header = page.locator('header').filter({ has: page.getByRole('link', { name: 'All runs' }) });
    for (const name of ['Terminal', 'Take over', 'Stop']) {
      const b = await header.getByRole(name === 'Terminal' ? 'link' : 'button', { name, exact: true }).boundingBox();
      expect(b && b.x >= 0 && b.x + b.width <= right + 0.5, `${name} fully visible at ${width}`).toBe(true);
    }
    if (width >= 1024) {
      const side = await page.getByRole('complementary', { name: 'Run context' }).boundingBox();
      expect(side && side.x + side.width <= right + 0.5, `right column fully visible at ${width}`).toBe(true);
    }
    // 2. The box ends above the composer, the composer ends inside the main area, and the page does not scroll: no
    // transcript row can show below the composer. Phones keep the 60vh box under a pinned composer: checked at the
    // page's end, where the box has scrolled up above it.
    if (width < 768) await main.evaluate((el) => (el.scrollTop = el.scrollHeight));
    const [b, c, m] = await Promise.all([
      box.boundingBox(),
      composer.boundingBox(),
      main.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return { bottom: r.top + el.clientHeight, scroll: el.scrollHeight - el.clientHeight };
      }),
    ]);
    expect(b!.y + b!.height, `box above the composer at ${width}`).toBeLessThanOrEqual(c!.y + 0.5);
    expect(c!.y + c!.height, `composer in view at ${width}`).toBeLessThanOrEqual(m.bottom + 0.5);
    if (width >= 1024) {
      expect(m.scroll, `the run page fits at ${width}×${height}`).toBeLessThan(2);
      // The seeded node turns unreachable a minute after the master starts, so this usually runs with the red node
      // line in the header (VM-1233): the image fact shares the first facts row and the steer hint keeps one line
      // (VM-1235, attempt 2: 162 px with both on rows of their own).
      expect(b!.height, `the box keeps more than its minimum at ${width}×${height}`).toBeGreaterThan(170);
      const hint = await page.getByTestId('composer-hint').boundingBox();
      expect(hint!.height, `the steer hint keeps one line at ${width}`).toBeLessThan(20);
      // The read-only banner sits in the side column, not above the transcript.
      await expect(
        page.getByRole('complementary', { name: 'Run context' }).getByTestId('read-only-banner'),
      ).toBeVisible();
    }
    // The newest message sits inside the box, above the composer.
    const newest = await page.getByText('Step 90: must run vitest').boundingBox();
    expect(newest!.y + newest!.height).toBeLessThanOrEqual(b!.y + b!.height + 0.5);
    await page.screenshot({ path: join(SHOTS, info.project.name, `vm937-run-layout-${width}x${height}.png`) });
    // Scrolled into the middle: rows that pass the box's top fade out under a solid edge below the filter chips.
    await box.evaluate((el) => (el.scrollTop = el.scrollHeight / 2));
    const fade = await box.evaluate((el) => getComputedStyle(el).maskImage || getComputedStyle(el).webkitMaskImage);
    expect(fade).toContain('linear-gradient');
    const chips = await page.getByRole('button', { name: /^All/ }).first().boundingBox();
    expect(chips!.y + chips!.height, 'filter chips above the box').toBeLessThanOrEqual(b!.y);
    // The page scrolled to its end (phones): the composer is still the last thing in view.
    await main.evaluate((el) => (el.scrollTop = el.scrollHeight));
    await expect(composer).toBeInViewport();
    await page.screenshot({ path: join(SHOTS, info.project.name, `vm937-run-layout-${width}x${height}-scrolled.png`) });
  }
  if (info.project.name !== 'phone') {
    // A two-line project name (Kvartyrna) at 1280×800 (VM-1235): its name stays on one line and the page fits.
    const kv = await api<Item>(page, '/projects/kvartyrna-bukhhalteriia');
    const kvRun = (
      await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${kv.id}&limit=50`)
    ).items.find((r) => r.status === 'running' && r.mode === 'test')!;
    expect(kvRun).toBeTruthy();
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${base()}/projects/kvartyrna-bukhhalteriia/runs/${kvRun.id}`);
    await settle(page);
    const name = page.getByTestId('project-head').getByRole('heading', { level: 1 });
    const lines = await name.evaluate((el) =>
      Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight)),
    );
    expect(lines, 'the project name is one line on the run page').toBe(1);
    const scroll = await page.locator('#main').evaluate((el) => el.scrollHeight - el.clientHeight);
    expect(scroll, 'the Kvartyrna run page fits at 1280×800').toBeLessThan(2);
    await page.screenshot({ path: join(SHOTS, info.project.name, 'vm1235-run-layout-kvartyrna-1280x800.png') });
  }
  expect(w.problems, 'run page layout: errors').toEqual([]);
});

test('run live: a failed monitor request keeps the cards under a framed notice with Retry (VM-617)', async ({
  page,
}, info) => {
  const w = watch(page);
  const shop = await api<Item>(page, '/projects/shop');
  const runs = (await api<{ items: Item[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
  const live = runs.find((r) => r.status === 'running')!;
  // The node cannot reach Docker: the monitor answers 502 until Retry, then the real answer.
  let fail = true;
  await page.route(`**/api/v1/runs/${live.id}/monitor`, (r) =>
    fail
      ? r.fulfill({
          status: 502,
          json: { error: { code: 'bad_gateway', message: 'connect ENOENT /tmp/audit/no-docker.sock' } },
        })
      : r.fallback(),
  );
  await page.goto(`${base()}/projects/shop/runs/${live.id}?tab=live`);
  await settle(page);
  const column = page.getByLabel('Run monitor');
  const notice = column.getByRole('alert');
  await expect(notice).toContainText('cannot reach Docker; live resources unavailable.');
  await expect(notice).toContainText('Connect ENOENT /tmp/audit/no-docker.sock.');
  await expect(column.getByText(/^Monitor unavailable/)).toHaveCount(0);
  for (const card of ['Resources', 'Processes', 'Background jobs', 'Ports', 'Child containers', 'Now']) {
    await expect(column.getByRole('heading', { name: card, exact: true })).toBeVisible();
  }
  const overflow = await page.evaluate(() => {
    const els = [document.documentElement, document.getElementById('main')].filter(Boolean) as HTMLElement[];
    return els.some((e) => e.scrollWidth > e.clientWidth + 1);
  });
  expect(overflow, 'run-live-monitor-failed: horizontal scrolling').toBe(false);
  mkdirSync(join(SHOTS, info.project.name), { recursive: true });
  await notice.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await page.screenshot({ path: join(SHOTS, info.project.name, 'run-live-monitor-failed.png') });
  // Retry asks again: the notice goes once the monitor answers.
  fail = false;
  await notice.getByRole('button', { name: 'Retry the monitor' }).click();
  await expect(notice).toHaveCount(0);
  // The mocked 502s are the scenario; nothing else may fail.
  expect(
    w.problems.filter((p) => !p.includes(`/runs/${live.id}/monitor`)),
    'run-live-monitor-failed: errors',
  ).toEqual([]);
});

test('run live: a disconnected node shows unknown CPU and a framed notice in the monitor column (VM-373)', async ({
  page,
}, info) => {
  const w = watch(page);
  const shop = await api<Item>(page, '/projects/shop');
  const runs = (await api<{ items: Item[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
  const live = runs.find((r) => r.status === 'running')!;
  // The seeded node is not connected: the monitor answers with its error and no samples.
  await page.goto(`${base()}/projects/shop/runs/${live.id}?tab=live`);
  await settle(page);
  const column = page.getByLabel('Run monitor');
  const notice = column.getByRole('status').filter({ hasText: 'not connected' });
  await expect(notice).toBeVisible();
  const frame = await notice.evaluate((el) => {
    const cs = getComputedStyle(el);
    return { border: parseFloat(cs.borderTopWidth), radius: parseFloat(cs.borderTopLeftRadius) };
  });
  expect(frame.border, 'notice is framed').toBeGreaterThan(0);
  expect(frame.radius, 'notice has rounded corners').toBeGreaterThan(0);
  // In line with the cards: the notice and the Resources card share their left and right edges.
  const card = column.locator('section').filter({ has: page.getByRole('heading', { name: 'Resources', exact: true }) });
  const [a, b] = [await notice.boundingBox(), await card.boundingBox()];
  expect(Math.abs(a!.x - b!.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(a!.x + a!.width - (b!.x + b!.width))).toBeLessThanOrEqual(1);
  expect(a!.y).toBeLessThan(b!.y);
  // No sample, no measured-looking zero: CPU is unknown like RAM.
  await expect(card).toContainText(/CPU\s*– \//);
  await expect(card).toContainText(/RAM\s*– \//);
  await expect(card).not.toContainText(/\b0% \//);
  const overflow = await page.evaluate(() => {
    const els = [document.documentElement, document.getElementById('main')].filter(Boolean) as HTMLElement[];
    return els.some((e) => e.scrollWidth > e.clientWidth + 1);
  });
  expect(overflow, 'run-live-disconnected: horizontal scrolling').toBe(false);
  mkdirSync(join(SHOTS, info.project.name), { recursive: true });
  await notice.evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await page.screenshot({ path: join(SHOTS, info.project.name, 'run-live-disconnected.png') });
  expect(w.problems, 'run-live-disconnected: errors').toEqual([]);
});

test("run live: the run's Pause and the project's Pause have different visible labels (VM-618)", async ({
  page,
}, info) => {
  const w = watch(page);
  const shop = await api<Item>(page, '/projects/shop');
  const runs = (await api<{ items: Item[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
  const live = runs.find((r) => r.status === 'running')!;
  await page.goto(`${base()}/projects/shop/runs/${live.id}?tab=live`);
  await settle(page);
  const bar = page.getByRole('toolbar', { name: 'Run control' });
  await expect(bar.getByRole('button', { name: 'Pause run' })).toHaveText('Pause run');
  const head = page.getByTestId('project-head');
  const headPause = head.getByRole('button', { name: /^Pause/ }).first();
  const headText = ((await headPause.textContent()) ?? '').trim();
  expect(headText).not.toBe('Pause run');
  await check(page, w, info, 'run-live-pause-labels');
});

test('run page Take over: banner names it only when offered, blue tint, kept in the header on Live (VM-372, VM-389)', async ({
  page,
}, info) => {
  const w = watch(page);
  const find = async (slug: string, withSession: boolean) => {
    const p = await api<Item>(page, `/projects/${slug}`);
    const runs = (
      await api<{ items: (Item & { mode: string; session_ref?: string | null })[] }>(
        page,
        `/runs?project=${p.id}&limit=50`,
      )
    ).items;
    return runs.find((r) => r.status === 'running' && r.mode === 'dev' && Boolean(r.session_ref) === withSession)!;
  };
  const withSession = await find('shop', true);
  const noSession = await find('sync-music', false);
  expect(withSession).toBeTruthy();
  expect(noSession).toBeTruthy();
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/projects/shop/runs/${withSession.id}`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.reload();
    await settle(page);
    const header = page.locator('header').filter({ has: page.getByRole('link', { name: 'All runs' }) });
    const banner = page.getByTestId('read-only-banner');
    await expect(banner).toContainText('or Take over to continue its session yourself');
    await expect(header.getByRole('button', { name: 'Take over' })).toBeVisible();
    // Blue tint (DESIGN §4): the banner's background, painted over the page, is bluish — not the grey s2 surface.
    const [r, g, b, a] = await banner.evaluate((el) => {
      const c = document.createElement('canvas').getContext('2d')!;
      c.fillStyle = getComputedStyle(document.body).backgroundColor;
      c.fillRect(0, 0, 1, 1);
      c.fillStyle = getComputedStyle(el).backgroundColor;
      c.fillRect(0, 0, 1, 1);
      return [...c.getImageData(0, 0, 1, 1).data];
    });
    expect(a).toBe(255);
    expect(b! - Math.max(r!, g!)).toBeGreaterThan(8);
    await check(page, w, info, `run-readonly-banner-takeover-${theme}`);

    // Live tab: Terminal and Take over stay in the header; Stop moves into the control bar.
    await page.goto(`${base()}/projects/shop/runs/${withSession.id}?tab=live`);
    await settle(page);
    await expect(header.getByRole('link', { name: 'Terminal' })).toBeVisible();
    await expect(header.getByRole('button', { name: 'Take over' })).toBeVisible();
    await expect(header.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Kill' })).toBeVisible();
    await check(page, w, info, `run-live-takeover-${theme}`);

    // No session yet: no Take over button, and the banner says when it will be offered.
    await page.goto(`${base()}/projects/sync-music/runs/${noSession.id}`);
    await settle(page);
    await expect(header.getByRole('button', { name: 'Take over' })).toHaveCount(0);
    await expect(banner).toContainText('Take over becomes available once the agent session has started');
    await expect(banner).not.toContainText('or Take over to continue');
    await check(page, w, info, `run-readonly-banner-no-session-${theme}`);
  }
});

test('run header: limit fixed at start, deadline and config drift (task VM-171)', async ({ page }, info) => {
  const w = watch(page);
  const shop = await api<Item>(page, '/projects/shop');
  const runs = (
    await api<{ items: (Item & { status: string; mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)
  ).items;
  const live =
    runs.find((r) => r.status === 'running' && r.mode === 'dev') ?? runs.find((r) => r.status === 'running')!;
  // Started 47 min ago with a 60-min limit; today's config says something else (the seed's: 120 by default).
  const started = new Date(Date.now() - 47 * 60_000).toISOString();
  await page.route(`**/api/v1/runs/${live.id}`, async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const res = await r.fetch();
    const run = (await res.json()) as { started_at: string; control: unknown; stamps: Record<string, unknown> };
    run.started_at = started;
    run.control = null;
    run.stamps = { ...run.stamps, max_run_minutes: 60 };
    await r.fulfill({ response: res, json: run });
  });
  await page.goto(`${base()}/projects/shop/runs/${live.id}`);
  await settle(page);
  const header = page.locator('header').filter({ has: page.getByRole('meter', { name: 'Run time used' }) });
  await expect(header.getByText('47 / 60 min')).toBeVisible();
  await expect(header.getByText(/config at start; config now \d+ min — next runs/)).toBeVisible();
  await check(page, w, info, 'run-limit-drift');
  await header.screenshot({ path: join(SHOTS, info.project.name, 'run-limit-drift-header.png') });
});

test('background tasks and wake-ups: waiting run page and runs list, status bar Background list, inline completion (VM-242)', async ({
  page,
}, info) => {
  const w = watch(page);
  const now = Date.now();
  const at = (min: number) => new Date(now + min * 60_000).toISOString();
  const bg = (over: Record<string, unknown>) => ({
    id: 'toolu_01Gate',
    task_id: 'bzr7ncchj',
    tool: 'Bash',
    description: 'Run the full quality gate',
    command: 'scripts/gate.sh > /tmp/gate.log 2>&1',
    status: 'running',
    started_at: at(-9),
    ended_at: null,
    exit_code: null,
    output_path: '/tmp/claude-1000/tasks/bzr7ncchj.output',
    summary: null,
    ...over,
  });
  const background = [
    bg({}),
    bg({
      id: 'toolu_02Lint',
      task_id: 'k2m9',
      description: 'Lint the changed files — проверка «длинного» описания задачи в фоне',
      command: 'pnpm exec eslint packages/web/src packages/master/src --max-warnings 0',
      status: 'failed',
      started_at: at(-14),
      ended_at: at(-12),
      exit_code: 1,
      summary: 'Background command "Lint the changed files" failed with exit code 1',
    }),
  ];
  const activity = (runId: string, status: string) => ({
    run_id: runId,
    status,
    last_tool: { name: 'ScheduleWakeup', at: at(-2) },
    subagent_calls: 0,
    last_event_at: at(-2),
    background,
    wake: { at: at(23), reason: 'check the gate result and fix what failed' },
    waiting: true,
    turn_ended: true,
  });
  await page.route('**/api/v1/runs/*/activity', async (r) => {
    const id = new URL(r.request().url()).pathname.split('/').at(-2)!;
    await r.fulfill({ json: activity(id, 'running') });
  });

  // Run page of a running run: the waiting line with its reason and the background list (open while one runs).
  const shop = await api<Item>(page, '/projects/shop');
  const runs = (await api<{ items: (Item & { status: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
  const live = runs.find((r) => r.status === 'running')!;
  await page.goto(`${base()}/projects/shop/runs/${live.id}`);
  await settle(page);
  const block = page.getByTestId('run-activity');
  await expect(block.getByTestId('run-waiting')).toContainText(/Waiting · wakes at \d\d:\d\d \(in 2[23] min\)/);
  await expect(block).toContainText('check the gate result and fix what failed');
  await expect(block).toContainText('1 running · 1 finished');
  await expect(block.getByRole('list', { name: 'Background tasks' })).toContainText('failed · exit 1');
  await check(page, w, info, 'run-waiting');

  // Runs list: the waiting chip next to the status.
  await page.goto(`${base()}/projects/shop/runs`);
  await settle(page);
  const chip = page.locator('[data-testid="waiting-chip"]:visible').first();
  await expect(chip).toBeVisible();
  await expect(chip).toHaveAttribute('aria-label', /wakes at .* — check the gate/);
  // Every column fits the card at 1280 px with the sidebar open: no horizontal scroll, Cost visible (VM-330).
  if (info.project.name === 'desktop') {
    const scroller = page.getByRole('columnheader', { name: 'Cost' }).locator('xpath=ancestor::div[1]');
    const { scroll, client } = await scroller.evaluate((el) => ({ scroll: el.scrollWidth, client: el.clientWidth }));
    expect(scroll, `runs table ${scroll}px in a ${client}px card`).toBeLessThanOrEqual(client);
    await expect(page.getByRole('columnheader', { name: 'Cost' })).toBeInViewport({ ratio: 1 });
  }
  await check(page, w, info, 'runs-waiting');

  // Global controller: the status bar's chip and Background (1) list; the completion and wake-up in the transcript.
  const global = await api<Item>(page, '/controller');
  const t = (s: number) => new Date(now - 15 * 60_000 + s * 1000).toISOString();
  const entries = [
    { seq: 1, at: t(0), events: [{ kind: 'session', sessionId: 'ab830ce3-7e86-4471-be18-43d09b9670d5' }] },
    {
      seq: 2,
      at: t(1),
      events: [
        {
          kind: 'tool',
          name: 'Bash',
          input: {
            command: 'pnpm exec eslint packages/web/src packages/master/src --max-warnings 0',
            run_in_background: true,
          },
        },
        {
          kind: 'background_task',
          id: 'toolu_02Lint',
          status: 'started',
          tool: 'Bash',
          description: 'Lint the changed files — проверка «длинного» описания задачи в фоне',
          command: 'pnpm exec eslint packages/web/src packages/master/src --max-warnings 0',
        },
      ],
    },
    { seq: 3, at: t(2), events: [{ kind: 'text', text: 'Lint runs in the background; starting the gate as well.' }] },
    {
      seq: 4,
      at: t(120),
      events: [
        {
          kind: 'background_task',
          id: 'toolu_02Lint',
          status: 'failed',
          exitCode: 1,
          summary: 'Background command "Lint the changed files" failed with exit code 1',
        },
      ],
    },
    {
      seq: 5,
      at: t(121),
      events: [{ kind: 'text', text: 'Lint failed; the gate is still running. I check back later.' }],
    },
    {
      seq: 6,
      at: t(780),
      events: [{ kind: 'wakeup_scheduled', delaySeconds: 1500, reason: 'check the gate result and fix what failed' }],
    },
    { seq: 7, at: t(781), events: [{ kind: 'result', ok: true }] },
  ];
  await page.route(`**/api/v1/runs/${global.id}/transcript**`, async (r) => {
    const after = Number(new URL(r.request().url()).searchParams.get('after_seq') ?? 0);
    await r.fulfill({
      json: {
        run_id: global.id,
        format: 'normalized',
        items: entries.filter((e) => e.seq > after),
        last_seq: 7,
        next_after_seq: null,
      },
    });
  });
  await page.goto(`${base()}/controller`);
  await settle(page);
  const bar = page.getByTestId('chat-status-bar');
  const control = bar.getByTestId('session-activity');
  await expect(control).toContainText(/\d\d:\d\d/);
  // Fully in view on a phone too (the status bar's left group clips what does not fit).
  const [box, group] = await Promise.all([
    control.boundingBox(),
    control.evaluate((el) => el.closest('.overflow-hidden')!.getBoundingClientRect().toJSON() as DOMRect),
  ]);
  expect(box!.x + box!.width, 'activity control not clipped').toBeLessThanOrEqual(group.x + group.width + 1);
  const transcript = page.getByRole('region', { name: 'Transcript' }).last();
  await expect(transcript.getByTestId('background-done')).toContainText('background failed · exit 1');
  await expect(transcript.getByTestId('background-done')).toContainText('Lint the changed files');
  await expect(transcript).toContainText('Wake-up scheduled · in 25 min');
  expect(await bar.evaluate((b) => b.scrollWidth <= b.clientWidth + 1), 'bar fits its width').toBe(true);
  await bar.getByRole('button', { name: /^Background tasks: 1 running · waiting · wakes at/ }).click();
  const list = page.getByRole('dialog', { name: 'Background tasks' });
  await expect(list).toContainText('Run the full quality gate');
  await expect(list).toContainText('failed · exit 1');
  await check(page, w, info, 'chat-background');
  await page.keyboard.press('Escape');
  await expect(list).toBeHidden();
});

test('controller chat: a resume the provider could not find shows the continuation note, not a failed turn (VM-252)', async ({
  page,
}, info) => {
  const w = watch(page);
  const global = await api<Item>(page, '/controller');
  const at = (s: number) => new Date(Date.now() - 60_000 + s * 1000).toISOString();
  const entries = [
    { seq: 1, at: at(0), events: [{ kind: 'session', sessionId: 'ab830ce3-7e86-4471-be18-43d09b9670d5' }] },
    { seq: 2, at: at(1), events: [{ kind: 'text', text: 'Deployed; the dev instance answers on its health check.' }] },
    { seq: 3, at: at(2), events: [{ kind: 'result', ok: true }] },
    {
      seq: 4,
      at: at(30),
      events: [
        {
          kind: 'error',
          message: 'No conversation found with session ID: 6972dedd-0000-4000-8000-000000000000',
          reason: 'resume_not_found',
        },
        { kind: 'result', ok: false },
      ],
    },
  ];
  await page.route(`**/api/v1/runs/${global.id}/transcript**`, async (r) => {
    const after = Number(new URL(r.request().url()).searchParams.get('after_seq') ?? 0);
    await r.fulfill({
      json: {
        run_id: global.id,
        format: 'normalized',
        items: entries.filter((e) => e.seq > after),
        last_seq: 4,
        next_after_seq: null,
      },
    });
  });
  await page.goto(`${base()}/controller`);
  await settle(page);
  const transcript = page.getByRole('region', { name: 'Transcript' }).last();
  await expect(
    transcript.getByRole('separator', { name: /could not be resumed .* continued in a new session/ }),
  ).toBeVisible();
  await expect(transcript.getByText('turn failed')).toHaveCount(0);
  await expect(transcript.getByText('No conversation found')).toHaveCount(0);
  await check(page, w, info, 'chat-resume-lost');
});

test('controller chat at its usage limit: a notice and a queued status line, not a failed answer (VM-645)', async ({
  page,
}, info) => {
  const w = watch(page);
  const global = await api<Item>(page, '/controller');
  const at = (s: number) => new Date(Date.now() - 120_000 + s * 1000).toISOString();
  const resetAt = new Date(Date.now() + 35 * 60_000).toISOString();
  const limitText = "You've hit your session limit · resets 5pm (UTC)";
  const entries = [
    { seq: 1, at: at(0), events: [{ kind: 'session', sessionId: 'ab830ce3-7e86-4471-be18-43d09b9670d5' }] },
    { seq: 2, at: at(1), events: [{ kind: 'text', text: 'Merged VM-12 into main.' }] },
    { seq: 3, at: at(2), events: [{ kind: 'result', ok: true }] },
    {
      seq: 4,
      at: at(60),
      events: [{ kind: 'limit', message: 'usage limit reached (five_hour)', reason: 'usage', resetAt }],
    },
    { seq: 5, at: at(61), events: [{ kind: 'limit', message: limitText, reason: 'usage' }] },
    {
      seq: 6,
      at: at(62),
      events: [
        { kind: 'limit', message: limitText },
        { kind: 'result', ok: false, summary: limitText },
      ],
    },
  ];
  await page.route(`**/api/v1/runs/${global.id}/transcript**`, async (r) => {
    const after = Number(new URL(r.request().url()).searchParams.get('after_seq') ?? 0);
    await r.fulfill({
      json: {
        run_id: global.id,
        format: 'normalized',
        items: entries.filter((e) => e.seq > after),
        last_seq: 6,
        next_after_seq: null,
      },
    });
  });
  const held = (id: string, actor: string, text: string, redelivery: boolean) => ({
    id,
    project_id: 'P',
    text,
    actor,
    inbox_item_id: null,
    reason: 'usage limit reached (five_hour)',
    limited_until: resetAt,
    redelivery,
    created_at: at(60),
  });
  await page.route('**/api/v1/controller/pending', (r) =>
    r.fulfill({
      json: {
        limited_until: resetAt,
        items: [
          held('M1', 'run:01M8Y8MZVNGKVC9S5S2TPE12M7', 'Merge the lost run branch', true),
          held('M2', 'owner', 'Перенеси VM-564 на перевірку, будь ласка', false),
        ],
      },
    }),
  );
  await page.goto(`${base()}/controller`);
  await settle(page);
  const transcript = page.getByRole('region', { name: 'Transcript' }).last();
  await expect(transcript.getByText('Usage limit reached', { exact: true })).toHaveCount(1);
  await expect(transcript.getByText('turn failed')).toHaveCount(0);
  await expect(
    page.getByRole('status').filter({ hasText: /Limited until \d\d:\d\d · 2 messages queued/ }),
  ).toBeVisible();
  await check(page, w, info, 'chat-usage-limit');
});

test('tool call groups: collapsed rows with counts, failed group open, expand all remembered (VM-51)', async ({
  page,
}, info) => {
  const w = watch(page);
  const shop = await api<Item>(page, '/projects/shop');
  const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
  const chat = runs.find((r) => r.mode === 'chat' && r.status === 'idle')!;
  await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
  await page.evaluate(() => localStorage.removeItem('vm-expand-tool-calls'));
  await page.reload();
  await settle(page);
  // The newest turn: 5 calls, one failed → the group is open and says so.
  const group = page.locator('[data-tool-group="5"]').last();
  await expect(group).toBeVisible();
  const header = group.getByRole('button', { name: /5 tool calls/ });
  await expect(header).toHaveAttribute('aria-expanded', 'true');
  await expect(header).toContainText('Bash ×2, Grep, Read, Edit');
  await expect(header).toContainText('1 failed');
  await check(page, w, info, 'tool-group-chat');
  await header.click();
  await expect(header).toHaveAttribute('aria-expanded', 'false');
  await page.screenshot({ path: join(SHOTS, info.project.name, 'tool-group-chat-collapsed.png') });

  // A run transcript (Codex: shell, MCP, patch in a row) shows the group collapsed; Expand all opens it and is remembered.
  const long = await api<Item>(page, '/projects/kvartyrna-bukhhalteriia');
  const lr = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${long.id}&limit=50`)).items;
  const testRun = lr.find((r) => r.mode === 'test' && r.status === 'running')!;
  await page.goto(`${base()}/projects/kvartyrna-bukhhalteriia/runs/${testRun.id}`);
  await settle(page);
  const runGroup = page.locator('[data-tool-group]').first();
  await expect(runGroup.getByRole('button', { name: /tool calls/ })).toHaveAttribute('aria-expanded', 'false');
  await check(page, w, info, 'tool-group-run');
  await page.getByRole('button', { name: 'Expand all tool calls' }).click();
  await expect(runGroup.getByRole('button', { name: /tool calls/ })).toHaveAttribute('aria-expanded', 'true');
  await page.reload();
  await settle(page);
  await expect(page.getByRole('button', { name: 'Expand all tool calls' })).toHaveAttribute('aria-pressed', 'true');
  await expect(
    page
      .locator('[data-tool-group]')
      .first()
      .getByRole('button', { name: /tool calls/ }),
  ).toHaveAttribute('aria-expanded', 'true');
  await check(page, w, info, 'tool-group-run-expanded');
  await page.evaluate(() => localStorage.removeItem('vm-expand-tool-calls'));
});

test('chat Sleep (VM-957, VM-967): a running chat offers Sleep (phones: in the session menu), the request asks the node to sleep, an idle one reads sleeping', async ({
  page,
}, info) => {
  const w = watch(page);
  const shop = await api<Item>(page, '/projects/shop');
  const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
  const chat = runs.find((r) => r.mode === 'chat' && r.status === 'idle')!;
  let status = 'running';
  const bodies: unknown[] = [];
  // The seeded chat is idle and its node never connects: the run shows as running until the (mocked) sleep.
  await page.route(`**/api/v1/runs/${chat.id}`, async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const res = await r.fetch();
    await r.fulfill({ response: res, json: { ...(await res.json()), status } });
  });
  await page.route(`**/api/v1/runs/${chat.id}/control`, async (r) => {
    bodies.push(r.request().postDataJSON());
    status = 'idle';
    const res = await page.request.get(`${base()}/api/v1/runs/${chat.id}`);
    await r.fulfill({ json: { ...(await res.json()), status: 'running' } });
  });
  await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
  await settle(page);
  mkdirSync(join(SHOTS, info.project.name), { recursive: true });
  const phone = info.project.name === 'phone';
  const menu = page.getByRole('button', { name: 'Session actions' });
  // Phones fold the session actions into one menu so the state stays readable; Sleep is its first item (VM-967).
  const sleep = phone
    ? page.getByRole('menuitem', { name: 'Sleep', exact: true })
    : page.getByRole('button', { name: 'Sleep', exact: true });
  if (phone) {
    await expect(page.getByRole('button', { name: 'Sleep', exact: true })).toBeHidden();
    await expect(page.getByText('running', { exact: true }).filter({ visible: true }).first()).toBeVisible();
    await page.screenshot({ path: join(SHOTS, info.project.name, 'vm957-chat-phone.png') });
    await menu.click();
  }
  await expect(sleep).toBeVisible();
  await page.screenshot({ path: join(SHOTS, info.project.name, 'vm957-chat-sleep-running.png') });
  await sleep.click();
  await expect.poll(() => bodies).toEqual([{ action: 'sleep' }]);
  await expect(page.getByText('sleeping', { exact: true }).filter({ visible: true }).first()).toBeVisible();
  if (phone) {
    await expect(page.getByRole('menu', { name: 'Session actions' })).toHaveCount(0);
    await menu.click();
  }
  await expect(sleep).toHaveCount(0);
  await page.screenshot({ path: join(SHOTS, info.project.name, 'vm957-chat-sleeping.png') });
  expect(w.problems, 'chat sleep: errors').toEqual([]);
});

test('chat request (VM-994): a pending request is a window in the chat; a quick answer sends it and leaves one line', async ({
  page,
}, info) => {
  const w = watch(page);
  const shop = await api<Item>(page, '/projects/shop');
  const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
  const chat = runs.find((r) => r.mode === 'chat' && r.status === 'idle')!;
  // Mocked: the seeded chat's node never connects, so a real answer could not be delivered; no state is left behind.
  const request = {
    id: '01M96Z00000000000000000E2E',
    project_id: shop.id,
    run_id: chat.id,
    kind: 'text',
    spec: {
      title: 'Which region should the deploy use? Яка область для розгортання?',
      text: 'The **staging** cluster runs in both; pick one or write another.',
      options: ['eu-west-1', 'us-east-1', 'a much longer option that has to wrap or truncate on a phone screen'],
    },
    state: 'pending',
    answer: null as unknown,
    summary: null as string | null,
    resolved_by: null as string | null,
    delivered_to: null as string | null,
    created_by: `run:${chat.id}`,
    // After the seeded chat's newest turn (seed-ui.mjs dates it an hour ahead): a pending request is the newest item;
    // mid-transcript the windowed list would not mount it.
    created_at: new Date(Date.now() + 2 * 3600_000).toISOString(),
    resolved_at: null as string | null,
    expires_at: new Date(Date.now() + 7 * 86400_000).toISOString(),
  };
  const answers: unknown[] = [];
  await page.route(`**/api/v1/runs/${chat.id}/chat-requests*`, (r) => r.fulfill({ json: { items: [request] } }));
  await page.route(`**/api/v1/chat-requests/${request.id}/answer`, async (r) => {
    answers.push(r.request().postDataJSON());
    Object.assign(request, {
      state: 'answered',
      answer: { text: 'eu-west-1' },
      summary: 'eu-west-1',
      resolved_by: 'owner',
      delivered_to: chat.id,
      resolved_at: new Date().toISOString(),
    });
    await r.fulfill({ json: request });
  });
  await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
  await settle(page);
  const card = page.getByTestId('chat-request');
  await expect(card).toHaveAttribute('data-state', 'pending');
  await expect(card.getByRole('heading', { name: /Which region should the deploy use\?/ })).toBeVisible();
  await expect(card.getByRole('textbox', { name: /^Answer:/ })).toBeVisible();
  await card.scrollIntoViewIfNeeded();
  await check(page, w, info, 'vm994-chat-request-pending', { keepLayout: true });
  await card.getByRole('group', { name: 'Quick answers' }).getByRole('button', { name: 'eu-west-1' }).click();
  await expect.poll(() => answers).toEqual([{ answer: { text: 'eu-west-1' } }]);
  await expect(card).toHaveAttribute('data-state', 'answered');
  await expect(card).toContainText('answered: eu-west-1');
  await check(page, w, info, 'vm994-chat-request-answered', { keepLayout: true });
});

test('secret window (VM-995): paste or generate an SSH key pair in the chat; the answered window shows the public key', async ({
  page,
}, info) => {
  const w = watch(page);
  const shop = await api<Item>(page, '/projects/shop');
  const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
  const chat = runs.find((r) => r.mode === 'chat' && r.status === 'idle')!;
  // Mocked like VM-994's window: the seeded chat's node never connects, so a real answer could not be delivered.
  const request = {
    id: '01M96Z00000000000000000E2S',
    project_id: shop.id,
    run_id: chat.id,
    kind: 'secret',
    spec: {
      name: 'WEB1_DEPLOY_SSH_KEY',
      scope: 'project',
      project: 'shop',
      type: 'ssh_private_key',
      description: 'SSH key for deploys to **web-1** (ключ для розгортання).',
      public_key_hint: '~/.ssh/authorized_keys of deploy@web-1',
    },
    state: 'pending',
    answer: null as unknown,
    summary: null as string | null,
    resolved_by: null as string | null,
    delivered_to: null as string | null,
    created_by: `run:${chat.id}`,
    // After the seeded chat's newest turn, as in the VM-994 test above.
    created_at: new Date(Date.now() + 2 * 3600_000).toISOString(),
    resolved_at: null as string | null,
    expires_at: new Date(Date.now() + 7 * 86400_000).toISOString(),
  };
  const publicKey = `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${'x'.repeat(43)} vibemachine-web1_deploy_ssh_key`;
  const answers: unknown[] = [];
  await page.route(`**/api/v1/runs/${chat.id}/chat-requests*`, (r) => r.fulfill({ json: { items: [request] } }));
  await page.route(`**/api/v1/chat-requests/${request.id}/answer`, async (r) => {
    answers.push(r.request().postDataJSON());
    Object.assign(request, {
      state: 'answered',
      answer: {
        name: 'WEB1_DEPLOY_SSH_KEY',
        scope: 'project',
        type: 'ssh_private_key',
        project: 'shop',
        public_key: publicKey,
      },
      summary: 'WEB1_DEPLOY_SSH_KEY (project shop, SSH private key, key pair generated)',
      resolved_by: 'owner',
      delivered_to: chat.id,
      resolved_at: new Date().toISOString(),
    });
    await r.fulfill({ json: request });
  });
  await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
  await settle(page);
  const card = page.getByTestId('chat-request');
  await expect(card).toHaveAttribute('data-state', 'pending');
  await expect(card).toHaveAttribute('data-kind', 'secret');
  await expect(card.getByRole('heading', { name: 'Secret WEB1_DEPLOY_SSH_KEY' })).toBeVisible();
  await expect(card.getByRole('textbox', { name: 'Name' })).toHaveValue('WEB1_DEPLOY_SSH_KEY');
  await expect(card.getByRole('radio', { name: 'Project shop' })).toHaveAttribute('aria-checked', 'true');
  // Paste: a multi-line key, masked; the submit is enabled once there is a value.
  const store = card.getByRole('button', { name: 'Store secret' });
  await expect(store).toBeDisabled();
  await card.getByRole('textbox', { name: 'SSH private key value' }).fill('-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n');
  await expect(store).toBeEnabled();
  await card.scrollIntoViewIfNeeded();
  await check(page, w, info, 'vm995-secret-pending', { keepLayout: true });
  // Generate instead: switching drops the pasted value; the master generates the pair.
  await card.getByRole('radio', { name: 'Generate key pair' }).click();
  await expect(card.getByTestId('secret-generate')).toContainText('authorized_keys of deploy@web-1');
  await card.getByRole('button', { name: 'Generate key pair' }).click();
  await expect
    .poll(() => answers)
    .toEqual([{ answer: { source: 'generate', name: 'WEB1_DEPLOY_SSH_KEY', scope: 'project' } }]);
  await expect(card).toHaveAttribute('data-state', 'answered');
  await expect(card).toContainText('answered: WEB1_DEPLOY_SSH_KEY (project shop');
  await expect(card.getByRole('textbox', { name: 'Public key' })).toHaveValue(publicKey);
  await expect(card.getByRole('button', { name: 'Copy public key' })).toBeVisible();
  await check(page, w, info, 'vm995-secret-answered', { keepLayout: true });
});

/** A mocked pending chat request of the seeded idle chat (VM-996): the seeded node never connects. */
async function mockedRequest(page: Page, id: string, kind: string, spec: unknown) {
  const shop = await api<Item>(page, '/projects/shop');
  const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
  const chat = runs.find((r) => r.mode === 'chat' && r.status === 'idle')!;
  const request = {
    id,
    project_id: shop.id,
    run_id: chat.id,
    kind,
    spec,
    state: 'pending',
    answer: null as unknown,
    summary: null as string | null,
    resolved_by: null as string | null,
    delivered_to: null as string | null,
    created_by: `run:${chat.id}`,
    // After the seeded chat's newest turn, as in the VM-994 test above.
    created_at: new Date(Date.now() + 2 * 3600_000).toISOString(),
    resolved_at: null as string | null,
    expires_at: new Date(Date.now() + 7 * 86400_000).toISOString(),
  };
  const answers: unknown[] = [];
  await page.route(`**/api/v1/runs/${chat.id}/chat-requests*`, (r) => r.fulfill({ json: { items: [request] } }));
  return { chat, request, answers };
}

test('questions window (VM-996): several questions with options, a recommended one and Other, submitted at once', async ({
  page,
}, info) => {
  const w = watch(page);
  const { chat, request, answers } = await mockedRequest(page, '01M96Z00000000000000000E2Q', 'questions', {
    title: 'Deploy setup · Налаштування розгортання',
    text: 'Three decisions before the **first** deploy.',
    questions: [
      {
        id: 'strategy',
        question: 'How should the deploy roll out?',
        options: ['blue-green', { value: 'rolling', description: 'one host at a time, no second stack needed' }],
        recommended: 'rolling',
        multi: false,
        other: true,
        required: false,
      },
      {
        id: 'checks',
        question: 'Which checks gate it?',
        options: [
          'smoke',
          'load',
          'a very long option text that has to wrap on a phone without pushing the page sideways',
        ],
        multi: true,
        other: true,
        required: true,
      },
      { id: 'notes', question: 'Anything else? 他に何か？', options: [], multi: false, other: true, required: false },
    ],
  });
  await page.route(`**/api/v1/chat-requests/${request.id}/answer`, async (r) => {
    const body = r.request().postDataJSON() as { answer: unknown };
    answers.push(body);
    Object.assign(request, {
      state: 'answered',
      answer: body.answer,
      summary: 'strategy: blue-green · checks: smoke, Other: a11y · 1 unanswered',
      resolved_by: 'owner',
      delivered_to: chat.id,
      resolved_at: new Date().toISOString(),
    });
    await r.fulfill({ json: request });
  });
  await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
  await settle(page);
  const card = page.getByTestId('chat-request');
  await expect(card).toHaveAttribute('data-kind', 'questions');
  await expect(card.getByRole('radio', { name: /^rolling/ })).toBeChecked();
  const submit = card.getByRole('button', { name: 'Submit answers' });
  await expect(submit).toBeDisabled(); // 'checks' is required
  await card.scrollIntoViewIfNeeded();
  await check(page, w, info, 'vm996-questions-pending', { keepLayout: true });
  await card.getByRole('radio', { name: /^blue-green/ }).check();
  await card.getByRole('checkbox', { name: /^smoke/ }).check();
  await card.getByRole('textbox', { name: 'Other answer: Which checks gate it?' }).fill('a11y');
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect
    .poll(() => answers)
    .toEqual([
      {
        answer: {
          answers: { strategy: { selected: ['blue-green'] }, checks: { selected: ['smoke'], other: 'a11y' } },
        },
      },
    ]);
  await expect(card).toHaveAttribute('data-state', 'answered');
  await expect(card.getByRole('list', { name: 'Answers' })).toContainText('smoke, Other: a11y');
  await check(page, w, info, 'vm996-questions-answered', { keepLayout: true });
});

test('chat request answer (VM-1150): the delivered answer is a compact row on a phone, its JSON one tap away', async ({
  page,
}, info) => {
  test.skip(info.project.name !== 'phone', 'the raw JSON bubble filled the phone screen; desktop renders the same row');
  const flags = { multi: false, other: true, required: false };
  const spec = {
    title: 'Інбокс: 2 рішення',
    questions: [
      {
        id: 'nightly_heavy',
        question: 'Nightly heavy suite?',
        options: ['Поки ні: додати разом з M15', 'Now'],
        ...flags,
      },
      {
        id: 'smoke_accounts',
        question: 'Smoke test accounts?',
        options: ['Чекліст ок: закрий VM-861, акаунти створю пізніше'],
        ...flags,
      },
    ],
  };
  const answer = {
    answers: {
      nightly_heavy: { selected: ['Поки ні: додати разом з M15'] },
      smoke_accounts: { selected: ['Чекліст ок: закрий VM-861, акаунти створю пізніше'] },
    },
  };
  const { chat, request } = await mockedRequest(page, '01M96Z00000000000000001150', 'questions', spec);
  Object.assign(request, {
    state: 'answered',
    answer,
    summary: 'nightly_heavy: Поки ні · smoke_accounts: Чекліст ок',
    resolved_by: 'owner',
    delivered_to: chat.id,
    resolved_at: new Date(Date.now() + 2 * 3600_000 + 60_000).toISOString(),
  });
  const text = chatRequestMessage({ id: request.id, kind: 'questions', spec }, answer);
  // The delivered input, linked to its request by data (no delivery record: its own text is shown).
  await page.route(`**/api/v1/activity?*`, (r) => {
    const q = new URL(r.request().url()).searchParams;
    if (q.get('run') !== chat.id || q.get('type') !== 'run.input') return r.fallback();
    return r.fulfill({
      json: {
        items: [
          {
            id: '01M96Z0000000000000000115E',
            ts: request.resolved_at,
            type: 'run.input',
            actor: 'owner',
            project_id: chat.project_id,
            run_id: chat.id,
            summary: 'message from owner',
            data: {
              text,
              input_id: '01M96Z0000000000000000115K',
              chat_request_id: request.id,
              chat_request_kind: 'questions',
            },
          },
        ],
        next_cursor: null,
      },
    });
  });
  const w = watch(page);
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.reload();
    await settle(page);
    const row = page.locator(`[data-chat-answer="${request.id}"]`);
    await row.scrollIntoViewIfNeeded();
    await expect(row).toContainText('owner · answered');
    await expect(row).toContainText('Nightly heavy suite? → Поки ні: додати разом з M15');
    await expect(row).toContainText('Smoke test accounts? → Чекліст ок');
    // No JSON and no raw bubble by default; the agent's text opens from the row.
    await expect(page.getByText('"request_id"')).toBeHidden();
    await expect(page.locator('[data-owner-message]').filter({ hasText: '[chat request' })).toHaveCount(0);
    const box = await row.boundingBox();
    expect(box!.height, 'the answer row stays compact on a phone').toBeLessThan(260);
    await check(page, w, info, `vm1150-answer-row-${theme}`, { keepLayout: true });
    await row.getByText('Message sent to the agent').click();
    await expect(row.locator('pre')).toContainText('"request_id"');
  }
});

test('form window (VM-996): typed fields, a node picker and a file upload, submitted at once', async ({
  page,
}, info) => {
  const w = watch(page);
  const { chat, request, answers } = await mockedRequest(page, '01M96Z00000000000000000E2F', 'form', {
    title: 'Deploy target',
    text: 'Where the controller should deploy **shop**.',
    fields: [
      { id: 'host', label: 'Host', type: 'text', required: true, placeholder: 'web-1.example.com' },
      {
        id: 'port',
        label: 'SSH port',
        type: 'number',
        integer: true,
        min: 1,
        max: 65535,
        default: 22,
        required: false,
      },
      { id: 'env', label: 'Environment', type: 'select', options: ['staging', 'production'], required: false },
      { id: 'dry', label: 'Dry run first', type: 'toggle', default: true, required: false },
      { id: 'node', label: 'Build on node', type: 'node', required: false },
      {
        id: 'config',
        label: 'Server config or screenshot',
        type: 'file',
        required: true,
        help: 'nginx.conf or a screenshot of the panel',
      },
    ],
    submit_label: 'Save target',
  });
  await page.route(`**/api/v1/chat-requests/${request.id}/answer`, async (r) => {
    answers.push(r.request().postDataJSON());
    Object.assign(request, {
      state: 'answered',
      answer: {
        values: {
          host: 'web-1.example.com',
          port: 2222,
          dry: true,
          node: 'pi5-master',
          config: { name: 'nginx.conf', mime: 'text/plain', size: 13, attachment: 'config-nginx.conf' },
        },
      },
      summary: 'Host: web-1.example.com · SSH port: 2222',
      resolved_by: 'owner',
      delivered_to: chat.id,
      resolved_at: new Date().toISOString(),
    });
    await r.fulfill({ json: request });
  });
  await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
  await settle(page);
  const card = page.getByTestId('chat-request');
  await expect(card).toHaveAttribute('data-kind', 'form');
  const save = card.getByRole('button', { name: 'Save target' });
  await expect(save).toBeDisabled();
  await card.getByRole('textbox', { name: /^Host/ }).fill('web-1.example.com');
  await card.getByRole('spinbutton', { name: /^SSH port/ }).fill('2222');
  // The node picker lists the seeded nodes by name.
  const node = card.getByRole('combobox', { name: /^Build on node/ });
  await expect(node.locator('option', { hasText: 'pi5-master' })).toHaveCount(1);
  await node.selectOption('pi5-master');
  await card.locator('input[type="file"]').setInputFiles({
    name: 'nginx.conf',
    mimeType: 'text/plain',
    buffer: Buffer.from('listen 8080;\n'),
  });
  await expect(card.getByRole('button', { name: 'Remove nginx.conf' })).toBeVisible();
  await expect(save).toBeEnabled();
  await card.scrollIntoViewIfNeeded();
  await check(page, w, info, 'vm996-form-pending', { keepLayout: true });
  await save.click();
  await expect
    .poll(() => answers)
    .toEqual([
      {
        answer: {
          values: { host: 'web-1.example.com', port: 2222, dry: true, node: 'pi5-master' },
          files: {
            config: { name: 'nginx.conf', mime: 'text/plain', data: Buffer.from('listen 8080;\n').toString('base64') },
          },
        },
      },
    ]);
  await expect(card).toHaveAttribute('data-state', 'answered');
  await expect(card.getByRole('list', { name: 'Values' })).toContainText('nginx.conf');
  await check(page, w, info, 'vm996-form-answered', { keepLayout: true });
});

test('apply as owner (VM-998): what, why, risk and a diff preview; Reject needs a reason, Apply sends the call', async ({
  page,
}, info) => {
  const w = watch(page);
  const { chat, request, answers } = await mockedRequest(page, '01M96Z00000000000000000E2O', 'owner_action', {
    title: 'Remove push_public from the gates of shop',
    method: 'PATCH',
    path: '/projects/shop/config',
    body: { gates: { push_public: null } },
    what: 'Deletes the **push_public** gate of shop: pushes to the public mirror no longer wait for approval.',
    why: 'The mirror is private now (зеркало закрыто).',
    risk: 'high',
    diff: ' gates:\n-  push_public: owner\n+  (no gate)',
  });
  await page.route(`**/api/v1/chat-requests/${request.id}/answer`, async (r) => {
    const body = r.request().postDataJSON() as { answer: { decision: string; reason?: string } };
    answers.push(body);
    const rejected = body.answer.decision === 'reject';
    Object.assign(request, {
      state: 'answered',
      answer: rejected ? { decision: 'rejected', reason: body.answer.reason } : { decision: 'applied', status: 200 },
      summary: rejected ? `rejected: ${body.answer.reason}` : 'applied: PATCH /projects/shop/config → 200',
      resolved_by: 'owner',
      delivered_to: chat.id,
      resolved_at: new Date().toISOString(),
    });
    await r.fulfill({ json: request });
  });
  await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
  await settle(page);
  const card = page.getByTestId('chat-request');
  await expect(card).toHaveAttribute('data-kind', 'owner_action');
  await expect(card).toContainText('high risk');
  await expect(card).toContainText('The mirror is private now');
  await expect(card.getByText('PATCH /api/v1/projects/shop/config')).toBeVisible();
  await card.scrollIntoViewIfNeeded();
  await check(page, w, info, 'vm998-owner-action-pending', { keepLayout: true });
  // Reject asks for a reason first; Back returns to Apply.
  await card.getByRole('button', { name: 'Reject…' }).click();
  const reject = card.getByRole('button', { name: 'Reject', exact: true });
  await expect(reject).toBeDisabled();
  await card.getByRole('button', { name: 'Back' }).click();
  await card.getByRole('button', { name: 'Apply' }).click();
  await expect.poll(() => answers).toEqual([{ answer: { decision: 'apply' } }]);
  await expect(card).toHaveAttribute('data-state', 'answered');
  await expect(card).toContainText('applied: PATCH /projects/shop/config');
  await check(page, w, info, 'vm998-owner-action-applied', { keepLayout: true });
});

test('plan window (VM-999): untick and edit items, Apply selected; the per-item results show afterwards', async ({
  page,
}, info) => {
  const w = watch(page);
  const task = (id: string, title: string, priority: number) => ({
    id,
    kind: 'task',
    title,
    checked: true,
    fields: [
      { key: 'type', value: 'feature', options: ['feature', 'bug', 'chore'] },
      { key: 'priority', value: priority },
      { key: 'acceptance', value: 'Pages of 50 with a cursor; the last page says so', multiline: true },
    ],
  });
  const { chat, request, answers } = await mockedRequest(page, '01M96Z00000000000000000E2P', 'plan', {
    title: 'Paging for the runs list',
    text: 'Three tasks and a decision; untick what you do not want.',
    items: [
      task('api', 'Cursor paging for GET /runs', 1),
      task('ui', 'Load more button on the runs page (довга назва, щоб перевірити перенос рядка на телефоні)', 2),
      task('cli', 'vibem run ls --cursor', 3),
      { id: 'mem', kind: 'memory', title: 'Decision: cursor paging everywhere', checked: false, fields: [] },
    ],
  });
  await page.route(`**/api/v1/chat-requests/${request.id}/answer`, async (r) => {
    answers.push(r.request().postDataJSON());
    Object.assign(request, {
      state: 'answered',
      answer: {
        approved: [
          {
            id: 'api',
            kind: 'task',
            title: 'Cursor paging for GET /runs and /tasks',
            fields: {},
            edited: ['title', 'priority'],
          },
          { id: 'cli', kind: 'task', title: 'vibem run ls --cursor', fields: {}, edited: [] },
        ],
        declined: ['ui', 'mem'],
        results: [
          { item: 'api', status: 'applied', ref: 'SHOP-90' },
          { item: 'cli', status: 'failed', note: 'duplicate of SHOP-12' },
        ],
      },
      summary: '2 of 4 approved (1 edited) · 1 applied, 1 failed',
      resolved_by: 'owner',
      delivered_to: chat.id,
      resolved_at: new Date().toISOString(),
    });
    await r.fulfill({ json: request });
  });
  await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
  await settle(page);
  const card = page.getByTestId('chat-request');
  await expect(card).toHaveAttribute('data-kind', 'plan');
  await expect(card).toContainText('3 of 4 selected');
  await card.getByRole('checkbox', { name: /^Include: Load more button/ }).uncheck();
  await card.getByRole('button', { name: 'Edit Cursor paging for GET /runs' }).click();
  await card
    .getByRole('textbox', { name: 'Title of Cursor paging for GET /runs' })
    .fill('Cursor paging for GET /runs and /tasks');
  await card.locator('[data-item="api"]').getByRole('spinbutton', { name: 'priority' }).fill('0');
  await card.scrollIntoViewIfNeeded();
  await check(page, w, info, 'vm999-plan-pending', { keepLayout: true });
  await card.getByRole('button', { name: 'Apply selected (2)' }).click();
  await expect
    .poll(() => answers)
    .toEqual([
      {
        answer: {
          items: [
            { id: 'api', approved: true, title: 'Cursor paging for GET /runs and /tasks', fields: { priority: 0 } },
            { id: 'ui', approved: false },
            { id: 'cli', approved: true },
            { id: 'mem', approved: false },
          ],
        },
      },
    ]);
  await expect(card).toHaveAttribute('data-state', 'answered');
  const items = card.getByRole('list', { name: 'Plan items' });
  await expect(items).toContainText('created SHOP-90');
  await expect(items).toContainText('failed: duplicate of SHOP-12');
  await check(page, w, info, 'vm999-plan-answered', { keepLayout: true });
});

test('diff window (VM-1000): config, prompt, lane and pipeline changes as a diff, unified or side by side; Apply and Reject', async ({
  page,
}, info) => {
  const w = watch(page);
  const changes = [
    {
      id: '01M96Z00000000000000000ED1',
      spec: {
        title: 'Remove push_public from the gates of shop',
        target: 'config',
        subject: 'gates of project shop',
        format: 'yaml',
        before: 'gates:\n  deploy: owner\n  push_public: owner\n',
        after: 'gates:\n  deploy: owner\n',
        what: 'Pushes to the mirror no longer wait for approval.',
        risk: 'medium',
        apply: { method: 'PATCH', path: '/projects/shop/config', body: { gates: { push_public: null } } },
      },
    },
    {
      id: '01M96Z00000000000000000ED2',
      spec: {
        title: 'Dev prompt: one test command at a time',
        target: 'prompt',
        subject: 'prompt dev (project shop)',
        format: 'markdown',
        before: '## Tests\n- Run the tests of the files you touched.\n',
        after:
          '## Tests\n- Run the tests of the files you touched, one command at a time.\n- Never in the background.\n',
        risk: 'low',
      },
    },
    {
      id: '01M96Z00000000000000000ED3',
      spec: {
        title: 'Lane R order',
        target: 'lane',
        subject: 'lane R',
        before: 'SHOP-1\nSHOP-2\nSHOP-3\n',
        after: 'SHOP-2\nSHOP-1\nSHOP-3\n',
        risk: 'low',
      },
    },
    {
      id: '01M96Z00000000000000000ED4',
      spec: {
        title: 'Pipeline deploy-web: add a smoke step',
        target: 'pipeline',
        subject: 'pipeline deploy-web',
        format: 'yaml',
        before: 'steps:\n  - name: build\n    run: pnpm build\n  - name: deploy\n    run: ./deploy.sh\n',
        after:
          'steps:\n  - name: build\n    run: pnpm build\n  - name: deploy\n    run: ./deploy.sh\n  - name: smoke\n    run: curl -fsS https://shop.example.com/health\n',
        risk: 'low',
      },
    },
  ];
  const shop = await api<Item>(page, '/projects/shop');
  const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
  const chat = runs.find((r) => r.mode === 'chat' && r.status === 'idle')!;
  const requests = changes.map((c, i) => ({
    id: c.id,
    project_id: shop.id,
    run_id: chat.id,
    kind: 'diff',
    spec: c.spec,
    state: 'pending',
    answer: null as unknown,
    summary: null as string | null,
    resolved_by: null as string | null,
    delivered_to: null as string | null,
    created_by: `run:${chat.id}`,
    // After the seeded chat's newest turn, in order (as in the VM-994 test above).
    created_at: new Date(Date.now() + 2 * 3600_000 + i * 1000).toISOString(),
    resolved_at: null as string | null,
    expires_at: new Date(Date.now() + 7 * 86400_000).toISOString(),
  }));
  const answers: { id: string; body: unknown }[] = [];
  await page.route(`**/api/v1/runs/${chat.id}/chat-requests*`, (r) => r.fulfill({ json: { items: requests } }));
  await page.route('**/api/v1/chat-requests/*/answer', async (r) => {
    const id = r.request().url().split('/chat-requests/')[1]!.split('/')[0]!;
    const body = r.request().postDataJSON() as { answer: { decision: string; reason?: string } };
    answers.push({ id, body });
    const req = requests.find((x) => x.id === id)!;
    const rejected = body.answer.decision === 'reject';
    const owner = !!(req.spec as { apply?: unknown }).apply;
    Object.assign(req, {
      state: 'answered',
      answer: rejected
        ? { decision: 'rejected', reason: body.answer.reason }
        : owner
          ? { decision: 'applied', status: 200 }
          : { decision: 'approved' },
      summary: rejected
        ? `rejected: ${body.answer.reason}`
        : owner
          ? 'applied: PATCH /projects/shop/config → 200'
          : 'approved',
      resolved_by: 'owner',
      delivered_to: chat.id,
      resolved_at: new Date().toISOString(),
    });
    await r.fulfill({ json: req });
  });
  // The transcript is virtualised (VirtualList: rows within 900 px of the viewport are mounted). On an 844 px phone
  // the four tall diff cards at the end did not always fit that window, so the first one was sometimes not mounted
  // (VM-1231): a taller phone viewport keeps all four mounted; the width stays 390 px.
  if (info.project.name === 'phone') await page.setViewportSize({ width: 390, height: 2400 });
  await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
  await settle(page);
  const cards = page.locator('[data-testid="chat-request"][data-kind="diff"]');
  await expect(cards).toHaveCount(4);
  // By title: once answered a card becomes the compact done line, which has no data-kind.
  const config = page.locator('[data-testid="chat-request"]').filter({ hasText: 'Remove push_public from the gates' });
  await expect(config).toContainText('Apply makes PATCH /api/v1/projects/shop/config with your rights');
  await expect(config).toContainText('push_public: owner');
  await config.getByRole('radio', { name: 'side by side' }).click();
  await expect(config.getByRole('region', { name: 'Before' })).toContainText('push_public: owner');
  await expect(config.getByRole('region', { name: 'After' })).not.toContainText('push_public');
  await config.scrollIntoViewIfNeeded();
  await check(page, w, info, 'vm1000-diff-config-side-by-side', { keepLayout: true });
  await config.getByRole('button', { name: 'Apply' }).click();
  await expect(config).toHaveAttribute('data-state', 'answered');
  await expect(config).toContainText('applied: PATCH /projects/shop/config');
  // The prompt, lane and pipeline diffs: Apply approves (the session makes the change), one is rejected with a reason.
  const prompt = page.locator('[data-testid="chat-request"]').filter({ hasText: 'Dev prompt: one test command' });
  await expect(prompt).toContainText('Never in the background.');
  await expect(prompt).toContainText('the session makes the change and reports the result here');
  await prompt.getByRole('button', { name: 'Apply' }).click();
  await expect(prompt).toContainText('answered: approved');
  const lane = page.locator('[data-testid="chat-request"]').filter({ hasText: 'Lane R order' });
  await lane.getByRole('button', { name: 'Reject…' }).click();
  await lane.getByRole('textbox', { name: 'Why reject' }).fill('SHOP-1 must stay first');
  await lane.getByRole('button', { name: 'Reject', exact: true }).click();
  await expect(lane).toContainText('rejected: SHOP-1 must stay first');
  const pipeline = page.locator('[data-testid="chat-request"]').filter({ hasText: 'Pipeline deploy-web' });
  await expect(pipeline).toContainText('curl -fsS https://shop.example.com/health');
  await pipeline.scrollIntoViewIfNeeded();
  await check(page, w, info, 'vm1000-diff-pipeline', { keepLayout: true });
  expect(answers.map((a) => [a.id.slice(-3), a.body])).toEqual([
    ['ED1', { answer: { decision: 'apply' } }],
    ['ED2', { answer: { decision: 'apply' } }],
    ['ED3', { answer: { decision: 'reject', reason: 'SHOP-1 must stay first' } }],
  ]);
});

test('progress card (VM-1001): a job and a run live in the chat with status, log tail, Stop, Retry and Open', async ({
  page,
}, info) => {
  const w = watch(page);
  const shop = await api<Item>(page, '/projects/shop');
  const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
  const chat = runs.find((r) => r.mode === 'chat' && r.status === 'idle')!;
  const JOB = '01M96Z00000000000000000J0B';
  const RUN = '01M96Z0000000000000000RVN1';
  const NEXT = '01M96Z0000000000000000RVN2';
  const started = new Date(Date.now() - 95_000).toISOString();
  const progress: Record<string, Record<string, unknown>> = {
    PG1: {
      ref: { type: 'job', id: JOB },
      label: 'package_sync',
      status: 'running',
      ended: false,
      ok: false,
      percent: 40,
      message: 'nix profile for shop',
      error: null,
      created_at: started,
      started_at: started,
      ended_at: null,
      log: [
        'resolving jq 1.7.1, ripgrep 14.1.0',
        'fetching 12 store paths (38.2 MiB)',
        'building profile generation 7 — 日本語のログ行も折り返す',
      ],
      can_stop: true,
      can_retry: false,
      open_path: `/jobs?job=${JOB}`,
      project: null,
    },
    PG2: {
      ref: { type: 'run', id: RUN },
      label: 'dev',
      status: 'failed',
      ended: true,
      ok: false,
      percent: null,
      message: null,
      error: 'exit 1: pnpm test failed (3 files)',
      created_at: started,
      started_at: started,
      ended_at: new Date(Date.now() - 20_000).toISOString(),
      log: ['placement node-a', 'container started', 'agent exited with code 1'],
      can_stop: false,
      can_retry: true,
      open_path: `/projects/shop/runs/${RUN}`,
      project: 'shop',
    },
  };
  const request = (id: string, i: number, spec: Record<string, unknown>, answered?: Record<string, unknown>) => ({
    id: `01M96Z00000000000000000${id}`,
    project_id: shop.id,
    run_id: chat.id,
    kind: 'progress',
    spec,
    state: answered ? 'answered' : 'pending',
    answer: answered ?? null,
    summary: answered ? 'failed after 1m 15s: exit 1: pnpm test failed (3 files)' : null,
    resolved_by: answered ? 'system' : null,
    delivered_to: answered ? chat.id : null,
    created_by: `run:${chat.id}`,
    created_at: new Date(Date.now() + 2 * 3600_000 + i * 1000).toISOString(),
    resolved_at: answered ? new Date().toISOString() : null,
    expires_at: new Date(Date.now() + 7 * 86400_000).toISOString(),
  });
  const requests = [
    request('PG1', 0, {
      ref: { type: 'job', id: JOB },
      title: 'Job package_sync',
      what: 'Installing **jq** and **ripgrep** for the deploy scripts',
    }),
    request(
      'PG2',
      1,
      { ref: { type: 'run', id: RUN }, title: 'Run dev' },
      { ref: { type: 'run', id: RUN }, status: 'failed', ok: false, error: 'exit 1', retries: 0 },
    ),
  ];
  const calls: string[] = [];
  await page.route(`**/api/v1/runs/${chat.id}/chat-requests*`, (r) => r.fulfill({ json: { items: requests } }));
  await page.route('**/api/v1/chat-requests/*/progress', (r) => {
    const id = r.request().url().split('/chat-requests/')[1]!.split('/')[0]!;
    return r.fulfill({ json: progress[id.slice(-3)] });
  });
  await page.route(`**/api/v1/jobs/${JOB}/cancel`, async (r) => {
    calls.push('cancel job');
    Object.assign(progress.PG1!, {
      status: 'cancelled',
      ended: true,
      ended_at: new Date().toISOString(),
      can_stop: false,
      can_retry: true,
    });
    Object.assign(requests[0]!, {
      state: 'answered',
      answer: { ref: { type: 'job', id: JOB }, status: 'cancelled', ok: false, error: null, retries: 0 },
      summary: 'cancelled after 1m 40s',
      resolved_by: 'system',
    });
    await r.fulfill({ json: {} });
  });
  await page.route('**/api/v1/chat-requests/*/retry', async (r) => {
    calls.push(`retry ${r.request().url().split('/chat-requests/')[1]!.split('/')[0]!.slice(-3)}`);
    Object.assign(progress.PG2!, {
      ref: { type: 'run', id: NEXT },
      status: 'queued',
      ended: false,
      error: null,
      ended_at: null,
      started_at: null,
      created_at: new Date().toISOString(),
      log: [],
      can_stop: true,
      can_retry: false,
      open_path: `/projects/shop/runs/${NEXT}`,
    });
    Object.assign(requests[1]!, {
      state: 'pending',
      answer: null,
      summary: null,
      spec: { ref: { type: 'run', id: NEXT }, title: 'Run dev', retries: 1 },
    });
    await r.fulfill({ json: requests[1] });
  });
  await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
  await settle(page);
  const cards = page.locator('[data-testid="chat-request"][data-kind="progress"]');
  await expect(cards).toHaveCount(2);
  const job = cards.nth(0);
  await expect(job).toContainText('Job package_sync');
  await expect(job).toContainText('running');
  await expect(job).toContainText('40% · nix profile for shop');
  await expect(job.getByRole('progressbar', { name: 'Progress' })).toHaveAttribute('aria-valuenow', '40');
  await expect(job.getByLabel('Last log lines')).toContainText('building profile generation 7');
  await expect(job.getByRole('link', { name: 'Open' })).toHaveAttribute('href', `/jobs?job=${JOB}`);
  await expect(job.getByRole('button', { name: 'Retry' })).toHaveCount(0);
  await expect(job.getByRole('button', { name: 'Send answer' })).toHaveCount(0);
  const run = cards.nth(1);
  await expect(run).toHaveAttribute('data-state', 'answered');
  await expect(run).toContainText('exit 1: pnpm test failed (3 files)');
  await expect(run).toContainText('The session was told: failed after 1m 15s');
  await expect(run.getByRole('link', { name: 'Open' })).toHaveAttribute('href', `/projects/shop/runs/${RUN}`);
  await job.scrollIntoViewIfNeeded();
  await check(page, w, info, 'vm1001-progress-cards', { keepLayout: true });

  // Stop the job: it ends, the card shows the outcome the session was told.
  await job.getByRole('button', { name: 'Stop' }).click();
  await expect(job).toHaveAttribute('data-state', 'answered');
  await expect(job).toContainText('cancelled');
  await expect(job).toContainText('The session was told: cancelled after 1m 40s');
  await expect(job.getByRole('button', { name: 'Stop' })).toHaveCount(0);

  // Retry the failed run: the card follows the new run.
  await run.getByRole('button', { name: 'Retry' }).click();
  await expect(run).toHaveAttribute('data-state', 'pending');
  await expect(run).toContainText('queued');
  await expect(run).toContainText('retried 1×');
  await expect(run.getByRole('link', { name: 'Open' })).toHaveAttribute('href', `/projects/shop/runs/${NEXT}`);
  await run.scrollIntoViewIfNeeded();
  await check(page, w, info, 'vm1001-progress-retried', { keepLayout: true });
  expect(calls).toEqual(['cancel job', 'retry PG2']);
});

test('follow-up card (VM-1002): waiting with its condition and Cancel, fired with its result, the header requests panel (VM-1363)', async ({
  page,
}, info) => {
  const w = watch(page);
  const shop = await api<Item>(page, '/projects/shop');
  const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
  const chat = runs.find((r) => r.mode === 'chat' && r.status === 'idle')!;
  const fired = new Date(Date.now() - 600_000).toISOString();
  const request = (id: string, i: number, over: Record<string, unknown>) => ({
    id: `01M97Z00000000000000000${id}`,
    project_id: shop.id,
    run_id: chat.id,
    kind: 'follow_up',
    state: 'pending',
    answer: null,
    summary: null,
    resolved_by: null,
    delivered_to: null,
    created_by: `run:${chat.id}`,
    created_at: new Date(Date.now() + 2 * 3600_000 + i * 1000).toISOString(),
    resolved_at: null,
    expires_at: new Date(Date.now() + 7 * 86400_000).toISOString(),
    ...over,
  });
  const requests = [
    request('FU1', 0, {
      spec: {
        when: { on: 'task_merged', task: 'SHOP-12', task_id: '01M97Z0000000000000000TASK' },
        instruction:
          'Verify the **push** of SHOP-12 on main: run the checkout tests and tell the owner what failed — ' +
          '日本語の説明も折り返す. Then close the task.',
      },
    }),
    request('FU2', 1, {
      spec: { when: { on: 'time', at: fired }, title: 'Morning queue check', instruction: 'Look at the review queue.' },
      state: 'answered',
      answer: {
        fired_at: fired,
        met: true,
        note: 'it is 09:00 UTC',
        results: [{ item: 'result', status: 'applied', note: '3 tasks in review, SHOP-9 waits for the owner' }],
      },
      summary: 'fired: it is 09:00 UTC · result applied: 3 tasks in review',
      resolved_by: 'system',
      delivered_to: chat.id,
      resolved_at: fired,
    }),
    // Of an earlier session: only in the header's requests panel (VM-1363).
    request('FU3', 2, {
      run_id: '01M97Z0000000000000000RVN9',
      spec: { when: { on: 'run_ended', run: '01M97Z0000000000000000RVN8' }, instruction: 'Read its handoff.' },
    }),
  ];
  const cancelled: string[] = [];
  await page.route(`**/api/v1/runs/${chat.id}/chat-requests*`, (r) => r.fulfill({ json: { items: requests } }));
  await page.route('**/api/v1/chat-requests/*/cancel', async (r) => {
    const id = r.request().url().split('/chat-requests/')[1]!.split('/')[0]!;
    cancelled.push(id.slice(-3));
    const req = requests.find((x) => x.id === id)!;
    Object.assign(req, { state: 'cancelled', summary: 'dismissed by the owner', resolved_by: 'owner' });
    await r.fulfill({ json: req });
  });
  await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
  await settle(page);
  const cards = page.locator('[data-testid="chat-request"][data-kind="follow_up"]');
  await expect(cards).toHaveCount(2);
  const waiting = cards.nth(0);
  await expect(waiting).toHaveAttribute('data-state', 'pending');
  await expect(waiting).toContainText('Follow-up: SHOP-12 merged');
  await expect(waiting).toContainText('When: SHOP-12 merged');
  await expect(waiting).toContainText('Verify the push of SHOP-12 on main');
  await expect(waiting.getByRole('button', { name: 'Cancel follow-up' })).toBeVisible();
  const done = cards.nth(1);
  await expect(done).toHaveAttribute('data-state', 'answered');
  await expect(done).toContainText('Morning queue check');
  await expect(done).toContainText('it is 09:00 UTC');
  await expect(done).toContainText('3 tasks in review, SHOP-9 waits for the owner');
  await expect(done.getByRole('button', { name: /Cancel/ })).toHaveCount(0);
  await waiting.scrollIntoViewIfNeeded();
  await check(page, w, info, 'vm1002-follow-ups', { keepLayout: true });

  // The header's requests button (VM-1363): the waiting follow-ups (an earlier session's too) and the recent one.
  const button = page.getByTestId('chat-requests-button');
  await expect(page.getByTestId('chat-requests-count')).toHaveText('2');
  // Beside it and the filter the status pill stays whole, on a phone too (VM-1371: Compact is in the session menu there).
  const pill = page.getByTestId('chat-status-bar').getByText('sleeping', { exact: true }).first();
  const [pillBox, group] = await Promise.all([
    pill.boundingBox(),
    pill.evaluate((el) => el.closest('.overflow-hidden')!.getBoundingClientRect().toJSON() as DOMRect),
  ]);
  expect(pillBox!.x + pillBox!.width, 'status pill not clipped').toBeLessThanOrEqual(group.x + group.width + 1);
  await button.click();
  const panel = page.getByTestId('chat-requests-panel');
  await expect(panel.getByTestId('chat-requests-follow-up')).toHaveCount(2);
  await expect(panel).toContainText('SHOP-12 merged');
  await expect(panel).toContainText('run 01M97Z0000000000000000RVN8 ended');
  await expect(panel).toContainText('Read its handoff.');
  await panel.getByTestId('chat-requests-recent').locator('summary').click();
  await expect(panel.getByTestId('chat-requests-recent-item')).toContainText('3 tasks in review, SHOP-9 waits');
  await check(page, w, info, 'vm1363-requests-panel', { keepLayout: true });
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);

  // Cancel from the card and from the panel (an earlier session's follow-up).
  await waiting.getByRole('button', { name: 'Cancel follow-up' }).click();
  // Now one line (no card): the follow-up and why it no longer waits.
  await expect(page.locator('[data-testid="chat-request"][data-state="cancelled"]')).toContainText(
    'Follow-up: SHOP-12 merged — cancelled: dismissed by the owner',
  );
  await expect(cards).toHaveCount(1);
  await expect(page.getByTestId('chat-requests-count')).toHaveText('1');
  await button.click();
  await panel.getByTestId('chat-requests-follow-up').getByRole('button', { name: 'Cancel' }).click();
  // Nothing armed any more: no badge; the button stays for the recent ones.
  await expect(page.getByTestId('chat-requests-count')).toHaveCount(0);
  expect(cancelled).toEqual(['FU1', 'FU3']);
});

test('screen long chat opens at its newest message above the pinned composer (task 538)', async ({ page }, info) => {
  const w = watch(page);
  const shop = await api<Item>(page, '/projects/shop');
  const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
  const chat = runs.find((r) => r.mode === 'chat' && r.status === 'idle')!;
  await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
  await settle(page);
  const composer = page.getByRole('textbox', { name: 'Message' });
  await expect(composer).toBeVisible();
  // At the end: the main area cannot scroll further, and the last transcript row ends above the composer.
  await expect
    .poll(() => page.locator('#main').evaluate((m) => m.scrollHeight - m.clientHeight - m.scrollTop), {
      timeout: loadMs(5000),
    })
    .toBeLessThan(2);
  const lastRow = await page.locator('[data-vkey]').last().boundingBox();
  const box = await page.getByTestId('composer-box').boundingBox();
  expect(lastRow && box && lastRow.y + lastRow.height <= box.y, 'newest row above the composer').toBe(true);
  mkdirSync(join(SHOTS, info.project.name), { recursive: true });
  await page.screenshot({ path: join(SHOTS, info.project.name, 'chat-long-open.png') });
  // Scrolled up: the composer stays in view.
  await page.locator('#main').evaluate((m) => (m.scrollTop = 0));
  await expect(composer).toBeInViewport();
  expect(w.problems, 'chat-long: errors').toEqual([]);
});

test('composer drafts survive tab switches and reloads; a failed send keeps them, a sent one clears (VM-83)', async ({
  page,
}, info) => {
  const w = watch(page);
  const shop = await api<Item>(page, '/projects/shop');
  const draftKey = `vm-draft:controller:${shop.id}`;
  await page.goto(`${base()}/projects/shop/controller`);
  await settle(page);
  const composer = page.getByRole('textbox', { name: 'Message' });
  await composer.fill('A draft that must not be lost — чернетка');
  await page.getByTestId('attach-files').setInputFiles({
    name: 'notes.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('pending attachment'),
  });
  await expect(page.getByLabel('Attachments').getByText('notes.txt')).toBeVisible();
  // Another tab of the project, then back: the text and the "draft" dot on the Controller tab.
  await page
    .getByRole('navigation', { name: 'Project sections' })
    .getByRole('link', { name: /^Board/ })
    .click();
  await settle(page);
  const controllerTab = page
    .getByRole('navigation', { name: 'Project sections' })
    .getByRole('link', { name: /^Controller/ });
  await expect(controllerTab.getByLabel('(unsent draft)')).toBeVisible();
  await controllerTab.click();
  await expect(composer).toHaveValue('A draft that must not be lost — чернетка');
  // A full reload: the text and the pending attachment are back.
  await page.reload();
  await settle(page);
  await expect(composer).toHaveValue('A draft that must not be lost — чернетка');
  await expect(page.getByLabel('Attachments').getByText('notes.txt')).toBeVisible();
  await check(page, w, info, 'composer-draft-restored');

  // A failed send keeps the draft; a sent message clears it (the send is mocked: the seeded session stays as it is).
  let fail = true;
  await page.route(`**/api/v1/projects/${shop.id}/controller`, async (r) => {
    if (r.request().method() !== 'POST') return r.continue();
    if (fail) return r.fulfill({ status: 409, json: { error: { code: 'conflict', message: 'no node is free' } } });
    const current = await page.request.get(`${base()}/api/v1/projects/${shop.id}/controller`);
    return r.fulfill({ status: 200, json: await current.json() });
  });
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByText('no node is free')).toBeVisible();
  await page.reload();
  await settle(page);
  await expect(composer).toHaveValue('A draft that must not be lost — чернетка');
  fail = false;
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(composer).toHaveValue('');
  await expect.poll(() => page.evaluate((k) => localStorage.getItem(k), draftKey)).toBeNull();
  await page.reload();
  await settle(page);
  await expect(composer).toHaveValue('');
  await expect(page.getByLabel('Attachments').getByText('notes.txt')).toHaveCount(0);

  // Signing out removes every draft (the logout is mocked so the shared e2e session stays valid).
  await composer.fill('left on a shared machine');
  await page.goto(`${base()}/more`);
  await settle(page);
  expect(await page.evaluate((k) => localStorage.getItem(k), draftKey)).not.toBeNull();
  await page.route('**/api/v1/auth/logout', (r) => r.fulfill({ status: 200, json: { ok: true } }));
  await page.getByRole('button', { name: 'Sign out' }).first().click();
  await expect
    .poll(() => page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('vm-draft:'))))
    .toEqual([]);
});

test('chat messages show HH:mm:ss and a day separator (VM-72)', async ({ page }, info) => {
  const w = watch(page);
  await page.goto(`${base()}/projects/shop/controller`);
  await settle(page);
  const transcript = page.getByRole('region', { name: 'Transcript' }).last();
  // The messages are seeded when the worker's master starts: a suite that crosses midnight sees them as Yesterday
  // (VM-539). The labels themselves are unit-tested (chatDayLabel).
  await expect(transcript.getByRole('separator', { name: /^(Today|Yesterday)$/ }).first()).toBeVisible();
  const time = transcript.locator('time').first();
  await expect(time).toHaveText(/^\d{2}:\d{2}:\d{2}$/);
  await expect(time).toHaveAttribute('title', /^\w{3}, \d{1,2} \w+ \d{4}, \d{2}:\d{2}:\d{2}$/);
  await check(page, w, info, 'chat-times');
});

test('task keys in the controller chat are links with a preview popover (VM-159)', async ({ page }, info) => {
  const w = watch(page);
  const phone = info.project.name === 'phone';
  const lookups: string[] = [];
  page.on('request', (r) => {
    if (r.url().includes('/api/v1/tasks/lookup')) lookups.push(r.url());
  });
  await page.goto(`${base()}/projects/shop/controller`);
  await settle(page);
  const transcript = page.getByRole('region', { name: 'Transcript' }).last();
  // Known keys link in the owner's message and the reply (bold, inline code); unknown keys, fenced code and URLs not.
  const link = transcript.locator('[data-task-ref="SHO-1"]').last();
  await expect(link).toBeVisible();
  await expect(transcript.locator('[data-task-ref="SHO-2"]')).toHaveCount(2);
  await expect(transcript.locator('code [data-task-ref="SHO-2"]')).toHaveCount(1);
  await expect(transcript.getByText(/SHO-999 does not exist/)).toBeVisible();
  await expect(transcript.locator('[data-task-ref="SHO-999"]')).toHaveCount(0);
  await expect(transcript.locator('pre [data-task-ref], a[href^="https://"] [data-task-ref]')).toHaveCount(0);
  // One batch request for every key on the screen.
  expect(lookups).toHaveLength(1);

  const popover = page.locator('[data-task-popover="SHO-1"]');
  if (phone) await link.tap();
  else await link.hover();
  await expect(popover).toBeVisible();
  await expect(popover).toContainText('SHO-1');
  await expect(popover).toContainText('Checkout: apply VAT per country');
  await expect(popover).toContainText(/in progress/i);
  await expect(popover).toContainText('P2');
  await expect(popover).toContainText('feature');
  await expect(popover).toContainText('Rates come from the tax table');
  await expect(popover.getByRole('button', { name: 'Open' })).toBeVisible();
  await expect(popover.getByRole('button', { name: 'Copy key' })).toBeVisible();
  // Inside the screen, also at 390 px.
  const box = (await popover.boundingBox())!;
  const view = page.viewportSize()!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(view.width);
  expect(box.y + box.height).toBeLessThanOrEqual(view.height);
  await expect(page).toHaveURL(/\/projects\/shop\/controller/); // the first tap previews, it does not open
  const dir = join(SHOTS, info.project.name);
  mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: join(dir, 'task-ref-popover.png') });

  // Esc closes; keyboard focus opens it again; hovering again asks the server nothing.
  await page.keyboard.press('Escape');
  await expect(popover).toBeHidden();
  if (!phone) {
    await page.mouse.move(0, 0);
    await link.focus();
    await expect(popover).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(popover).toBeHidden();
    await expect(link).toBeFocused();
    await link.hover();
    await expect(popover).toBeVisible();
  } else {
    await link.tap();
    await expect(popover).toBeVisible();
  }
  expect(lookups).toHaveLength(1);

  // Open (button on desktop, second tap on the phone) shows the task drawer.
  if (phone) await link.tap();
  else await popover.getByRole('button', { name: 'Open' }).click();
  await expect(page).toHaveURL(/\/projects\/shop\/board\?task=SHO-1/);
  const drawer = page.locator('[aria-label="Task details"]').first();
  await expect(drawer).toBeVisible();
  await expect(drawer).toContainText('Checkout: apply VAT per country');
  expect(w.problems).toEqual([]);
});

test('controller chat works on a paused project (VM-160); the line says what pause stops, Run now stays (VM-939)', async ({
  page,
}, info) => {
  const w = watch(page);
  expect((await page.request.post(`${base()}/api/v1/projects/sync-music/pause`)).ok()).toBe(true);
  try {
    await page.goto(`${base()}/projects/sync-music/controller`);
    await settle(page);
    const head = page.getByTestId('project-head');
    await expect(head).toContainText('paused');
    // Paused stops only automatic starts: the scheduler line says so, and a start by hand stays offered.
    // (below the sticky head on phones)
    await expect(page.locator('#main')).toContainText('automatic runs stopped; manual runs and active runs continue');
    await expect(head.getByRole('button', { name: /^Run now/ }).first()).toBeEnabled();
    await page.screenshot({ path: join(SHOTS, info.project.name, 'vm939-paused-head.png') });
    await page.getByRole('textbox', { name: 'Message' }).fill('What is still open before the release?');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    // The pause no longer refuses the session; this throwaway master has no connected node, so placement answers.
    await expect(page.getByText(/No node can take the run/)).toBeVisible();
    await expect(page.locator('#main')).not.toContainText(/is paused; resume it/);
    await page.screenshot({ path: join(SHOTS, info.project.name, 'controller-paused.png') });
  } finally {
    await page.request.post(`${base()}/api/v1/projects/sync-music/resume`);
  }
  expect(w.problems).toEqual([]);
});

test('tables and charts (VM-1003): a sortable table and dataset charts inline with tooltips, light and dark', async ({
  page,
}, info) => {
  const w = watch(page);
  const shop = await api<Item>(page, '/projects/shop');
  const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
  const chat = runs.find((r) => r.mode === 'chat' && r.status === 'idle')!;
  const request = (id: string, i: number, kind: 'table' | 'chart', spec: Record<string, unknown>) => ({
    id: `01M97Z00000000000000000${id}`,
    project_id: shop.id,
    run_id: chat.id,
    kind,
    spec,
    state: 'answered',
    answer: { shown: true },
    summary: spec.dataset ? 'shown: dataset' : 'shown: rows',
    resolved_by: 'system',
    delivered_to: null,
    created_by: `run:${chat.id}`,
    created_at: new Date(Date.now() + 2 * 3600_000 + i * 1000).toISOString(),
    resolved_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 7 * 86400_000).toISOString(),
  });
  const day = (d: number) => new Date(Date.UTC(2026, 11, 1 + d)).toISOString();
  const usage = {
    columns: [
      { key: 'at', label: 'Day', format: 'time' },
      { key: 'acc_a', label: 'main subscription', format: 'usd', account_color: 2 },
      { key: 'acc_b', label: 'チーム', format: 'usd', account_color: 9 },
      { key: 'acc_none', label: 'no account', format: 'usd' },
    ],
    rows: Array.from({ length: 7 }, (_, i) => ({ at: day(i), acc_a: 1.5 + i, acc_b: i % 2 ? 0.75 : 0, acc_none: 0.2 })),
    x: 'at',
    series: ['acc_a', 'acc_b', 'acc_none'],
    type: 'stacked',
    generated_at: new Date().toISOString(),
    note: 'Cost per day, last 7d · project shop',
  };
  const memory = {
    columns: [
      { key: 'at', label: 'Time', format: 'time' },
      { key: 'memory', label: 'Memory', format: 'percent' },
      { key: 'cpu', label: 'CPU', format: 'percent' },
    ],
    rows: Array.from({ length: 60 }, (_, i) => ({
      at: new Date(Date.now() - (60 - i) * 60_000).toISOString(),
      memory: i === 30 ? null : 40 + (i % 10) * 3,
      cpu: 10 + (i % 7) * 5,
    })),
    x: 'at',
    series: ['memory', 'cpu'],
    type: 'line',
    generated_at: new Date().toISOString(),
    note: 'Node node-a, last 1h, averages per minute',
  };
  const data: Record<string, unknown> = { CH1: usage, CH2: memory };
  const requests = [
    request('TB1', 0, 'table', {
      title: 'Run costs this week',
      text: 'The three most expensive runs, **by cost**.',
      rows: [
        { run: 'dev VM-1003 tables and charts', cost: 1.25, tokens: 182_000, status: 'succeeded' },
        {
          run: 'test 夜間テスト run with a long non-Latin title that wraps',
          cost: 3.5,
          tokens: 412_500,
          status: 'failed',
        },
        { run: 'merge', cost: 0.12, tokens: null, status: 'succeeded' },
      ],
      columns: [
        { key: 'run', label: 'Run' },
        { key: 'cost', label: 'Cost', format: 'usd' },
        { key: 'tokens', label: 'Tokens', format: 'tokens' },
        { key: 'status', label: 'Status' },
      ],
    }),
    request('CH1', 1, 'chart', {
      title: 'Account usage',
      dataset: { name: 'account_usage', range: '7d', metric: 'cost' },
    }),
    request('CH2', 2, 'chart', {
      title: 'Memory of node-a',
      dataset: { name: 'node_history', node: '01M97Z0000000000000000NODE', range: '1h', metrics: ['memory', 'cpu'] },
    }),
  ];
  await page.route(`**/api/v1/runs/${chat.id}/chat-requests*`, (r) => r.fulfill({ json: { items: requests } }));
  await page.route('**/api/v1/chat-requests/*/data', (r) => {
    const id = r.request().url().split('/chat-requests/')[1]!.split('/')[0]!;
    return r.fulfill({ json: data[id.slice(-3)] });
  });
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.reload();
    await settle(page);
    const table = page.locator('[data-testid="chat-request"][data-kind="table"]');
    await expect(table).toContainText('Shown by');
    await expect(table).toContainText('Run costs this week');
    const rows = table.locator('tbody tr');
    await expect(rows).toHaveCount(3);
    await expect(rows.nth(0)).toContainText('dev VM-1003');
    // Sort by cost: the most expensive first, then the cheapest first.
    await table.getByRole('button', { name: 'Cost' }).click();
    await expect(table.getByRole('columnheader', { name: 'Cost' })).toHaveAttribute('aria-sort', 'descending');
    await expect(rows.nth(0)).toContainText('$3.50');
    await table.getByRole('button', { name: 'Cost' }).click();
    await expect(table.getByRole('columnheader', { name: 'Cost' })).toHaveAttribute('aria-sort', 'ascending');
    await expect(rows.nth(0)).toContainText('$0.12');
    // Tokens: the empty value stays last either way.
    await table.getByRole('button', { name: 'Tokens' }).click();
    await expect(rows.nth(0)).toContainText('413k');
    await expect(rows.nth(2)).toContainText('–');
    await table.scrollIntoViewIfNeeded();
    await check(page, w, info, `vm1003-table-${theme}`, { keepLayout: true });

    const charts = page.locator('[data-testid="chat-request"][data-kind="chart"]');
    await expect(charts).toHaveCount(2);
    const stacked = charts.nth(0);
    await expect(stacked.getByTestId('data-note')).toContainText('Cost per day, last 7d');
    await expect(stacked.getByTestId('data-chart')).toHaveAttribute('data-type', 'stacked');
    await expect(stacked.getByTestId('chart-legend')).toContainText('チーム');
    await expect(stacked.getByTestId('chart-tooltip')).toContainText('max $7.70');
    // The tooltip: the values of the bar under the pointer (the last day).
    const plot = stacked.getByTestId('data-chart');
    // hover() scrolls the chart into view first; a raw mouse move at an off-screen box hits nothing. The pointer
    // moves once: on a loaded node the transcript can still re-render or scroll under it (the chart then sees a
    // pointerleave), so the hover is repeated until the tooltip follows it (VM-1374).
    await expect(async () => {
      const box = (await plot.boundingBox())!;
      await plot.hover({ position: { x: box.width - 4, y: box.height / 2 } });
      await expect(stacked.getByTestId('chart-tooltip')).toContainText('$7.50', { timeout: loadMs(2000) });
    }).toPass({ timeout: loadMs(15_000) });
    await stacked.scrollIntoViewIfNeeded();
    await check(page, w, info, `vm1003-chart-stacked-${theme}`, { keepLayout: true });
    // The chart as a table, sortable too.
    await stacked.getByRole('radio', { name: 'Table' }).click();
    await expect(stacked.locator('tbody tr')).toHaveCount(7);
    await stacked.getByRole('radio', { name: 'Chart' }).click();

    const line = charts.nth(1);
    await expect(line.getByTestId('data-chart')).toHaveAttribute('data-type', 'line');
    await expect(line.getByTestId('data-note')).toContainText('Node node-a');
    const lplot = line.getByTestId('data-chart');
    // Scrolled into view first (a raw mouse move at an off-screen box hits nothing); repeated like the bar chart's.
    await expect(async () => {
      const lbox = (await lplot.boundingBox())!;
      await lplot.hover({ position: { x: 2, y: lbox.height / 2 } });
      await expect(line.getByTestId('chart-tooltip')).toContainText('40%', { timeout: loadMs(2000) });
    }).toPass({ timeout: loadMs(15_000) });
    await expect(line.getByTestId('chart-tooltip')).toContainText('Memory');
    await line.scrollIntoViewIfNeeded();
    await check(page, w, info, `vm1003-chart-line-${theme}`, { keepLayout: true });
  }
});

test('chat widgets round 3 (VM-1261): text columns keep their words, one date format per axis, the toggle at the right, cron in words', async ({
  page,
}, info) => {
  const w = watch(page);
  const shop = await api<Item>(page, '/projects/shop');
  const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
  const chat = runs.find((r) => r.mode === 'chat' && r.status === 'idle')!;
  const base0 = {
    project_id: shop.id,
    run_id: chat.id,
    delivered_to: null,
    created_by: `run:${chat.id}`,
    resolved_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 7 * 86400_000).toISOString(),
  };
  const shown = (id: string, i: number, kind: 'table' | 'chart', spec: Record<string, unknown>) => ({
    ...base0,
    id: `01M97Z00000000000000000${id}`,
    kind,
    spec,
    state: 'answered',
    answer: { shown: true },
    summary: 'shown: rows',
    resolved_by: 'system',
    created_at: new Date(Date.now() + 2 * 3600_000 + i * 1000).toISOString(),
  });
  const next = new Date(Date.now() + 5 * 86400_000).toISOString();
  // A line over the last 26 hours: its axis crosses midnight.
  const hours = Array.from({ length: 27 }, (_, i) => new Date(Date.now() - (26 - i) * 3600_000).toISOString());
  const long = 'research-checkout-service-production-eu-west-1-blue-green-deployment';
  const requests = [
    shown('TB1', 0, 'table', {
      title: 'Runs per mode, last 7 days',
      rows: [
        { mode: 'dev', runs: 41, cost: 12.4, tokens: 1_830_000, time: 5_400_000 },
        { mode: 'merge', runs: 9, cost: 0.6, tokens: 41_000, time: 600_000 },
        { mode: long, runs: 2, cost: 1.9, tokens: 230_000, time: 900_000 },
      ],
      columns: [
        { key: 'mode', label: 'Mode' },
        { key: 'runs', format: 'number' },
        { key: 'cost', format: 'usd' },
        { key: 'tokens', format: 'tokens' },
        { key: 'time', label: 'Time', format: 'duration_ms' },
      ],
    }),
    shown('CH1', 1, 'chart', {
      title: 'Cost per day',
      rows: [1, 2, 3, 4, 5, 6, 7].map((d) => ({ day: `2026-12-0${d}`, dev: 1 + d * 0.7, test: 0.5 + (d % 3) })),
      columns: [
        { key: 'day', label: 'Day' },
        { key: 'dev', format: 'usd' },
        { key: 'test', format: 'usd' },
      ],
      type: 'stacked',
      x: 'day',
      series: ['dev', 'test'],
    }),
    shown('CH2', 2, 'chart', {
      title: 'CPU over the last day',
      rows: hours.map((at, i) => ({ at, cpu: 10 + (i % 7) * 5 })),
      columns: [
        { key: 'at', label: 'Time', format: 'time' },
        { key: 'cpu', label: 'CPU', format: 'percent' },
      ],
      type: 'line',
      x: 'at',
      series: ['cpu'],
    }),
    {
      ...base0,
      id: '01M97Z00000000000000000FU1',
      kind: 'follow_up',
      spec: {
        when: { on: 'cron', cron: '0 9 * * 1', tz: 'Europe/Kyiv', at: next },
        title: 'Weekly summary',
        instruction: 'Summarise what moved.',
      },
      state: 'pending',
      answer: null,
      summary: null,
      resolved_by: null,
      resolved_at: null,
      created_at: new Date(Date.now() + 2 * 3600_000 + 3000).toISOString(),
    },
  ];
  await page.route(`**/api/v1/runs/${chat.id}/chat-requests*`, (r) => r.fulfill({ json: { items: requests } }));
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.reload();
    await settle(page);
    // Table: a short text value stays on one line on a phone too ('merg / e' before); the long one wraps.
    const table = page.locator('[data-testid="chat-request"][data-kind="table"]');
    await table.scrollIntoViewIfNeeded();
    const cell = (text: string) => table.locator('td', { hasText: text }).first();
    const merge = (await cell('merge').boundingBox())!;
    const dev = (await cell('dev').boundingBox())!;
    expect(merge.height, '"merge" on one line').toBeLessThanOrEqual(dev.height + 0.5);
    expect(merge.width, 'the text column keeps at least 12ch').toBeGreaterThan(80);
    await check(page, w, info, `vm1261-table-${theme}`, { keepLayout: true });
    // Charts: dates as everywhere ('1 Dec', not '2026-12-01'); an axis over two days dates every label.
    const charts = page.locator('[data-testid="chat-request"][data-kind="chart"]');
    const days = charts.nth(0);
    await days.scrollIntoViewIfNeeded();
    await expect(days).toContainText('1 Dec');
    await expect(days).not.toContainText('2026-12-0');
    const line = charts.nth(1);
    await line.scrollIntoViewIfNeeded();
    const ticks = await line.locator('[data-testid="data-chart"] + div > span').allInnerTexts();
    expect(ticks).toHaveLength(3);
    for (const t of ticks)
      expect(t, `axis label ${t} carries its date`).toMatch(/^\d{1,2} [A-Z][a-z]{2}( \d{2}:\d{2})?$/);
    // The Chart/Table toggle sits at the right edge of the chart in both cards.
    for (const c of [days, line]) {
      const [t, chart] = [
        await c.getByTestId('data-view-toggle').boundingBox(),
        await c.getByTestId('data-chart').boundingBox(),
      ];
      expect(Math.abs(t!.x + t!.width - (chart!.x + chart!.width)), 'toggle at the right').toBeLessThan(2);
    }
    await check(page, w, info, `vm1261-charts-${theme}`, { keepLayout: true });
    // Follow-up: the cron in words with its next time in the page's format; no raw expression, no UTC.
    const fu = page.locator('[data-testid="chat-request"][data-kind="follow_up"]');
    await fu.scrollIntoViewIfNeeded();
    await expect(fu.getByTestId('follow-up-when')).toHaveText(
      /^every Monday at 09:00 \(Europe\/Kyiv\), next \d{1,2} [A-Z][a-z]{2} \d{4}, \d{2}:\d{2}$/,
    );
    await expect(fu).not.toContainText('UTC');
    await expect(fu).not.toContainText('0 9 * * 1');
    await check(page, w, info, `vm1261-follow-up-${theme}`, { keepLayout: true });
  }
  expect(w.problems).toEqual([]);
});

test('controller before and after the first message: model chip, readable status line, HH:mm:ss turn time (VM-708)', async ({
  page,
}, info) => {
  const w = watch(page);
  for (const theme of ['light', 'dark'] as const) {
    // Before: no session yet on sync-music.
    await page.goto(`${base()}/projects/sync-music/controller`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.reload();
    await settle(page);
    const bar = page.getByTestId('chat-status-bar');
    const hint = bar.locator('span.text-tx3', { hasText: 'Your first message starts the session.' });
    await expect(hint).toBeVisible();
    expect(await hint.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), `${theme}: hint cut`).toBe(true);
    await expect(page.getByTestId('composer-box')).toContainText(/claude-|gpt-/);
    const code = page.locator('#main code').filter({ hasText: 'vibem controller say' });
    expect(await code.evaluate((el) => el.getClientRects().length), `${theme}: inline code breaks`).toBe(1);
    await check(page, w, info, `controller-first-message-${theme}`);
    // After: the global controller's finished turn shows HH:mm:ss like its messages.
    await page.goto(`${base()}/controller`);
    await settle(page);
    const finished = page.getByText('turn finished').first().locator('xpath=ancestor::p[1]');
    await expect(finished).toContainText(/\d\d:\d\d:\d\d/);
    await check(page, w, info, `controller-after-first-message-${theme}`);
  }
});

test('project header and tabs stay on screen while a tab scrolls (VM-71)', async ({ page }, info) => {
  const w = watch(page);
  const shop = await api<Item>(page, '/projects/shop');
  const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
  const chat = runs.find((r) => r.mode === 'chat' && r.status === 'idle')!;
  const main = page.locator('#main');
  const head = page.getByTestId('project-head');
  const tabs = page.getByRole('navigation', { name: 'Project sections' });
  for (const path of [`chats/${chat.id}`, 'settings']) {
    await page.goto(`${base()}/projects/shop/${path}`);
    await settle(page);
    expect(await main.evaluate((m) => m.scrollHeight > m.clientHeight * 1.5), `${path}: long enough to scroll`).toBe(
      true,
    );
    // Scrolled to the middle and to the end: the header block sits at the top of main, the tabs fully visible.
    for (const at of [0.5, 1]) {
      await main.evaluate((m, f) => (m.scrollTop = (m.scrollHeight - m.clientHeight) * f), at);
      await expect(tabs).toBeInViewport({ ratio: 1 });
      const [h, m] = [await head.boundingBox(), await main.boundingBox()];
      expect(Math.abs(h!.y - m!.y), `${path}: header at the top of main`).toBeLessThan(2);
      // Exactly one scroller: neither the page nor the content box scrolls on its own beside main.
      expect(await page.evaluate(() => document.documentElement.scrollHeight <= window.innerHeight + 1)).toBe(true);
    }
    // Phones: one compact row + tabs (≤ 120 px of the screen).
    if (info.project.name === 'phone') expect((await head.boundingBox())!.height).toBeLessThan(120);
    await page.screenshot({ path: join(SHOTS, info.project.name, `project-sticky-${path.split('/')[0]}.png`) });
  }
  // A chat still ends above its pinned composer with the header on top: switching tabs works from the scrolled page.
  await tabs.getByRole('link', { name: /^Board/ }).click();
  await expect(page).toHaveURL(/\/projects\/shop\/board/);
  expect(w.problems).toEqual([]);
});

test('chat status bar stays on screen in one compact line; filters, stats and Fresh context work (VM-76)', async ({
  page,
}, info) => {
  const w = watch(page);
  const phone = info.project.name === 'phone';
  const shop = await api<Item>(page, '/projects/shop');
  const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
  const chat = runs.find((r) => r.mode === 'chat' && r.status === 'idle')!;
  // The global controller (no project header) gets the long chat's transcript, like VM-41 above.
  const global = await api<Item>(page, '/controller');
  await page.route(`**/api/v1/runs/${global.id}/transcript**`, async (r) => {
    const response = await r.fetch({ url: r.request().url().replace(`/runs/${global.id}/`, `/runs/${chat.id}/`) });
    await r.fulfill({ response });
  });
  const main = page.locator('#main');
  const bar = page.getByTestId('chat-status-bar');
  for (const [name, path] of [
    ['chat', `/projects/shop/chats/${chat.id}`],
    ['controller-global', '/controller'],
  ] as const) {
    await page.goto(`${base()}${path}`);
    await settle(page);
    expect(await main.evaluate((m) => m.scrollHeight > m.clientHeight * 1.5), `${name}: long enough`).toBe(true);
    for (const at of [0, 0.5, 1]) {
      await main.evaluate((m, f) => (m.scrollTop = (m.scrollHeight - m.clientHeight) * f), at);
      await expect(bar).toBeInViewport({ ratio: 1 });
    }
    // Stuck right below the project header (or the top of main), no gap; one row (≤ 46 px desktop; phones keep 44 px touch targets).
    // A chat's title rides in the same sticky block, right above the bar (VM-399).
    const b = (await bar.boundingBox())!;
    const titleRow = page.getByTestId('chat-title');
    const stuckTop = (await titleRow.count()) ? (await titleRow.boundingBox())!.y : b.y;
    const head = page.getByTestId('project-head');
    const top = (await head.count())
      ? (await head.boundingBox())!.y + (await head.boundingBox())!.height
      : (await main.boundingBox())!.y;
    expect(Math.abs(stuckTop - top), `${name}: bar right below the header`).toBeLessThan(3);
    expect(b.height, `${name}: one line`).toBeLessThanOrEqual(phone ? 58 : 46);
    // Exactly one scroller.
    expect(await page.evaluate(() => document.documentElement.scrollHeight <= window.innerHeight + 1)).toBe(true);
    expect(await bar.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), `${name}: bar fits its width`).toBe(true);
    await page.screenshot({ path: join(SHOTS, info.project.name, `chat-status-bar-${name}.png`) });
  }
  // Filters from the bar (radio group on desktop, a select on phones) narrow the transcript.
  await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
  await settle(page);
  // The chat card is narrow (chat list beside it on desktop), so it shows the select; the wider controller tab the radios.
  await bar.getByRole('combobox', { name: 'Show' }).selectOption('tools');
  await expect(page.locator('[data-tool-group]').first()).toBeVisible();
  // Only tool groups (and day separators) are left in the list.
  const rows = page.getByRole('region', { name: 'Transcript' }).last().locator('[data-vkey]');
  await expect(rows.first()).toBeVisible();
  await expect(rows.and(page.locator(':not(:has([data-tool-group])):not(:has([role=separator]))'))).toHaveCount(0);
  if (!phone) {
    await bar.getByRole('button', { name: /^Session stats/ }).click();
    await expect(page.getByRole('dialog', { name: 'Session stats' })).toContainText(/\d+ msg · \d+ tools?/);
    await expect(page.getByRole('dialog', { name: 'Session stats' })).toContainText(/ in · .* out · .* cache/);
    await check(page, w, info, 'chat-status-bar-stats');
    await page.keyboard.press('Escape');
  }
  // Fresh context (icon button) still asks first.
  await page.goto(`${base()}/projects/shop/controller`);
  await settle(page);
  if (!phone) {
    await bar.getByRole('radio', { name: /^Messages/ }).click();
    await expect(bar.getByRole('radio', { name: /^Messages/ })).toHaveAttribute('aria-checked', 'true');
    await bar.getByRole('radio', { name: /^All/ }).click();
  }
  const fresh = bar.getByRole('button', { name: 'Fresh context' });
  if (await fresh.count()) {
    await fresh.click();
    await expect(page.getByRole('dialog', { name: 'Start with fresh context?' })).toBeVisible();
    await page.getByRole('button', { name: 'Keep session' }).click();
  }
  await check(page, w, info, 'chat-status-bar-controller');
});

test('compaction and fresh context show in the chat: dividers, live state with elapsed time, summary link (VM-77)', async ({
  page,
}, info) => {
  const w = watch(page);
  const phone = info.project.name === 'phone';
  const bar = page.getByTestId('chat-status-bar');
  // The global session (running) gets a transcript with an auto compaction and a /compact still running at its end.
  const global = await api<Item>(page, '/controller');
  const t0 = Date.now() - 60_000;
  const at = (s: number) => new Date(t0 + s * 1000).toISOString();
  const usage = (input: number, cacheWrite: number, output: number) => ({
    kind: 'usage',
    model: 'claude-haiku-5-5',
    usage: { input, output, cache_read: 0, cache_write: cacheWrite, requests: 1, cost_usd: 0.01 },
  });
  const entries = [
    { seq: 1, at: at(0), events: [{ kind: 'session', sessionId: 'ab830ce3-7e86-4471-be18-43d09b9670d5' }] },
    { seq: 2, at: at(1), events: [{ kind: 'text', text: 'Plan written: six tasks for the checkout milestone.' }] },
    { seq: 3, at: at(2), events: [usage(10, 140_000, 9_000), { kind: 'result', ok: true }] },
    { seq: 4, at: at(20), events: [{ kind: 'compacting' }] },
    { seq: 5, at: at(31), events: [{ kind: 'compaction', trigger: 'auto', preTokens: 149_210 }] },
    { seq: 6, at: at(32), events: [{ kind: 'text', text: 'Continuing with the checkout tests.' }] },
    { seq: 7, at: at(33), events: [usage(4, 12_300, 50), { kind: 'result', ok: true }] },
    { seq: 8, at: at(50), events: [{ kind: 'compacting' }] },
  ];
  await page.route(`**/api/v1/runs/${global.id}/transcript**`, async (r) => {
    const after = Number(new URL(r.request().url()).searchParams.get('after_seq') ?? 0);
    const items = entries.filter((e) => e.seq > after);
    await r.fulfill({
      json: { run_id: global.id, format: 'normalized', items, last_seq: 8, next_after_seq: null },
    });
  });
  await page.goto(`${base()}/controller`);
  await settle(page);
  const transcript = page.getByRole('region', { name: 'Transcript' }).last();
  await expect(transcript.getByRole('separator', { name: 'Context compacted (auto) · 149k → ~12k' })).toBeVisible();
  // Running: a pending divider in the list and a live step in the bar, both with a ticking elapsed time.
  const pending = transcript.getByRole('status', { name: 'Compacting context…' });
  await expect(pending).toBeVisible();
  const live = bar.getByRole('status', { name: 'Compacting context…' });
  await expect(live).toBeVisible();
  const first = await live.innerText();
  await expect.poll(() => live.innerText(), { timeout: loadMs(4000) }).not.toBe(first);
  // The meter counts from the compaction and says so.
  if (!phone) await expect(bar).toContainText('compacted ×1');
  expect(await bar.evaluate((b) => b.scrollWidth <= b.clientWidth + 1), 'bar fits its width').toBe(true);
  await page.screenshot({ path: join(SHOTS, info.project.name, 'chat-compaction.png') });

  // Fresh context on the project controller: "Writing summary…" while the call runs, then the ended session stays in
  // view with its divider and summary link. Served by routes so the seeded session is left alone.
  const session = await api<Item & { reason?: string | null }>(page, '/projects/shop/controller');
  let refreshed = false;
  await page.route('**/api/v1/projects/*/controller/refresh', async (r) => {
    await new Promise((res) => setTimeout(res, 2500));
    refreshed = true;
    await r.fulfill({ json: { ...session, status: 'stopped', reason: 'refreshed (by owner)' } });
  });
  await page.route('**/api/v1/projects/*/controller', async (r) => {
    if (r.request().method() === 'GET' && refreshed) await r.fulfill({ status: 404, json: { error: 'not_found' } });
    else await r.fallback();
  });
  await page.route('**/api/v1/runs?*mode=controller*', async (r) => {
    const response = await r.fetch();
    const body = (await response.json()) as { items: (Item & { reason?: string | null; ended_at?: string })[] };
    if (refreshed) {
      for (const it of body.items) {
        if (it.id === session.id)
          Object.assign(it, { status: 'stopped', reason: 'refreshed (by owner)', ended_at: new Date().toISOString() });
      }
    }
    await r.fulfill({ response, json: body });
  });
  await page.goto(`${base()}/projects/shop/controller`);
  await settle(page);
  // Phones reach it through the session menu (VM-967).
  if (phone) {
    await bar.getByRole('button', { name: 'Session actions' }).click();
    await bar.getByRole('menuitem', { name: 'Fresh context' }).click();
  } else await bar.getByRole('button', { name: 'Fresh context' }).click();
  await page
    .getByRole('dialog', { name: 'Start with fresh context?' })
    .getByRole('button', { name: 'Fresh context' })
    .click();
  await expect(bar.getByRole('status', { name: 'Writing summary…' })).toBeVisible();
  await expect(page.getByRole('status', { name: 'Writing summary… then a fresh session starts' })).toBeVisible();
  await page.screenshot({ path: join(SHOTS, info.project.name, 'chat-refresh-pending.png') });
  const divider = page.getByRole('separator', { name: 'Session ended: Fresh context (by owner)' }).last();
  await expect(divider).toBeVisible({ timeout: loadMs(10_000) });
  await expect(divider).toContainText('the next session starts from its summary');
  await expect(bar).toContainText('your next message starts a new session');
  await check(page, w, info, 'chat-refresh-done');
});

test('controller chat follows a session the platform started in place of a lost one (VM-453)', async ({
  page,
}, info) => {
  const w = watch(page);
  const phone = info.project.name === 'phone';
  const bar = page.getByTestId('chat-status-bar');
  // The shown session (Shop's idle one) is lost by the provider and VibeMachine starts a new one by itself: nothing in
  // this tab asks for it, only `run.*` events on the live socket say so. The new session is served by routes (the
  // global controller's run under another model) so the seeded data is left alone.
  const shop = await api<Item>(page, '/projects/shop');
  const old = await api<Item>(page, '/projects/shop/controller');
  const global = await api<Item & { model: string }>(page, '/controller');
  const fresh = { ...global, project_id: shop.id, status: 'running', model: 'claude-opus-5-5', effort: 'low' };
  const reason = 'refreshed (the provider lost the session; the message went to a new session)';
  let replaced = false;
  let streamed = false;
  let socket: WebSocketRoute | null = null;
  await page.routeWebSocket(/\/api\/v1\/events/, (ws) => {
    ws.connectToServer();
    socket = ws;
  });
  const at = (s: number) => new Date(Date.now() - 30_000 + s * 1000).toISOString();
  const entries = [
    { seq: 1, at: at(0), events: [{ kind: 'session', sessionId: '0f1e2d3c-4b5a-4968-8776-655443322110' }] },
    { seq: 2, at: at(1), events: [{ kind: 'text', text: 'Picked up from the summary: SHO-2 is next.' }] },
  ];
  const live = { seq: 3, at: at(20), events: [{ kind: 'text', text: 'Streamed live into the new session.' }] };
  await page.route(`**/api/v1/runs/${global.id}/transcript**`, async (r) => {
    const after = Number(new URL(r.request().url()).searchParams.get('after_seq') ?? 0);
    const all = streamed ? [...entries, live] : entries;
    await r.fulfill({
      json: {
        run_id: global.id,
        format: 'normalized',
        items: all.filter((e) => e.seq > after),
        last_seq: all.length,
        next_after_seq: null,
      },
    });
  });
  await page.route('**/api/v1/projects/*/controller', async (r) => {
    // GET: the new session; POST: a message goes to it (the master answers with the session that took it).
    return replaced ? r.fulfill({ json: fresh }) : r.fallback();
  });
  await page.route('**/api/v1/runs?*mode=controller*', async (r) => {
    const response = await r.fetch();
    const body = (await response.json()) as { items: Record<string, unknown>[] };
    if (replaced) {
      for (const it of body.items) {
        if (it.id === old.id) Object.assign(it, { status: 'stopped', reason, ended_at: at(10) });
      }
      body.items.unshift(fresh);
    }
    await r.fulfill({ response, json: body });
  });
  await page.goto(`${base()}/projects/shop/controller`);
  await settle(page);
  const transcript = page.getByRole('region', { name: 'Transcript' }).last();
  await expect(bar.getByText('sleeping', { exact: true })).toBeVisible();
  expect(socket, 'the page listens on the events socket').not.toBeNull();

  replaced = true;
  const send = (e: Record<string, unknown>) =>
    socket!.send(JSON.stringify({ project_id: shop.id, actor: 'system', ...e }));
  send({ type: 'run.ended', run_id: old.id, summary: `run stopped: ${reason}` });
  send({ type: 'run.queued', run_id: global.id, summary: 'controller run queued' });
  // Within seconds, without a reload: the new session's transcript, its state and model, the old one above with its
  // divider.
  await expect(transcript.getByText('Picked up from the summary: SHO-2 is next.')).toBeVisible({
    timeout: loadMs(5000),
  });
  await expect(bar.getByText('running', { exact: true })).toBeVisible();
  await expect(
    page.getByRole('separator', {
      name: 'Session ended: Fresh context (the provider lost the session; the message went to a new session)',
    }),
  ).toBeVisible();
  if (!phone) await expect(page.getByTitle(/claude-opus-5-5/).first()).toBeVisible();
  // New replies stream in: a live transcript entry of the new run shows (the old run's loader would drop it).
  streamed = true;
  send({ type: 'run.event', run_id: global.id, data: { run_id: global.id, entries: [live] } });
  await expect(transcript.getByText('Streamed live into the new session.')).toBeVisible({ timeout: loadMs(5000) });
  // Messages go to the new session: its inputs are read again after the send.
  const inputs = page.waitForRequest((q) => q.url().includes(`run=${global.id}`) && q.url().includes('run.input'));
  await page.getByRole('textbox', { name: 'Message' }).fill('Go on with SHO-2.');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await inputs;
  await check(page, w, info, 'chat-platform-replaced');
});

test('context meter shows the window with the refresh tick; past the threshold it explains and offers Fresh context (VM-78)', async ({
  page,
}, info) => {
  const w = watch(page);
  const bar = page.getByTestId('chat-status-bar');
  // The project controller session reports 170k of a 200k window: past the default threshold (0.8 × 200k = 160k).
  await page.route('**/api/v1/projects/*/controller', async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const response = await r.fetch();
    const run = (await response.json()) as Record<string, unknown>;
    await r.fulfill({ response, json: { ...run, context_tokens: 170_000, context_window: 200_000 } });
  });
  await page.goto(`${base()}/projects/shop/controller`);
  await settle(page);
  // Phones show the size only (the window is in the tooltip).
  await expect(bar).toContainText(info.project.name === 'phone' ? '170k' : '170k / 200k');
  await expect(bar.locator('[title*="refresh at 160k"]')).toHaveCount(1);
  const note = page.getByRole('note').filter({ hasText: 'Context past the refresh threshold (160k)' });
  await expect(note).toBeVisible();
  await expect(note).toContainText(/next message/);
  await note.getByRole('button', { name: 'Fresh context now' }).click();
  await expect(page.getByRole('dialog', { name: 'Start with fresh context?' })).toBeVisible();
  // The dialog's scrim covers the whole page, not just the chat card (the bar's query container must not contain it).
  const scrim = await page.locator('div.fixed.inset-0.z-50').boundingBox();
  const view = page.viewportSize()!;
  expect(scrim && scrim.x <= 0 && scrim.y <= 0 && scrim.width >= view.width && scrim.height >= view.height).toBe(true);
  await page.screenshot({ path: join(SHOTS, info.project.name, 'chat-fresh-dialog.png') });
  await page.getByRole('button', { name: 'Keep session' }).click();
  await check(page, w, info, 'chat-context-meter');
});

test('Compact in the status bar and /compact in the composer compact in place; Codex sessions get the reason (VM-79)', async ({
  page,
}, info) => {
  const w = watch(page);
  const bar = page.getByTestId('chat-status-bar');
  const session = await api<Item>(page, '/projects/shop/controller');
  const bodies: unknown[] = [];
  await page.route('**/api/v1/projects/*/controller/compact', async (r) => {
    bodies.push(r.request().postDataJSON());
    await r.fulfill({ json: session });
  });
  await page.goto(`${base()}/projects/shop/controller`);
  await settle(page);
  // Phones: Compact is in the session menu, its button would crowd the status group (VM-1372).
  const phone = info.project.name === 'phone';
  const menu = page.getByRole('menu', { name: 'Session actions' });
  if (phone) {
    await expect(bar.getByRole('button', { name: 'Compact', exact: true })).toBeHidden();
    await bar.getByRole('button', { name: 'Session actions' }).click();
    await menu.getByRole('menuitem', { name: 'Compact' }).click();
  } else await bar.getByRole('button', { name: 'Compact', exact: true }).click();
  const pop = page.getByRole('dialog', { name: 'Compact context' });
  await expect(pop).toBeVisible();
  await pop.getByLabel('What to keep (optional)').fill('the open checkout tasks');
  await check(page, w, info, 'chat-compact-popover');
  await pop.getByRole('button', { name: 'Compact' }).click();
  await expect(pop).toBeHidden();
  expect(bodies).toEqual([{ instructions: 'the open checkout tasks' }]);
  // Typing /compact sends the same action, not a message.
  const composer = page.getByRole('textbox', { name: 'Message' });
  await composer.fill('/compact keep the decisions');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect.poll(() => bodies.length).toBe(2);
  expect(bodies[1]).toEqual({ instructions: 'keep the decisions' });
  await expect(composer).toHaveValue('');

  // A Codex session cannot compact in place: the button is disabled and says why.
  await page.route('**/api/v1/projects/*/controller', async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const response = await r.fetch();
    const run = (await response.json()) as Record<string, unknown>;
    await r.fulfill({ response, json: { ...run, provider: 'codex', model: 'gpt-5.5-codex' } });
  });
  await page.reload();
  await settle(page);
  if (phone) await bar.getByRole('button', { name: 'Session actions' }).click();
  const disabled = phone
    ? menu.getByRole('menuitem', { name: 'Compact' })
    : bar.getByRole('button', { name: 'Compact', exact: true });
  await expect(disabled).toBeDisabled();
  await expect(disabled).toHaveAttribute('title', /codex sessions cannot compact in place — use Fresh context/);
  expect(w.problems).toEqual([]);
});

test('slash commands: / opens the list, keyboard and mouse pick, results are system lines, unknown /x goes to the agent (VM-80)', async ({
  page,
}, info) => {
  const w = watch(page);
  const dir = join(SHOTS, info.project.name);
  mkdirSync(dir, { recursive: true });
  const said: unknown[] = [];
  const session = await api<Item>(page, '/projects/shop/controller');
  await page.route('**/api/v1/projects/*/controller', async (r) => {
    if (r.request().method() !== 'POST') return r.fallback();
    said.push(r.request().postDataJSON());
    await r.fulfill({ json: session });
  });
  await page.goto(`${base()}/projects/shop/controller`);
  await settle(page);
  const composer = page.getByRole('textbox', { name: 'Message' });
  const menu = page.getByTestId('slash-menu');
  const lines = page.getByTestId('system-line');

  // '/' lists the base set; typing filters it.
  await composer.fill('/');
  await expect(menu).toBeVisible();
  for (const name of ['help', 'status', 'fresh', 'compact', 'stop', 'model', 'effort', 'attach']) {
    await expect(menu.getByRole('option', { name: new RegExp(`^/${name}\\b`) })).toHaveCount(1);
  }
  const box = await menu.boundingBox();
  const view = page.viewportSize()!;
  expect(box && box.x >= 0 && box.x + box.width <= view.width && box.y >= 0, 'menu inside the viewport').toBe(true);
  await page.screenshot({ path: join(dir, 'chat-slash-menu.png') });
  await composer.press('Escape');
  await expect(menu).toBeHidden();

  // Keyboard: filter, arrows, Enter runs a built-in without arguments; the result is a system line.
  await composer.fill('/st');
  await expect(menu.getByRole('option')).toHaveCount(2); // status, stop
  await composer.press('ArrowDown');
  await expect(menu.getByRole('option', { name: /^\/stop/ })).toHaveAttribute('aria-selected', 'true');
  await composer.press('ArrowUp');
  await composer.press('Enter');
  await expect(composer).toHaveValue('');
  await expect(lines.last()).toContainText('/status · only you see this');
  await expect(lines.last()).toContainText('State:');
  await expect(lines.last()).toContainText('Model:');

  // Mouse: a click picks.
  await composer.fill('/he');
  await menu.getByRole('option', { name: /^\/help/ }).click();
  await expect(lines.last()).toContainText('/model [model]');
  // A command with arguments completes the name; sending it runs it.
  await composer.fill('/eff');
  await composer.press('Tab');
  await expect(composer).toHaveValue('/effort ');
  // The list is closed now: send it (on a touch screen Enter is a new line).
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(lines.last()).toContainText('Choices:');
  await page.screenshot({ path: join(dir, 'chat-slash-lines.png') });

  // /attach opens the file picker.
  const chooser = page.waitForEvent('filechooser');
  await composer.fill('/attach');
  await composer.press('Enter');
  await chooser;

  // Unknown commands go to the agent unchanged; built-ins never do.
  expect(said).toEqual([]);
  await composer.fill('/foo bar');
  await expect(menu).toBeHidden();
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect.poll(() => said).toEqual([{ text: '/foo bar' }]);
  await check(page, w, info, 'chat-slash-done');
});

test('slash menu: every row is visible and hit-testable above the sticky status bar, controller and chat (VM-614)', async ({
  page,
}, info) => {
  const w = watch(page);
  const shop = await api<Item>(page, '/projects/shop');
  const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
  const chat = runs.find((r) => r.mode === 'chat' && r.status === 'idle')!;
  // The session's node is offline: the status block grows by the "Node … offline" note (the audit's state).
  await page.route('**/api/v1/nodes/*', async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const response = await r.fetch();
    const node = (await response.json()) as Record<string, unknown>;
    await r.fulfill({ response, json: { ...node, status: 'unreachable' } });
  });
  for (const [name, url] of [
    ['controller', '/projects/shop/controller'],
    ['chat', `/projects/shop/chats/${chat.id}`],
  ] as const) {
    await page.goto(`${base()}${url}`);
    await settle(page);
    const composer = page.getByRole('textbox', { name: 'Message' });
    await composer.fill('/');
    const menu = page.getByTestId('slash-menu');
    await expect(menu).toBeVisible();
    const options = menu.getByRole('option');
    const n = await options.count();
    expect(n, `${name}: commands listed`).toBeGreaterThan(3);
    for (let i = 0; i < n; i++) {
      const option = options.nth(i);
      await option.scrollIntoViewIfNeeded();
      // The row's centre hits the row itself: nothing (the sticky status bar, a note) paints over it.
      const hit = await option.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const at = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
        return !!at && el.contains(at);
      });
      expect(hit, `${name}: row ${i} (${await option.getAttribute('id')}) hit-testable`).toBe(true);
    }
    await options.first().scrollIntoViewIfNeeded();
    mkdirSync(join(SHOTS, info.project.name), { recursive: true });
    await page.screenshot({ path: join(SHOTS, info.project.name, `slash-menu-${name}.png`) });
    await composer.press('Escape');
  }
  expect(w.problems, 'slash-menu: errors').toEqual([]);
});

test('slash commands in a manual chat: /model says the chat keeps its model, /stop asks to end the chat (VM-80)', async ({
  page,
}, info) => {
  const w = watch(page);
  const shop = await api<Item>(page, '/projects/shop');
  const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
  const chat = runs.find((r) => r.mode === 'chat' && r.status === 'idle')!;
  await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
  await settle(page);
  const composer = page.getByRole('textbox', { name: 'Message' });
  await composer.fill('/model sonnet');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByTestId('system-line').last()).toContainText('A chat keeps the model it started with');
  await composer.fill('/fresh');
  await composer.press('Enter');
  await expect(page.getByTestId('system-line').last()).toContainText('a chat has no Fresh context');
  await composer.fill('/stop');
  await composer.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'End this chat?' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Keep chatting' }).click();
  await check(page, w, info, 'chat-slash-manual');
});

test('slash menu: an unavailable command shows its reason as visible text, also on phones (VM-419)', async ({
  page,
}, info) => {
  const w = watch(page);
  const shop = await api<Item>(page, '/projects/shop');
  const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
  const chat = runs.find((r) => r.mode === 'chat' && r.status === 'idle')!;
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.reload();
    await settle(page);
    await page.getByRole('textbox', { name: 'Message' }).fill('/');
    const fresh = page.getByTestId('slash-menu').getByRole('option').filter({ hasText: '/fresh' });
    await expect(fresh).toHaveAttribute('aria-disabled', 'true');
    const reason = fresh.locator('[data-slash-reason]');
    await expect(reason).toBeVisible();
    await expect(reason).toHaveText('unavailable: a chat has no Fresh context — start a new chat');
    // Not clipped: the whole reason fits inside its row (no ellipsis, no overflow).
    const clipped = await reason.evaluate((el) => {
      const row = el.closest('[role="option"]')!.getBoundingClientRect();
      const r = el.getBoundingClientRect();
      return el.scrollWidth > el.clientWidth + 1 || r.right > row.right + 1 || r.bottom > row.bottom + 1;
    });
    expect(clipped, `${theme}: reason clipped`).toBe(false);
    await check(page, w, info, `slash-menu-unavailable-${theme}`);
  }
});

/**
 * The transcript usage row (VM-385, VM-719): every part shows a "·" (its ::before) and the separator of each part that
 * starts a line lies left of the clipped group, so no line starts with "·".
 */
async function expectUsageSeparators(usage: ReturnType<Page['locator']>): Promise<void> {
  const parts = usage.getByTestId('usage-parts').locator('> span');
  const rows = await parts.evaluateAll((els) => {
    const box = els[0]!.parentElement!.parentElement!.getBoundingClientRect();
    return els.map((e) => {
      const r = e.getBoundingClientRect();
      return { dot: getComputedStyle(e, '::before').content, top: Math.round(r.top), left: r.left, clip: box.left };
    });
  });
  expect(rows.length).toBeGreaterThan(2);
  for (const [i, r] of rows.entries()) {
    expect(r.dot).toBe('"·"');
    const lineStart = i === 0 || r.top > rows[i - 1]!.top;
    // A part that starts a line begins (with its 2ch lead) left of the clip box; the others inside it.
    if (lineStart) expect(r.left).toBeLessThan(r.clip);
    else expect(r.left).toBeGreaterThanOrEqual(r.clip - 1);
  }
}

test('screen global controller: composer at the bottom with a short transcript (task 559)', async ({ page }, info) => {
  const w = watch(page);
  await page.goto(`${base()}/controller`);
  await settle(page);
  const composer = page.getByRole('textbox', { name: 'Message' });
  await expect(composer).toBeInViewport();
  const view = page.viewportSize()!;
  // The chat fills the visible height: the composer ends near the viewport bottom (phone: above the bottom tabs).
  await expect
    .poll(async () => {
      const box = await page.getByTestId('composer-box').boundingBox();
      return box ? view.height - (box.y + box.height) : 9999;
    })
    .toBeLessThan(info.project.name === 'phone' ? 160 : 90);
  // The per-turn usage line: "·" between every number group, like the status bar's stats (VM-385).
  const usage = page.getByTestId('usage-line').first();
  await expect(usage).toHaveText(/usage\s*claude-haiku-5-5\s*\d+ in\s*\d+ out\s*[\d.]+k? cache\s*\$[\d.]+/);
  // Each part's "·" is its ::before (VM-719): visible between parts, clipped away at the start of every line.
  await expectUsageSeparators(usage);
  mkdirSync(join(SHOTS, info.project.name), { recursive: true });
  await page.screenshot({ path: join(SHOTS, info.project.name, 'controller-global.png') });
  expect(w.problems, 'controller-global: errors').toEqual([]);
});

test('controller chat: messages sent mid-turn wait in the Queued block, editable and removable (task VM-173)', async ({
  page,
}, info) => {
  const w = watch(page);
  const global = await api<Item>(page, '/controller');
  // The session is mid-turn (running) and two messages wait on the master (fixture of GET /runs/:id/inputs).
  await page.route('**/api/v1/controller', async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const res = await r.fetch();
    await r.fulfill({ response: res, json: { ...((await res.json()) as object), status: 'running' } });
  });
  const at = new Date(Date.now() - 40_000).toISOString();
  const rec = (id: string, text: string, actor = 'owner') => ({
    id,
    run_id: global.id,
    text,
    actor,
    state: 'queued',
    created_at: at,
    delivered_at: null,
    dropped_at: null,
    drop_reason: null,
  });
  let items = [
    rec('01JQUEUED00000000000000001', 'Also check the README and the release notes.'),
    rec(
      '01JQUEUED00000000000000002',
      'І ще: перевір, будь ласка, довгі назви проєктів у списку — ' + 'дуже-довге-слово-без-пробілів-'.repeat(3),
      'controller:01KCTRL',
    ),
  ];
  const edits: string[] = [];
  await page.route(`**/api/v1/runs/${global.id}/inputs**`, async (r) => {
    const method = r.request().method();
    const id = r.request().url().split('/inputs/')[1];
    if (method === 'PATCH') {
      const text = (r.request().postDataJSON() as { text: string }).text;
      edits.push(text);
      items = items.map((i) => (i.id === id ? { ...i, text } : i));
      return r.fulfill({ json: items.find((i) => i.id === id) });
    }
    if (method === 'DELETE') {
      items = items.filter((i) => i.id !== id);
      return r.fulfill({ json: { ...rec(id!, 'x'), state: 'dropped', drop_reason: 'cancelled' } });
    }
    return r.fulfill({ json: { busy: true, items } });
  });
  await page.goto(`${base()}/controller`);
  await settle(page);
  const block = page.getByRole('region', { name: 'Queued messages' });
  await expect(block).toBeVisible();
  await expect(block.getByText('queued', { exact: true })).toHaveCount(2);
  await expect(page.getByText('2 queued', { exact: true })).toBeVisible();
  await check(page, w, info, 'controller-queued');
  await block.screenshot({ path: join(SHOTS, info.project.name, 'controller-queued-block.png') });
  // Edit the first, remove the second.
  await block.getByRole('button', { name: 'Edit queued message' }).first().click();
  await block.getByRole('textbox', { name: 'Queued message' }).fill('Also check the README.');
  await block.getByRole('button', { name: 'Save' }).click();
  await expect(block.getByText('Also check the README.', { exact: true })).toBeVisible();
  expect(edits).toEqual(['Also check the README.']);
  await block.getByRole('button', { name: 'Remove queued message' }).nth(1).click();
  await expect(block.getByText('queued', { exact: true })).toHaveCount(1);
  await expect(page.getByText('1 queued', { exact: true })).toBeVisible();
  await block.screenshot({ path: join(SHOTS, info.project.name, 'controller-queued-edited.png') });
  expect(w.problems, 'controller-queued: errors').toEqual([]);
});

test('project tabs: the active tab is fully in view on every tab after the counts load; all fit at 1280 (VM-353, VM-1258)', async ({
  page,
}, info) => {
  // 15 tabs and 2 workshop tabs, each loaded and settled: a loop of page loads, so a budget of its own (stretched by load; VM-588).
  test.setTimeout(90_000);
  const w = watch(page);
  const phone = info.project.name === 'phone';
  /** The active item lies inside its row (2 px tolerance for the underline). */
  const inView = async (row: ReturnType<Page['locator']>) => {
    // The current tab's link, or the More toggle while a tab behind it is current (VM-1258).
    const active = row.locator('[aria-current="page"], [data-current-tab]').first();
    const [r, a] = await Promise.all([row.boundingBox(), active.boundingBox()]);
    return !!r && !!a && a.x >= r.x - 2 && a.x + a.width <= r.x + r.width + 2;
  };
  const tabs = [
    'controller',
    'board',
    'milestones',
    'lanes',
    'runs',
    'inbox',
    'chats',
    'workbench',
    'containers',
    'memory',
    'repos',
    'pipelines',
    'automations',
    'runbooks',
    'settings',
  ];
  for (const tab of tabs) {
    await page.goto(`${base()}/projects/shop/${tab}`);
    await settle(page);
    const row = page.getByRole('navigation', { name: 'Project sections', exact: true });
    // The counts ("2", "1 live") arrive after the first render and widen their tabs.
    await expect(row.getByRole('link', { name: /^Runs/ })).toContainText('live');
    // The setup tabs sit behind More (VM-1144): their row is open while one of them is current.
    const behindMore = ['containers', 'repos', 'pipelines', 'automations', 'runbooks'].includes(tab);
    const moreRow = page.getByRole('navigation', { name: 'More project sections' });
    await expect(moreRow).toHaveCount(behindMore ? 1 : 0);
    await expect.poll(() => inView(behindMore ? moreRow : row), `${tab}: active tab in view`).toBe(true);
    if (behindMore) {
      // The main row keeps its current item, the More toggle, in view too (VM-1258: it was scrolled off at 390 px).
      await expect(row.locator('button[aria-current="true"][data-current-tab]')).toHaveCount(1);
      await expect.poll(() => inView(row), `${tab}: the More toggle in view`).toBe(true);
    }
    if (!phone) {
      const fits = await row.evaluate((el) => el.scrollWidth <= el.clientWidth + 1);
      expect(fits, `${tab}: every tab label fits at 1280 px`).toBe(true);
      if (behindMore) {
        const moreFits = await moreRow.evaluate((el) => el.scrollWidth <= el.clientWidth + 1);
        expect(moreFits, `${tab}: the More row fits at 1280 px`).toBe(true);
      }
    }
    if (tab === 'chats' || tab === 'settings') await check(page, w, info, `project-tabs-${tab}`);
  }
  // A workshop keeps Board and Runs behind More (VM-1258): the main row scrolls to the More toggle.
  for (const tab of ['board', 'runs']) {
    await page.goto(`${base()}/projects/tcl-tv-cleanup/${tab}`);
    await settle(page);
    const row = page.getByRole('navigation', { name: 'Project sections', exact: true });
    await expect(row.locator('button[data-current-tab]')).toHaveCount(1);
    await expect.poll(() => inView(row), `workshop ${tab}: the More toggle in view`).toBe(true);
    if (tab === 'board') await check(page, w, info, 'project-tabs-workshop-board');
  }
  // The Settings section list keeps its active section in view too; phones get a picker of every section (VM-732).
  for (const section of ['tools', 'notifications', 'diagnostics']) {
    await page.goto(`${base()}/settings?section=${section}`);
    await settle(page);
    if (phone) {
      await expect(page.getByRole('combobox', { name: 'Settings section' })).toHaveValue(section);
      continue;
    }
    const strip = page.getByRole('navigation', { name: 'Settings sections' }).first();
    await expect.poll(() => inView(strip), `settings ${section}: active section in view`).toBe(true);
  }
  await check(page, w, info, 'settings-sections-diagnostics');
});

test('controller chat: node offline is readable at every width, the queued chip is never cut (VM-286)', async ({
  page,
}, info) => {
  const w = watch(page);
  const nodes = await api<{ items: { id: string; name: string }[] }>(page, '/nodes');
  const node = nodes.items[0]!;
  // The session runs on that node, which is unreachable; two messages wait.
  await page.route('**/api/v1/projects/*/controller', async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const res = await r.fetch();
    const body = (await res.json()) as { id: string };
    await r.fulfill({ response: res, json: { ...body, status: 'running', node_id: node.id } });
  });
  await page.route(`**/api/v1/nodes/${node.id}`, async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const res = await r.fetch();
    await r.fulfill({ response: res, json: { ...((await res.json()) as object), status: 'unreachable' } });
  });
  await page.route('**/api/v1/runs/*/inputs**', (r) =>
    r.request().method() === 'GET'
      ? r.fulfill({
          json: {
            busy: true,
            items: ['01JQUEUED00000000000000011', '01JQUEUED00000000000000012'].map((id) => ({
              id,
              run_id: 'x',
              text: 'Later, please.',
              actor: 'owner',
              state: 'queued',
              created_at: new Date().toISOString(),
              delivered_at: null,
              dropped_at: null,
              drop_reason: null,
            })),
          },
        })
      : r.fallback(),
  );
  const phone = info.project.name === 'phone';
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/projects/shop/controller`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.reload();
    await settle(page);
    const bar = page.getByTestId('chat-status-bar');
    const strip = page.getByRole('note', { name: 'node offline' });
    const pill = bar.getByText('node offline', { exact: true });
    if (phone) {
      // A line of its own below the bar, fully inside the card.
      await expect(strip).toBeVisible();
      await expect(strip).toContainText(`Node ${node.name} offline`);
      await expect(pill).toBeHidden();
    } else {
      await expect(pill).toBeVisible();
      await expect(strip).toBeHidden();
    }
    const shown = phone ? strip : pill;
    const fits = await shown.evaluate((el) => el.scrollWidth <= el.clientWidth + 1);
    expect(fits, 'offline indicator not clipped').toBe(true);
    const queued = page.getByText('2 queued', { exact: true });
    await expect(queued).toBeVisible();
    expect(await queued.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), 'queued chip not cut').toBe(true);
    await check(page, w, info, `controller-node-offline-${theme}`);
  }
  await page.evaluate(() => localStorage.setItem('vm-theme', 'light'));
});

test('controller chat: a message sent mid-turn shows once — queued, then delivered, after a reload; Enter + double click send once (VM-299)', async ({
  page,
}, info) => {
  const w = watch(page);
  const global = await api<Item>(page, '/controller');
  const TEXT = 'Open the second lane again — відкрий знову другу лінію';
  const INPUT = '01JDUPL1CATE00000000000001';
  const sentAt = new Date(Date.now() + 1_000).toISOString();
  const deliveredAt = new Date(Date.now() + 3_000).toISOString();
  let posts = 0;
  let delivered = false;
  // The session is mid-turn (running); the send is mocked and counted (a slow answer, as on a busy master).
  await page.route('**/api/v1/controller', async (r) => {
    const res = await page.request.get(`${base()}/api/v1/controller`);
    const run = { ...((await res.json()) as object), status: 'running' };
    if (r.request().method() === 'POST') {
      posts++;
      await new Promise((ok) => setTimeout(ok, 400));
    }
    await r.fulfill({ status: 200, json: run });
  });
  // The activity list as the master returns it for `type=run.input` (a type prefix): the message and its delivery.
  await page.route('**/api/v1/activity?**', async (r) => {
    const url = new URL(r.request().url());
    if (url.searchParams.get('type') !== 'run.input' || url.searchParams.get('run') !== global.id) return r.fallback();
    const ev = (id: string, type: string, ts: string, data: object, actor = 'owner') => ({
      id,
      seq: 1,
      ts,
      type,
      actor,
      project_id: null,
      summary: '',
      data,
      run_id: global.id,
      task_id: null,
      node_id: null,
      schema_version: 1,
      request_id: null,
      trace_id: null,
    });
    const items =
      posts === 0
        ? []
        : [
            ev('01JDUPLEV00000000000000002', 'run.input.delivered', deliveredAt, { input_id: INPUT }, 'system'),
            ev('01JDUPLEV00000000000000001', 'run.input', sentAt, { input_id: INPUT, text: TEXT }),
          ];
    return r.fulfill({ json: { items, next_cursor: null } });
  });
  await page.route(`**/api/v1/runs/${global.id}/inputs`, async (r) => {
    const item = {
      id: INPUT,
      run_id: global.id,
      text: TEXT,
      actor: 'owner',
      state: delivered ? 'delivered' : 'queued',
      created_at: sentAt,
      delivered_at: delivered ? deliveredAt : null,
      dropped_at: null,
      drop_reason: null,
    };
    return r.fulfill({ json: { busy: !delivered, items: posts ? [item] : [] } });
  });
  await page.goto(`${base()}/controller`);
  await settle(page);
  const composer = page.getByRole('textbox', { name: 'Message' });
  await composer.fill(TEXT);
  // Enter, then two clicks on Send while the first POST is still on its way: one input.
  await composer.press('Enter');
  await page.getByRole('button', { name: 'Send', exact: true }).dblclick({ force: true });
  await expect(composer).toHaveValue('');
  await page.waitForTimeout(800);
  expect(posts, 'one POST for Enter + double click').toBe(1);
  // Queued: only in the Queued block.
  const block = page.getByRole('region', { name: 'Queued messages' });
  await expect(block.getByText(TEXT)).toHaveCount(1);
  await expect(page.getByText(TEXT)).toHaveCount(1);
  await check(page, w, info, 'controller-dup-queued');
  // Delivered: once, in the transcript (the delivery event in the activity list is not another message).
  delivered = true;
  await expect(block).toHaveCount(0, { timeout: loadMs(10_000) });
  await expect(page.getByText(TEXT)).toHaveCount(1);
  await check(page, w, info, 'controller-dup-delivered');
  // A reload shows the same list.
  await page.reload();
  await settle(page);
  await expect(page.getByText(TEXT)).toHaveCount(1);
  await check(page, w, info, 'controller-dup-reloaded');
});

test('screen global controller with a long transcript opens at the end above the pinned composer (VM-41)', async ({
  page,
}, info) => {
  const w = watch(page);
  // The seeded global session is short (the test above); serve it the long Shop chat's transcript instead.
  const global = await api<Item>(page, '/controller');
  const shop = await api<Item>(page, '/projects/shop');
  const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
  const chat = runs.find((r) => r.mode === 'chat' && r.status === 'idle')!;
  await page.route(`**/api/v1/runs/${global.id}/transcript**`, async (r) => {
    const response = await r.fetch({ url: r.request().url().replace(`/runs/${global.id}/`, `/runs/${chat.id}/`) });
    await r.fulfill({ response });
  });
  await page.goto(`${base()}/controller`);
  await settle(page);
  const composer = page.getByRole('textbox', { name: 'Message' });
  await expect(composer).toBeInViewport();
  // Long: the page scrolls, and it opens at the end with the newest row right above the composer.
  const main = page.locator('#main');
  expect(await main.evaluate((m) => m.scrollHeight > m.clientHeight * 2), 'transcript several screens long').toBe(true);
  await expect
    .poll(() => main.evaluate((m) => m.scrollHeight - m.clientHeight - m.scrollTop), { timeout: loadMs(5000) })
    .toBeLessThan(2);
  const lastRow = await page.locator('[data-vkey]').last().boundingBox();
  const box = await page.getByTestId('composer-box').boundingBox();
  expect(lastRow && box && lastRow.y + lastRow.height <= box.y, 'newest row above the composer').toBe(true);
  const view = page.viewportSize()!;
  expect(box && view.height - (box.y + box.height), 'composer at the bottom').toBeLessThan(
    info.project.name === 'phone' ? 160 : 90,
  );
  mkdirSync(join(SHOTS, info.project.name), { recursive: true });
  await page.screenshot({ path: join(SHOTS, info.project.name, 'controller-global-long.png') });
  // Scrolled up: the composer stays pinned in view.
  await main.evaluate((m) => (m.scrollTop = 0));
  await expect(composer).toBeInViewport();
  expect(w.problems, 'controller-global-long: errors').toEqual([]);
});

test('screen controller history: earlier sessions load above with why-it-ended dividers (VM-96)', async ({
  page,
}, info) => {
  const w = watch(page);
  await page.goto(`${base()}/projects/shop/controller`);
  await settle(page);
  const more = page.getByRole('button', { name: /^Show earlier session/ });
  await expect(more).toHaveText('Show earlier session (2 more)');
  await more.click();
  await expect(
    page.getByRole('separator', { name: 'Session ended: Error: claude exited 1: API overloaded' }),
  ).toBeVisible();
  await expect(more).toHaveText('Show earlier session (1 more)');
  await more.click();
  await expect(more).toHaveCount(0);
  const fresh = page.getByRole('separator', { name: 'Session ended: Fresh context (by owner)' });
  await expect(fresh).toBeVisible();
  await expect(fresh.getByRole('link', { name: 'Summary' })).toHaveAttribute(
    'href',
    /\/projects\/shop\/memory\?entry=/,
  );
  // Oldest first: the fresh-context divider comes before the error one, the current session last.
  const order = await page
    .getByRole('separator', { name: /^Session ended/ })
    .evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')));
  expect(order).toEqual([
    'Session ended: Fresh context (by owner)',
    'Session ended: Error: claude exited 1: API overloaded',
  ]);
  await fresh.scrollIntoViewIfNeeded();
  mkdirSync(join(SHOTS, info.project.name), { recursive: true });
  await page.screenshot({ path: join(SHOTS, info.project.name, 'controller-history.png') });
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  expect(overflow, 'controller-history: horizontal scrolling').toBe(false);
  expect(w.problems, 'controller-history: errors').toEqual([]);
});

test('screen global controller history: earlier sessions without a current one (VM-613)', async ({ page }, info) => {
  const w = watch(page);
  // The seeded global session was lost with its node: GET /controller answers 404 (no current session) and the runs
  // of the internal project list it as ended.
  const global = await api<Item & { project_id: string }>(page, '/controller');
  await page.route('**/api/v1/controller', (r) =>
    r.request().method() === 'GET'
      ? r.fulfill({
          status: 404,
          json: { error: { code: 'not_found', message: 'the global controller has no session' } },
        })
      : r.fallback(),
  );
  await page.route(`**/api/v1/runs?project=${global.project_id}&mode=controller**`, (r) =>
    r.fulfill({
      json: {
        items: [{ ...global, status: 'lost', reason: 'node went away', ended_at: new Date().toISOString() }],
        next_cursor: null,
      },
    }),
  );
  await page.goto(`${base()}/controller`);
  await settle(page);
  await expect(page.getByText('Your next message starts a new session.').first()).toBeVisible();
  await expect(page.getByText('Your first message starts the session.')).toHaveCount(0);
  const more = page.getByRole('button', { name: /^Show earlier session/ });
  await expect(more).toHaveText('Show earlier session (1 more)');
  await more.click();
  await expect(more).toHaveCount(0);
  await expect(page.getByRole('separator', { name: 'Session ended: Lost: node went away' })).toBeVisible();
  await check(page, w, info, 'controller-global-history');
});

test('screen global controller history: requests a lost session left pending wait above, counted (VM-1265)', async ({
  page,
}, info) => {
  const w = watch(page);
  // As VM-613: the seeded global session was lost; it left a question and a plan pending.
  const global = await api<Item & { project_id: string }>(page, '/controller');
  await page.route('**/api/v1/controller', (r) =>
    r.request().method() === 'GET'
      ? r.fulfill({
          status: 404,
          json: { error: { code: 'not_found', message: 'the global controller has no session' } },
        })
      : r.fallback(),
  );
  await page.route(`**/api/v1/runs?project=${global.project_id}&mode=controller**`, (r) =>
    r.fulfill({
      json: {
        items: [{ ...global, status: 'lost', reason: 'node went away', ended_at: new Date().toISOString() }],
        next_cursor: null,
      },
    }),
  );
  const now = new Date().toISOString();
  const request = (id: string, kind: string, spec: object) => ({
    id,
    project_id: global.project_id,
    run_id: global.id,
    kind,
    spec,
    state: 'pending',
    answer: null,
    summary: null,
    resolved_by: null,
    delivered_to: null,
    created_by: `run:${global.id}`,
    created_at: now,
    resolved_at: null,
    expires_at: new Date(Date.now() + 86_400_000).toISOString(),
  });
  await page.route(`**/api/v1/runs/${global.id}/chat-requests**`, (r) =>
    r.fulfill({
      json: {
        items: [
          request('01M9AJ0000000000000000000A', 'text', {
            title: 'Which region should the new node use? Пожалуйста, выберите регион',
            options: ['eu-west', 'us-east'],
          }),
          request('01M9AJ0000000000000000000B', 'text', { title: 'Name of the staging pipeline?' }),
        ],
      },
    }),
  );
  await page.goto(`${base()}/controller`);
  await settle(page);
  const waiting = page.getByTestId('earlier-requests');
  await expect(waiting).toBeVisible();
  await expect(waiting.getByText('2 requests from earlier sessions wait')).toBeVisible();
  await expect(waiting.getByText(/Which region should the new node use/)).toBeVisible();
  const more = page.getByRole('button', { name: /^Show earlier session/ });
  await expect(more).toHaveText('Show earlier session (1 more · 2 requests waiting)');
  await check(page, w, info, 'controller-global-waiting-requests');
  // Expanded, the session shows them in its transcript; the box above the current session goes.
  await more.click();
  await expect(page.getByRole('separator', { name: 'Session ended: Lost: node went away' })).toBeVisible();
  await expect(waiting).toHaveCount(0);
});

test('screen run log: failed run opens on it, running and finished timelines, runs list expander (VM-55)', async ({
  page,
}, info) => {
  const w = watch(page);
  type R = Item & { mode: string; status: string };
  const runsOf = async (slug: string) => {
    const p = await api<Item>(page, `/projects/${slug}`);
    return (await api<{ items: R[] }>(page, `/runs?project=${p.id}&limit=50`)).items;
  };
  const long = 'kvartyrna-bukhhalteriia';
  const failed = (await runsOf(long)).find((r) => r.mode === 'dev' && r.status === 'failed')!;
  // A failed run opens on the Log tab: the step it failed at, the git output (open) and the fix hint.
  await page.goto(`${base()}/projects/${long}/runs/${failed.id}`);
  await expect(page.getByRole('radio', { name: 'Log' })).toHaveAttribute('aria-checked', 'true');
  const ws = page.locator('[data-step="workspace"][data-state="failed"]');
  await expect(ws).toBeVisible();
  await expect(ws.getByText("fatal: transport 'file' not allowed")).toBeVisible();
  await expect(ws.getByText(/Check the repo remotes/)).toBeVisible();
  // Commands in the hint are mono code, never raw backticks (VM-369).
  await expect(ws.locator('code', { hasText: 'vibem repo ls' })).toBeVisible();
  expect(await ws.innerText()).not.toContain('`');
  await expect(page.getByText(/Імпорт показників лічильників/)).toBeVisible();
  await check(page, w, info, 'run-log-failed');
  // Download as text.
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Download' }).click(),
  ]);
  expect(download.suggestedFilename()).toMatch(/^run-.+-log\.txt$/);

  const running = (await runsOf('shop')).find((r) => r.status === 'running')!;
  expect(running, LIVE_SHOP_RUN).toBeTruthy();
  await page.goto(`${base()}/projects/shop/runs/${running.id}?tab=log`);
  await expect(page.locator('[data-step="container"][data-state="ok"]')).toBeVisible();
  await expect(page.locator('[data-step="session"]')).toBeVisible();
  await check(page, w, info, 'run-log-running');

  let done: R | undefined;
  for (const r of (await runsOf('sync-music')).filter((x) => x.status === 'succeeded')) {
    if ((await api<{ items: unknown[] }>(page, `/runs/${r.id}/log`)).items.length > 0) done = r;
  }
  expect(done, 'seeded finished run with a system log').toBeTruthy();
  await page.goto(`${base()}/projects/sync-music/runs/${done!.id}?tab=log`);
  await expect(page.locator('[data-step="merge"][data-state="warn"]')).toBeVisible();
  await expect(page.locator('[data-step="push"][data-state="ok"]')).toContainText(/\d+(\.\d)? s/);
  await check(page, w, info, 'run-log-succeeded');

  // The runs list: failed runs expand to the failed step.
  await page.goto(`${base()}/projects/${long}/runs`);
  if (info.project.name === 'phone') {
    await page.getByText('Why it failed').first().click();
  } else {
    await page.getByRole('button', { name: 'Why the run failed' }).first().click();
  }
  await expect(page.getByText('Workspace failed').first()).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open the run log' }).first()).toBeVisible();
  const why = page.getByText('Workspace failed').first().locator('xpath=../..');
  await expect(why.locator('code', { hasText: 'vibem repo ls' })).toBeVisible();
  expect(await why.innerText()).not.toContain('`');
  await check(page, w, info, 'runs-failed-expander');
});

test('failed and lost runs explain themselves: reason without a log, red lost pill, Log tab and Diagnose (VM-390, VM-400)', async ({
  page,
}, info) => {
  // Lists, run pages and the Diagnose dialog in two themes: a budget of its own for the page loads (stretched by
  // load; VM-626).
  test.setTimeout(60_000);
  const w = watch(page);
  type R = Item & { mode: string; status: string; reason: string | null };
  const runsOf = async (slug: string) => {
    const p = await api<Item>(page, `/projects/${slug}`);
    return (await api<{ items: R[] }>(page, `/runs?project=${p.id}&limit=100`)).items;
  };
  const phone = info.project.name === 'phone';
  const short = (id: string) => id.slice(-8).toLowerCase();
  const red = () =>
    page.evaluate(() => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--red)';
      document.body.append(probe);
      const c = getComputedStyle(probe).color;
      probe.remove();
      return c;
    });
  // The failed controller session without system log steps (seed: 'claude exited 1: API overloaded').
  const noLog = (await runsOf('shop')).find((r) => r.status === 'failed' && r.reason?.includes('API overloaded'))!;
  expect(noLog, 'seeded failed run without a log').toBeTruthy();
  expect((await api<{ items: unknown[] }>(page, `/runs/${noLog.id}/log`)).items).toEqual([]);
  // A lost run: the seeded failed dev run with a log, answered as lost (no seeded run is lost).
  const long = 'kvartyrna-bukhhalteriia';
  const lost = (await runsOf(long)).find((r) => r.mode === 'dev' && r.status === 'failed')!;
  const lostReason = 'node pi5-master unreachable for 10 min; the session is gone';
  const asLost = (r: R) => (r.id === lost.id ? { ...r, status: 'lost', reason: lostReason } : r);
  await page.route(`**/api/v1/runs/${lost.id}`, async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, json: asLost((await res.json()) as R) });
  });
  await page.route('**/api/v1/runs?*', async (route) => {
    const res = await route.fetch();
    const body = (await res.json()) as { items: R[] };
    await route.fulfill({ response: res, json: { ...body, items: body.items.map(asLost) } });
  });
  const expand = async (id: string) => {
    if (phone) {
      const card = page
        .locator('li', { hasText: short(id) })
        .filter({ visible: true })
        .first();
      await card.getByText('Why it failed').click();
      return card;
    }
    const row = page.locator('tr', { hasText: short(id) });
    await row.getByRole('button', { name: 'Why the run failed' }).click();
    return row.locator('xpath=following-sibling::tr[1]');
  };

  for (const theme of ['light', 'dark'] as const) {
    // VM-390: the list shows the reason as the cause and no link to an empty log.
    await page.goto(`${base()}/projects/shop/runs`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.reload();
    await settle(page);
    const why = await expand(noLog.id);
    await expect(why.getByText('claude exited 1: API overloaded')).toBeVisible();
    await expect(why.getByText('Cause', { exact: true })).toBeVisible();
    await expect(why.getByText(/No system log/)).toHaveCount(0);
    await expect(why.getByRole('link', { name: 'Open the run log' })).toHaveCount(0);
    await check(page, w, info, `runs-failed-no-log-${theme}`);
    // Its run page opens on Transcript, not on an empty Log; Diagnose is offered.
    await page.goto(`${base()}/projects/shop/runs/${noLog.id}`);
    await settle(page);
    await expect(page.getByRole('radio', { name: 'Transcript' })).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByRole('button', { name: 'Diagnose with controller' })).toBeVisible();
    await check(page, w, info, `run-failed-no-log-${theme}`);

    // VM-400: a lost run has a red pill and the same expansion, opens on Log and offers Diagnose.
    await page.goto(`${base()}/projects/${long}/runs`);
    await settle(page);
    const pill = (
      phone
        ? page
            .locator('li', { hasText: short(lost.id) })
            .filter({ visible: true })
            .first()
        : page.locator('tr', { hasText: short(lost.id) })
    ).getByText('lost', { exact: true });
    await expect(pill).toHaveCSS('color', await red());
    const lostWhy = await expand(lost.id);
    await expect(lostWhy.getByText('Workspace failed')).toBeVisible();
    await expect(lostWhy.getByRole('link', { name: 'Open the run log' })).toBeVisible();
    await check(page, w, info, `runs-lost-${theme}`);
    await page.goto(`${base()}/projects/${long}/runs/${lost.id}`);
    await settle(page);
    await expect(page.getByRole('radio', { name: 'Log' })).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByRole('button', { name: 'Diagnose with controller' })).toBeVisible();
    await expect(page.getByText(lostReason).first()).toBeVisible();
    await check(page, w, info, `run-lost-${theme}`);
  }
});

test('screen run artifacts: test report, table, screenshot compare (task 377)', async ({ page }, info) => {
  const w = watch(page);
  const music = await api<Item>(page, '/projects/sync-music');
  const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${music.id}&limit=50`)).items;
  const failed = runs.find((r) => r.mode === 'test' && r.status === 'failed')!;
  await page.goto(`${base()}/projects/sync-music/runs/${failed.id}?tab=artifacts`);
  await settle(page);
  await expect(page.getByRole('radio', { name: 'Artifacts 6' })).toBeVisible();
  await expect(page.getByText('junit.xml · 4 suites')).toBeVisible();
  await expect(page.getByText('✕ test_rockbox_db_rebuild_after_eject')).toBeVisible();
  await expect(page.getByRole('img', { name: '503 passed, 1 failed, 1 skipped' })).toBeVisible();
  // Screenshots load (real PNG content from the artifact store).
  const natural = await page
    .locator('figure img')
    .first()
    .evaluate(async (img: HTMLImageElement) => {
      await img.decode().catch(() => undefined);
      return img.naturalWidth;
    });
  expect(natural, 'screenshot decoded').toBeGreaterThan(0);
  await check(page, w, info, 'run-artifacts');
  await page.getByRole('button', { name: 'Show library-1280.png' }).click();
  await page.getByLabel('Compare with run').selectOption({ index: 1 });
  await expect(page.getByLabel('Image compare').locator('img')).toHaveCount(2);
  await check(page, w, info, 'run-artifacts-compare');
  // VM-1236: the design run's screenshots (playlist-export-*) share no name with an earlier run's, so there is
  // nothing to compare with: no select (it listed the test runs and showed only "No screenshot named …").
  const design = runs.find((r) => r.mode === 'design')!;
  await page.goto(`${base()}/projects/sync-music/runs/${design.id}?tab=artifacts`);
  await settle(page);
  await expect(page.getByRole('button', { name: 'Show playlist-export-1280.png' })).toBeVisible();
  await expect(page.getByLabel('Compare with run')).toHaveCount(0);
  await expect(page.getByText(/“Compare with run”/)).toHaveCount(0);
  await check(page, w, info, 'vm1236-design-artifacts');
});

test('run page: status texts, empty states, tabs, time bar and cosmetics (VM-393, VM-371, VM-374, VM-391, VM-392, VM-1234)', async ({
  page,
}, info) => {
  test.setTimeout(240_000);
  const w = watch(page);
  type R = Item & { mode: string; status: string; started_at: string | null; lane_id: string | null };
  const runsOf = async (slug: string) => {
    const p = await api<Item>(page, `/projects/${slug}`);
    return (await api<{ items: R[] }>(page, `/runs?project=${p.id}&limit=100`)).items;
  };
  const phone = info.project.name === 'phone';
  const short = (id: string) => id.slice(-8).toLowerCase();
  const color = (v: string) =>
    page.evaluate((cv) => {
      const probe = document.createElement('span');
      probe.style.color = `var(${cv})`;
      document.body.append(probe);
      const c = getComputedStyle(probe).color;
      probe.remove();
      return c;
    }, v);
  const long = 'kvartyrna-bukhhalteriia';
  const longRuns = await runsOf(long);
  const beforeStart = longRuns.find((r) => r.mode === 'dev' && r.status === 'failed' && !r.started_at)!;
  const overLimit = longRuns.find((r) => r.mode === 'test' && r.status === 'running')!;
  const shopRuns = await runsOf('shop');
  const chat = shopRuns.find((r) => r.mode === 'chat' && r.status === 'idle')!;
  const controller = shopRuns.find((r) => r.mode === 'controller' && r.status !== 'failed' && r.status !== 'stopped')!;
  const shopLive = shopRuns.find((r) => r.mode === 'dev' && r.status === 'running')!;
  const musicRuns = await runsOf('sync-music');
  const laneRun = musicRuns.find((r) => r.lane_id && r.status === 'succeeded')!;
  const ended = musicRuns.find((r) => r.mode === 'dev' && r.status === 'succeeded' && !r.lane_id)!;
  const musicTest = musicRuns.find((r) => r.mode === 'test' && r.status === 'failed')!;
  const lostMerge = musicRuns.find((r) => r.mode === 'merge' && r.status === 'lost')!;
  for (const r of [beforeStart, overLimit, chat, controller, shopLive, laneRun, ended, musicTest, lostMerge])
    expect(r).toBeTruthy();
  const open = async (path: string) => {
    await page.goto(`${base()}${path}`);
    await settle(page);
  };

  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);

    // Details: Usage numbers in mono like the meta line.
    await open(`/projects/sync-music/runs/${ended.id}?tab=details`);
    for (const label of ['Input', 'Output', 'Cost', 'VibeMachine', 'Image']) {
      const value = page
        .locator('dt', { hasText: new RegExp(`^${label}$`) })
        .locator('xpath=following-sibling::dd[1]/span');
      await expect(value.first()).toHaveCSS('font-family', /Mono/i);
    }
    await check(page, w, info, `run393-details-${theme}`);

    // ?tab=live of an ended run shows and highlights its default tab (VM-374).
    await open(`/projects/sync-music/runs/${ended.id}?tab=live`);
    await expect(page.getByRole('radio', { name: 'Transcript' })).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByRole('radio', { name: 'Live' })).toHaveCount(0);

    // A run that failed before it started: no "queued", no zero tokens; its Transcript is only the empty state with
    // a link to the Log (VM-391, VM-393, VM-371).
    await open(`/projects/${long}/runs/${beforeStart.id}?tab=transcript`);
    const facts = page.getByLabel('Run facts');
    await expect(facts).not.toContainText('queued');
    await expect(facts).toContainText('created');
    await expect(facts).not.toContainText('tokens');
    await expect(page.getByRole('button', { name: 'Expand all tool calls' })).toHaveCount(0);
    await expect(page.getByText(/0 msg/)).toHaveCount(0);
    // The cause in place (VM-1234), then the link to its log, which has steps.
    await expect(
      page.getByText(
        'The run failed before the agent started: workspace: remote transport file is not allowed on this node. See the',
      ),
    ).toBeVisible();
    await check(page, w, info, `run393-before-start-transcript-${theme}`);
    await page.getByRole('link', { name: 'Log', exact: true }).click();
    await expect(page.getByRole('radio', { name: 'Log' })).toHaveAttribute('aria-checked', 'true');
    // A lost run without log steps opens on its Transcript, which says it was lost and why — no link to the empty
    // Log (VM-1234: that was a dead end).
    await open(`/projects/sync-music/runs/${lostMerge.id}`);
    await expect(page.getByRole('radio', { name: 'Transcript' })).toHaveAttribute('aria-checked', 'true');
    const transcript = page.getByRole('region', { name: 'Transcript' });
    await expect(transcript).toContainText(
      'The run was lost before its agent wrote anything: the node restarted; the session is gone.',
    );
    await expect(transcript.getByRole('link', { name: 'Log', exact: true })).toHaveCount(0);
    await check(page, w, info, `run1234-lost-no-log-${theme}`);
    await open(`/projects/${long}/runs`);
    const row = phone
      ? page
          .locator('li', { hasText: short(beforeStart.id) })
          .filter({ visible: true })
          .first()
      : page.locator('tr', { hasText: short(beforeStart.id) });
    await expect(row).not.toContainText('queued');
    await expect(row).toContainText('created');
    await expect(row).not.toContainText('0 / 0');
    await expect(row).not.toContainText('0 in');
    await check(page, w, info, `run393-list-before-start-${theme}`);

    // A running run past its limit says so; −30 is disabled (VM-392). Its empty Log and Artifacts speak of what will
    // appear (VM-371).
    await open(`/projects/${long}/runs/${overLimit.id}`);
    await expect(page.getByTestId('time-over')).toContainText(/over the limit by \d+ min \(limit 60 min, since/);
    await expect(page.getByTestId('time-over')).toHaveCSS('color', await color('--red'));
    await check(page, w, info, `run393-over-limit-${theme}`);
    await open(`/projects/${long}/runs/${overLimit.id}?tab=live`);
    await expect(page.getByRole('button', { name: 'Time limit minus 30 minutes' })).toBeDisabled();
    await open(`/projects/${long}/runs/${overLimit.id}?tab=log`);
    await expect(page.getByText("Log lines appear as the run's steps start.")).toBeVisible();
    await expect(page.getByText(/before the log existed/)).toHaveCount(0);
    await check(page, w, info, `run393-running-log-${theme}`);
    await open(`/projects/${long}/runs/${overLimit.id}?tab=artifacts`);
    await expect(page.getByText(/the run uploads appear here/)).toBeVisible();
    await check(page, w, info, `run393-running-artifacts-${theme}`);

    // Chat and controller runs link to where the session continues; the Task card fits the mode.
    await open(`/projects/shop/runs/${chat.id}`);
    await expect(page.getByRole('link', { name: 'Open in Chats' })).toHaveAttribute(
      'href',
      `/projects/shop/chats/${chat.id}`,
    );
    if (!phone) await expect(page.getByText(/picked its work/)).toHaveCount(0);
    await check(page, w, info, `run393-chat-${theme}`);
    await open(`/projects/shop/runs/${controller.id}`);
    await expect(page.getByRole('link', { name: 'Open controller' })).toHaveAttribute(
      'href',
      '/projects/shop/controller',
    );
    if (!phone) await expect(page.getByText(/picked its work/)).toHaveCount(0);

    // The Stop dialog has a Cancel.
    await open(`/projects/shop/runs/${shopLive.id}`);
    await page.getByRole('button', { name: 'Stop', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeVisible();
    await check(page, w, info, `run393-stop-dialog-${theme}`);
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);

    // Lane runs carry their LaneBadge in the list and the run header.
    await open('/projects/sync-music/runs');
    const laneRow = phone
      ? page
          .locator('li', { hasText: short(laneRun.id) })
          .filter({ visible: true })
          .first()
      : page.locator('tr', { hasText: short(laneRun.id) });
    await expect(laneRow.getByText(/^lane [A-Z]+$/)).toBeVisible();
    await check(page, w, info, `run393-lane-list-${theme}`);
    await open(`/projects/sync-music/runs/${laneRun.id}`);
    await expect(page.locator('header').getByText(/^lane [A-Z]+$/)).toBeVisible();

    // Screenshot compare: the newer pane has the orange border; the tab count is a mono number without a dot.
    await open(`/projects/sync-music/runs/${musicTest.id}?tab=artifacts`);
    await expect(page.getByRole('radio', { name: 'Artifacts 6' })).toBeVisible();
    await page.getByRole('button', { name: 'Show library-1280.png' }).click();
    await page.getByLabel('Compare with run').selectOption({ index: 1 });
    const panes = page.getByLabel('Image compare').locator('figure > div');
    await expect(panes).toHaveCount(2);
    await expect(page.locator('[data-newer]')).toHaveCount(1);
    await expect(page.locator('[data-newer]')).toHaveCSS('border-top-color', await color('--ac'));
    await check(page, w, info, `run393-compare-${theme}`);
  }
});

test('lanes view keeps blocked, waiting, verified and backlog tasks in their lane row with badges (VM-395)', async ({
  page,
}, info) => {
  const w = watch(page);
  const music = await api<Item>(page, '/projects/sync-music');
  // Statuses rewritten in the board's task list only (the seeded master is shared by the worker's tests).
  const as: Record<string, string> = {
    'Playlist sync: resume after network loss': 'blocked',
    'Playlist sync: conflict dialog': 'waiting',
    'Playlist sync: dedupe by ISRC': 'verified',
    'Перекодування FLAC → AAC на пристрої з обмеженою пам’яттю': 'backlog',
  };
  await page.route(`**/api/v1/projects/${music.id}/tasks?*`, async (route) => {
    const res = await route.fetch();
    const body = (await res.json()) as { items: { title: string; status: string }[] };
    await route.fulfill({
      response: res,
      json: { ...body, items: body.items.map((t) => (as[t.title] ? { ...t, status: as[t.title] } : t)) },
    });
  });
  const board = page.getByRole('table', { name: 'Lanes board' });
  const card = (title: string) => board.getByRole('button', { name: new RegExp(title.slice(0, 20)) });
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/projects/sync-music/board?view=lanes`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.reload();
    await settle(page);
    for (const [title, status] of Object.entries(as)) {
      await expect(card(title)).toBeVisible();
      await expect(card(title).getByText(status, { exact: true })).toBeVisible();
    }
    await check(page, w, info, `lanes395-all-${theme}`);
    // The Blocked / waiting chip narrows the rows to those tasks, it does not empty them.
    await page.goto(`${base()}/projects/sync-music/board?view=lanes&stuck=1`);
    await settle(page);
    await expect(card('Playlist sync: resume after network loss')).toBeVisible();
    await expect(card('Playlist sync: conflict dialog')).toBeVisible();
    await expect(card('Playlist sync: dedupe by ISRC')).toHaveCount(0);
    await check(page, w, info, `lanes395-stuck-${theme}`);
  }
});

test('board columns wrap instead of scrolling sideways: Cancelled and the Classic set (VM-396)', async ({
  page,
}, info) => {
  const w = watch(page);
  const phone = info.project.name === 'phone';
  const board = page.getByLabel('Task board');
  for (const theme of ['light', 'dark'] as const) {
    for (const [name, setup, path] of [
      ['cancelled', null, '/projects/shop/board?cancelled=1'],
      ['classic', JSON.stringify({ columns: 'classic' }), '/projects/shop/board'],
    ] as const) {
      await page.goto(`${base()}/`);
      await page.evaluate(
        ([t, prefs]) => {
          localStorage.setItem('vm-theme', t);
          if (prefs) localStorage.setItem('vm-board', prefs);
          else localStorage.removeItem('vm-board');
        },
        [theme, setup] as const,
      );
      await page.goto(`${base()}${path}`);
      await settle(page);
      if (!phone) {
        const sideways = await board.evaluate((el) => el.scrollWidth > el.clientWidth + 1);
        expect(sideways, `${name}: board scrolls sideways`).toBe(false);
        const box = (await board.boundingBox())!;
        const columns = board.locator('section[data-column]');
        expect(await columns.count()).toBeGreaterThanOrEqual(name === 'classic' ? 7 : 5);
        for (const col of await columns.all()) {
          const toggle = col.getByRole('button', { name: /^(Collapse|Expand) / });
          await expect(toggle).toBeVisible();
          const b = (await toggle.boundingBox())!;
          expect(b.x + b.width, `${name}: collapse button inside the board`).toBeLessThanOrEqual(box.x + box.width + 1);
          const head = (await col.boundingBox())!;
          expect(head.x + head.width).toBeLessThanOrEqual(box.x + box.width + 1);
        }
      } else {
        await expect(page.getByRole('tablist', { name: 'Board columns' })).toBeVisible();
      }
      await check(page, w, info, `board396-${name}-${theme}`);
    }
  }
  await page.evaluate(() => localStorage.removeItem('vm-board'));
});

test('board cards and list rows show the run working on a task (VM-397)', async ({ page }, info) => {
  const w = watch(page);
  // The seeded node gets no heartbeats: after a minute it is unreachable and the live mark turns red (node down, VM-683)
  // instead of the accent (VM-741). The node list is kept fresh, as the other node tests do.
  await page.route(/\/api\/v1\/nodes(\?.*)?$/, async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const res = await r.fetch();
    const body = (await res.json()) as { items: Record<string, unknown>[] };
    await r.fulfill({ response: res, json: { ...body, items: body.items.map(freshNode) } });
  });
  const music = await api<Item>(page, '/projects/sync-music');
  type R = Item & { mode: string; task_ids: string[]; lane_id: string | null };
  const runs = (await api<{ items: R[] }>(page, `/runs?project=${music.id}&limit=100`)).items;
  const live = runs.find((r) => r.status === 'running' && r.lane_id && r.task_ids.length)!;
  expect(live, 'seeded live lane run').toBeTruthy();
  const task = await api<{ key: string; title: string }>(page, `/tasks/${live.task_ids[0]}`);
  const short = live.id.slice(-8).toLowerCase();
  const accent = () =>
    page.evaluate(() => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--ac)';
      document.body.append(probe);
      const c = getComputedStyle(probe).color;
      probe.remove();
      return c;
    });
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.goto(`${base()}/projects/sync-music/board`);
    await settle(page);
    // Phones show one column: open In progress, where the live task is.
    if (info.project.name === 'phone') await page.getByRole('tab', { name: /^In progress/ }).click();
    const card = page.locator('article[data-live]').filter({ visible: true }).filter({ hasText: task.key });
    await expect(card).toHaveCount(1);
    await expect(card).toHaveCSS('border-top-color', await accent());
    await expect(card.getByTestId('live-run')).toContainText(`dev run ${short} · pi5-master`);
    // Only tasks with an active run are marked.
    expect(await page.locator('article[data-live]').filter({ visible: true }).count()).toBe(1);
    await check(page, w, info, `board397-kanban-${theme}`);
    await page.goto(`${base()}/projects/sync-music/board?view=list`);
    await settle(page);
    const row = page.locator('li', { hasText: task.title }).filter({ visible: true }).first();
    await expect(row.getByTestId('live-run')).toContainText(`run ${short}`);
    await check(page, w, info, `board397-list-${theme}`);
  }
});

test('board and milestones cosmetics: toolbar, filters, lanes, drawer, hints, milestone bars, dialogs (VM-424)', async ({
  page,
}, info) => {
  // Two themes × board views, drawer, popover and Milestones with screenshots: well beyond the default budget.
  test.setTimeout(180_000);
  const w = watch(page);
  const phone = info.project.name === 'phone';
  const shop = await api<Item>(page, '/projects/shop');
  // Shop's tasks without labels (the label select has nothing to offer) — in the board's list only.
  await page.route(`**/api/v1/projects/${shop.id}/tasks?*`, async (route) => {
    const res = await route.fetch();
    const body = (await res.json()) as { items: { labels: string[] }[] };
    await route.fulfill({ response: res, json: { ...body, items: body.items.map((t) => ({ ...t, labels: [] })) } });
  });
  // Three milestones whose labels differ in width ('0/0 0%' vs '12/14 86%'), for Shop's Milestones page only.
  const ms = (key: string, order: number, total: number, done: number) => ({
    id: `01JVM424MS${String(order).padStart(16, '0')}`,
    version: 1,
    project_id: shop.id,
    key,
    title: `Milestone ${key}`,
    acceptance: [],
    order,
    status: total && done === total ? 'done' : 'open',
    checked: null,
    progress: { total, done, cancelled: 0, open: total - done },
  });
  await page.route(`**/api/v1/projects/${shop.id}/milestones?*`, (route) =>
    route.request().method() === 'GET'
      ? route.fulfill({
          json: { items: [ms('M0', 0, 0, 0), ms('M1', 1, 14, 12), ms('M2', 2, 1, 0)], next_cursor: null },
        })
      : route.fallback(),
  );
  const visible = (sel: ReturnType<Page['locator']>) => sel.filter({ visible: true });
  const filtersOpen = async () => {
    if (phone) await page.getByRole('button', { name: /^Filters/ }).click();
  };
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/`);
    await page.evaluate((t) => {
      localStorage.setItem('vm-theme', t);
      localStorage.removeItem('vm-board');
      localStorage.removeItem('vm-lanes-panel');
    }, theme);

    // Kanban on a project with three views: "+ Task" stays on the first row with the view switch.
    await page.goto(`${base()}/projects/sync-music/board`);
    await settle(page);
    const view = page.getByRole('radiogroup', { name: 'View' });
    const add = page.getByRole('button', { name: 'Task', exact: true });
    const vb = (await view.boundingBox())!;
    const ab = (await add.boundingBox())!;
    expect(Math.abs(ab.y + ab.height / 2 - (vb.y + vb.height / 2)), '+ Task on the view row').toBeLessThan(4);
    // A card with a lane badge keeps its source tag whole, in the meta line (desktop cards; phones show one column).
    if (!phone) {
      const laneCard = visible(page.locator('article', { hasText: /lane A/i })).first();
      await expect(laneCard.getByTestId('card-source')).toBeVisible();
    }
    // Board settings: keyboard hints on desktop, touch moves on phones.
    await filtersOpen();
    await page.getByRole('button', { name: 'Board', exact: true }).click();
    const hint = page.getByTestId('board-move-hint');
    await expect(hint).toBeVisible();
    if (phone) {
      await expect(hint).toContainText('holding it');
      await expect(hint).not.toContainText('Alt+');
    } else await expect(hint).toContainText('Alt+');
    await check(page, w, info, `board424-kanban-settings-${theme}`);
    await page.keyboard.press('Escape');

    // Phone: the collapsed Lanes row keeps each dot with its badge (a wider gap between lanes than badge → dot).
    if (phone) {
      const lanes = page.getByTestId('lanes-collapsed').getByRole('button');
      expect(await lanes.count()).toBeGreaterThanOrEqual(3);
      const a = (await lanes.nth(0).boundingBox())!;
      const b = (await lanes.nth(1).boundingBox())!;
      if (Math.abs(a.y - b.y) < 4) expect(b.x - (a.x + a.width), 'gap between lanes').toBeGreaterThanOrEqual(10);
    }

    // Lanes view: lane C is neither gray like the main stream nor lane A's look; runs use the one short-id format.
    await page.goto(`${base()}/projects/sync-music/board?view=lanes`);
    await settle(page);
    const table = page.getByRole('table', { name: 'Lanes board' });
    const laneC = table.locator('[data-lane-tone]', { hasText: /^lane C$/i }).first();
    const main = table.locator('[data-lane-tone="main"]').first();
    await expect(laneC).toHaveAttribute('data-lane-tone', 'outline');
    const colorOf = (l: ReturnType<Page['locator']>) => l.evaluate((el) => getComputedStyle(el).color);
    expect(await colorOf(laneC)).not.toBe(await colorOf(main));
    expect(await colorOf(laneC)).not.toBe(
      await colorOf(table.locator('[data-lane-tone]', { hasText: /^lane A$/i }).first()),
    );
    expect(await visible(page.getByRole('link', { name: /^run [0-9a-z]{8}$/ })).count()).toBeGreaterThan(0);
    expect(await visible(page.getByRole('link', { name: /^[0-9A-Z]{6}$/ })).count()).toBe(0);
    await check(page, w, info, `board424-lanes-${theme}`);
    // No task matches: the same empty state as the List view.
    await page.goto(`${base()}/projects/sync-music/board?view=lanes&q=zzqx-no-such-task`);
    await settle(page);
    await expect(page.getByText('No task matches')).toBeVisible();
    await check(page, w, info, `board424-lanes-empty-${theme}`);

    // List: no "MS" column of dashes; the row menu centred with the row.
    await page.goto(`${base()}/projects/sync-music/board?view=list`);
    await settle(page);
    await expect(page.getByText('MS', { exact: true })).toHaveCount(0);
    const menu = visible(page.getByRole('button', { name: /^Actions for / })).first();
    if (await menu.count()) {
      const row = page.locator('li').filter({ has: menu });
      const mb = (await menu.boundingBox())!;
      const rb = (await row.locator('> div').first().boundingBox())!;
      expect(Math.abs(mb.y + mb.height / 2 - (rb.y + rb.height / 2)), '⋮ centred in its row').toBeLessThan(3);
    }
    await check(page, w, info, `board424-list-${theme}`);
    // Drawer of a lane task: the lane is a field; label and value side by side at both widths.
    await visible(page.getByText('Playlist sync: conflict dialog')).first().click();
    const drawer = page.locator('[aria-label="Task details"]').first();
    await expect(drawer).toBeVisible();
    await expect(drawer.getByTestId('task-lane')).toContainText(/lane A/i);
    const typeLabel = drawer.getByText('Type', { exact: true });
    const lb = (await typeLabel.boundingBox())!;
    const vb2 = (await typeLabel.locator('xpath=following-sibling::div').boundingBox())!;
    expect(Math.abs(lb.y - vb2.y), 'Type label and value on one line').toBeLessThan(4);
    expect(vb2.x).toBeGreaterThan(lb.x + lb.width);
    await check(page, w, info, `board424-drawer-${theme}`);

    // Shop: no task has a label, so no label select; the New task dialog's Cancel is the shared secondary button.
    await page.goto(`${base()}/projects/shop/board`);
    await settle(page);
    await filtersOpen();
    await expect(page.getByRole('combobox', { name: 'Label' })).toHaveCount(0);
    await expect(page.getByRole('combobox', { name: 'Milestone' })).toBeVisible();
    await page.getByRole('button', { name: 'Task', exact: true }).click();
    const cancel = page.getByRole('button', { name: 'Cancel', exact: true });
    await expect(cancel).toBeVisible();
    const look = (l: ReturnType<Page['locator']>) =>
      l.evaluate((el) => {
        const s = getComputedStyle(el);
        return [s.backgroundColor, s.borderTopColor, s.color, s.fontSize, s.borderRadius].join(' ');
      });
    const taskCancel = await look(cancel);
    await check(page, w, info, `board424-new-task-${theme}`);
    await cancel.click();

    // Milestones: the bars end at the same x whatever the width of their label.
    await page.goto(`${base()}/projects/shop/milestones`);
    await settle(page);
    const ends = await Promise.all(
      ['M0', 'M1', 'M2'].map(async (k) => {
        const b = (await page.getByLabel(`${k} progress`).first().boundingBox())!;
        return b.x + b.width;
      }),
    );
    expect(Math.max(...ends) - Math.min(...ends), `bars end at ${ends.join(', ')}`).toBeLessThan(1.5);
    await check(page, w, info, `milestones424-cards-${theme}`);
    await page.getByRole('button', { name: 'Milestone', exact: true }).click();
    const msCancel = page.getByRole('button', { name: 'Cancel', exact: true });
    await expect(msCancel).toBeVisible();
    expect(await look(msCancel), 'one Cancel look in New milestone and New task').toBe(taskCancel);
    await check(page, w, info, `milestones424-new-${theme}`);
    await msCancel.click();

    // Empty: the one action sits in the empty state.
    await page.goto(`${base()}/projects/sync-music/milestones`);
    await settle(page);
    const empty = page.locator('section', { hasText: 'No milestones yet' });
    await expect(empty.getByRole('button', { name: 'Milestone', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Milestone', exact: true })).toHaveCount(1);
    await check(page, w, info, `milestones424-empty-${theme}`);
  }
});

test('opening a live run or a long chat keeps its header in view; the transcript follows in its box (VM-399)', async ({
  page,
}, info) => {
  const w = watch(page);
  const phone = info.project.name === 'phone';
  const shop = await api<Item>(page, '/projects/shop');
  type R = Item & { mode: string; session_ref?: string | null };
  const runs = (await api<{ items: R[] }>(page, `/runs?project=${shop.id}&limit=100`)).items;
  const live = runs.find((r) => r.mode === 'dev' && r.status === 'running')!;
  const chat = runs.find((r) => r.mode === 'chat' && r.status === 'idle')!;
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.goto(`${base()}/projects/shop/runs/${live.id}`);
    await settle(page);
    await page.waitForTimeout(500);
    await expect(page.getByRole('heading', { name: `run ${live.id.slice(-8).toLowerCase()}` })).toBeInViewport();
    await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeInViewport();
    // The transcript follows its end inside its own box, not by scrolling the page.
    const box = page.getByTestId('transcript-box');
    await expect(box).toBeVisible();
    const pinned = await box.evaluate((el) => el.scrollTop + el.clientHeight >= el.scrollHeight - 100);
    expect(pinned, 'live transcript box at its end').toBe(true);
    await check(page, w, info, `run399-live-${theme}`);

    await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
    await settle(page);
    await page.waitForTimeout(500);
    await expect(page.getByTestId('chat-title')).toBeInViewport();
    if (!phone) await expect(page.getByRole('heading', { name: 'Chats', exact: true })).toBeInViewport();
    await check(page, w, info, `chat399-long-${theme}`);
  }
});

test('node actions say "no ready node" up front and stay disabled without one (VM-401)', async ({ page }, info) => {
  // 18 page loads with screenshots: the default 30 s is too close on small nodes.
  test.setTimeout(120_000);
  const w = watch(page);
  let mode: 'none' | 'offline' | 'ready' = 'none';
  await page.route('**/api/v1/nodes?*', async (r) => {
    const res = await r.fetch();
    const body = (await res.json()) as { items: { status: string }[] };
    const items =
      mode === 'none' ? [] : body.items.map((n) => ({ ...n, status: mode === 'ready' ? 'ready' : 'offline' }));
    await r.fulfill({ response: res, json: { ...body, items } });
  });
  const noNode = page.getByTestId('no-ready-node').filter({ visible: true });
  for (const theme of ['light', 'dark'] as const) {
    for (const m of ['none', 'offline', 'ready'] as const) {
      mode = m;
      const off = m !== 'ready';
      await page.goto(`${base()}/`);
      await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);

      await page.goto(`${base()}/projects/shop/workbench/terminal`);
      await settle(page);
      const openTerminal = page.getByRole('button', { name: 'Open terminal' });
      await expect(openTerminal).toBeVisible();
      if (off) {
        await expect(openTerminal).toBeDisabled();
        await expect(noNode).toContainText('No node is ready');
        await expect(page.getByLabel('Terminal target').locator('option', { hasText: /^Run / })).toHaveCount(0);
      } else {
        await expect(openTerminal).toBeEnabled();
        await expect(noNode).toHaveCount(0);
      }
      await check(page, w, info, `vm401-terminal-${m}-${theme}`);

      await page.goto(`${base()}/projects/shop/workbench/browser`);
      await settle(page);
      const openBrowser = page.getByRole('button', { name: /^(Open browser|Another browser)$/ });
      if (off) {
        await expect(openBrowser).toBeDisabled();
        await expect(noNode).toContainText('browser sessions run on a node');
      } else {
        await expect(openBrowser).toBeEnabled();
        await expect(noNode).toHaveCount(0);
      }
      await check(page, w, info, `vm401-browser-${m}-${theme}`);

      await page.goto(`${base()}/accounts`);
      await settle(page);
      await page.getByRole('button', { name: 'Account', exact: true }).click();
      const dialog = page.getByRole('dialog');
      await dialog.getByRole('button').filter({ hasText: 'Log in here' }).click();
      const start = dialog.getByRole('button', { name: 'Start', exact: true });
      if (off) {
        await expect(start).toBeDisabled();
        await expect(dialog.getByTestId('no-ready-node')).toContainText('paste a setup token');
      } else {
        await expect(start).toBeEnabled();
        await expect(dialog.getByTestId('no-ready-node')).toHaveCount(0);
      }
      const text = await dialog.innerText();
      expect(text).not.toContain('`');
      expect(text).not.toMatch(/protocol \d+/);
      await check(page, w, info, `vm401-claude-login-${m}-${theme}`);
    }
  }
});

test('workbench files without a ready node: Add node on an empty master, the down node named otherwise; Diff disabled (VM-619)', async ({
  page,
}, info) => {
  const w = watch(page);
  let empty = true;
  await page.route('**/api/v1/nodes?*', async (r) => {
    const res = await r.fetch();
    const body = (await res.json()) as { items: { status: string }[] };
    await r.fulfill({
      response: res,
      json: { ...body, items: empty ? [] : body.items.map((n) => ({ ...n, status: 'unreachable' })) },
    });
  });
  // The seeded shop has no repo: a workspace repo is mocked so Files shows its source bar.
  await page.route('**/api/v1/projects/*/repos?*', async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    await r.fulfill({
      json: {
        items: [
          {
            id: '01JZZZZZZZZZZZZZZZZZZZZZZZ',
            version: 1,
            project_id: '01JZZZZZZZZZZZZZZZZZZZZZZY',
            name: 'workspace',
            role: 'workspace',
            remote: null,
            path: '.',
            default_branch: 'main',
            readonly: false,
            push_allow: [],
            push_deny: [],
            agent_branch_pattern: 'vibem/run-{run}',
            merge_to: 'main',
            credential: null,
            mirrors: [],
            provider_access: false,
          },
        ],
        next_cursor: null,
      },
    });
  });
  const notice = page.getByTestId('no-ready-node').filter({ visible: true });
  for (const theme of ['light', 'dark'] as const) {
    for (const e of [true, false]) {
      empty = e;
      await page.goto(`${base()}/`);
      await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
      await page.goto(`${base()}/projects/shop/workbench/files`);
      await settle(page);
      await expect(notice).toContainText("No node is ready: files come from a node's copy of the repo.");
      if (e) {
        await expect(notice.getByRole('link', { name: 'Add node' })).toHaveAttribute('href', '/nodes');
      } else {
        await expect(notice).toContainText(/is unreachable/);
        await expect(notice.getByRole('link', { name: 'Open node' }).first()).toHaveAttribute('href', /^\/nodes\/\w+/);
        await expect(notice.getByRole('link', { name: 'Add node' })).toHaveCount(0);
      }
      const diff = page.getByRole('button', { name: /^Diff vs / });
      await expect(diff).toBeDisabled();
      await expect(diff).toHaveAttribute('title', /Needs a ready node/);
      await expect(page.locator('#main')).not.toContainText('Pick a file in the tree');
      await expect(page.getByLabel('Repository')).not.toContainText('workspace (workspace)');
      await check(page, w, info, `vm619-files-${e ? 'no-node' : 'node-down'}-${theme}`);
    }
  }
});

test('repos mirrors: last scan (clean / findings, linked to the job) and last push per mirror (VM-869)', async ({
  page,
}, info) => {
  const w = watch(page);
  const repoId = '01JZZZZZZZZZZZZZZZZZZZZZZZ';
  await page.route('**/api/v1/projects/*/repos?*', async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    await r.fulfill({
      json: {
        items: [
          {
            id: repoId,
            version: 1,
            project_id: '01JZZZZZZZZZZZZZZZZZZZZZZY',
            name: 'workspace',
            role: 'workspace',
            remote: 'https://gitea.example.com/team/shop.git',
            path: '.',
            default_branch: 'main',
            readonly: false,
            push_allow: [],
            push_deny: [],
            agent_branch_pattern: 'vibem/run-{run}',
            merge_to: 'main',
            credential: null,
            mirrors: [
              {
                name: 'github',
                url: 'https://github.com/example-org/shop-public-mirror-with-a-long-name.git',
                credential: null,
                auto: true,
              },
              { name: 'gitlab', url: 'https://gitlab.com/example/shop.git', credential: null, auto: false },
              { name: 'codeberg', url: 'https://codeberg.org/example/shop.git', credential: null, auto: false },
              { name: 'forgejo', url: 'https://forgejo.example.com/example/shop.git', credential: null, auto: false },
            ],
            provider_access: false,
          },
        ],
        next_cursor: null,
      },
    });
  });
  const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
  const job = (id: string, mirror: string, status: string, result: Record<string, unknown> | null, min: number) => ({
    id,
    version: 1,
    kind: 'mirror_push',
    scope: 'project',
    project_id: '01JZZZZZZZZZZZZZZZZZZZZZZY',
    node_id: null,
    runs_on: 'master',
    status,
    params: { repo_id: repoId, mirror, branch: 'main' },
    progress: { percent: 0, message: '' },
    result,
    error: null,
    attempts: 1,
    max_attempts: 2,
    key: null,
    created_by: 'system',
    created_at: ago(min),
    started_at: ago(min),
    ended_at: status === 'running' ? null : ago(min),
    next_attempt_at: null,
  });
  await page.route('**/api/v1/jobs?*', async (r) => {
    await r.fulfill({
      json: {
        items: [
          job(
            '01JOBGITLAB0000000000000002',
            'gitlab',
            'failed',
            {
              status: 'blocked',
              sha: 'b'.repeat(40),
              scan: { status: 'findings', commits: 4, gitleaks: 'gitleaks v8.30.1', findings: [{}, {}, {}] },
            },
            5,
          ),
          job(
            '01JOBGITHUB0000000000000001',
            'github',
            'succeeded',
            {
              status: 'pushed',
              sha: 'a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0',
              scan: { status: 'clean', commits: 12, gitleaks: 'gitleaks v8.30.1', findings: [] },
            },
            90,
          ),
          job('01JOBGITLAB0000000000000001', 'gitlab', 'succeeded', { repo: 'workspace', sha: 'c'.repeat(40) }, 3000),
          // Its only push failed (VM-915): one status, no 'never pushed' beside it.
          { ...job('01JOBFORGEJO000000000000001', 'forgejo', 'failed', null, 2), error: 'source fetch failed' },
        ],
        next_cursor: null,
      },
    });
  });
  await page.goto(`${base()}/projects/shop/repos`);
  await settle(page);
  const row = (host: string) => page.locator('li.flex-col', { hasText: host });
  const mirrors = row('github.com');
  await expect(mirrors).toContainText(/scan: clean · 12 commits · gitleaks v8\.30\.1 · /);
  await expect(mirrors).toContainText('pushed a1b2c3d4e5f6');
  await expect(page.getByRole('link', { name: /scan: clean/ })).toHaveAttribute(
    'href',
    '/activity/jobs?job=01JOBGITHUB0000000000000001',
  );
  const gitlab = row('gitlab.com');
  await expect(gitlab).toContainText(/scan: 3 findings · 4 commits/);
  await expect(gitlab).toContainText('pushed cccccccccccc');
  const codeberg = row('codeberg.org');
  await expect(codeberg).toContainText('not scanned yet');
  await expect(codeberg).toContainText('never pushed');
  const forgejo = row('forgejo.example.com');
  await expect(forgejo).toContainText('last push: failed · ');
  await expect(forgejo).toContainText('source fetch failed');
  await expect(forgejo).not.toContainText('never pushed');
  await check(page, w, info, 'vm869-repos-mirror-scan');
});

test('repos mirrors managed on the page: add, edit, auto, private, push now, remove; project settings gates as checkboxes (VM-870, VM-1365)', async ({
  page,
}, info) => {
  // Many steps (VM-870 + the private mirror of VM-1365): ~28 s alone, over the default budget under load.
  test.setTimeout(60_000);
  const w = watch(page);
  const p = info.project.name;
  // A long name: the auto-named secret chip must wrap inside the card at 390 px (VM-914).
  const mirror = `pub-${p}-mirror-with-a-long-name`;
  const secret = `MIRROR_PICK_${p.toUpperCase()}`;
  type R = {
    name: string;
    version: number;
    merge_to: string;
    mirrors: { name: string; url: string; credential: string | null; auto: boolean; public?: boolean }[];
  };
  const repo = `mirrored-${p}`;
  const workspace = async () =>
    (await api<{ items: R[] }>(page, '/projects/shop/repos?limit=100')).items.find((r) => r.name === repo)!;
  // The seeded shop has no repos: one of its own with a generic remote (the push job queues; it never reaches it).
  const created = await page.request.post(`${base()}/api/v1/projects/shop/repos`, {
    data: { name: repo, remote: `https://git.example.test/team/${repo}.git` },
  });
  expect(created.ok(), await created.text()).toBe(true);
  expect(
    (await page.request.post(`${base()}/api/v1/secrets`, { data: { name: secret, value: 'ghp_e2e_0123456789' } })).ok(),
  ).toBe(true);
  const gatesOf = async () => (await api<{ data: { gates?: string[] } }>(page, '/projects/shop/config')).data.gates;
  try {
    await page.goto(`${base()}/projects/shop/repos`);
    await settle(page);
    const card = page.getByRole('region', { name: `Mirrors of ${repo}` });
    // Add with a pasted credential: stored in the vault for the mirror (VM-68).
    await card.getByRole('button', { name: `Add a mirror to ${repo}` }).click();
    let dialog = page.getByRole('dialog');
    await dialog.getByLabel('Mirror name').fill(mirror);
    await dialog
      .getByLabel('Mirror URL')
      .fill(`https://github.example.com/acme/${mirror}-with-a-rather-long-repository-name.git`);
    await dialog.getByLabel('Credential value').fill('ghp_e2e_pasted_0123456789');
    await check(page, w, info, `vm870-mirror-add`);
    await dialog.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    const row = card.locator(`[data-mirror="${mirror}"]`);
    await expect(row).toContainText(/MIRROR_SHOP_/);
    const chip = row.getByTitle("Vault secret with the mirror's credential");
    const [chipBox, rowBox] = [await chip.boundingBox(), await row.boundingBox()];
    expect(chipBox!.x + chipBox!.width, 'the secret chip stays inside the mirror card').toBeLessThanOrEqual(
      rowBox!.x + rowBox!.width + 1,
    );
    await check(page, w, info, 'vm914-mirror-long-secret');
    await expect(row).toContainText('manual pushes only');
    await expect(row).toContainText('never pushed');
    // The push_public gate is on by default: the note links to the gates setting.
    await expect(card.getByTestId('mirror-gate-note')).toContainText(
      'auto pushes to public mirrors still ask for your approval',
    );
    // Auto on, in place.
    await row.getByRole('switch', { name: `Auto push to ${mirror}` }).click();
    await expect(row.getByRole('switch', { name: `Auto push to ${mirror}` })).toHaveAttribute('aria-checked', 'true');
    await expect.poll(async () => (await workspace()).mirrors.find((m) => m.name === mirror)?.auto).toBe(true);
    // Edit: pick an existing vault secret instead.
    await row.getByRole('button', { name: `Edit mirror ${mirror}` }).click();
    dialog = page.getByRole('dialog');
    await dialog.getByRole('radio', { name: 'Use existing secret' }).click();
    await dialog.getByLabel('Search vault secrets for Credential').fill(secret);
    await dialog.getByRole('option', { name: new RegExp(secret) }).click();
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(row).toContainText(secret);
    const saved = (await workspace()).mirrors.find((m) => m.name === mirror)!;
    expect(saved).toMatchObject({ credential: secret, auto: true });
    // A private backup mirror (VM-1365): its auto pushes skip push_public, so the gate note goes; public again after.
    await row.getByRole('button', { name: `Edit mirror ${mirror}` }).click();
    dialog = page.getByRole('dialog');
    await dialog.getByRole('switch', { name: 'Public mirror' }).click();
    await expect(dialog).toContainText('Private backup: auto pushes skip the push_public gate.');
    await check(page, w, info, 'vm1365-mirror-private');
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(row.getByTitle(/^Private mirror/)).toHaveText('private');
    expect((await workspace()).mirrors.find((m) => m.name === mirror)).toMatchObject({ public: false, auto: true });
    await row.getByRole('button', { name: `Edit mirror ${mirror}` }).click();
    dialog = page.getByRole('dialog');
    await dialog.getByRole('switch', { name: 'Public mirror' }).click();
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(row.getByTitle(/^Private mirror/)).toHaveCount(0);
    expect((await workspace()).mirrors.find((m) => m.name === mirror)?.public).toBeUndefined();
    for (const theme of ['light', 'dark'] as const) {
      await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
      await page.reload();
      await settle(page);
      await check(page, w, info, `vm870-repos-mirrors-${theme}`);
    }
    // Push now with a branch choice: a mirror_push job for that branch.
    await row.getByRole('button', { name: `Push now to ${mirror}` }).click();
    dialog = page.getByRole('dialog');
    const ws = await workspace();
    await expect(dialog.getByLabel('Branch to push')).toHaveValue(ws.merge_to);
    await dialog.getByLabel('Branch to push').fill(ws.merge_to);
    await check(page, w, info, `vm870-mirror-push`);
    await dialog.getByRole('button', { name: 'Push now' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(card).toContainText(`Push of ${ws.merge_to} to ${mirror} queued.`);
    const jobs = await api<{ items: { kind: string; params: Record<string, unknown> }[] }>(
      page,
      '/jobs?filter[kind][eq]=mirror_push&limit=50',
    );
    expect(jobs.items.some((j) => j.params.mirror === mirror && j.params.branch === ws.merge_to)).toBe(true);
    // Remove: the other mirrors (none here) are untouched, the secret is kept.
    await row.getByRole('button', { name: `Remove mirror ${mirror}` }).click();
    dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: 'Remove' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(card.locator(`[data-mirror="${mirror}"]`)).toHaveCount(0);
    expect((await workspace()).mirrors.some((m) => m.name === mirror)).toBe(false);

    // Project settings: gates as checkboxes with descriptions and the value's source.
    await page.evaluate(() => localStorage.setItem('vm-theme', 'light'));
    await page.goto(`${base()}/projects/shop/settings?setting=gates`);
    await settle(page);
    const gates = page.locator('[data-setting="gates"]');
    await expect(gates.getByRole('checkbox')).toHaveCount(4);
    await expect(gates).toContainText('Push to public remotes');
    await expect(gates).toContainText('auto pushes to repo mirrors');
    await expect(gates.getByText('default', { exact: true }).first()).toBeVisible();
    await check(page, w, info, 'vm870-settings-gates-light');
    await page
      .locator('[data-setting="gates"]')
      .screenshot({ path: join(SHOTS, info.project.name, 'vm870-gates-row-light.png') });
    const pushPublic = gates.getByRole('checkbox', { name: /Push to public remotes/ });
    await expect(pushPublic).toBeChecked();
    await pushPublic.uncheck();
    await gates.getByLabel('Add a custom value to Gated actions').fill('send_email');
    await gates.getByRole('button', { name: 'Add', exact: true }).click();
    await page.getByTestId('save-bar').getByRole('button', { name: 'Save' }).click();
    await expect(page.getByTestId('save-bar')).toHaveCount(0);
    expect(await gatesOf()).toEqual(['publish', 'delete_data', 'hardware_write', 'send_email']);
    await expect(gates.getByText('project', { exact: true }).first()).toBeVisible();
    await page.evaluate(() => localStorage.setItem('vm-theme', 'dark'));
    await page.reload();
    await settle(page);
    await check(page, w, info, 'vm870-settings-gates-dark');
    await page
      .locator('[data-setting="gates"]')
      .screenshot({ path: join(SHOTS, info.project.name, 'vm870-gates-row-dark.png') });
    // Without push_public the Repos page shows no approval note.
    await page.goto(`${base()}/projects/shop/repos`);
    await settle(page);
    await expect(page.getByTestId('mirror-gate-note')).toHaveCount(0);
  } finally {
    await page.evaluate(() => localStorage.removeItem('vm-theme')).catch(() => undefined);
    await page.request.delete(`${base()}/api/v1/projects/shop/repos/${repo}?delete_secret=true`);
    await page.request.patch(`${base()}/api/v1/projects/shop/config`, { data: { gates: null } });
    await page.request.delete(`${base()}/api/v1/secrets/${secret}`);
  }
});

test('inbox: a mirror push blocked by the pre-push scan lists the findings and its four actions (VM-869)', async ({
  page,
}, info) => {
  const w = watch(page);
  const projects = await api<{ items: { id: string; slug: string }[] }>(page, '/projects?limit=100');
  const shop = projects.items.find((p) => p.slug === 'shop')!;
  const id = '01JMSCAN000000000000000001';
  const c = 'c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0a1b2';
  const item = {
    id,
    version: 1,
    project_id: shop.id,
    type: 'approval',
    title: 'Mirror push blocked: workspace main to github',
    context:
      'The pre-push scan stopped the push of `workspace` `main` (`c3d4e5f6a7b8`) to the public mirror `github`: ' +
      '**scan: 3 findings (4 commits, gitleaks v8.30.1, 0.4 s)** (job 01JOBGITHUB0000000000000001).\n\n' +
      'Findings (matches redacted):\n\n' +
      `- **aws-access-token** in \`packages/api/src/config/production-settings-with-a-long-name.ts\` line 12, commit \`${c.slice(0, 12)}\`: AKIA…(20 chars)\n` +
      `- **denied-path** in \`dumps/core.38601\`, commit \`${c.slice(0, 12)}\`: core.[0-9]*\n` +
      `- **max-blob-size** in \`assets/видео-демо.mp4\`, commit \`${c.slice(0, 12)}\`: 73.4 MiB (limit 50 MiB)\n\n` +
      'A real secret must be revoked, and the commits that carry it must leave the history before any push ' +
      '(a new commit that deletes it is not enough). **Fix and retry** files a task for a dev run; **Allow this ' +
      'once** pushes now with exactly these findings accepted; **Mark false positive** adds them to ' +
      '`mirrors.scan_allow` and pushes again.',
    options: [
      { key: 'fix', label: 'Fix and retry', description: 'File a task for a dev run to remove what was found.' },
      { key: 'allow_once', label: 'Allow this once', description: 'Push now with exactly these findings accepted.' },
      { key: 'false_positive', label: 'Mark false positive', description: 'Add these findings to mirrors.scan_allow.' },
      { key: 'dismiss', label: 'Leave blocked', description: 'Do nothing; the mirror stays behind.' },
    ],
    default_option: null,
    urgency: 'urgent',
    blocking: false,
    task_ids: [],
    run_id: null,
    gate: 'mirror_scan',
    dedup_key: null,
    status: 'open',
    auto_resolve_after: null,
    auto_resolve_at: null,
    answer: null,
    thread: [],
    created_by: 'system',
    created_at: new Date(Date.now() - 5 * 60_000).toISOString(),
  };
  await page.route('**/api/v1/inbox?*', async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const res = await r.fetch();
    const body = (await res.json()) as { items: unknown[] };
    await r.fulfill({ response: res, json: { ...body, items: [item, ...body.items] } });
  });
  await page.route(`**/api/v1/inbox/${id}`, (r) => r.fulfill({ json: item }));
  await page.goto(`${base()}/inbox?item=${id}`);
  await settle(page);
  const main = page.locator('#main');
  await expect(main.getByRole('heading', { name: 'Mirror push blocked: workspace main to github' })).toBeVisible();
  for (const label of ['Fix and retry', 'Allow this once', 'Mark false positive', 'Leave blocked']) {
    await expect(main.getByText(label, { exact: false }).filter({ visible: true }).first()).toBeVisible();
  }
  await expect(main).toContainText('AKIA…(20 chars)');
  await check(page, w, info, 'vm869-inbox-mirror-scan');
});

test('expected states log no failed request: no run image, unknown chat, unknown project, global controller (VM-616)', async ({
  page,
}, info) => {
  const w = watch(page);
  // Stricter than watch(): every console error counts, "Failed to load resource" (a 4xx the UI handles) too.
  const strict: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') strict.push(`console: ${m.text()}`);
  });
  page.on('response', (r) => {
    if (r.status() >= 400 && r.url().includes('/api/'))
      strict.push(`HTTP ${r.status()} ${r.request().method()} ${r.url()}`);
  });
  const screens: [string, string, () => Promise<void>][] = [
    // The seeded master has no VIBEM_RUN_IMAGE.
    [
      '/settings/registry',
      'vm616-registry-no-run-image',
      async () => {
        const card = page.locator('section', { hasText: 'Run images' });
        await expect(card.getByText(/no run image \(VIBEM_RUN_IMAGE is not set\)/).first()).toBeVisible();
      },
    ],
    [
      '/projects/shop/chats/01JNOSUCHCHAT0000000000000',
      'vm616-unknown-chat',
      async () => {
        await expect(page.getByRole('heading', { name: 'Chat not found' })).toBeVisible();
      },
    ],
    [
      '/projects/no-such-project/board',
      'vm616-unknown-project',
      async () => {
        await expect(page.getByText('There is no project “no-such-project”.')).toBeVisible();
      },
    ],
    [
      '/controller',
      'vm616-global-controller',
      async () => {
        await expect(page.getByText('Global controller').first()).toBeVisible();
      },
    ],
  ];
  for (const [path, name, ready] of screens) {
    strict.length = 0;
    await page.goto(`${base()}${path}`);
    await settle(page);
    await ready();
    await check(page, w, info, name);
    expect(strict, `${name}: failed requests / console errors`).toEqual([]);
  }
});

test('chats: an unknown chat id shows a not-found card with the way back, no composer (VM-402)', async ({
  page,
}, info) => {
  const w = watch(page);
  const phone = info.project.name === 'phone';
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.goto(`${base()}/projects/shop/chats/01XXXXXXXXXXXXXXXXXXXXXXXX`);
    await settle(page);
    await expect(page.getByText('Chat not found', { exact: true })).toBeVisible();
    await expect(page.locator('textarea')).toHaveCount(0);
    await expect(page.getByText('Your first message starts the session')).toHaveCount(0);
    await check(page, w, info, `vm402-unknown-chat-${theme}`);
    await page.getByRole('link', { name: 'Back to Chats' }).click();
    await expect(page).toHaveURL(/\/projects\/shop\/chats$/);
    if (phone) await expect(page.getByRole('heading', { name: 'Chats', exact: true })).toBeVisible();
  }
});

test('not-found states: unknown node, task, run, settings section and setting key (VM-413)', async ({ page }, info) => {
  const w = watch(page);
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);

    // Unknown node: the shared not-found card with a link back, no red error text.
    await page.goto(`${base()}/nodes/nope`);
    await settle(page);
    await expect(page.getByRole('heading', { name: 'Node not found' })).toBeVisible();
    await expect(page.getByText('There is no node “nope”.')).toBeVisible();
    await check(page, w, info, `vm413-node-${theme}`);
    await page.getByRole('link', { name: 'All nodes' }).click();
    await expect(page).toHaveURL(/\/nodes$/);

    // Unknown task in the board drawer: the card says what is missing and goes back to the board.
    await page.goto(`${base()}/projects/shop/board?task=SHO-999`);
    await settle(page);
    const drawer = page.getByRole('complementary', { name: 'Task details' });
    await expect(drawer.getByRole('heading', { name: 'Task not found' })).toBeVisible();
    await expect(drawer.getByText(/There is no task “SHO-999” in /)).toBeVisible();
    await check(page, w, info, `vm413-task-${theme}`);
    await drawer.getByRole('button', { name: 'Back to the board' }).click();
    await expect(drawer).toHaveCount(0);

    // Unknown run (a well-formed and a malformed id): the body does not repeat the title.
    for (const id of ['01JNNNNNNNNNNNNNNNNNNNNNNN', 'no-such-run']) {
      await page.goto(`${base()}/projects/shop/runs/${id}`);
      await settle(page);
      await expect(page.getByRole('heading', { name: 'Run not found' })).toBeVisible();
      await expect(page.getByText('Run not found.', { exact: true })).toHaveCount(0);
      await expect(page.getByText(`There is no run “${id}” in Shop.`)).toBeVisible();
    }
    await check(page, w, info, `vm413-run-${theme}`);
    await page.getByRole('link', { name: 'Runs of Shop' }).click();
    await expect(page).toHaveURL(/\/projects\/shop\/runs$/);

    // Unknown settings section, path and query form: the URL becomes the section shown, with a note.
    for (const path of ['/settings/bogus-section', '/settings?section=bogus-section']) {
      await page.goto(`${base()}${path}`);
      await settle(page);
      await expect(page).toHaveURL(new RegExp(`${base()}/settings$`));
      await expect(
        page.getByRole('status').filter({ hasText: 'There is no settings section “bogus-section”' }),
      ).toBeVisible();
    }
    await check(page, w, info, `vm413-settings-section-${theme}`);
    await page.goto(`${base()}/projects/shop/settings?section=bogus-section`);
    await settle(page);
    await expect(page).toHaveURL(new RegExp(`${base()}/projects/shop/settings$`));
    await expect(
      page.getByRole('status').filter({ hasText: 'There is no settings section “bogus-section”' }),
    ).toBeVisible();

    // Unknown ?setting= key: a note, Basic stays Basic.
    await page.goto(`${base()}/projects/shop/settings?setting=no.such.key`);
    await settle(page);
    const note = page.getByRole('status').filter({ hasText: 'There is no setting “no.such.key”' });
    await expect(note).toBeVisible();
    await expect(
      page.getByRole('radiogroup', { name: 'Settings shown' }).getByRole('radio', { name: 'Basic' }),
    ).toBeChecked();
    await check(page, w, info, `vm413-setting-key-${theme}`);
    await note.getByRole('button', { name: 'Dismiss' }).click();
    await expect(note).toHaveCount(0);
    await expect(page).not.toHaveURL(/setting=/);
  }
});

test('native checkboxes and radios use the accent colour, not the browser blue (VM-625)', async ({ page }, info) => {
  const w = watch(page);
  // Every visible native checkbox/radio: its accent-color must be the theme's --ac (computed, so light and dark differ).
  const offAccent = () =>
    page.evaluate(() => {
      const probe = document.createElement('div');
      probe.style.color = 'var(--ac)';
      document.body.append(probe);
      const ac = getComputedStyle(probe).color;
      probe.remove();
      const boxes = [...document.querySelectorAll<HTMLInputElement>('input[type=checkbox], input[type=radio]')].filter(
        (e) => e.getClientRects().length > 0,
      );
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
});

test('live inbox items wait while the pointer is over the list, then fade in (VM-691)', async ({ page }, info) => {
  test.skip(info.project.name === 'phone', 'touch has no hover: new items come in at once');
  const w = watch(page);
  await page.goto(`${base()}/inbox`);
  await settle(page);
  const list = page.getByRole('region', { name: 'Inbox items' });
  const cards = list.locator('article');
  const target = cards.nth(2);
  const title = await target.locator('button').first().innerText();
  await target.hover();
  const before = (await target.boundingBox())!;
  const ids: string[] = [];
  try {
    for (const n of [1, 2]) {
      const res = await page.request.post(`${base()}/api/v1/inbox`, {
        data: { type: 'question', title: `Live item ${n} (VM-691)`, context: 'arrives over WS', options: [] },
      });
      expect(res.ok()).toBe(true);
      ids.push(((await res.json()) as { id: string }).id);
    }
    // Held behind the button; the row under the pointer has not moved.
    const more = list.getByRole('button', { name: '2 new' });
    await expect(more).toBeVisible();
    await expect(list.getByText('Live item 1 (VM-691)')).toHaveCount(0);
    expect((await cards.nth(2).locator('button').first().innerText()) === title).toBe(true);
    expect(Math.abs((await cards.nth(2).boundingBox())!.y - before.y)).toBeLessThan(1); // the button floats
    // keepLayout: the full-page screenshot moved the list under the pointer, which left it and released the held
    // items before the click below (VM-769).
    await check(page, w, info, 'vm691-inbox-held', { keepLayout: true });
    await expect(more, 'still held after the check').toBeVisible();
    // The button shows them, fading in.
    await more.click();
    const fresh = list.locator('article.vm-fade-in');
    await expect(fresh).toHaveCount(2);
    await expect(fresh.first()).toContainText('Live item');
    await expect(more).toHaveCount(0);
    // Not hovered: the next one comes in at once.
    await page.mouse.move(5, 5);
    const res = await page.request.post(`${base()}/api/v1/inbox`, {
      data: { type: 'question', title: 'Live item 3 (VM-691)', context: 'arrives over WS', options: [] },
    });
    ids.push(((await res.json()) as { id: string }).id);
    await expect(list.getByText('Live item 3 (VM-691)')).toBeVisible();
    await expect(list.getByRole('button', { name: /\d+ new$/ })).toHaveCount(0);
  } finally {
    for (const id of ids) await page.request.post(`${base()}/api/v1/inbox/${id}/resolve`);
  }
});

test('project settings cosmetics: danger zone, risk pills, settings search, MCP names, Skills override (VM-731)', async ({
  page,
}, info) => {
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
});

test('composer hint matches what Enter does on the device (VM-403)', async ({ page }, info) => {
  const w = watch(page);
  const phone = info.project.name === 'phone';
  const touch = await page.evaluate(
    () => matchMedia('(pointer: coarse)').matches && !matchMedia('(any-pointer: fine)').matches,
  );
  expect(touch, 'the phone project emulates a touch-only device').toBe(phone);
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.goto(`${base()}/projects/sync-music/controller`);
    await settle(page);
    const box = page.locator('textarea').filter({ visible: true }).first();
    await expect(box).toBeVisible();
    const hint = page.getByText(phone ? /Enter adds a new line · tap Send to send/ : /Enter sends · Shift\+Enter/);
    await expect(hint.first()).toBeVisible();
    if (phone) {
      await expect(page.getByText(/Enter sends/)).toHaveCount(0);
      // And it is true: Enter inserts a new line, nothing is sent.
      await box.fill('hello');
      await box.press('Enter');
      await expect(box).toHaveValue('hello\n');
      await box.fill('');
    }
    await check(page, w, info, `vm403-hint-${theme}`);
  }
});

test('MCP matrix: research can be changed; on phones the matrix shows a scroll cue (VM-404)', async ({
  page,
}, info) => {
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
});

test('setting labels open the explain panel under their row (VM-405)', async ({ page }, info) => {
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

test('screen accounts: logins per node and the device-login dialog (task 380)', async ({ page }, info) => {
  const w = watch(page);
  const accounts = (await api<{ items: (Item & { name: string })[] }>(page, '/accounts')).items;
  const codex = accounts.find((a) => a.name === 'codex-pi')!;
  // The seeded node's heartbeat goes stale during a long suite (the master then marks it offline, which disables
  // logins there); this test is about the dialog, so the node list reports it ready.
  await page.route('**/api/v1/nodes?*', async (r) => {
    const res = await r.fetch();
    const body = (await res.json()) as { items: { status: string }[] };
    await r.fulfill({ response: res, json: { ...body, items: body.items.map((n) => ({ ...n, status: 'ready' })) } });
  });
  await page.goto(`${base()}/accounts?view=logins`);
  await settle(page);
  await expect(page.getByText('one credential, valid on every node').filter({ visible: true })).toBeVisible();
  await expect(page.getByText('refresh token was already used (401)').filter({ visible: true }).first()).toBeVisible();
  await check(page, w, info, 'accounts-logins');
  // The node's device flow is mocked: the prompt, then the account reports the login on the next poll.
  const expires = new Date(Date.now() + 14 * 60_000).toISOString();
  await page.route(`**/api/v1/accounts/${codex.id}/login`, (r) =>
    r.fulfill({
      status: 200,
      json: {
        account_id: codex.id,
        node_id: 'n',
        node_name: 'pi5-master',
        url: 'https://auth.openai.com/codex/device',
        code: 'WQ7K-4PZD',
        expires_at: expires,
      },
    }),
  );
  await page
    .getByRole('button', { name: /Re-login codex-pi on pi5-master/ })
    .filter({ visible: true })
    .first()
    .click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel('Login code')).toHaveValue('WQ7K-4PZD');
  await expect(dialog.getByText(/code expires in 1[34]:\d\d/)).toBeVisible();
  await check(page, w, info, 'accounts-device-login');
  const real = await api<Record<string, unknown> & { node_states: Record<string, object> }>(
    page,
    `/accounts/${codex.id}`,
  );
  const nodeId = Object.keys(real.node_states)[0]!;
  await page.route(`**/api/v1/accounts/${codex.id}`, (r) =>
    r.fulfill({
      json: {
        ...real,
        node_states: {
          [nodeId]: {
            state: 'ok',
            reason: null,
            invalid_at: null,
            last_ok_at: null,
            last_login_at: new Date(Date.now() + 60_000).toISOString(),
          },
        },
      },
    }),
  );
  await expect(dialog.getByText('Logged in on pi5-master.')).toBeVisible({ timeout: loadMs(10_000) });
  await dialog.getByRole('button', { name: 'Done' }).click();
  await expect(dialog).toHaveCount(0);
});

test('screen accounts: Refresh limits asks once and shows the provider windows (task 541)', async ({ page }, info) => {
  const w = watch(page);
  const accounts = (await api<{ items: (Item & { name: string })[] }>(page, '/accounts')).items;
  const acc = accounts[0]!;
  const real = await api<Record<string, unknown>>(page, `/accounts/${acc.id}`);
  const resetsAt = new Date(Date.now() + 2 * 3600_000).toISOString();
  const windows = [
    { name: 'five_hour', utilization: 0.42, resets_at: resetsAt, status: 'allowed', window_minutes: null },
    { name: 'seven_day', utilization: 0.24, resets_at: resetsAt, status: 'allowed', window_minutes: null },
  ];
  let calls = 0;
  // The node's probe is mocked: no provider is ever called from tests.
  await page.route(`**/api/v1/accounts/${acc.id}/refresh-limits`, (r) => {
    calls++;
    return r.fulfill({
      json: {
        status: 'ok',
        reason: null,
        node_id: '01NODE0000000000000000000N',
        node_name: 'pi5-master',
        windows,
        account: { ...real, provider_limits: { windows, updated_at: new Date().toISOString() } },
      },
    });
  });
  await page.goto(`${base()}/accounts`);
  await settle(page);
  await page
    .getByRole('button', { name: `Refresh limits of ${acc.name}` })
    .filter({ visible: true })
    .click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText('one tiny call')).toBeVisible();
  await check(page, w, info, 'accounts-refresh-confirm');
  await dialog.getByRole('button', { name: 'Refresh' }).click();
  await expect(page.getByText('Refreshed on pi5-master').filter({ visible: true })).toBeVisible();
  await expect(
    page.getByRole('meter', { name: `${acc.name} 5 h window: 42% used` }).filter({ visible: true }),
  ).toBeVisible();
  expect(calls).toBe(1);
  await check(page, w, info, 'accounts-refreshed');
});

test('Add account: the sign-in methods are buttons in a list (VM-420)', async ({ page }, info) => {
  const w = watch(page);
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/accounts`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.reload();
    await settle(page);
    await page.getByRole('button', { name: 'Account', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Add a provider account' });
    const list = dialog.getByRole('list', { name: 'Sign-in methods' });
    await expect(list.getByRole('listitem')).toHaveCount(5);
    const methods = list.getByRole('listitem').getByRole('button');
    await expect(methods).toHaveCount(5);
    for (const name of ['Log in here', 'Paste a setup token']) {
      await expect(dialog.getByRole('button', { name: new RegExp(name) }), `${theme}: ${name}`).toBeVisible();
    }
    // Every tile keeps its full-width hit area inside its list item.
    for (const b of await methods.all()) {
      const [btn, li] = await Promise.all([b.boundingBox(), b.locator('xpath=..').boundingBox()]);
      expect(btn!.width, `${theme}: tile narrower than its list item`).toBeGreaterThanOrEqual(li!.width - 1);
      expect(btn!.height).toBeGreaterThanOrEqual(44);
    }
    await check(page, w, info, `account-add-methods-${theme}`);
    await dialog.getByRole('button', { name: 'Cancel' }).click();
  }
});

test('screen accounts: Add account wizard — paste a setup token, test, done (task 527)', async ({ page }, info) => {
  const w = watch(page);
  const name = `claude-wizard-${info.project.name}`;
  // The test call goes to a node's provider in reality: mocked here.
  await page.route('**/api/v1/accounts/*/refresh-limits', async (r) => {
    const id = r.request().url().split('/accounts/')[1]!.split('/')[0]!;
    const account = await (await page.request.get(`${base()}/api/v1/accounts/${id}`)).json();
    const windows = [
      { name: 'five_hour', utilization: 0.16, resets_at: null, status: 'allowed', window_minutes: null },
    ];
    return r.fulfill({
      json: { status: 'ok', reason: null, node_id: account.id, node_name: 'pi5-master', windows, account },
    });
  });
  await page.goto(`${base()}/accounts`);
  await settle(page);
  await page.getByRole('button', { name: 'Account', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText('How does this account sign in?')).toBeVisible();
  await check(page, w, info, 'account-wizard-method');
  await dialog.getByRole('button').filter({ hasText: 'Paste a setup token' }).click();
  await expect(dialog.getByRole('textbox', { name: 'Command' })).toHaveValue('claude setup-token');
  await dialog.getByLabel('Setup token').fill('sk-ant-oat01-e2e-wizard-token'); // secret-scan: allow (fake)
  await dialog.getByLabel('Name').fill(name);
  await check(page, w, info, 'account-wizard-details');
  await dialog.getByRole('button', { name: 'Add account' }).click();
  await expect(page.getByRole('dialog', { name: `${name} added` })).toBeVisible();
  await page.getByRole('dialog').getByRole('button', { name: 'Test', exact: true }).click();
  await expect(page.getByText('Works — pi5-master got an answer.')).toBeVisible();
  await check(page, w, info, 'account-wizard-tested');
  await page.getByRole('dialog').getByRole('button', { name: 'Done' }).click();
  // The credential went into an auto-named vault secret, never visible again.
  const acc = await api<{ secret: string }>(page, `/accounts/${name}`);
  expect(acc.secret).toBe(`VIBEM_ACCOUNT_${name.toUpperCase().replace(/-/g, '_')}`);
  await expect(page.getByText('sk-ant-oat01-e2e-wizard-token')).toHaveCount(0); // secret-scan: allow (fake)
  await page.request.delete(`${base()}/api/v1/accounts/${name}`);
});

test('screen accounts: Add account wizard — Claude "Log in here" through a node (task 545)', async ({ page }, info) => {
  const w = watch(page);
  const name = `claude-here-${info.project.name}`;
  const loginId = '01JZ5450000000000000000001';
  const url =
    'https://claude.com/cai/oauth/authorize?code=true&client_id=e2e&response_type=code&redirect_uri=https%3A%2F%2F' +
    'platform.claude.com%2Foauth%2Fcode%2Fcallback&scope=user%3Ainference&code_challenge=' +
    'x'.repeat(43) +
    '&state=' +
    'y'.repeat(43);
  // The node side (claude setup-token in a container) is mocked: the seeded master has no live node. Its node is
  // reported ready, so Start is offered (VM-401 disables it without a ready node).
  await page.route('**/api/v1/nodes?*', async (r) => {
    const res = await r.fetch();
    const body = (await res.json()) as { items: { status: string }[] };
    await r.fulfill({ response: res, json: { ...body, items: body.items.map((n) => ({ ...n, status: 'ready' })) } });
  });
  let finished: unknown;
  let cancelled = 0;
  await page.route('**/api/v1/accounts/setup-token', (r) =>
    r.fulfill({
      json: {
        login_id: loginId,
        node_id: '01JZ5450000000000000000NOD',
        node_name: 'pi5-master',
        url,
        expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
      },
    }),
  );
  await page.route(`**/api/v1/accounts/setup-token/${loginId}`, async (r) => {
    if (r.request().method() === 'DELETE') {
      cancelled++;
      return r.fulfill({ json: { ok: true } });
    }
    finished = r.request().postDataJSON();
    // Create the account for real (with a fake token) so the Test step has one.
    const created = await page.request.post(`${base()}/api/v1/accounts`, {
      data: { provider: 'claude', name, kind: 'subscription', credential: 'sk-ant-oat01-e2e-here' }, // secret-scan: allow (fake)
    });
    return r.fulfill({ json: await created.json() });
  });
  await page.goto(`${base()}/accounts`);
  await settle(page);
  await page.getByRole('button', { name: 'Account', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button').filter({ hasText: 'Log in here' }).click();
  await dialog.getByLabel('Name').fill(name);
  await dialog.getByRole('button', { name: 'Start', exact: true }).click();
  const open = dialog.getByRole('link', { name: 'Open sign-in page' });
  await expect(open).toHaveAttribute('href', url);
  await expect(open).toHaveAttribute('target', '_blank');
  await expect(dialog).toContainText('Running on pi5-master');
  await expect(dialog.getByRole('button', { name: 'Finish' })).toBeDisabled();
  await dialog.getByLabel('Paste the code').fill('e2e-code#state');
  await check(page, w, info, 'account-wizard-login-here');
  await dialog.getByRole('button', { name: 'Finish' }).click();
  await expect(page.getByRole('dialog', { name: `${name} added` })).toBeVisible();
  expect(finished).toEqual({ code: 'e2e-code#state', create: expect.objectContaining({ name }) });
  expect(cancelled).toBe(0);
  await page.getByRole('dialog').getByRole('button', { name: 'Done' }).click();
  // Re-login of the Claude account defaults to "Log in here"; closing a started login cancels it on the node.
  await settle(page);
  await page.getByRole('button', { name: `Replace the credential of ${name}` }).click();
  const relogin = page.getByRole('dialog');
  await expect(relogin.getByRole('radio', { name: 'Log in here (recommended)' })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  await relogin.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(relogin.getByRole('link', { name: 'Open sign-in page' })).toBeVisible();
  await check(page, w, info, 'account-relogin-login-here');
  await relogin.getByRole('button', { name: 'Cancel' }).click();
  await expect.poll(() => cancelled).toBe(1);
  await page.request.delete(`${base()}/api/v1/accounts/${name}`);
});

test('screen node detail', async ({ page }, info) => {
  const w = watch(page);
  const nodes = await api<{ items: Item[] }>(page, '/nodes');
  await page.goto(`${base()}/nodes/${nodes.items[0]!.id}`);
  await check(page, w, info, 'node-detail');
  // Every tab by its own URL (VM-221); the tab row marks the current one.
  for (const tab of ['resources', 'runs', 'devices', 'settings', 'system']) {
    await page.goto(`${base()}/nodes/${nodes.items[0]!.id}/${tab}`);
    await expect(
      page.getByRole('navigation', { name: 'Node sections' }).locator('[aria-current="page"]'),
    ).toHaveAttribute('href', new RegExp(`/${tab}$`));
    await check(page, w, info, `node-detail-${tab}`);
  }
});

test('node detail: resource history charts CPU, memory and disk over a range (VM-310)', async ({ page }, info) => {
  const w = watch(page);
  const nodes = await api<{ items: Item[] }>(page, '/nodes');
  await page.goto(`${base()}/nodes/${nodes.items[0]!.id}/resources`);
  for (const m of ['CPU', 'Memory', 'Disk']) {
    await expect(page.getByRole('img', { name: new RegExp(`^${m} use, 24h: latest \\d+%`) })).toBeVisible();
  }
  // The seeded node was offline 100–120 minutes ago: the CPU line is drawn in more than one piece.
  const cpu = page.getByRole('img', { name: /^CPU use, 24h/ });
  expect(await cpu.locator('path').count()).toBeGreaterThan(1);
  await expect(page.getByTestId('history-memory')).toHaveText(/^\d+% · [\d.]+ GB of 7\.9 GB$/);
  // Hover shows the bucket's time and values.
  await expect(page.getByTestId('history-at')).toHaveText('Averages per minute');
  await cpu.scrollIntoViewIfNeeded();
  const box = (await cpu.boundingBox())!;
  await cpu.hover({ position: { x: box.width * 0.5, y: box.height / 2 } });
  await expect(page.getByTestId('history-at')).toHaveText(/^(yesterday )?\d{1,2}:\d{2}/);
  await expect(page.getByTestId('history-cpu')).toHaveText(/^\d+% · peak \d+%$/);
  await page.screenshot({ path: join(SHOTS, info.project.name, 'node-history-hover.png') });
  await check(page, w, info, 'node-history-24h');
  await page.getByRole('radio', { name: '30d' }).click();
  await expect(page.getByRole('img', { name: /^Disk use, 30d: latest \d+%/ })).toBeVisible();
  await check(page, w, info, 'node-history-30d');
  expect(w.problems).toEqual([]);
});

test("node history: the agent's heap and working set over 24 h (VM-687)", async ({ page }, info) => {
  const w = watch(page);
  const nodes = await api<{ items: Item[] }>(page, '/nodes');
  await page.goto(`${base()}/nodes/${nodes.items[0]!.id}/resources`);
  const heap = page.getByRole('img', {
    name: /^Agent heap use, 24h: latest \d+% · \d+ MB of 576 MB · \d+ MB live · RSS \d+ MB$/,
  });
  const mem = page.getByRole('img', {
    name: /^Agent memory use, 24h: latest \d+% · \d+ MB \+ \d+ MB cache of 768 MB$/,
  });
  await expect(heap).toBeVisible();
  await expect(mem).toBeVisible();
  // The 20-minute offline gap breaks these lines too.
  expect(await heap.locator('path').count()).toBeGreaterThan(1);
  // The live heap after the last major GC is a second, dashed line with a legend (VM-726), broken by the gap as well.
  await expect(page.getByTestId('history-heap-legend')).toHaveText(/in use.*live/);
  expect(await heap.getByTestId('history-heap-live').count()).toBeGreaterThan(1);
  await expect(page.getByTestId('history-heap')).toHaveText(/^\d+% · \d+ MB of 576 MB · \d+ MB live · RSS \d+ MB$/);
  await expect(page.getByTestId('history-agent')).toBeVisible();
  // Hover shows the bucket's values; the value line stays inside the card on a phone.
  await mem.scrollIntoViewIfNeeded();
  const box = (await mem.boundingBox())!;
  await mem.hover({ position: { x: box.width * 0.3, y: box.height / 2 } });
  await expect(page.getByTestId('history-at')).toHaveText(/^(yesterday )?\d{1,2}:\d{2}/);
  await expect(page.getByTestId('history-agent')).toHaveText(/^\d+% · \d+ MB \+ \d+ MB cache of 768 MB$/);
  const value = (await page.getByTestId('history-agent').boundingBox())!;
  expect(value.x + value.width).toBeLessThanOrEqual(box.x + box.width + 1);
  await page.getByRole('region', { name: 'Agent memory history' }).screenshot({
    path: join(SHOTS, info.project.name, 'node-history-agent.png'),
  });
  await check(page, w, info, 'node-history-agent');
  expect(w.problems).toEqual([]);
});

test("settings about: the master's own memory history over 24 h and 30 d (VM-723)", async ({ page }, info) => {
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
});

test('settings about: database size, WAL, latency charts, tables, unbounded tables and slow statements (VM-1137)', async ({
  page,
}, info) => {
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
});

test('node resources: allocatable edits round-trip; the GPU expose switch changes schedulability (VM-19)', async ({
  page,
}, info) => {
  const w = watch(page);
  const nodes = await api<{ items: Item[] }>(page, '/nodes');
  const id = nodes.items[0]!.id;
  await page.goto(`${base()}/nodes/${id}/resources`);
  await settle(page);
  const cpu = page.getByLabel('CPU allocatable (CPU)');
  await cpu.fill('abc');
  await expect(page.getByTestId('resources-save-bar')).toContainText('abc is not a number');
  await expect(page.getByRole('button', { name: 'Save 1' })).toBeDisabled();
  await check(page, w, info, 'node-resources-invalid');
  await cpu.fill('1.5');
  await page.getByLabel('Memory per-run max (MB)').fill('3072');
  await expect(page.getByTestId('resources-save-bar')).toContainText('2 changes');
  await check(page, w, info, 'node-resources-edited');
  await page.getByRole('button', { name: 'Save 2' }).click();
  await expect(page.getByTestId('resources-save-bar')).toHaveCount(0);
  let after = await api<{
    resources: { allocatable?: { cpus?: number }; limits_per_run_max?: { memory_mb?: number } };
    effective_resources: { allocatable: { cpus: number } };
  }>(page, `/nodes/${id}`);
  expect(after.resources.allocatable?.cpus).toBe(1.5);
  expect(after.resources.limits_per_run_max?.memory_mb).toBe(3072);
  expect(after.effective_resources.allocatable.cpus).toBe(1.5);
  await expect(cpu).toHaveValue('1.5');
  // Empty = back to the detected default.
  await cpu.fill('');
  await page.getByLabel('Memory per-run max (MB)').fill('');
  await page.getByRole('button', { name: 'Save 2' }).click();
  await expect(page.getByTestId('resources-save-bar')).toHaveCount(0);
  after = await api(page, `/nodes/${id}`);
  expect(after.resources.allocatable?.cpus).toBeUndefined();
  expect(after.resources.limits_per_run_max?.memory_mb).toBeUndefined();

  // GPUs: the seeded GPU is not exposed; exposing it moves it on to the next blocker (no nvidia runtime here).
  const gpus = page.getByRole('list', { name: 'GPUs' });
  await expect(gpus.getByText('not exposed').first()).toBeVisible();
  await check(page, w, info, 'node-resources-gpus');
  const toggle = gpus.getByRole('switch', { name: 'Expose NVIDIA GeForce RTX 4060 Ti' });
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await expect(gpus.getByText('unusable here')).toBeVisible();
  const devices = await api<{ items: { id: string; kind: string; expose: boolean }[] }>(page, `/nodes/${id}/devices`);
  const gpu = devices.items.find((d) => d.kind === 'gpu')!;
  expect(gpu.expose).toBe(true);
  await check(page, w, info, 'node-resources-gpu-exposed');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  const reset = await page.request.patch(`${base()}/api/v1/nodes/${id}/devices/${gpu.id}`, { data: { expose: false } });
  expect(reset.ok()).toBe(true);
  expect(w.problems).toEqual([]);
});

test('node update packages (VM-489): the button, the steps dialog, the running job and the result card; all nodes', async ({
  page,
}, info) => {
  // Polls the job list until the result appears: give it room on a busy master.
  test.setTimeout(60_000);
  const w = watch(page);
  const nodes = await api<{ items: Item[] }>(page, '/nodes');
  const id = nodes.items[0]!.id;
  // The seeded node has no live agent: the job API is played back here, the request is checked.
  const result = {
    node_id: id,
    node_name: 'pi5-master',
    tools: {
      ran: true,
      updated: [{ name: 'claude', from: '2.1.333', to: '2.1.334' }],
      failed: [{ name: 'codex', latest: '0.180.0', error: 'smoke test failed: «вихід» не збігся' }],
      up_to_date: ['playwright', 'lighthouse'],
      skipped: [],
      error: null,
    },
    nix: {
      ran: true,
      revision: 'a'.repeat(40),
      installed: ['jq', 'ripgrep'],
      removed: [],
      failed: [],
      nothing: false,
      error: null,
    },
    os: { pending: 12, security: 3, packages: [], reboot_required: true },
  };
  const now = new Date().toISOString();
  const job = (status: string, extra: object = {}) => ({
    id: '01JJ0B00000000000000000001',
    version: 1,
    kind: 'packages_update',
    scope: 'node',
    project_id: null,
    node_id: id,
    runs_on: 'master',
    key: null,
    params: { node_id: id, tools: true, nix: false },
    status,
    progress: { percent: 40, message: 'tools: codex' },
    attempts: 1,
    max_attempts: 1,
    next_attempt_at: null,
    result: null,
    error: null,
    created_by: 'owner',
    created_at: now,
    updated_at: now,
    started_at: now,
    ended_at: null,
    ...extra,
  });
  let current: object | null = null;
  let posted: unknown = null;
  await page.route(/\/api\/v1\/jobs(\?.*)?$/, async (r) => {
    if (!r.request().url().includes('packages_update')) return r.fallback();
    await r.fulfill({ json: { items: current ? [current] : [], next_cursor: null } });
  });
  await page.route(`**/api/v1/nodes/${id}/packages/update`, async (r) => {
    posted = r.request().postDataJSON();
    current = job('running');
    await r.fulfill({ status: 202, json: { job_id: '01JJ0B00000000000000000001', job: current } });
  });
  // The seeded heartbeat ages (and the health test stops it): the button needs a ready node, so report one with a
  // heartbeat of now — the Nodes list counts a node whose heartbeat is over 2 min old as unreachable, and a worker's
  // master is older than that late in a loaded suite (VM-560).
  await page.route(/\/api\/v1\/nodes(\/[^/?]+)?(\?.*)?$/, async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const res = await r.fetch();
    const body = (await res.json()) as { items?: Record<string, unknown>[]; status?: string };
    const ready = (n: Record<string, unknown>) => ({ ...freshNode(n), status: 'ready' });
    await r.fulfill({ response: res, json: body.items ? { ...body, items: body.items.map(ready) } : ready(body) });
  });
  // The Packages card lives on the node's Tools tab (VM-875).
  await page.goto(`${base()}/nodes/${id}/tools`);
  await settle(page);
  const card = page.locator('section', { has: page.getByRole('heading', { name: 'Packages', exact: true }) });
  await expect(card.getByText('in one go')).toBeVisible();
  await card.getByRole('button', { name: 'Update packages…' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText('OS packages are not touched')).toBeVisible();
  await dialog.getByLabel(/Nix packages/).uncheck();
  await check(page, w, info, 'node-packages-dialog');
  await dialog.getByRole('button', { name: 'Update', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(posted).toEqual({ tools: true, nix: false });
  await expect(card.getByTestId('packages-running')).toContainText('Updating… 40%');
  await expect(card.getByRole('button', { name: 'Update packages…' })).toBeDisabled();
  await check(page, w, info, 'node-packages-running');
  current = job('succeeded', { result, ended_at: new Date().toISOString(), progress: { percent: 100, message: '' } });
  await expect(card.getByTestId('packages-result')).toBeVisible({ timeout: loadMs(10_000) });
  await expect(card.getByText('claude 2.1.333 → 2.1.334')).toBeVisible();
  await expect(card.getByText(/codex 0.180.0: smoke test failed/)).toBeVisible();
  await expect(card.getByText('done with failures')).toBeVisible();
  await expect(card.getByText(/12 OS updates pending \(3 security\), reboot required/)).toBeVisible();
  await check(page, w, info, 'node-packages-result');

  // Nodes list: all nodes at once.
  let all: unknown = null;
  await page.route('**/api/v1/nodes/packages/update', async (r) => {
    all = r.request().postDataJSON();
    await r.fulfill({ status: 202, json: { jobs: [job('queued')] } });
  });
  await page.goto(`${base()}/nodes`);
  await settle(page);
  await page.getByRole('button', { name: 'Update packages…' }).click();
  await expect(page.getByRole('dialog').getByText('Every connected ready node')).toBeVisible();
  await page.getByRole('dialog').getByRole('button', { name: 'Update', exact: true }).click();
  // The routed POST lands after the click returns (VM-564).
  await expect.poll(() => all).toEqual({ tools: true, nix: true });
  await expect(page.getByRole('status').filter({ hasText: 'Updating packages on 1 node' })).toBeVisible();
  await check(page, w, info, 'nodes-update-packages-queued');
  expect(w.problems).toEqual([]);
});

test('nodes: the run slot summary counts like the Dashboard KPI, controller sessions apart (VM-358)', async ({
  page,
}, info) => {
  const w = watch(page);
  // The seed runs the global controller beside the work runs: it must not take a work-run slot.
  const runs = await api<{ items: { mode: string; status: string }[] }>(page, '/runs?limit=50');
  const work = new Set(['dev', 'test', 'merge']);
  const running = runs.items.filter((r) => work.has(r.mode) && r.status === 'running').length;
  const sessions = runs.items.filter((r) => !work.has(r.mode) && r.status === 'running').length;
  expect(sessions).toBeGreaterThan(0);
  const note = ` · ${sessions} session${sessions === 1 ? '' : 's'}`;
  // The seeded node gets no heartbeats: late in a long run it is offline and the summary says "no run slots while no
  // node is ready". The list is kept fresh, as the other node tests do.
  await page.route(/\/api\/v1\/nodes(\?.*)?$/, async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const res = await r.fetch();
    const body = (await res.json()) as { items: Record<string, unknown>[] };
    await r.fulfill({ response: res, json: { ...body, items: body.items.map(freshNode) } });
  });

  await page.goto(`${base()}/nodes`);
  const summary = page.getByTestId('nodes-run-summary');
  await expect(summary).toContainText(note);
  // Until the config has loaded the slots read "–" (VM-518: under load the summary was read that early, and the
  // Dashboard, loaded later, showed the real count).
  await expect(summary).toHaveText(/^\s*\d+\/\d+ run slots in use/);
  const m = /^(\d+)\/(\S+) run slots in use/.exec((await summary.innerText()).trim());
  expect(m, 'summary reads "<running>/<slots> run slots in use"').not.toBeNull();
  // Never more used than total (VM-609): runs beyond the slots are named apart.
  const slots = Number(m![2]);
  expect(Number(m![1])).toBe(Math.min(running, slots));
  if (running > slots) await expect(summary).toContainText(` · ${running - slots} over the limit`);
  const pair = `${m![1]}/${m![2]}`;
  await check(page, w, info, 'nodes-run-summary');

  await page.goto(`${base()}/`);
  if (info.project.name === 'phone') {
    const away = running > slots ? ` · ${running - slots} away` : '';
    await expect(page.getByLabel('Today at a glance')).toContainText(`${pair} slots${away} · ${sessions} sess.`);
  } else {
    const kpi = page
      .locator('section')
      .filter({ has: page.locator('div', { hasText: /^Runs$/ }) })
      .first();
    await expect(kpi).toContainText(pair);
    await expect(kpi).toContainText(note);
  }
  await check(page, w, info, 'dashboard-run-kpi');
});

test('nodes: runs on an unreachable node are named apart, never more used than total (VM-609)', async ({
  page,
}, info) => {
  const w = watch(page);
  // One ready node with one slot and an unreachable node still holding the other running work runs.
  const runs = await api<{ items: { mode: string; status: string }[] }>(page, '/runs?limit=50');
  const work = new Set(['dev', 'test', 'merge']);
  const running = runs.items.filter((r) => work.has(r.mode) && r.status === 'running').length;
  expect(running).toBeGreaterThan(1);
  const away = running - 1;
  const OFF = '01M8OFF0000000000000000000';
  let readyId = '';
  await page.route(/\/api\/v1\/nodes(\?.*)?$/, async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const res = await r.fetch();
    const body = (await res.json()) as { items: Record<string, unknown>[] };
    const ready: Record<string, unknown> = {
      ...freshNode(body.items[0]!),
      capacity: { ...(body.items[0]!.capacity as object), max_runs: 1 },
    };
    readyId = ready.id as string;
    const hb = ready.last_heartbeat as Record<string, unknown>;
    const off = {
      ...ready,
      id: OFF,
      name: 'old-deck',
      status: 'unreachable',
      last_heartbeat: { ...hb, at: new Date(Date.now() - 3_600_000).toISOString() },
      problems: [],
    };
    await r.fulfill({ response: res, json: { ...body, items: [ready, off] } });
  });
  await page.route(/\/api\/v1\/runs\?filter(%5B|\[)status(%5D|\])=/, async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const res = await r.fetch();
    const body = (await res.json()) as { items: { mode: string; status: string; node_id: string | null }[] };
    let first = true;
    const items = body.items.map((x) => {
      if (!(work.has(x.mode) && x.status === 'running')) return x;
      const node_id = first ? readyId || x.node_id : OFF;
      first = false;
      return { ...x, node_id };
    });
    await r.fulfill({ response: res, json: { ...body, items } });
  });
  await page.goto(`${base()}/nodes`);
  const summary = page.getByTestId('nodes-run-summary');
  await expect(summary).toContainText(`1/1 run slots in use · ${away} on unreachable node${away === 1 ? '' : 's'}`);
  await check(page, w, info, 'nodes-run-summary-unreachable');

  await page.goto(`${base()}/`);
  if (info.project.name === 'phone') {
    await expect(page.getByLabel('Today at a glance')).toContainText(`1/1 slots · ${away} away`);
  } else {
    const kpi = page
      .locator('section')
      .filter({ has: page.locator('div', { hasText: /^Runs$/ }) })
      .first();
    await expect(kpi).toContainText('1/1');
    await expect(kpi).toContainText(`${away} on unreachable node`);
  }
  await check(page, w, info, 'dashboard-run-kpi-unreachable');
});

test("nodes: a run's test machine node is hidden by default, shown on request with a test machine pill in the list and the detail (VM-535, VM-667)", async ({
  page,
}, info) => {
  const w = watch(page);
  const nodes = await api<{ items: Item[] }>(page, '/nodes');
  const id = nodes.items[0]!.id;
  const asTestNode = (n: Record<string, unknown>) => ({
    ...freshNode(n),
    labels: { ...(n.labels as Record<string, string>), 'vibem.test-machine': 'abcd1234-1', 'vibem.test-run': id },
    taints: ['vibem.test-machine:NoSchedule'],
  });
  await page.route(/\/api\/v1\/nodes(\?.*)?$/, async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const res = await r.fetch();
    const body = (await res.json()) as { items: Record<string, unknown>[] };
    await r.fulfill({ response: res, json: { ...body, items: body.items.map(asTestNode) } });
  });
  await page.route(`**/api/v1/nodes/${id}`, async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const res = await r.fetch();
    await r.fulfill({ response: res, json: asTestNode((await res.json()) as Record<string, unknown>) });
  });
  await page.goto(`${base()}/nodes`);
  await settle(page);
  // Hidden by default (VM-667): the list offers to show them.
  const toggle = page.getByRole('button', { name: /^Show test machines \(\d+\)$/ }).filter({ visible: true });
  await expect(toggle).toBeVisible();
  await expect(page.getByText('test machine', { exact: true }).filter({ visible: true })).toHaveCount(0);
  await check(page, w, info, 'nodes-test-machine-hidden');
  await toggle.click();
  await expect(page).toHaveURL(/[?&]test=1/);
  const pill = page.getByText('test machine', { exact: true }).filter({ visible: true }).first();
  await expect(pill).toBeVisible();
  await expect(pill).toHaveAttribute('title', /^Test machine abcd1234-1 of run .*takes no runs/);
  await check(page, w, info, 'nodes-test-machine');
  await page.goto(`${base()}/nodes/${id}`);
  await settle(page);
  await expect(page.getByText('test machine', { exact: true }).filter({ visible: true }).first()).toBeVisible();
  await check(page, w, info, 'node-detail-test-machine');
  expect(w.problems).toEqual([]);
});

test('settings tools: the filter chips never run under the header buttons (VM-356)', async ({ page }, info) => {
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
});

test('settings all keys: one account-order editor whose text matches the order shown (VM-361)', async ({
  page,
}, info) => {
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
});

test('times are 24 h in an en-US browser: Accounts, Dashboard, Automations (VM-365)', async ({ page }, info) => {
  const w = watch(page);
  expect(await page.evaluate(() => navigator.language)).toBe('en-US');
  for (const [path, shot] of [
    ['/accounts', 'times-24h-accounts'],
    ['/', 'times-24h-dashboard'],
    ['/projects/shop/automations', 'times-24h-automations'],
  ] as const) {
    await page.goto(`${base()}${path}`);
    await settle(page);
    // Some time is on the page, and none of them is a 12 h one. Retried (VM-1126): a section that renders after the
    // page got quiet (a later query) brings the time; one read right after settle() failed on the phone now and then.
    let text = '';
    await expect
      .poll(
        async () => {
          text = await page.locator('body').innerText();
          return /\b\d{2}:\d{2}\b/.test(text);
        },
        { message: `${path}: a clock time` },
      )
      .toBe(true)
      .catch((err: Error) => {
        // The page text in the message (VM-1098: a phone-only flake whose failing check was not recorded).
        throw new Error(`${err.message}\n--- page text ---\n${text.slice(0, 3000)}`, { cause: err });
      });
    const shown = `\n--- page text ---\n${text.slice(0, 3000)}`;
    expect(text.match(/\b\d{1,2}:\d{2}(:\d{2})?\s?[AP]M\b/g), `${path}: 12 h times${shown}`).toBeNull();
    await check(page, w, info, shot);
  }
  expect(w.problems).toEqual([]);
});

/**
 * Touch targets on a phone (VM-367, DESIGN §6): the hit box of every visible button, link, checkbox, chip and select in
 * the page content — its own box, grown by an absolutely positioned `::after` (the `hit` utility) and by a wrapping
 * `<label>` — must be at least 44 × 44 px. Returns the ones below, described.
 */
async function smallTargets(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const px = (v: string) => (v.endsWith('px') ? parseFloat(v) : 0);
    const out: string[] = [];
    const root = document.querySelector('main') ?? document.body;
    const els = root.querySelectorAll<HTMLElement>(
      'button, a[href], input[type="checkbox"], input[type="radio"], select, [role="button"], [role="switch"]',
    );
    for (const el of els) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0 || getComputedStyle(el).visibility === 'hidden') continue;
      // The body of a closed <details> keeps a layout box but is not rendered (content-visibility: hidden).
      if (!el.checkVisibility({ visibilityProperty: true })) continue;
      if (el.closest('[aria-hidden="true"], [inert], [aria-readonly="true"]')) continue;
      let [l, t, rr, b] = [r.left, r.top, r.right, r.bottom];
      const after = getComputedStyle(el, '::after');
      const own = getComputedStyle(el);
      // An element that clips its overflow clips its ::after too, except within an `overflow: clip` margin.
      const margin =
        own.overflowX === 'visible' && own.overflowY === 'visible'
          ? Infinity
          : own.overflowX === 'clip' && own.overflowY === 'clip'
            ? px(own.overflowClipMargin)
            : 0;
      if (after.content !== 'none' && after.position === 'absolute') {
        l = Math.min(l, r.left + Math.max(px(after.left), -margin));
        t = Math.min(t, r.top + Math.max(px(after.top), -margin));
        rr = Math.max(rr, r.right - Math.max(px(after.right), -margin));
        b = Math.max(b, r.bottom - Math.max(px(after.bottom), -margin));
      }
      const label = el.closest('label');
      if (label) {
        const lr = label.getBoundingClientRect();
        [l, t, rr, b] = [Math.min(l, lr.left), Math.min(t, lr.top), Math.max(rr, lr.right), Math.max(b, lr.bottom)];
      }
      // A scrolling or clipping ancestor (chip rows, tab rows) cuts the hit area at its edges.
      // The page scroller itself does not count; a row scrolled sideways is reachable along its whole scroll width, but
      // not beyond its visible height (an extension that only makes the row scroll vertically is no hit area).
      for (let p = el.parentElement; p && p !== root && p.id !== 'main'; p = p.parentElement) {
        const cs = getComputedStyle(p);
        if (cs.overflowX === 'visible' && cs.overflowY === 'visible') continue;
        const pr = p.getBoundingClientRect();
        if (cs.overflowX === 'clip' && cs.overflowY === 'clip') {
          const m = px(cs.overflowClipMargin);
          [l, t, rr, b] = [
            Math.max(l, pr.left - m),
            Math.max(t, pr.top - m),
            Math.min(rr, pr.right + m),
            Math.min(b, pr.bottom + m),
          ];
          continue;
        }
        const x0 = pr.left + p.clientLeft - p.scrollLeft;
        [l, rr] = [Math.max(l, x0), Math.min(rr, x0 + p.scrollWidth)];
        [t, b] = [Math.max(t, pr.top + p.clientTop), Math.min(b, pr.top + p.clientTop + p.clientHeight)];
      }
      if (rr - l >= 43.5 && b - t >= 43.5) continue;
      const name = (el.getAttribute('aria-label') || el.textContent || el.getAttribute('title') || el.tagName)
        .trim()
        .replace(/\s+/g, ' ')
        .slice(0, 40);
      out.push(`${el.tagName.toLowerCase()} "${name}" ${Math.round(rr - l)}x${Math.round(b - t)}`);
    }
    return out;
  });
}

const TOUCH_SCREENS = [
  ['/settings', 'touch-settings-general'],
  ['/settings?advanced=1', 'touch-settings-advanced'],
  ['/projects/shop/settings', 'touch-project-settings'],
  ['/settings/notifications', 'touch-settings-notifications'],
  ['/settings/prompts', 'touch-settings-prompts'],
  ['/settings/templates', 'touch-settings-templates'],
  ['/inbox', 'touch-inbox'],
  ['/activity', 'touch-activity'],
  ['/', 'touch-dashboard'],
] as const;

test('phone touch targets are at least 44 px: Settings, Notifications, Prompt builder, Inbox, Activity, Dashboard (VM-367)', async ({
  page,
}, info) => {
  test.skip(info.project.name !== 'phone', 'touch targets are a phone check; desktop keeps its density');
  // Six screens loaded one after another: a budget of its own for the page loads (stretched by load; VM-588).
  test.setTimeout(60_000);
  const w = watch(page);
  const found: string[] = [];
  for (const [path, shot] of TOUCH_SCREENS) {
    await page.goto(`${base()}${path}`);
    await settle(page);
    found.push(...(await smallTargets(page)).map((s) => `${path}: ${s}`));
    await check(page, w, info, shot);
  }
  expect(found).toEqual([]);
  expect(w.problems).toEqual([]);
});

test('phone touch targets are at least 44 px: run pages and their tabs, the Stop dialog, the runs list, a stopped chat (VM-1237)', async ({
  page,
}, info) => {
  test.skip(info.project.name !== 'phone', 'touch targets are a phone check; desktop keeps its density');
  test.setTimeout(90_000);
  const w = watch(page);
  const runsOf = async (slug: string) => {
    const p = await api<Item>(page, `/projects/${slug}`);
    return (await api<{ items: (Item & { mode: string; status: string })[] }>(page, `/runs?project=${p.id}&limit=50`))
      .items;
  };
  const shop = await runsOf('shop');
  const live = shop.find((r) => r.status === 'running' && r.mode === 'dev')!;
  expect(live, LIVE_SHOP_RUN).toBeTruthy();
  const chat = shop.find((r) => r.mode === 'chat' && ['stopped', 'succeeded', 'failed'].includes(r.status));
  const failed = (await runsOf('sync-music')).find((r) => r.mode === 'test' && r.status === 'failed')!;
  const screens: [string, string][] = [
    ...['transcript', 'live', 'log', 'artifacts', 'details'].map((t): [string, string] => [
      `/projects/shop/runs/${live.id}?tab=${t}`,
      `touch1237-live-${t}`,
    ]),
    ...['transcript', 'log', 'artifacts', 'details'].map((t): [string, string] => [
      `/projects/sync-music/runs/${failed.id}?tab=${t}`,
      `touch1237-failed-${t}`,
    ]),
    ['/projects/shop/runs', 'touch1237-runs'],
    ['/projects/sync-music/runs', 'touch1237-runs-music'],
    ...(chat ? [[`/projects/shop/chats/${chat.id}`, 'touch1237-chat-ended'] as [string, string]] : []),
  ];
  const found: string[] = [];
  for (const [path, shot] of screens) {
    await page.goto(`${base()}${path}`);
    await settle(page);
    found.push(...(await smallTargets(page)).map((s) => `${path}: ${s}`));
    await check(page, w, info, shot);
  }
  // The Stop dialog (its close × and buttons) on the live run.
  await page.goto(`${base()}/projects/shop/runs/${live.id}`);
  await settle(page);
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  found.push(...(await smallTargets(page)).map((s) => `Stop dialog: ${s}`));
  await check(page, w, info, 'touch1237-stop-dialog');
  expect(found).toEqual([]);
  expect(w.problems).toEqual([]);
});

test('activity summaries: short mono ids, kind words, readable API failures, on /activity and the Dashboard (VM-1243)', async ({
  page,
}, info) => {
  const w = watch(page);
  const REQ = '01M99NC3DDKRNXR716W4TCQVAC';
  const INTEG = '01M99NC4HZ5BYGQ9JX2V7KXF1M';
  const PROPOSAL = '01M99JAQ6N6187K37W72CDA69C';
  const ts = new Date().toISOString();
  const ev = (id: string, type: string, summary: string) => ({
    id,
    seq: 1,
    ts,
    type,
    actor: 'owner',
    project_id: null,
    summary,
    data: {},
    run_id: null,
    task_id: null,
    node_id: null,
    schema_version: 1,
    request_id: null,
    trace_id: null,
  });
  const items = [
    ev('01JVM1243EV000000000000003', 'chat_request.cancelled', `chat request ${REQ} cancelled: dismissed by the owner`),
    ev('01JVM1243EV000000000000002', 'secret.created', `secret PLANE_TRACKER_TOKEN created for integration:${INTEG}`),
    ev(
      '01JVM1243EV000000000000001',
      'confirmation.failed',
      `owner via controller proposal ${PROPOSAL}: failed: PATCH /projects/shop/config → 400 validation_failed: invalid project config`,
    ),
  ];
  await page.route('**/api/v1/activity?**', (r) => r.fulfill({ json: { items, next_cursor: null } }));
  for (const path of ['/activity', '/']) {
    await page.goto(`${base()}${path}`);
    await settle(page);
    const row = (text: string) => page.locator('li').filter({ hasText: text }).filter({ visible: true }).first();
    const req = row('cancelled: dismissed by the owner');
    await expect(req).toContainText('chat request w4tcqvac cancelled');
    await expect(req.locator(`span[title="${REQ}"]`)).toHaveCSS('font-family', /mono/i);
    await expect(row('PLANE_TRACKER_TOKEN')).toContainText('created for integration 2v7kxf1m');
    const failed = row('invalid project config');
    await expect(failed).toContainText(
      `proposal ${PROPOSAL.slice(-8).toLowerCase()}: failed: HTTP 400: invalid project config`,
    );
    await expect(failed).not.toContainText('validation_failed');
    await expect(failed).not.toContainText('PATCH /projects');
    // No 26-character id as visible text anywhere in the rows.
    for (const id of [REQ, INTEG, PROPOSAL]) await expect(page.getByText(id)).toHaveCount(0);
    await check(page, w, info, `vm1243-activity-${path === '/' ? 'dashboard' : 'page'}`);
  }
  expect(w.problems).toEqual([]);
});

test("Settings › Secrets: the master's generated keys are system secrets with Rotate as the only action (VM-1248)", async ({
  page,
}, info) => {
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
});

test('Settings › About › Database: biggest tables show whole names, no hidden Growth column on phones (VM-1254)', async ({
  page,
}, info) => {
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
});

test('transcript: owner chat messages are right-aligned bubbles; a steer note keeps the steer look (VM-368)', async ({
  page,
}, info) => {
  const w = watch(page);
  // The seeded Shop controller session starts with the owner's message (run.input).
  await page.goto(`${base()}/projects/shop/controller`);
  await settle(page);
  const shop = page.getByRole('region', { name: 'Transcript' }).last();
  const bubble = shop.locator('[data-owner-message]').last();
  await expect(bubble).toBeVisible();
  await expect(shop).not.toContainText('owner · message');
  // Right-aligned: its right edge is at the transcript's, its left edge well inside.
  const [b, t] = await Promise.all([bubble.boundingBox(), shop.boundingBox()]);
  expect(t!.x + t!.width - (b!.x + b!.width)).toBeLessThan(24);
  expect(b!.x - t!.x).toBeGreaterThan(24);
  await check(page, w, info, 'transcript-owner-bubble');

  // A session with an owner message, the agent's answer and a steer note (stubbed transcript).
  const global = await api<Item>(page, '/controller');
  const t0 = Date.now() - 60_000;
  const at = (s: number) => new Date(t0 + s * 1000).toISOString();
  const entries = [
    {
      seq: 1,
      at: at(1),
      events: [{ kind: 'owner', action: 'message', text: 'Plan the v1.4 release, please.', by: 'owner' }],
    },
    { seq: 2, at: at(5), events: [{ kind: 'text', text: 'Three tasks block v1.4: SHO-1, SHO-2 and SHO-3.' }] },
    { seq: 3, at: at(9), events: [{ kind: 'owner', action: 'steer', text: 'Leave SHO-3 for v1.5.', by: 'owner' }] },
    {
      seq: 4,
      at: at(12),
      events: [
        { kind: 'text', text: 'Moved SHO-3 to v1.5.' },
        { kind: 'result', ok: true },
      ],
    },
  ];
  await page.route(`**/api/v1/runs/${global.id}/transcript**`, async (r) => {
    const after = Number(new URL(r.request().url()).searchParams.get('after_seq') ?? 0);
    await r.fulfill({
      json: {
        run_id: global.id,
        format: 'normalized',
        items: entries.filter((e) => e.seq > after),
        last_seq: 4,
        next_after_seq: null,
      },
    });
  });
  await page.goto(`${base()}/controller`);
  await settle(page);
  const transcript = page.getByRole('region', { name: 'Transcript' }).last();
  await expect(transcript.locator('[data-owner-message]').filter({ hasText: 'Plan the v1.4 release' })).toBeVisible();
  await expect(transcript.getByText('owner · steer')).toBeVisible();
  await expect(transcript.locator('[data-owner-message]').filter({ hasText: 'Leave SHO-3' })).toHaveCount(0);
  await check(page, w, info, 'transcript-owner-bubble-steer');
  expect(w.problems).toEqual([]);
});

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

test('settings: time inputs show the whole time in a 12-hour locale, global and project (VM-355)', async ({
  page,
}, info) => {
  await timeInputsFit(page, info, '');
});

test.describe('24-hour locale', () => {
  test.use({ locale: 'de-DE' });
  test('settings: time inputs show the whole time in a 24-hour locale (VM-355)', async ({ page }, info) => {
    await timeInputsFit(page, info, '-24h');
    expect(await page.evaluate(() => navigator.language)).toBe('de-DE');
  });
});

test('settings registry: a plain-HTTP registry URL shows the insecure-registries note (VM-291)', async ({
  page,
}, info) => {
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
});

test('accounts: each account has its colour beside its name on every screen; Edit picks another (VM-348)', async ({
  page,
}, info) => {
  test.setTimeout(120_000);
  const w = watch(page);
  const dir = join(SHOTS, info.project.name);
  mkdirSync(dir, { recursive: true });
  const accounts = await api<{ items: { id: string; name: string; color: number }[] }>(page, '/accounts');
  const claude = accounts.items.find((a) => a.name === 'claude-max')!;
  const codex = accounts.items.find((a) => a.name !== 'claude-max')!;
  expect(claude.color).not.toBe(codex.color);
  const config = await api<{ data: { limits?: { account_order?: string[] } } }>(page, '/config');
  const order = config.data.limits?.account_order ?? null;
  const setOrder = (v: string[] | null) =>
    page.request.patch(`${base()}/api/v1/config`, { data: { limits: { account_order: v } } });
  expect((await setOrder(['claude-max', codex.name])).ok()).toBe(true);
  const dotOf = (scope: ReturnType<Page['locator']>, color: number) =>
    scope.locator(`[data-account-color="${color}"]`).filter({ visible: true });
  try {
    // Accounts: the dot before each name; the Edit dialog's swatches.
    await page.goto(`${base()}/accounts`);
    await settle(page);
    await expect(dotOf(page.locator('main'), claude.color).first()).toBeVisible();
    await expect(dotOf(page.locator('main'), codex.color).first()).toBeVisible();
    await page.getByRole('button', { name: 'Edit claude-max' }).first().click();
    const dialog = page.getByRole('dialog');
    const swatches = dialog.getByRole('radiogroup', { name: 'Colour' });
    await expect(swatches.getByRole('radio')).toHaveCount(64);
    await expect(swatches.getByRole('radio', { checked: true })).toHaveAccessibleName(`Colour ${claude.color}`);
    await expect(swatches.getByRole('radio', { name: `Colour ${codex.color}, used by ${codex.name}` })).toBeVisible();
    await swatches.getByRole('radio', { name: 'Colour 20', exact: true }).click();
    await page.keyboard.press('ArrowRight');
    await expect(swatches.getByRole('radio', { checked: true })).toHaveAccessibleName('Colour 21');
    await check(page, w, info, 'account-color-dialog');
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(dialog).toHaveCount(0);
    expect((await api<{ color: number }>(page, '/accounts/claude-max')).color).toBe(21);
    await expect(dotOf(page.locator('main'), 21).first()).toBeVisible();
    await page.screenshot({ path: join(dir, 'account-color-accounts.png') });
    await check(page, w, info, 'account-color-accounts');
    // Dashboard (accounts card and live run cards), runs list, run page, usage breakdown, the account order picker.
    for (const [name, path] of [
      ['dashboard', '/'],
      ['runs', '/projects/shop/runs'],
      ['usage', '/usage?by=account'],
      ['settings', '/settings?setting=limits.accounts.design'],
    ] as const) {
      await page.goto(`${base()}${path}`);
      await settle(page);
      await expect(dotOf(page.locator('main'), 21).first(), name).toBeVisible();
      await page.screenshot({ path: join(dir, `account-color-${name}.png`) });
      await check(page, w, info, `account-color-${name}`);
    }
    const runs = await api<{ items: { id: string; account_id: string | null }[] }>(page, '/runs?project=shop&limit=50');
    const run = runs.items.find((r) => r.account_id === claude.id)!;
    await page.goto(`${base()}/projects/shop/runs/${run.id}`);
    await settle(page);
    const facts = page.getByRole('definition').filter({ hasText: 'claude-max' });
    await expect(dotOf(facts, 21).first()).toBeVisible();
    await page.screenshot({ path: join(dir, 'account-color-run.png') });
    await check(page, w, info, 'account-color-run');
  } finally {
    await page.request.patch(`${base()}/api/v1/accounts/claude-max`, { data: { color: claude.color } });
    await setOrder(order);
  }
});

test('settings registry: an invalid typed value stays in its box and blocks Save, naming the field (VM-282)', async ({
  page,
}, info) => {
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
    const user = page.locator('[data-setting="registry.username"]').getByRole('textbox', { name: 'Registry username' });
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
});

test('settings: dangling references show as missing with Remove and a fix link, global and project (VM-235)', async ({
  page,
}, info) => {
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
});

test('settings registry: Node images card — not configured, every state, Build on a node (task VM-279)', async ({
  page,
}, info) => {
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
});

test('settings registry: Usage and cleanup — usage per project, last cleanup, Prune with the preview (task VM-318)', async ({
  page,
}, info) => {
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
});

test('node detail: Docker unavailable keeps the age of the first failing heartbeat (VM-606)', async ({
  page,
}, info) => {
  const w = watch(page);
  const nodes = await api<{ items: Item[] }>(page, '/nodes');
  const id = nodes.items[0]!.id;
  // Docker went down 18 min ago; heartbeats kept coming (the latest 5 s ago). The master stamps the first failing
  // heartbeat as `docker_down_since` and the problem's `since` is that, not the latest heartbeat (nodes/problems.ts).
  const down = new Date(Date.now() - 18 * 60_000).toISOString();
  await page.route(`**/api/v1/nodes/${id}`, async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const res = await r.fetch();
    const n = (await res.json()) as {
      status: string;
      problems?: unknown[];
      last_heartbeat: { at: string; docker_ok?: boolean; docker_down_since?: string };
    };
    n.status = 'ready';
    n.last_heartbeat.at = new Date(Date.now() - 5_000).toISOString();
    n.last_heartbeat.docker_ok = false;
    n.last_heartbeat.docker_down_since = down;
    n.problems = [
      {
        code: 'docker_unavailable',
        severity: 'error',
        title: 'Docker unavailable',
        message: 'The node cannot reach Docker, so container runs cannot start: start Docker on the machine.',
        since: down,
        fix: null,
      },
    ];
    await r.fulfill({ response: res, json: n });
  });
  await page.goto(`${base()}/nodes/${id}`);
  await settle(page);
  const item = page.getByRole('list', { name: 'Problems' }).getByRole('listitem').first();
  await expect(item).toContainText('Docker unavailable');
  const since = item.getByText('since 18 min ago', { exact: true });
  await expect(since).toBeVisible();
  // The absolute time in the title (DESIGN.md §6), never a raw ISO string.
  await expect(since).toHaveAttribute('title', /^\d{1,2} \w{3} \d{4}, \d\d:\d\d$/);
  await item.scrollIntoViewIfNeeded();
  await check(page, w, info, 'node-docker-down-since');
  expect(w.problems).toEqual([]);
});

test('node detail: a containerised node names its disk by the data dir mount, not docker-init (VM-611)', async ({
  page,
}, info) => {
  const w = watch(page);
  const nodes = await api<{ items: Item[] }>(page, '/nodes');
  const id = nodes.items[0]!.id;
  // The real collector over a containerised node's /proc/mounts: the root device shows up first at the docker-init
  // file bind mount; the host root is reachable only through it.
  const mountsText = [
    'overlay / overlay rw 0 0',
    '/dev/nvme0n1p2 /usr/sbin/docker-init ext4 ro 0 0',
    '/dev/nvme0n1p6 /nix ext4 ro 0 0',
    '/dev/nvme0n1p6 /etc/resolv.conf ext4 rw 0 0',
    '/dev/nvme0n1p6 /var/lib/vibemachine ext4 rw 0 0',
    '/dev/sda1 /mnt/backup btrfs rw 0 0',
  ].join('\n');
  const GB = 1024 ** 3;
  const collected = await collectSystemInfo({
    probe: {
      readFile: async (p) => (p === '/proc/mounts' ? mountsText : Promise.reject(new Error('ENOENT'))),
      exec: () => Promise.reject(new Error('no exec')),
      disk: async (p) =>
        p === '/mnt/backup' ? { total: 900 * GB, free: 400 * GB } : { total: 456 * GB, free: 250 * GB },
    },
    dockerInfo: async () => null,
    dataDir: '/var/lib/vibemachine',
    isDirectory: async (p) => !['/usr/sbin/docker-init', '/etc/resolv.conf'].includes(p),
  });
  expect(collected.mounts.map((m) => m.path)).toEqual(['/var/lib/vibemachine', '/mnt/backup']);
  await page.route(`**/api/v1/nodes/${id}`, async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const res = await r.fetch();
    const n = (await res.json()) as {
      last_heartbeat: { system: { mounts: unknown; host: { in_container: boolean } } };
    };
    n.last_heartbeat.system.mounts = collected.mounts;
    n.last_heartbeat.system.host.in_container = true;
    await r.fulfill({ response: res, json: n });
  });
  await page.goto(`${base()}/nodes/${id}/system`);
  await settle(page);
  const disks = page.getByRole('list', { name: 'Mounts' });
  await disks.scrollIntoViewIfNeeded();
  await expect(disks.getByRole('listitem')).toHaveCount(2);
  await expect(disks.getByRole('listitem').first()).toContainText('/var/lib/vibemachine ext4');
  await expect(disks).not.toContainText('docker-init');
  await expect(disks).not.toContainText('/nix');
  await check(page, w, info, 'node-system-container-disks');
  expect(w.problems).toEqual([]);
});

test('node detail: a failed update check and unreadable Docker show the failure, not zeros (VM-607)', async ({
  page,
}, info) => {
  const w = watch(page);
  const nodes = await api<{ items: Item[] }>(page, '/nodes');
  const id = nodes.items[0]!.id;
  const checked = new Date(Date.now() - 2 * 60_000).toISOString();
  await page.route(`**/api/v1/nodes/${id}`, async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const res = await r.fetch();
    const n = (await res.json()) as { status: string; last_heartbeat: { at: string; system: { updates?: unknown } } };
    n.status = 'ready';
    n.last_heartbeat.at = new Date().toISOString();
    n.last_heartbeat.system.updates = {
      checked_at: checked,
      manager: null,
      source: 'unavailable',
      count: 0,
      security: 0,
      packages: [],
      reboot_required: null,
      error: 'the check failed: no host access',
    };
    await r.fulfill({ response: res, json: n });
  });
  await page.route(`**/api/v1/nodes/${id}/inventory`, (r) =>
    r.fulfill({
      json: {
        node_id: id,
        node_name: 'pi',
        received_at: new Date(Date.now() - 60_000).toISOString(),
        inventory: {
          collected_at: new Date(Date.now() - 60_000).toISOString(),
          containers: [],
          images: [],
          volumes: [],
          networks: [],
          truncated: false,
          error: 'connect ENOENT /var/run/docker.sock',
        },
      },
    }),
  );
  await page.goto(`${base()}/nodes/${id}`);
  await settle(page);
  const tile = page
    .getByTestId('node-tiles')
    .locator('div')
    .filter({ hasText: /^Updates/ });
  await expect(tile).toContainText('–');
  await expect(tile).toContainText('check failed 2 min ago');
  await expect(tile).not.toContainText('checked 2 min ago');
  await expect(page.getByText('Pending updates', { exact: true })).toHaveCount(0);
  await check(page, w, info, 'node-updates-check-failed');
  await page.goto(`${base()}/nodes/${id}/system`);
  await settle(page);
  const docker = page.getByRole('region', { name: 'Docker' });
  await expect(docker.getByText('The node cannot read Docker: connect ENOENT /var/run/docker.sock')).toBeVisible();
  await expect(docker.getByText(/Start Docker on the machine/)).toBeVisible();
  await expect(docker.getByRole('button', { name: 'Check again' })).toBeVisible();
  await expect(docker).not.toContainText('0 running');
  await expect(docker).not.toContainText('No containers, images or volumes');
  await docker.scrollIntoViewIfNeeded();
  await check(page, w, info, 'node-docker-unreadable');
  expect(w.problems).toEqual([]);
});

test('node detail: System card platforms — QEMU-emulated, none with why (task VM-509)', async ({ page }, info) => {
  const w = watch(page);
  const nodes = await api<{ items: Item[] }>(page, '/nodes');
  const id = nodes.items[0]!.id;
  let platforms: unknown = null;
  await page.route(`**/api/v1/nodes/${id}`, async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const res = await r.fetch();
    const n = (await res.json()) as { last_heartbeat: { at: string; system: { platforms?: unknown } } };
    n.last_heartbeat.at = new Date().toISOString();
    if (platforms) n.last_heartbeat.system.platforms = platforms;
    await r.fulfill({ response: res, json: n });
  });
  await page.goto(`${base()}/nodes/${id}/system`);
  await settle(page);
  await expect(page.getByText('linux/arm64 (native), linux/amd64 (QEMU)')).toBeVisible();
  await page.getByText('Platforms', { exact: true }).scrollIntoViewIfNeeded();
  await check(page, w, info, 'node-platforms-qemu');
  // No emulation: says so, with the note (long text wraps on the phone).
  platforms = {
    checked_at: new Date().toISOString(),
    native: 'linux/arm64',
    emulated: [],
    source: 'host-inspect',
    note: 'qemu-x86_64 registered without the F flag: not usable in containers (install qemu-user-static or qemu-user-binfmt)',
  };
  await page.reload();
  await settle(page);
  await expect(page.getByText('linux/arm64 (native) · no emulation')).toBeVisible();
  await expect(page.getByText(/registered without the F flag/)).toBeVisible();
  await page.getByText('Platforms', { exact: true }).scrollIntoViewIfNeeded();
  await check(page, w, info, 'node-platforms-none');
  expect(w.problems).toEqual([]);
});

test("node detail: the node agent's own memory — a problem near its limit and the System card row (VM-551)", async ({
  page,
}, info) => {
  const w = watch(page);
  const nodes = await api<{ items: Item[] }>(page, '/nodes');
  const id = nodes.items[0]!.id;
  const used = 221;
  await page.route(`**/api/v1/nodes/${id}`, async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const res = await r.fetch();
    const n = (await res.json()) as {
      status: string;
      problems?: { code: string }[];
      last_heartbeat: { at: string; agent_memory?: unknown };
    };
    // A fresh heartbeat (the seeded one goes stale in a long suite) with the agent at 86 % of its 256 MB limit; the
    // problem is what the master derives from it (nodes/problems.ts).
    n.status = 'ready';
    n.last_heartbeat.at = new Date().toISOString();
    n.last_heartbeat.agent_memory = { rss_mb: 142, used_mb: used, peak_mb: 249, limit_mb: 256 };
    n.problems = [
      {
        code: 'agent_memory_high',
        severity: 'warning',
        title: 'Node agent memory high — 86%',
        message:
          `The node agent uses ${used} MB of its 256 MB memory limit, file cache excluded (its process: RSS 142 MB): ` +
          "at the limit the kernel kills it and every run on the node is lost. Raise the node container's memory " +
          'limit (VIBEM_NODE_MEM_LIMIT, the install script and compose file; see INSTALL-NODE.md) and restart the node ' +
          'when no runs are active.',
        since: n.last_heartbeat.at,
        fix: null,
      } as never,
    ];
    await r.fulfill({ response: res, json: n });
  });
  await page.goto(`${base()}/nodes/${id}`);
  await settle(page);
  const card = page.getByRole('list', { name: 'Problems' });
  await expect(card.getByRole('listitem').first()).toContainText('Node agent memory high — 86%');
  await check(page, w, info, 'node-agent-memory-problem');
  await page.goto(`${base()}/nodes/${id}/system`);
  await settle(page);
  await expect(page.getByText('142 MB RSS · 221 of 256 MB limit (86%) · peak 249 MB')).toBeVisible();
  await page.getByText('Node agent', { exact: true }).scrollIntoViewIfNeeded();
  await check(page, w, info, 'node-agent-memory-system');
  expect(w.problems).toEqual([]);
});

test('node detail: Docker down after an ok self-test — red Health tile, the newer runtime result (VM-605)', async ({
  page,
}, info) => {
  const w = watch(page);
  const nodes = await api<{ items: { id: string; name: string }[] }>(page, '/nodes');
  const { id, name } = nodes.items[0]!;
  const now = Date.now();
  const at = new Date(now - 5_000).toISOString();
  await page.route(`**/api/v1/nodes/${id}`, async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const res = await r.fetch();
    const n = (await res.json()) as {
      status: string;
      problems?: unknown[];
      last_heartbeat: { at: string; docker_ok?: boolean };
    };
    // A fresh heartbeat saying Docker is down; the problem is what the master derives from it (nodes/problems.ts).
    n.status = 'ready';
    n.last_heartbeat.at = at;
    n.last_heartbeat.docker_ok = false;
    n.problems = [
      {
        code: 'docker_unavailable',
        severity: 'error',
        title: 'Docker unavailable',
        message: 'The node cannot reach Docker, so container runs cannot start: start Docker on the machine.',
        since: at,
        fix: null,
      },
    ];
    await r.fulfill({ response: res, json: n });
  });
  // The full self-test ran 18 min ago (the master's start) and saw Docker running.
  const node = { scope: 'node', node_id: id, node_name: name, fix: null };
  const started = new Date(now - 18 * 60_000).toISOString();
  const report = (runtime: object) => ({
    trigger: 'upgrade',
    vibem_version: '1.0.0',
    started_at: started,
    finished_at: started,
    status: 'ok',
    counts: { ok: 4, warn: 0, fail: 0 },
    checks: [
      { ...node, id: 'node.connection', title: 'Node connection', status: 'ok', detail: `${name} is ready` },
      { ...node, id: 'node.version', title: 'Node version', status: 'ok', detail: `${name} runs 1.0.0` },
      { ...node, id: 'node.clock', title: 'Node clock', status: 'ok', detail: `${name}'s clock is 0.0 s ahead` },
      runtime,
    ],
  });
  const ok = {
    ...node,
    id: 'node.runtime',
    title: 'Container runtime',
    status: 'ok',
    detail: `Docker on ${name} is running`,
  };
  let doctor: object = { report: report(ok), running: false, watched_at: null };
  await page.route('**/api/v1/doctor', (r) => r.fulfill({ json: doctor }));
  // An older master that serves only the stale report: the tile still follows the node's error problem.
  await page.goto(`${base()}/nodes/${id}`);
  await settle(page);
  const health = page.getByTestId('node-tiles').locator('> div').first();
  await expect(health).toContainText('failing');
  await expect(health).toContainText('Docker unavailable');
  await expect(health).not.toContainText('ok');
  await check(page, w, info, 'node-docker-down-stale-report');
  // This master: the report with the heartbeat's newer runtime result in place, marked as newer than the full run.
  doctor = {
    report: {
      ...report({
        ...ok,
        status: 'fail',
        detail: `Docker on ${name} is not running (runs cannot start there)`,
        fix: 'Start Docker on the machine: `systemctl restart docker`, or Diagnose with controller.',
        checked_at: at,
      }),
      status: 'fail',
      counts: { ok: 3, warn: 0, fail: 1 },
    },
    running: false,
    watched_at: new Date(now - 60_000).toISOString(),
  };
  await page.reload();
  await settle(page);
  await expect(health).toContainText('1 failing');
  const runtime = page.getByRole('listitem').filter({ hasText: 'Container runtime' });
  await expect(runtime).toContainText('fail');
  await expect(runtime).toContainText('not running');
  await expect(runtime.getByTestId('check-newer')).toContainText('after the last full self-test');
  await runtime.scrollIntoViewIfNeeded();
  await check(page, w, info, 'node-docker-down-newer-result');
  expect(w.problems).toEqual([]);
});

test('node detail: the in-process node of master+node — the problem names the master container (VM-600)', async ({
  page,
}, info) => {
  const w = watch(page);
  const nodes = await api<{ items: Item[] }>(page, '/nodes');
  const id = nodes.items[0]!.id;
  await page.route(`**/api/v1/nodes/${id}`, async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const res = await r.fetch();
    const n = (await res.json()) as {
      status: string;
      problems?: { code: string }[];
      last_heartbeat: { at: string; agent_memory?: unknown };
    };
    n.status = 'ready';
    n.last_heartbeat.at = new Date().toISOString();
    n.last_heartbeat.agent_memory = {
      rss_mb: 330,
      used_mb: 640,
      peak_mb: 760,
      limit_mb: 768,
      heap_used_mb: 150,
      heap_limit_mb: 576,
      with_master: true,
    };
    // What the master derives from it (nodes/problems.ts agentMemoryMessage with with_master).
    n.problems = [
      {
        code: 'agent_memory_high',
        severity: 'warning',
        title: 'Master + node memory high — 83%',
        message:
          'The master container (master + node agent, VIBEM_ROLE=master+node) uses 640 MB of its 768 MB memory ' +
          'limit, file cache excluded (VibeMachine process: RSS 330 MB · heap 150 of 576 MB): at the limit the kernel ' +
          "kills it, the master restarts and every run on this node is lost. Raise the master container's memory " +
          "limit (VIBEM_MEM_LIMIT in the master's compose file) and recreate it when no runs are active.",
        since: n.last_heartbeat.at,
        fix: null,
      } as never,
    ];
    await r.fulfill({ response: res, json: n });
  });
  await page.goto(`${base()}/nodes/${id}`);
  await settle(page);
  const card = page.getByRole('list', { name: 'Problems' });
  await expect(card.getByRole('listitem').first()).toContainText('Master + node memory high — 83%');
  await expect(card.getByRole('listitem').first()).toContainText('VIBEM_MEM_LIMIT');
  await check(page, w, info, 'node-master-memory-problem');
  await page.goto(`${base()}/nodes/${id}/system`);
  await settle(page);
  await page.getByText('Master + node', { exact: true }).scrollIntoViewIfNeeded();
  await expect(page.getByText('330 MB RSS · 640 of 768 MB limit (83%) · peak 760 MB')).toBeVisible();
  await check(page, w, info, 'node-master-memory-system');
  expect(w.problems).toEqual([]);
});

test('node detail: Node image card — disabled reason, build dialog with the 409, a running build (task VM-278)', async ({
  page,
}, info) => {
  const w = watch(page);
  const nodes = await api<{ items: Item[] }>(page, '/nodes');
  const id = nodes.items[0]!.id;
  // The seeded heartbeat goes stale during a long suite (the card would say offline): a fresh one, protocol as set.
  let proto = 27;
  await page.route(`**/api/v1/nodes/${id}`, async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const res = await r.fetch();
    const n = (await res.json()) as {
      status: string;
      last_heartbeat: { at: string; system: { vibem: { protocol: number } } };
    };
    n.status = 'ready';
    n.last_heartbeat.at = new Date().toISOString();
    n.last_heartbeat.system.vibem.protocol = proto;
    await r.fulfill({ response: res, json: n });
  });
  // Protocol 27: the action is disabled with the reason.
  await page.goto(`${base()}/nodes/${id}/system`);
  await settle(page);
  const card = page.locator('section', { hasText: 'Node image' }).filter({ hasText: 'Build node image on' });
  await expect(card.getByRole('button', { name: 'Build node image on pi5-master' })).toBeDisabled();
  await expect(card.getByText(/speaks protocol 27; building needs 30 or newer/)).toBeVisible();
  await expect(card.getByText('No build on this node yet.')).toBeVisible();
  await card.scrollIntoViewIfNeeded();
  await check(page, w, info, 'node-image-disabled');
  await card.screenshot({ path: join(SHOTS, info.project.name, 'node-image-disabled-card.png') });

  // A current node (protocol 30): enabled; the master refuses (not connected, no build context).
  proto = 30;
  await page.reload();
  await settle(page);
  const build = card.getByRole('button', { name: 'Build node image on pi5-master' });
  await expect(build).toBeEnabled();
  await build.click();
  const dialog = page.getByRole('dialog', { name: 'Build node image on pi5-master?' });
  await expect(dialog.getByRole('checkbox')).toBeChecked();
  await dialog.getByRole('button', { name: 'Start build' }).click();
  await expect(dialog.locator('p.text-red')).toBeVisible();
  await check(page, w, info, 'node-image-dialog-error');
  await dialog.screenshot({ path: join(SHOTS, info.project.name, 'node-image-dialog-error-close.png') });
  await dialog.getByRole('button', { name: 'Cancel' }).click();

  // The run image (VM-314): same dialog with the run tag; the master refuses as well.
  await card.getByRole('button', { name: 'Build run image on pi5-master' }).click();
  const runDialog = page.getByRole('dialog', { name: 'Build run image on pi5-master?' });
  await expect(runDialog.getByText(/vibemachine-run:<run tag>-/)).toBeVisible();
  await runDialog.getByRole('button', { name: 'Start build' }).click();
  await expect(runDialog.locator('p.text-red')).toBeVisible();
  await check(page, w, info, 'node-image-run-dialog');
  await runDialog.screenshot({ path: join(SHOTS, info.project.name, 'node-image-run-dialog.png') });
  await runDialog.getByRole('button', { name: 'Cancel' }).click();

  // A running build of this node: progress, link to the job, the action waits.
  const now = new Date().toISOString();
  await page.route('**/api/v1/jobs?*', async (r) => {
    if (!r.request().url().includes('node.image_build')) return r.fallback();
    await r.fulfill({
      json: {
        items: [
          {
            id: '01JOB00000000000000IMGBLD',
            kind: 'node.image_build',
            status: 'running',
            scope: 'node',
            node_id: id,
            progress: { percent: 42, message: '#9 [build 7/12] RUN pnpm --filter @vibem/web build — a long step name' },
            error: null,
            result: null,
            created_at: now,
            started_at: now,
            ended_at: null,
          },
        ],
        next_cursor: null,
      },
    });
  });
  await page.reload();
  await settle(page);
  await expect(card.getByText('A build is running on this node.')).toBeVisible();
  await expect(card.getByRole('link', { name: 'Open job' })).toHaveAttribute(
    'href',
    '/activity/jobs?job=01JOB00000000000000IMGBLD',
  );
  await expect(card.getByRole('button', { name: 'Build node image on pi5-master' })).toBeDisabled();
  await expect(card.getByRole('button', { name: 'Build run image on pi5-master' })).toBeDisabled();
  await check(page, w, info, 'node-image-running');
  await card.screenshot({ path: join(SHOTS, info.project.name, 'node-image-running-card.png') });
});

test('node detail: devices — discovered list and the settings dialog (tasks 518, 521)', async ({ page }, info) => {
  const w = watch(page);
  const nodes = await api<{ items: Item[] }>(page, '/nodes');
  await page.goto(`${base()}/nodes/${nodes.items[0]!.id}/devices`);
  await settle(page);
  const card = page.locator('section', { hasText: 'Devices' }).filter({ hasText: 'backup stick' });
  await expect(card.getByText('unplugged', { exact: true })).toBeVisible();
  // Task VM-191: the GPU's live use from the node's last heartbeat.
  await expect(card.getByTestId('gpu-usage')).toHaveText('in use 64% · 6.0 GB / 16.0 GB VRAM');
  await card.screenshot({ path: join(SHOTS, info.project.name, 'node-devices-gpu-usage.png') });
  await card.getByRole('button', { name: 'Edit FTDI FT232R USB UART' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText('serial · unplugged · 0403:6001 @1-2')).toBeVisible();
  await dialog.getByPlaceholder('FTDI FT232R USB UART').fill('esp32 board');
  await dialog.getByLabel('Expose — runs may use it', { exact: false }).check();
  // Task 521: no run gets it until a project is picked; pick the first one.
  const picker = dialog.getByRole('group', { name: 'Projects' });
  await expect(picker.getByText('No run gets it until you pick a project.')).toBeVisible();
  await picker.getByRole('checkbox').nth(1).check();
  await expect(picker.getByText('No run gets it until you pick a project.')).toHaveCount(0);
  // Long (Cyrillic) project names stay inside the dialog.
  expect(await picker.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  const box = (await dialog.boundingBox())!;
  for (const label of await picker.locator('label').all()) {
    const b = (await label.boundingBox())!;
    expect(b.x + b.width).toBeLessThanOrEqual(box.x + box.width + 1);
  }
  await check(page, w, info, 'node-device-dialog');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(card.getByText('esp32 board')).toBeVisible();
  const devices = await api<{ items: { label: string; expose: boolean; allowed_projects: string[] }[] }>(
    page,
    `/nodes/${nodes.items[0]!.id}/devices`,
  );
  expect(devices.items.find((d) => d.label === 'esp32 board')?.expose).toBe(true);
  expect(devices.items.find((d) => d.label === 'esp32 board')?.allowed_projects).toHaveLength(1);
  // Back to the seeded state for the other screens (both projects share the master).
  const id = (devices.items as unknown as { id: string; label: string }[]).find((d) => d.label === 'esp32 board')!.id;
  const reset = await page.request.patch(`${base()}/api/v1/nodes/${nodes.items[0]!.id}/devices/${id}`, {
    data: { label: '', expose: false, allowed_projects: [], all_projects: false },
  });
  expect(reset.ok()).toBe(true);
  expect(w.problems).toEqual([]);
});

test('node detail: GPU share in the device dialog; the run shows its GPUs (VM-273)', async ({ page }, info) => {
  const w = watch(page);
  const nodes = await api<{ items: Item[] }>(page, '/nodes');
  const nodeId = nodes.items[0]!.id;
  await page.goto(`${base()}/nodes/${nodeId}/devices`);
  await settle(page);
  const card = page.locator('section', { hasText: 'Devices' }).filter({ hasText: 'backup stick' });
  await card.getByRole('button', { name: 'Edit NVIDIA GeForce RTX 4060 Ti' }).click();
  const dialog = page.getByRole('dialog');
  const share = dialog.getByRole('radiogroup', { name: 'GPU share' });
  await expect(share.getByRole('radio', { name: 'exclusive' })).toHaveAttribute('aria-checked', 'true');
  // GPUs have Share instead of the Exclusive checkbox.
  await expect(dialog.getByText('Exclusive — one run at a time')).toHaveCount(0);
  await expect(dialog.getByText('One run at a time: the run holding it locks it until it ends.')).toBeVisible();
  await expect(dialog.getByLabel(/Max shared runs/)).toHaveCount(0);
  await share.getByRole('radio', { name: 'shared' }).click();
  const max = dialog.getByLabel(/Max shared runs/);
  await max.fill('65');
  await expect(dialog.getByText('A whole number from 1 to 64.')).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Save' })).toBeDisabled();
  await check(page, w, info, 'node-gpu-share-error');
  await max.fill('3');
  await expect(dialog.getByText('A whole number from 1 to 64.')).toHaveCount(0);
  await check(page, w, info, 'node-gpu-share-dialog');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(card.getByText('shared · up to 3 runs')).toBeVisible();
  await check(page, w, info, 'node-gpu-shared');
  const devices = await api<{ items: { id: string; kind: string; share: string; max_shared_runs: number | null }[] }>(
    page,
    `/nodes/${nodeId}/devices`,
  );
  const gpu = devices.items.find((d) => d.kind === 'gpu')!;
  expect(gpu).toMatchObject({ share: 'shared', max_shared_runs: 3 });
  // Back to the seeded state for the other screens.
  const reset = await page.request.patch(`${base()}/api/v1/nodes/${nodeId}/devices/${gpu.id}`, {
    data: { share: 'exclusive', max_shared_runs: null },
  });
  expect(reset.ok()).toBe(true);

  // The seeded running shop run got gpu0: its header and details say so.
  const shop = await api<Item>(page, '/projects/shop');
  const runs = (await api<{ items: Item[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
  const live = runs.find((r) => r.status === 'running')!;
  expect(live, LIVE_SHOP_RUN).toBeTruthy();
  await page.goto(`${base()}/projects/shop/runs/${live.id}`);
  await settle(page);
  const facts = page.getByRole('definition').filter({ hasText: 'gpu0 (nvidia #0)' }).first();
  await expect(facts).toBeVisible();
  await page.goto(`${base()}/projects/shop/runs/${live.id}?tab=details`);
  await settle(page);
  // The Versions card has a GPUs row besides the header fact.
  await expect(page.locator('dl > div', { hasText: 'GPUs' }).getByText('gpu0 (nvidia #0)')).toBeVisible();
  await check(page, w, info, 'run-details-gpus');
  expect(w.problems).toEqual([]);
});

test('node detail: Settings — sections, search, staged edits with the save bar, a knob dialog, Reset section (VM-134, VM-363)', async ({
  page,
}, info) => {
  // Many steps with a screenshot each: about 20 s on a loaded 8-core host, so 30 s was too tight (VM-540).
  test.setTimeout(60_000);
  const w = watch(page);
  const nodes = await api<{ items: Item[] }>(page, '/nodes');
  const id = nodes.items[0]!.id;
  await page.goto(`${base()}/nodes/${id}/settings`);
  await settle(page);
  const card = page.getByTestId('node-settings');
  const index = card.getByRole('navigation', { name: 'Settings sections' });
  for (const s of [
    'Capacity & reserve',
    'Per-run limits',
    'Concurrency',
    'Placement',
    'Runtime & isolation',
    'Disk & cleanup',
    'Health & thermal',
    'Maintenance',
    'Mounts & env',
  ]) {
    await expect(index.getByRole('button', { name: s })).toBeVisible();
    await expect(card.getByRole('region', { name: s })).toHaveCount(1);
  }
  await check(page, w, info, 'node-settings');
  // No roadmap jargon, and the Cordon / drain row names only actions that exist (UI audit VM-350).
  const text = await card.innerText();
  expect(text).not.toMatch(/VM-\d+/);
  const hint = card.locator('[data-key="status"]');
  await expect(hint).not.toContainText('above');
  if (/in the header/.test(await hint.innerText())) {
    await expect(page.getByRole('button', { name: /^(Cordon|Uncordon)$/ })).toBeVisible();
  }
  // The index jumps to a section.
  await index.getByRole('button', { name: 'Health & thermal' }).click();
  await expect(card.getByRole('region', { name: 'Health & thermal' })).toBeInViewport();
  // Search over label, key and description.
  const search = card.getByRole('searchbox', { name: 'Find a setting' });
  await search.fill('oom');
  await expect(card.locator('[data-key="runs.oom_score_adj"]')).toBeVisible();
  await expect(card.locator('[data-key="runs.swap_mb"]')).toBeVisible(); // "OOM-killed" in its description
  await expect(card.locator('[data-key="max_runs"]')).toHaveCount(0);
  await check(page, w, info, 'node-settings-search');
  await search.fill('no such knob at all');
  await expect(card.getByText('No setting matches “no such knob at all”.')).toBeVisible();
  await search.fill('');
  // Staged edits: a wrong value is marked in the row and blocks Save; two good ones are named by the save bar.
  const swap = card.locator('[data-key="runs.swap_mb"]');
  await swap.getByRole('textbox', { name: 'Swap per run' }).fill('-5');
  await expect(swap.getByText('runs.swap_mb must be at least 0')).toBeVisible();
  const bar = page.getByRole('region', { name: 'Unsaved changes' });
  await expect(bar.getByRole('button', { name: /^Save/ })).toBeDisabled();
  await swap.getByRole('textbox', { name: 'Swap per run' }).fill('512');
  await card
    .locator('[data-key="thermal_policy"]')
    .getByRole('combobox', { name: 'Thermal policy' })
    .selectOption('refuse');
  await expect(bar).toContainText('2 changes · Swap per run, Thermal policy');
  await expect(swap).toHaveAttribute('data-changed', '');
  await expect(swap).toContainText('changed');
  await swap.scrollIntoViewIfNeeded();
  await check(page, w, info, 'node-settings-changed');
  await bar.screenshot({ path: join(SHOTS, info.project.name, 'node-settings-savebar.png') });
  await bar.getByRole('button', { name: 'Save 2 changes' }).click();
  await expect(bar).toHaveCount(0);
  await expect(swap.getByText('512 MB', { exact: true })).toBeVisible();
  await expect(swap.getByText('node', { exact: true })).toBeVisible();
  let after = await api<{ settings: Record<string, unknown> }>(page, `/nodes/${id}`);
  expect(after.settings['runs.swap_mb']).toBe(512);
  expect(after.settings['thermal_policy']).toBe('refuse');
  // Discard drops staged edits.
  await swap.getByRole('textbox', { name: 'Swap per run' }).fill('256');
  await bar.getByRole('button', { name: 'Discard' }).click();
  await expect(swap.getByRole('textbox', { name: 'Swap per run' })).toHaveValue('512');
  // A knob dialog keeps its range check and its list controls.
  await swap.getByRole('button', { name: 'Edit Swap per run' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('textbox').fill('-5');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog.getByText('runs.swap_mb must be at least 0')).toBeVisible();
  await check(page, w, info, 'node-settings-dialog-error');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await card.locator('[data-key="runtime.allowed_modes"]').getByRole('button', { name: 'Edit Allowed modes' }).click();
  // One checkbox per mode the shared list knows (VM-540: a new mode no longer breaks the count).
  await expect(dialog.getByRole('group', { name: 'Allowed modes' }).getByRole('checkbox')).toHaveCount(
    NODE_RUN_MODES.length,
  );
  await check(page, w, info, 'node-settings-dialog-modes');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  // Reset section: names what returns to its default, then everything of the section is back to default.
  const perRun = card.getByRole('region', { name: 'Per-run limits' });
  await perRun.getByRole('button', { name: 'Reset section' }).click();
  await expect(dialog).toContainText('Swap per run');
  await check(page, w, info, 'node-settings-reset-section');
  await dialog.getByRole('button', { name: 'Reset to defaults' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(swap.getByText('0 MB', { exact: true })).toBeVisible();
  after = await api<{ settings: Record<string, unknown> }>(page, `/nodes/${id}`);
  expect(after.settings['runs.swap_mb']).toBeUndefined();
  // The other section's change stays; put it back for the next tests.
  expect(after.settings['thermal_policy']).toBe('refuse');
  await page.request.patch(`${base()}/api/v1/nodes/${id}`, { data: { settings: { thermal_policy: null } } });
  expect(w.problems).toEqual([]);
});

test('settings security: Danger zone — allow_all with its own warning, on with time left and the banner, off (VM-264)', async ({
  page,
}, info) => {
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
});

test('project settings danger zone: a globally-on switch shows as inherited, its project toggle disabled (VM-621)', async ({
  page,
}, info) => {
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
});

test('settings security: danger mode — its own warning, duration and host, the banner and chat strip with Stop now (VM-471)', async ({
  page,
}, info) => {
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
});

test('settings: the host setup script field — multi-line, dangerous, readable on phones (VM-33)', async ({
  page,
}, info) => {
  const w = watch(page);
  await page.goto(`${base()}/settings?setting=host_setup`);
  await settle(page);
  const row = page.locator('[data-setting="host_setup"]');
  await expect(row).toBeVisible();
  await expect(row).toContainText('Host setup script');
  await expect(row).toContainText('dangerous');
  await row.screenshot({ path: join(SHOTS, info.project.name, 'settings-host-setup.png') });
  await check(page, w, info, 'settings-host-setup-page');
});

test('settings: test sessions beside dev — owner-only switch, default off (VM-183)', async ({ page }, info) => {
  const w = watch(page);
  await page.goto(`${base()}/settings?setting=parallel.concurrent_test`);
  await settle(page);
  const row = page.locator('[data-setting="parallel.concurrent_test"]');
  await expect(row).toBeVisible();
  await expect(row).toContainText('Test sessions beside dev');
  await expect(row.getByRole('switch')).not.toBeChecked();
  await row.screenshot({ path: join(SHOTS, info.project.name, 'settings-concurrent-test.png') });
  await check(page, w, info, 'settings-concurrent-test-page');
});

test('settings: parallel test sessions — owner-only slider, default 1 (VM-333)', async ({ page }, info) => {
  const w = watch(page);
  await page.goto(`${base()}/settings?setting=parallel.max_test_sessions`);
  await settle(page);
  const row = page.locator('[data-setting="parallel.max_test_sessions"]');
  await expect(row).toBeVisible();
  await expect(row).toContainText('Parallel test sessions');
  await expect(row.getByRole('slider')).toHaveValue('1');
  await row.screenshot({ path: join(SHOTS, info.project.name, 'settings-max-test-sessions.png') });
  await check(page, w, info, 'settings-max-test-sessions-page');
});

test('runs list: parallel test sessions read as a group with a filter link (VM-333)', async ({ page }, info) => {
  const w = watch(page);
  const shop = await api<Item>(page, '/projects/shop');
  const listed = (
    await api<{ items: (Item & { mode: string; status: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)
  ).items;
  const live = listed.find((r) => r.status === 'running')!;
  expect(live, LIVE_SHOP_RUN).toBeTruthy();
  // Two running test sessions beside the seeded runs (the seed has one test run per project at most).
  const sessions = ['A', 'B'].map((x) => ({
    ...live,
    id: `01M8T24N5K6QK4FE9S20TEST0${x}`,
    mode: 'test',
    task_ids: [],
  }));
  await page.route('**/api/v1/runs?*', async (r) => {
    const url = new URL(r.request().url());
    if (url.searchParams.get('project') !== shop.id || url.searchParams.has('cursor')) return r.continue();
    const res = await r.fetch();
    const body = (await res.json()) as { items: unknown[] };
    await r.fulfill({ response: res, json: { ...body, items: [...sessions, ...body.items] } });
  });
  await page.goto(`${base()}/projects/shop/runs`);
  await settle(page);
  const note = page.getByTestId('test-sessions');
  await expect(note).toContainText('2 test sessions are verifying the review queue in parallel.');
  await note.getByRole('link', { name: 'Show them' }).click();
  await expect(page).toHaveURL(/status=active&mode=test/);
  await settle(page);
  await expect(page.getByTestId('test-sessions')).toHaveCount(0);
  await page.goBack();
  await settle(page);
  await check(page, w, info, 'runs-test-sessions');
});

test('project settings: the host root setup field sits in Safety next to the host setup script (VM-35)', async ({
  page,
}, info) => {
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
});

test('node detail: Allowed modes keeps a mode the page does not know; unticking dev/test saves (VM-342)', async ({
  page,
}, info) => {
  test.setTimeout(150_000);
  const w = watch(page);
  const nodes = await api<{ items: Item[] }>(page, '/nodes');
  const id = nodes.items[0]!.id;
  // The seeded node never connects: about a minute after the master starts, its sweep marks the node unreachable,
  // which bumps the node's version. Landing on that moment with the dialog open made Save stale ('Stale version:
  // expected 2, current is 3', VM-662). Wait until the sweep has nothing left to change (it only flips ready/draining).
  await expect
    .poll(async () => (await api<{ status: string }>(page, `/nodes/${id}`)).status, { timeout: loadMs(120_000) })
    .not.toMatch(/^(ready|draining)$/);
  const key = 'runtime.allowed_modes';
  const sent: { settings?: Record<string, unknown> }[] = [];
  // A newer master: the node's value holds a mode this page's bundle has never heard of ('warp').
  await page.route(new RegExp(`/api/v1/nodes/${id}(\\?.*)?$`), async (route) => {
    const request = route.request();
    if (request.method() === 'PATCH') {
      // The master of this build does not know 'warp' either: record what the page sent, store the rest.
      const body = request.postDataJSON() as { settings?: Record<string, unknown> };
      sent.push(structuredClone(body));
      const modes = body.settings?.[key];
      if (Array.isArray(modes)) body.settings![key] = modes.filter((m) => m !== 'warp');
      return route.continue({ postData: JSON.stringify(body) });
    }
    if (request.method() !== 'GET') return route.continue();
    const response = await route.fetch();
    const node = (await response.json()) as {
      settings: Record<string, unknown>;
      effective_settings: Record<string, unknown>;
    };
    const modes = [...((node.effective_settings[key] as string[]) ?? []), 'warp'];
    node.settings[key] = modes;
    node.effective_settings[key] = modes;
    // A background refetch the page dropped meanwhile (navigation, a newer query) is already handled (VM-540).
    return route.fulfill({ response, json: node }).catch((err: Error) => {
      if (!/already handled/.test(err.message)) throw err;
    });
  });
  try {
    await page.goto(`${base()}/nodes/${id}/settings`);
    await settle(page);
    const card = page.getByTestId('node-settings');
    await card.locator(`[data-key="${key}"]`).getByRole('button', { name: 'Edit Allowed modes' }).click();
    const dialog = page.getByRole('dialog');
    const group = dialog.getByRole('group', { name: 'Allowed modes' });
    // Every known mode plus 'warp'.
    await expect(group.getByRole('checkbox')).toHaveCount(NODE_RUN_MODES.length + 1);
    const warp = group.locator('[data-unknown-option]');
    await expect(warp).toContainText('warp');
    await expect(warp).toContainText('unknown to this page');
    await expect(warp.getByRole('checkbox')).toBeChecked();
    await check(page, w, info, 'node-settings-modes-unknown');
    await dialog.screenshot({ path: join(SHOTS, info.project.name, 'node-settings-modes-unknown-dialog.png') });
    // Removable: unticked it stays in the list, ticked again it is kept.
    await warp.getByRole('checkbox').uncheck();
    await expect(warp).toBeVisible();
    await warp.getByRole('checkbox').check();
    await group.getByRole('checkbox', { name: 'dev', exact: true }).uncheck();
    await group.getByRole('checkbox', { name: 'test', exact: true }).uncheck();
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(dialog).toHaveCount(0);
    expect(sent).toHaveLength(1);
    const saved = sent[0]!.settings![key] as string[];
    expect(saved).toContain('warp');
    expect(saved).not.toContain('dev');
    expect(saved).not.toContain('test');
    const after = await api<{ settings: Record<string, unknown> }>(page, `/nodes/${id}`);
    expect(after.settings[key]).toEqual(saved.filter((m) => m !== 'warp'));
    expect(w.problems).toEqual([]);
  } finally {
    // In-flight GETs of the node must not fail the test once it is over (VM-540).
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await page.request.patch(`${base()}/api/v1/nodes/${id}`, { data: { settings: { [key]: null } } });
  }
});

test('node detail: Settings → Mounts & env — empty, add dialogs with errors, filled, remove (VM-135)', async ({
  page,
}, info) => {
  // Many steps with a screenshot each: about 20 s on a loaded 8-core host, so 30 s was too tight (VM-540).
  test.setTimeout(60_000);
  const w = watch(page);
  const nodes = await api<{ items: Item[] }>(page, '/nodes');
  const id = nodes.items[0]!.id;
  await page.goto(`${base()}/nodes/${id}/settings`);
  await settle(page);
  const card = page.getByTestId('node-settings');
  await card
    .getByRole('navigation', { name: 'Settings sections' })
    .getByRole('button', { name: 'Mounts & env' })
    .click();
  const panel = page.getByTestId('node-mounts');
  await panel.scrollIntoViewIfNeeded();
  await expect(panel.getByText('No mounts of your own yet.')).toBeVisible();
  await expect(panel.getByText('/vibem/cache')).toBeVisible();
  await check(page, w, info, 'node-mounts-empty');
  // A forbidden source is refused in the dialog (shared rules), then a valid rw mount with a long path and scope.
  await panel.getByRole('button', { name: 'Add mount' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByPlaceholder('/srv/models').fill('/home/pi/.claude');
  await dialog.getByRole('button', { name: 'Add' }).click();
  await expect(dialog.getByText(/hard rule 5/)).toBeVisible();
  await check(page, w, info, 'node-mounts-dialog-error');
  const long = '/mnt/nas/very-long-shared-directory-name-for-datasets/計算結果/2026-11-30/models-and-checkpoints';
  await dialog.getByPlaceholder('/srv/models').fill(long);
  await dialog.getByRole('radio', { name: 'Read-write' }).click();
  await dialog.getByRole('checkbox', { name: 'Required' }).check();
  await dialog.getByRole('checkbox', { name: 'dev' }).check();
  await dialog.getByRole('checkbox', { name: 'test' }).check();
  await expect(dialog.getByText(/Runs can change and delete files there/)).toBeVisible();
  await check(page, w, info, 'node-mounts-dialog-rw');
  await dialog.getByRole('button', { name: 'Add' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(panel.locator('[data-mount="m1"]')).toContainText('modes dev, test');
  // Env: a reserved name is refused, a value and a secret ref are added.
  await panel.getByRole('button', { name: 'Add env var' }).click();
  await dialog.getByPlaceholder('HF_HOME').fill('PATH');
  await dialog.getByRole('button', { name: 'Add' }).click();
  await expect(dialog.getByText(/env name PATH is reserved/)).toBeVisible();
  await dialog.getByPlaceholder('HF_HOME').fill('HF_HOME');
  await dialog.getByPlaceholder('/srv/models').fill('/data/models');
  await dialog.getByRole('button', { name: 'Add' }).click();
  await expect(dialog).toHaveCount(0);
  await panel.getByRole('button', { name: 'Add env var' }).click();
  await dialog.getByPlaceholder('HF_HOME').fill('HF_TOKEN');
  await dialog.getByRole('radio', { name: 'Vault secret' }).click();
  await dialog.getByPlaceholder('HF_TOKEN').fill('HUB_TOKEN');
  await dialog.getByPlaceholder('all').fill('demo');
  await dialog.getByRole('button', { name: 'Add' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(panel.locator('[data-env="HF_TOKEN"]')).toContainText('secret HUB_TOKEN');
  await panel.scrollIntoViewIfNeeded();
  await check(page, w, info, 'node-mounts-filled');
  // Remove asks first.
  await panel.getByRole('button', { name: 'Remove env var HF_HOME' }).click();
  await check(page, w, info, 'node-mounts-remove');
  await dialog.getByRole('button', { name: 'Remove' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(panel.locator('[data-env="HF_HOME"]')).toHaveCount(0);
  // Clean up for the other screens.
  for (const path of [`/nodes/${id}/mounts/m1`, `/nodes/${id}/env/HF_TOKEN`]) {
    expect((await page.request.delete(`${base()}/api/v1${path}`)).ok(), `DELETE ${path}`).toBe(true);
  }
  expect(w.problems).toEqual([]);
});

test('node detail: Mounts & env shows whether the node found each source (VM-226)', async ({ page }, info) => {
  const w = watch(page);
  const nodes = await api<{ items: Item[] }>(page, '/nodes');
  const id = nodes.items[0]!.id;
  const long = '/mnt/nas/very-long-shared-directory-name-for-datasets/計算結果/2026-11-30/models-and-checkpoints';
  await page.route(`**/api/v1/nodes/${id}`, async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    try {
      const res = await r.fetch();
      const body = (await res.json()) as Record<string, unknown> & { last_heartbeat?: Record<string, unknown> };
      await r.fulfill({
        response: res,
        json: {
          ...body,
          mounts: [
            { id: 'm1', source: '/srv/models', target: '/data/models', mode: 'ro', scope: {}, required: true },
            { id: 'm2', source: long, target: '/data/out', mode: 'rw', scope: { modes: ['dev'] }, required: true },
          ],
          last_heartbeat: {
            ...(body.last_heartbeat ?? {}),
            mount_sources: [
              { source: '/srv/models', present: true, problem: null },
              { source: long, present: false, problem: `source ${long} is missing on this node` },
            ],
          },
        },
      });
    } catch {
      // The poll outlived the test (page closing).
    }
  });
  await page.goto(`${base()}/nodes/${id}/settings`);
  await settle(page);
  const card = page.getByTestId('node-settings');
  await card
    .getByRole('navigation', { name: 'Settings sections' })
    .getByRole('button', { name: 'Mounts & env' })
    .click();
  const panel = page.getByTestId('node-mounts');
  await panel.scrollIntoViewIfNeeded();
  await expect(panel.locator('[data-mount="m1"]').getByText('present', { exact: true })).toBeVisible();
  await expect(panel.locator('[data-mount="m2"]').getByText('missing', { exact: true })).toBeVisible();
  await check(page, w, info, 'node-mounts-presence');
  // The panel alone, readable at a glance (the full page is long).
  await panel.screenshot({ path: join(SHOTS, info.project.name, 'node-mounts-presence-panel.png') });
  expect(w.problems).toEqual([]);
});

test('node detail: Docker table with long names (tasks 365, 390)', async ({ page }, info) => {
  const w = watch(page);
  const nodes = await api<{ items: (Item & { name?: string })[] }>(page, '/nodes');
  const node = nodes.items[0]!;
  const at = new Date().toISOString();
  const ctr = (id: string, name: string, managed: boolean) => ({
    id,
    name,
    image: 'vibemachine-run:latest',
    state: 'running',
    status: 'Up 3 minutes',
    created_at: at,
    ports: [{ private: 3000, public: 3000, ip: '0.0.0.0', type: 'tcp' }],
    labels: managed ? { 'vibem.created_by': 'agent' } : {},
    managed,
    project_id: null,
    kind: managed ? 'test_stack' : null,
    run_id: null,
  });
  const containers = [
    ctr('a1', 'test-container-with-a-long-name-1', false),
    ctr('a2', 'vibem-run-sandbox-01jrun0000000000abcdef', false),
    ctr('a3', 'syncmusic-it-c5260f0c1d2e-db-1', false),
    ctr('a4', 'syncmusic-it-c5260f0c1d2e-web-1', false),
    // Managed test-stack rows carry four actions; names differ only at the end (task 396).
    ctr('m1', 'syncmusic-it-c526a1b2-very-long-container-name-01', true),
    ctr('m2', 'syncmusic-it-c526a1b2-very-long-container-name-02', true),
  ];
  await page.route(`**/api/v1/nodes/${node.id}/inventory`, (r) =>
    r.fulfill({
      json: {
        node_id: node.id,
        node_name: node.name ?? 'node',
        received_at: at,
        inventory: {
          collected_at: at,
          containers,
          images: [],
          volumes: [],
          networks: [],
          truncated: false,
          error: null,
        },
      },
    }),
  );
  await page.goto(`${base()}/nodes/${node.id}/system`);
  await settle(page);
  await page.getByText('syncmusic-it-c5260f0c1d2e-web-1').filter({ visible: true }).first().scrollIntoViewIfNeeded();
  // Only #main scrolls: the document never grows past the viewport (the sr-only header escaped, task 390).
  const doc = await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight);
  expect(doc, 'document taller than the viewport').toBeLessThanOrEqual(1);
  if (info.project.name === 'desktop') {
    const nameTh = page.getByRole('columnheader', { name: 'Name' }).first();
    const box = (await nameTh.boundingBox())!;
    expect(box.width, 'Name column width').toBeGreaterThanOrEqual(180);
    // Every pill stays inside its Name cell.
    const escapes = await page.evaluate(() =>
      [...document.querySelectorAll('tbody tr td:first-child')].some((td) => {
        const r = td.getBoundingClientRect();
        return [...td.querySelectorAll('span')].some((s) => s.getBoundingClientRect().right > r.right + 1);
      }),
    );
    expect(escapes, 'pill or name past the Name cell').toBe(false);
    // Row actions stay inside their cell: no button overlaps the State cell (task 396).
    const overlap = await page.evaluate(() =>
      [...document.querySelectorAll('tbody tr')].some((tr) => {
        const cells = [...tr.querySelectorAll('td')];
        const last = cells.at(-1);
        if (!last || cells.length < 3) return false;
        const left = last.getBoundingClientRect().left;
        return [...last.querySelectorAll('button')].some((b) => b.getBoundingClientRect().left < left - 0.5);
      }),
    );
    expect(overlap, 'action button outside its cell').toBe(false);
    // Names that differ only at the end render differently (middle truncation keeps the tail).
    const shown = await page.evaluate(() =>
      [...document.querySelectorAll('tbody tr td:first-child [title^="syncmusic-it-c526a1b2"]')].map((el) =>
        [...el.children].map((c) => (c.getBoundingClientRect().width > 0 ? c.textContent : '')).join('|'),
      ),
    );
    expect(shown.length).toBe(2);
    expect(shown[0]).not.toBe(shown[1]);
    // The narrow node table keeps managed rows one line high: Logs + a More-actions menu (task 401).
    const heights = await page.evaluate(() =>
      [...document.querySelectorAll('tbody tr')]
        .filter((tr) => tr.querySelector('td'))
        .map((tr) => tr.getBoundingClientRect().height),
    );
    expect(Math.max(...heights), 'row height').toBeLessThan(70);
    await page.getByRole('button', { name: /More actions for .*-01$/ }).click();
    const menu = page.getByRole('menu', { name: /More actions for .*-01$/ });
    await expect(menu.getByRole('menuitem')).toHaveText(['Stop', 'Restart', 'Remove']);
    await check(page, w, info, 'node-detail-docker-menu');
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
  }
  await check(page, w, info, 'node-detail-docker');
});

test('interaction: board task drawer', async ({ page }, info) => {
  const w = watch(page);
  await page.goto(`${base()}/projects/shop/board`);
  await settle(page);
  await page.getByText('Cart badge shows stale count after login').first().click();
  await expect(page.locator('[aria-label="Task details"]').first()).toBeVisible();
  await check(page, w, info, 'board-drawer');
});

test('pause points: Pause after this in the task and milestone drawers, pending list with Remove (VM-175)', async ({
  page,
}, info) => {
  test.setTimeout(90_000);
  const w = watch(page);
  // A milestone of its own (the seed has none); a leftover of an aborted earlier run is removed first.
  const old = await api<{ items: { id: string; key: string }[] }>(page, '/projects/shop/milestones?limit=500');
  for (const m of old.items.filter((x) => x.key === 'M9')) {
    await page.request.delete(`${base()}/api/v1/projects/shop/milestones/${m.id}`);
  }
  const ms = await page.request.post(`${base()}/api/v1/projects/shop/milestones`, {
    data: { key: 'M9', title: 'Checkout v1.4 — релиз и «длинное» название этапа' },
  });
  expect(ms.ok(), 'milestone').toBe(true);
  const milestone = (await ms.json()) as { id: string };
  const cleanup = async () => {
    const list = await api<{ items: { id: string }[] }>(page, '/projects/shop/pause-points?limit=500');
    for (const p of list.items) await page.request.delete(`${base()}/api/v1/projects/shop/pause-points/${p.id}`);
    await page.request.delete(`${base()}/api/v1/projects/shop/milestones/${milestone.id}`);
  };
  try {
    await page.goto(`${base()}/projects/shop/board`);
    await settle(page);
    await page.getByText('Cart badge shows stale count after login').first().click();
    const drawer = page.locator('[aria-label="Task details"]').first();
    await drawer.getByRole('button', { name: 'Pause after this' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('The project pauses when');
    await dialog.getByRole('radio', { name: 'review' }).click();
    await dialog.getByLabel(/Focus: until then runs get only this task/).check();
    await check(page, w, info, 'pause-point-task-dialog');
    await dialog.getByRole('button', { name: 'Add pause point' }).click();
    await expect(dialog).toBeHidden();
    await expect(drawer.getByTestId('pause-after')).toContainText(
      /The project pauses after SHO-\d+ reach review · focus/,
    );
    const strip = page.getByTestId('pause-points');
    await expect(strip).toContainText(/after SHO-\d+ reach review/);
    await expect(strip).toContainText('focus');
    await check(page, w, info, 'pause-point-task-set');
    await page.keyboard.press('Escape');

    await page.goto(`${base()}/projects/shop/milestones?m=M9`);
    await settle(page);
    await page.getByRole('button', { name: 'Pause after this' }).click();
    await expect(page.getByRole('dialog').last()).toContainText('every task of M9 is done');
    await page.getByRole('dialog').last().getByLabel('Every time it happens, not just once').check();
    await page.getByRole('dialog').last().getByRole('button', { name: 'Add pause point' }).click();
    await expect(strip).toContainText('after milestone M9');
    await expect(strip).toContainText('every time');
    await check(page, w, info, 'pause-point-milestone-set');

    // Remove in the drawer: it offers Pause after this again and the header list drops the point.
    await page
      .getByTestId('pause-after')
      .getByRole('button', { name: /Remove pause point after milestone M9/ })
      .click();
    await expect(page.getByRole('button', { name: 'Pause after this' })).toBeVisible();
    await expect(strip).not.toContainText('after milestone M9');
    // Remove from the header list once the drawer is closed: nothing pending, the list goes away.
    await page.keyboard.press('Escape');
    await expect(strip).toBeVisible();
    await check(page, w, info, 'pause-point-header');
    await strip.getByRole('button', { name: /Remove pause point after SHO-\d+ reach review/ }).click();
    await expect(strip).toBeHidden();
  } finally {
    await cleanup();
  }
  await expect(page.getByTestId('pause-points')).toBeHidden({ timeout: loadMs(5000) });
  expect(w.problems).toEqual([]);
});

test('task attachments: add a screenshot and a log in the drawer, view it full size, remove it (VM-148)', async ({
  page,
}, info) => {
  const w = watch(page);
  await page.goto(`${base()}/projects/shop/board`);
  await settle(page);
  await page.getByText('Cart badge shows stale count after login').first().click();
  const drawer = page.locator('[aria-label="Task details"]').first();
  await expect(drawer).toBeVisible();
  // Start clean (a failed earlier attempt may have left files on the task).
  const key = new URL(page.url()).searchParams.get('task')!;
  const all = await api<{ items: (Item & { run_id: string | null })[] }>(page, `/tasks/${key}/attachments`);
  const left = all.items.filter((a) => a.run_id === null);
  for (const a of left) await page.request.delete(`${base()}/api/v1/artifacts/${a.id}`);
  if (left.length) await page.reload();
  const box = drawer.getByRole('group', { name: 'Add files to the task' });
  const png = await page.evaluate(async () => {
    const c = document.createElement('canvas');
    c.width = 480;
    c.height = 300;
    const g = c.getContext('2d')!;
    g.fillStyle = '#2a6';
    g.fillRect(0, 0, 480, 300);
    g.fillStyle = '#fff';
    g.font = '36px sans-serif';
    g.fillText('Cart badge: 3 (stale)', 40, 160);
    const blob = await new Promise<Blob>((res) => c.toBlob((b) => res(b!), 'image/png'));
    return [...new Uint8Array(await blob.arrayBuffer())];
  });
  await box
    .getByTestId('attach-photos')
    .setInputFiles({ name: 'badge.png', mimeType: 'image/png', buffer: Buffer.from(png) });
  await box
    .getByTestId('attach-files')
    .setInputFiles({ name: 'cart.log', mimeType: 'text/plain', buffer: Buffer.from('badge=3 expected=0\n') });
  await box.getByRole('button', { name: 'Attach 2' }).click();
  const thumb = drawer.getByTestId('task-attachment-thumb');
  await expect(thumb).toHaveCount(1);
  await expect(drawer.getByRole('link', { name: /-cart\.log$/ })).toBeVisible();
  await drawer.getByRole('button', { name: /^View .*badge\.png$/ }).scrollIntoViewIfNeeded();
  await check(page, w, info, 'task-attachments-drawer');
  // Full size in the lightbox; Esc closes it.
  await drawer.getByRole('button', { name: /^View .*badge\.png$/ }).click();
  const viewer = page.getByRole('dialog', { name: /^Image .*badge\.png$/ });
  await expect(viewer).toBeVisible();
  expect(await viewer.locator('img').evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBe(480);
  mkdirSync(join(SHOTS, info.project.name), { recursive: true });
  await page.screenshot({ path: join(SHOTS, info.project.name, 'task-attachments-lightbox.png') });
  await page.keyboard.press('Escape');
  await expect(viewer).toBeHidden();
  // Remove both again (the seed stays as it was for the other tests).
  for (const name of [/^Remove .*badge\.png$/, /^Remove .*cart\.log$/]) {
    await drawer.getByRole('button', { name }).click();
  }
  await expect(thumb).toHaveCount(0);
  await expect(drawer.getByText('No files attached to this task yet.')).toBeVisible();
  expect(w.problems).toEqual([]);
});

test('interaction: inbox item with a long Cyrillic question', async ({ page }, info) => {
  const w = watch(page);
  await page.goto(`${base()}/inbox`);
  await settle(page);
  await page.getByText('Як округлювати суми до сплати', { exact: false }).first().click();
  await check(page, w, info, 'inbox-detail');
});

test('inbox: "Tap an option" only on items with option buttons — not health or approvals (VM-376)', async ({
  page,
}, info) => {
  const w = watch(page);
  const phone = info.project.name === 'phone';
  const items = (await api<{ items: { id: string; type: string; title: string }[] }>(page, '/inbox?status=open')).items;
  const health = items.find((i) => i.title.startsWith('The master was unreachable'))!;
  const approval = items.find((i) => i.title === 'Deploy v1.4 of Shop to production')!;
  const question = items.find((i) => i.title.startsWith('Як округлювати'))!;
  const hint = page.getByText('Tap an option to answer right away.');
  for (const theme of ['light', 'dark'] as const) {
    for (const [name, item, shown] of [
      ['health', health, false],
      ['approval', approval, false],
      ['question', question, true],
    ] as const) {
      await page.goto(`${base()}/inbox?item=${item.id}`);
      await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
      await page.reload();
      await settle(page);
      await expect(page.getByText(item.title).filter({ visible: true }).first()).toBeVisible();
      // Phone only (md:hidden): desktop says "Click an option…" instead (VM-210).
      if (shown && phone) await expect(hint).toBeVisible();
      else await expect(hint).toBeHidden();
      await check(page, w, info, `inbox-tap-option-${name}-${theme}`);
    }
  }
});

test('dashboard empty states: Add node / Add account in the empty cards, Live runs names the first blocker (VM-409)', async ({
  page,
}, info) => {
  const w = watch(page);
  // An empty master as the dashboard sees it: no node, no account, no run (the seeded scheduler is off).
  const empty = (re: RegExp) =>
    page.route(re, async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      await r.fulfill({ json: { items: [], next_cursor: null } });
    });
  const NODES = /\/api\/v1\/nodes(\?.*)?$/;
  const ACCOUNTS = /\/api\/v1\/accounts(\?.*)?$/;
  await empty(NODES);
  await empty(ACCOUNTS);
  await empty(/\/api\/v1\/runs\?filter(%5B|\[)status(%5D|\])=/);
  const card = (title: string) =>
    page
      .getByRole('heading', { name: title, exact: true })
      .filter({ visible: true })
      .locator('xpath=ancestor::section[1]');
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.reload();
    await settle(page);
    await expect(card('Live runs')).toContainText('Nothing running: no node has joined yet.');
    await expect(card('Live runs')).not.toContainText('The scheduler starts runs');
    await expect(card('Nodes')).toContainText('No node has joined yet.');
    await expect(card('Nodes').getByRole('button', { name: 'Add node' })).toBeVisible();
    await expect(card('Accounts · 5 h window').getByRole('button', { name: 'Add account' })).toBeVisible();
    await check(page, w, info, `dashboard-empty-${theme}`);
  }
  // The actions open their dialogs right on the dashboard.
  await card('Nodes').getByRole('button', { name: 'Add node' }).click();
  await expect(page.getByRole('dialog', { name: 'Add node' })).toBeVisible();
  await check(page, w, info, 'dashboard-empty-add-node');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await card('Accounts · 5 h window').getByRole('button', { name: 'Add account' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await check(page, w, info, 'dashboard-empty-add-account');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  // With a node the next blocker is the account; with both, the scheduler that is off.
  await page.unroute(NODES);
  await page.reload();
  await settle(page);
  await expect(card('Live runs')).toContainText('Nothing running: no provider account yet.');
  await page.unroute(ACCOUNTS);
  await page.reload();
  await settle(page);
  await expect(card('Live runs')).toContainText('Nothing running: the scheduler is off.');
  await page.evaluate(() => localStorage.removeItem('vm-theme'));
  expect(w.problems).toEqual([]);
});

test('dashboard cosmetics: one-line meter labels, one % format, run meta wraps whole, inbox labels, no job ticks (VM-383)', async ({
  page,
}, info) => {
  const w = watch(page);
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.reload();
    await settle(page);
    const card = (name: string) => page.getByRole('heading', { name }).locator('xpath=ancestor::section[1]');
    // Every meter label (nodes: CPU/RAM/Temp, accounts: 5 h) stays on one line.
    const meters = page.locator('main [role="meter"]');
    expect(await meters.count()).toBeGreaterThan(0);
    const labels = await meters.evaluateAll((els) =>
      els
        .filter((m) => (m as HTMLElement).offsetParent !== null)
        .map((m) => {
          // Line boxes of the label's text: one rect per line.
          const range = document.createRange();
          range.selectNodeContents(m.previousElementSibling!);
          const tops = new Set([...range.getClientRects()].map((r) => Math.round(r.top)));
          return { text: (m.previousElementSibling as HTMLElement).innerText, lines: tops.size };
        }),
    );
    expect(labels.length).toBeGreaterThan(0);
    for (const l of labels) expect(l.lines, `meter label "${l.text}"`).toBe(1);
    // One percent format: "43%", never "16 %".
    for (const name of ['Accounts · 5 h window', 'Nodes']) {
      await expect(card(name)).toContainText(/\d%/);
      expect(await card(name).innerText()).not.toMatch(/\d %/);
    }
    // Live run cards: tokens and the commit count stay on one line.
    const runs = card('Live runs').getByTitle('commits');
    expect(await runs.count()).toBeGreaterThan(0);
    for (const c of await runs.all()) {
      const tok = c.locator('xpath=preceding-sibling::span[1]');
      await expect(tok).toContainText(/tok$/);
      const [a, b] = [await tok.boundingBox(), await c.boundingBox()];
      expect(Math.abs(a!.y + a!.height / 2 - (b!.y + b!.height / 2))).toBeLessThan(4);
    }
    // Needs you: the inbox's labels ("system health", red), not raw type names.
    const needs = card('Needs you');
    await expect(needs.getByText('urgent system health').first()).toBeVisible();
    expect(await needs.innerText()).not.toMatch(/urgent health\b/);
    // One job is one or a few rows, never its progress ticks.
    await expect(card('Recent activity')).not.toContainText(/job \S+ progress/);
    await check(page, w, info, `dashboard-cosmetics-${theme}`);
  }
  // A wider screen must not make the activity rows taller (VM-434 item): at 1440 the feed still stacks.
  if (info.project.name === 'desktop') {
    const feedHeights = () =>
      page
        .getByRole('heading', { name: 'Recent activity' })
        .locator('xpath=ancestor::section[1]')
        .locator('li[data-type]')
        .evaluateAll((els) =>
          els.map((e) => [e.getAttribute('data-type'), Math.round(e.getBoundingClientRect().height)]),
        );
    const at1280 = await feedHeights();
    await page.setViewportSize({ width: 1440, height: 900 });
    await settle(page);
    const at1440 = await feedHeights();
    expect(at1440.length).toBe(at1280.length);
    at1440.forEach(([type, h], n) =>
      expect(h as number, `${type} row at 1440`).toBeLessThanOrEqual((at1280[n]![1] as number) + 1),
    );
    await check(page, w, info, 'dashboard-cosmetics-1440');
    await page.setViewportSize({ width: 1280, height: 860 });
  }
  await page.evaluate(() => localStorage.removeItem('vm-theme'));
});

test('limited accounts are red on the Dashboard accounts card and the Accounts page (VM-377)', async ({
  page,
}, info) => {
  const w = watch(page);
  const red = async () =>
    page.evaluate(() => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--red)';
      document.body.append(probe);
      const c = getComputedStyle(probe).color;
      probe.remove();
      return c;
    });
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.reload();
    await settle(page);
    const card = page.getByRole('heading', { name: 'Accounts · 5 h window' }).locator('xpath=ancestor::section[1]');
    const pill = card.locator('li', { hasText: 'codex-pi' }).getByText('limited', { exact: true });
    await pill.scrollIntoViewIfNeeded();
    await expect(pill).toBeVisible();
    await expect(pill).toHaveCSS('color', await red());
    await check(page, w, info, `dashboard-accounts-limited-${theme}`);

    await page.goto(`${base()}/accounts`);
    await settle(page);
    const accPill = page.getByText('limited', { exact: true }).filter({ visible: true }).first();
    await expect(accPill).toHaveCSS('color', await red());
  }
});

test('inbox: system health — shell badge, recovered and muted in the archive, mute from the item (VM-145)', async ({
  page,
}, info) => {
  const w = watch(page);
  await page.goto(`${base()}/projects`);
  await settle(page);
  const badge = page.getByRole('link', { name: /open system health item/ });
  await expect(badge).toBeVisible();
  await badge.click();
  await expect(page).toHaveURL(/\/inbox\?type=health/);
  await settle(page);
  await expect(page.getByText('The master was unreachable for 12 min')).toBeVisible();
  await check(page, w, info, 'inbox-health-open');

  await page.goto(`${base()}/inbox?type=health&view=archive`);
  await settle(page);
  await expect(page.getByText('recovered after 3 h 12 min')).toBeVisible();
  await expect(page.getByText(/muted until/).first()).toBeVisible();
  await check(page, w, info, 'inbox-health-archive');

  const items = await api<{ items: { id: string; title: string }[] }>(page, '/inbox?status=open&type=health');
  const target = items.items.find((i) => i.title.startsWith('The master was unreachable'))!;
  // Muting is mocked so the seeded item (and the badge other specs see) stays open: after Mute, the item reads muted.
  let mutedItem: Record<string, unknown> | null = null;
  await page.route(`**/api/v1/inbox/${target.id}/mute`, async (r) => {
    const res = await page.request.get(`${base()}/api/v1/inbox/${target.id}`);
    const item = (await res.json()) as { thread: unknown[] };
    const at = new Date().toISOString();
    mutedItem = {
      ...item,
      status: 'resolved',
      muted_until: new Date(Date.now() + 4 * 3_600_000).toISOString(),
      thread: [...item.thread, { by: 'owner', text: 'Muted for 4 h: no new item for this check before then.', at }],
    };
    return r.fulfill({ status: 200, json: mutedItem });
  });
  await page.route(`**/api/v1/inbox/${target.id}`, (r) =>
    mutedItem ? r.fulfill({ status: 200, json: mutedItem }) : r.continue(),
  );
  await page.goto(`${base()}/inbox?type=health&item=${target.id}`);
  await settle(page);
  const section = page.locator('section:has(> h3:text-is("Mute this check"))');
  await expect(section).toContainText('master-down');
  await check(page, w, info, 'inbox-health-detail');
  await section.getByRole('combobox').selectOption({ label: '4 hours' });
  await section.getByRole('button', { name: 'Mute' }).click();
  await expect(section.getByRole('button', { name: 'Unmute' })).toBeVisible();
  await check(page, w, info, 'inbox-health-muted');
});

test('inbox: Got it on health items — one, all like this, the archive pill and the Dashboard (VM-447)', async ({
  page,
}, info) => {
  const w = watch(page);
  // Two one-shot guard items (stubbed: the seeded health items stay open for the other specs).
  const seeded = await api<{ items: Record<string, unknown>[] }>(page, '/inbox?status=open&type=health&limit=1');
  const at = new Date().toISOString();
  const fake = (n: number) => ({
    ...seeded.items[0],
    id: `01KGOTITGUARD00000000000${n}A`,
    type: 'health',
    status: 'open',
    urgency: 'urgent',
    project_id: null,
    run_id: null,
    node_id: null,
    account_id: null,
    options: [],
    default_option: null,
    answer: null,
    muted_until: null,
    dedup_key: `guard:01KRUN00000000000000000${n}0`,
    title: 'Run stopped by the tasks_created guard (limit 10)',
    context: `The run exceeded its tasks_created guard and was stopped.\n\nCounts: tasks_created ${10 + n}`,
    thread: [],
    created_at: at,
    updated_at: at,
  });
  const items = new Map([1, 2].map((n) => [fake(n).id as string, fake(n) as Record<string, unknown>]));
  const acked = (id: string) => ({
    ...items.get(id)!,
    status: 'resolved',
    answer: { option: 'acknowledged', text: null, by: 'owner', at },
    thread: [
      { by: 'owner', text: 'Acknowledged by owner: no new item for this check until it recovers (at most 24 h).', at },
    ],
  });
  await page.route('**/api/v1/inbox?**', async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const url = new URL(r.request().url());
    const status = url.searchParams.get('status');
    const type = url.searchParams.get('type');
    const res = await r.fetch();
    const body = (await res.json()) as { items: Record<string, unknown>[] };
    const extra = [...items.values()].filter((i) => (!type || type === 'health') && i.status === status);
    // Only the stubbed guard items count for "all 2 like this", whatever the worker's master holds (VM-701).
    const real = body.items.filter((i) => !String(i.dedup_key ?? '').startsWith('guard:'));
    return r.fulfill({ response: res, json: { ...body, items: [...extra, ...real] } });
  });
  for (const id of items.keys()) {
    await page.route(`**/api/v1/inbox/${id}`, (r) => r.fulfill({ json: items.get(id) }));
  }
  const posted: unknown[] = [];
  await page.route('**/api/v1/inbox/acknowledge', async (r) => {
    const { ids } = r.request().postDataJSON() as { ids: string[] };
    posted.push(ids);
    for (const id of ids) items.set(id, acked(id));
    await r.fulfill({ json: { items: ids.map((id) => items.get(id)) } });
  });

  await page.goto(`${base()}/inbox?type=health`);
  await settle(page);
  const first = page
    .locator('article')
    .filter({ has: page.getByTestId('got-it') })
    .filter({ hasText: 'tasks_created guard' })
    .first();
  await expect(first.getByRole('button', { name: 'Got it', exact: true })).toBeVisible();
  await expect(first.getByRole('button', { name: 'Got it for all 2 like this' })).toBeVisible();
  await check(page, w, info, 'inbox-health-got-it');
  // The item page has it too, with what it does.
  await page.goto(`${base()}/inbox?type=health&item=${[...items.keys()][0]}`);
  await settle(page);
  const section = page.locator('section:has(> h3:text-is("Got it"))');
  await expect(section).toContainText('The check stays quiet until it recovers');
  await check(page, w, info, 'inbox-health-got-it-detail');
  await section.getByRole('button', { name: 'Got it for all 2 like this' }).click();
  await expect.poll(() => posted).toEqual([[...items.keys()]]);
  await page.goto(`${base()}/inbox?type=health&view=archive`);
  await settle(page);
  await expect(page.getByText('acknowledged by owner').first()).toBeVisible();
  await check(page, w, info, 'inbox-health-acknowledged');
  // Dashboard: the Needs you card offers Got it on health items.
  for (const id of items.keys()) items.set(id, { ...fake(id.endsWith('1A') ? 1 : 2) });
  await page.goto(`${base()}/`);
  await settle(page);
  await expect(page.getByRole('button', { name: 'Got it' }).first()).toBeVisible();
  await check(page, w, info, 'dashboard-got-it');
  expect(w.problems).toEqual([]);
});

test('inbox cosmetics: urgent rows carry their option buttons, Got it is secondary, stall time is human (VM-624)', async ({
  page,
}, info) => {
  const w = watch(page);
  // A stall item as the master writes it (stubbed: a real one needs three empty runs).
  const seeded = await api<{ items: Record<string, unknown>[] }>(page, '/inbox?status=open&type=health&limit=1');
  const at = new Date().toISOString();
  const stall = {
    ...seeded.items[0],
    id: '01KSTALLITEM0000000000000A',
    type: 'blocked',
    status: 'open',
    urgency: 'urgent',
    blocking: false,
    project_id: null,
    run_id: null,
    node_id: null,
    account_id: null,
    options: [
      { key: 'resume', label: 'Resume now' },
      { key: 'wait', label: 'Keep the cooldown' },
    ],
    default_option: null,
    answer: null,
    muted_until: null,
    dedup_key: null,
    title: 'Shop: 3 runs without progress',
    context:
      'The last 3 runs made no commits and changed no tasks or memory. The scheduler pauses this project for 60 min ' +
      '(until 13:07 UTC; config stall.cooldown_minutes); answering resumes it now.\n\n- run 01KRUN (dev, failed)',
    thread: [],
    created_at: at,
    updated_at: at,
  };
  await page.route('**/api/v1/inbox?**', async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const url = new URL(r.request().url());
    const res = await r.fetch();
    const body = (await res.json()) as { items: Record<string, unknown>[] };
    const type = url.searchParams.get('type');
    const extra = url.searchParams.get('status') === 'open' && (!type || type === 'blocked') ? [stall] : [];
    return r.fulfill({ response: res, json: { ...body, items: [...extra, ...body.items] } });
  });
  await page.route(`**/api/v1/inbox/${stall.id}`, (r) => r.fulfill({ json: stall }));

  await page.goto(`${base()}/inbox`);
  await settle(page);
  const row = page.locator('article').filter({ hasText: 'Shop: 3 runs without progress' });
  await expect(row).toBeVisible();
  // One-click option buttons on the card at both widths (VM-930 replaced the option line and the phone buttons).
  const answer = row.getByRole('group', { name: 'Answer' });
  await expect(answer.getByRole('button', { name: /Resume now/ })).toBeVisible();
  await expect(answer.getByRole('button', { name: /Keep the cooldown/ })).toBeVisible();
  await expect(row.getByTestId('option-line')).toHaveCount(0);
  // Got it on health rows is a secondary button: no accent fill.
  const got = page.getByTestId('got-it').first().getByRole('button', { name: 'Got it', exact: true });
  await expect(got).toBeVisible();
  const [bg, accent] = await got.evaluate((el) => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--ac)';
    document.body.append(probe);
    const ac = getComputedStyle(probe).color;
    probe.remove();
    return [getComputedStyle(el).backgroundColor, ac];
  });
  expect(bg).not.toBe(accent);
  await check(page, w, info, 'vm624-inbox-list');
  // The item: a human time, no ISO stamp.
  await page.goto(`${base()}/inbox?item=${stall.id}`);
  await settle(page);
  await expect(page.getByText(/pauses this project for 60 min \(until 13:07 UTC/).first()).toBeVisible();
  expect(await page.locator('main, #main').first().innerText()).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
  await check(page, w, info, 'vm624-inbox-stall');
});

test('inbox: Got it for all like this only groups items of the same self-test check (VM-604)', async ({
  page,
}, info) => {
  const w = watch(page);
  // An environment warning and two offline nodes (stubbed: the seeded health items stay open for the other specs).
  const seeded = await api<{ items: Record<string, unknown>[] }>(page, '/inbox?status=open&type=health&limit=1');
  const at = new Date().toISOString();
  const fake = (n: number, dedup_key: string, title: string) => ({
    ...seeded.items[0],
    id: `01KSELFTESTFAMILY0000000${n}A`,
    type: 'health',
    status: 'open',
    urgency: 'normal',
    project_id: null,
    run_id: null,
    node_id: null,
    account_id: null,
    options: [],
    default_option: null,
    answer: null,
    muted_until: null,
    dedup_key,
    title,
    context: `${title}.`,
    thread: [],
    created_at: at,
    updated_at: at,
  });
  const env = fake(1, 'doctor:environment.01KENV000000000000000000001', 'Environment shop/dev: warning');
  const off1 = fake(2, 'doctor:node.connection@01KNODE00000000000000000001', 'Node edge-1 is offline');
  const off2 = fake(3, 'doctor:node.connection@01KNODE00000000000000000002', 'Node edge-2 is offline');
  const items = new Map<string, Record<string, unknown>>([env, off1, off2].map((i) => [i.id, i]));
  // The worker's master has real items of these families once its seeded node is offline (the health watch, VM-352's
  // self-test): they would join the stubbed ones ("all 3 like this", VM-701), so the stubs are the only ones.
  const stubbedFamily = (i: Record<string, unknown>) =>
    /^doctor:(node\.connection@|environment)/.test(String(i.dedup_key ?? ''));
  await page.route('**/api/v1/inbox?**', async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const url = new URL(r.request().url());
    const status = url.searchParams.get('status');
    const type = url.searchParams.get('type');
    const res = await r.fetch();
    const body = (await res.json()) as { items: Record<string, unknown>[] };
    const extra = [...items.values()].filter((i) => (!type || type === 'health') && i.status === status);
    const real = body.items.filter((i) => !stubbedFamily(i));
    return r.fulfill({ response: res, json: { ...body, items: [...extra, ...real] } });
  });
  for (const id of items.keys()) {
    await page.route(`**/api/v1/inbox/${id}`, (r) => r.fulfill({ json: items.get(id) }));
  }
  const posted: unknown[] = [];
  await page.route('**/api/v1/inbox/acknowledge', async (r) => {
    const { ids } = r.request().postDataJSON() as { ids: string[] };
    posted.push(ids);
    for (const id of ids) {
      items.set(id, {
        ...items.get(id)!,
        status: 'resolved',
        answer: { option: 'acknowledged', text: null, by: 'owner', at },
      });
    }
    await r.fulfill({ json: { items: ids.map((id) => items.get(id)) } });
  });

  // The environment warning has no sibling: only Got it.
  await page.goto(`${base()}/inbox?type=health&item=${env.id}`);
  await settle(page);
  const section = page.locator('section:has(> h3:text-is("Got it"))');
  await expect(section.getByRole('button', { name: 'Got it', exact: true })).toBeVisible();
  await expect(section.getByRole('button', { name: /like this/ })).toHaveCount(0);
  await check(page, w, info, 'inbox-self-test-family-env');
  // An offline node groups with the other offline node only.
  await page.goto(`${base()}/inbox?type=health&item=${off1.id}`);
  await settle(page);
  await section.getByRole('button', { name: 'Got it for all 2 like this' }).click();
  await expect.poll(() => posted).toEqual([[off1.id, off2.id]]);
  expect(items.get(env.id)!.status).toBe('open');
  await check(page, w, info, 'inbox-self-test-family-node');
  expect(w.problems).toEqual([]);
});

test('inbox: design review — screenshots, Approve / Request changes with the text it needs (VM-218)', async ({
  page,
}, info) => {
  const w = watch(page);
  // A finished design's review item (stubbed: no design run in the seed) with two screenshots of the design task.
  const seeded = await api<{ items: Record<string, unknown>[] }>(page, '/inbox?status=open&limit=1');
  const projects = await api<{ items: { id: string; slug: string }[] }>(page, '/projects');
  const project = projects.items[0]!;
  const tasks = await api<{ items: { id: string; key: string }[] }>(page, `/projects/${project.id}/tasks?limit=2`);
  const [design, asking] = tasks.items;
  const at = new Date().toISOString();
  const id = '01KDESIGNREVIEW000000000001';
  const shots = [
    { id: '01KDESIGNSHOT0000000000001', name: 'usage-1280.png' },
    { id: '01KDESIGNSHOT0000000000002', name: 'usage-390.png' },
  ];
  const item: Record<string, unknown> = {
    ...seeded.items[0],
    id,
    type: 'approval',
    gate: 'design',
    status: 'open',
    urgency: 'normal',
    blocking: false,
    project_id: project.id,
    run_id: null,
    node_id: null,
    account_id: null,
    dedup_key: null,
    default_option: null,
    auto_resolve_at: null,
    answer: null,
    thread: [],
    task_ids: [design!.id, asking!.id],
    title: `Review the design ${design!.key}: Design the registry usage page`,
    context: [
      `A design run finished **${design!.key} Design the registry usage page** and sent it to review.`,
      `Proposal: \`docs/design/proposals/${design!.key}/\` on the run's branch (merged into the merge branch after the run).`,
      '**Approve** to let the implementation start (its dev runs get this design to match); **Request changes** with what to change: the design task goes back to a design run with your text, starting from this proposal.',
      `## Screenshots\n${shots.map((s) => `- [${s.name}](/api/v1/artifacts/${s.id}/content)`).join('\n')}`,
      "## Summary (the run's handoff)\nTwo artboards: filled and empty; open question: show bytes or GB?",
    ].join('\n\n'),
    options: [
      { key: 'approve', label: 'Approve', description: 'The design is done; its implementation may start.' },
      {
        key: 'changes',
        label: 'Request changes',
        description: 'Say what to change: the design goes back to a design run with your text.',
      },
    ],
    created_by: 'run:01KDESIGNRUN00000000000001',
    created_at: at,
    updated_at: at,
  };
  // The screenshots: real PNGs of this page at the two widths.
  await page.goto(`${base()}/`);
  await settle(page);
  const png = await page.screenshot();
  await page.route('**/api/v1/inbox?**', async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const url = new URL(r.request().url());
    // A request the page dropped while navigating (the phone list refetches) is let go.
    const res = await r.fetch().catch(() => null);
    const body = (await res?.json().catch(() => null)) as { items: Record<string, unknown>[] } | null;
    if (!res || !body) return r.abort().catch(() => undefined);
    const type = url.searchParams.get('type');
    const extra = (!type || type === 'approval') && url.searchParams.get('status') === item.status ? [item] : [];
    return r.fulfill({ response: res, json: { ...body, items: [...extra, ...body.items] } });
  });
  await page.route(`**/api/v1/inbox/${id}`, (r) => r.fulfill({ json: item }));
  await page.route(`**/api/v1/tasks/${design!.id}/attachments**`, (r) =>
    r.fulfill({
      json: {
        items: shots.map((s) => ({
          id: s.id,
          project_id: project.id,
          run_id: '01KDESIGNRUN00000000000001',
          task_ids: [design!.id],
          kind: 'screenshot',
          name: s.name,
          mime: 'image/png',
          size: png.length,
          sha256: 'x',
          created_by: 'run:01KDESIGNRUN00000000000001',
          created_at: at,
          expires_at: '2027-01-01T00:00:00.000Z',
        })),
        next_cursor: null,
      },
    }),
  );
  for (const s of shots) {
    await page.route(`**/api/v1/artifacts/${s.id}/content`, (r) => r.fulfill({ body: png, contentType: 'image/png' }));
  }
  const answers: unknown[] = [];
  await page.route(`**/api/v1/inbox/${id}/answer`, async (r) => {
    const body = r.request().postDataJSON() as { option?: string; text?: string };
    answers.push(body);
    Object.assign(item, {
      status: 'resolved',
      answer: { option: body.option ?? null, text: body.text ?? null, by: 'owner', at },
    });
    await r.fulfill({ json: item });
  });

  await page.goto(`${base()}/inbox?item=${id}`);
  await settle(page);
  const screens = page.locator('section:has(> h3:text-is("Screenshots"))');
  await expect(screens.getByRole('button', { name: /^View usage-/ })).toHaveCount(2);
  await expect(screens.locator('img').first()).toHaveJSProperty('complete', true);
  await expect(page.getByText('Approve marks the design done and lets its implementation start')).toBeVisible();
  // The context is rendered Markdown, without the screenshot links the gallery shows (VM-572).
  const context = page.locator('section:has(> h3:text-is("Context"))');
  await expect(context.locator('strong').first()).toBeVisible();
  await expect(context.getByText("Summary (the run's handoff)")).toBeVisible();
  for (const raw of ['**', '## ', '/api/v1/artifacts', 'usage-1280.png']) await expect(context).not.toContainText(raw);
  await check(page, w, info, 'inbox-design-review');
  await screens.getByRole('button', { name: 'View usage-390.png' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await check(page, w, info, 'inbox-design-review-lightbox');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);

  // Request changes needs a text: Answer stays off until there is one.
  const options = page.locator('section:has(> h3:text-is("Options"))');
  await options.getByRole('button', { name: /Request changes/ }).click();
  await expect(page.getByText('What should change?')).toBeVisible();
  const answer = page.getByRole('button', { name: 'Answer', exact: true });
  await expect(answer).toBeDisabled();
  await page.getByPlaceholder(/Describe the changes/).fill('Show bytes, not GB; add the error state.');
  await check(page, w, info, 'inbox-design-review-changes');
  await answer.click();
  await expect.poll(() => answers).toEqual([{ option: 'changes', text: 'Show bytes, not GB; add the error state.' }]);
  expect(w.problems).toEqual([]);
});

test('inbox: design variants side by side — screenshots per variant, Pick one, Request changes to one (VM-504)', async ({
  page,
}, info) => {
  const w = watch(page);
  // A variants review item (stubbed: no design runs in the seed): the design and two variant subtasks.
  const seeded = await api<{ items: Record<string, unknown>[] }>(page, '/inbox?status=open&limit=1');
  const projects = await api<{ items: { id: string; slug: string }[] }>(page, '/projects');
  // A project with three tasks: the design and its two variants.
  let project = projects.items[0]!;
  let picked: { id: string; key: string }[] = [];
  for (const p of projects.items) {
    const list = await api<{ items: { id: string; key: string }[] }>(page, `/projects/${p.id}/tasks?limit=3`);
    if (list.items.length === 3) {
      project = p;
      picked = list.items;
      break;
    }
  }
  const [design, claude, codex] = picked;
  const at = new Date().toISOString();
  const id = '01KDESIGNVARIANTS000000001';
  const variants = [
    {
      name: 'claude',
      task: claude!,
      provider: 'claude',
      model: 'claude-opus-5-5',
      effort: 'high',
      cost: 1.84,
      handoff:
        'Two artboards per state: filled, empty, error, a very long project name and 中文 / العربية labels. Open question: show bytes or GB in the usage column?',
      shots: ['01KDESIGNVSHOT00000000001', '01KDESIGNVSHOT00000000002'],
      run: '01KDESIGNVRUNC000000000001',
    },
    {
      name: 'codex',
      task: codex!,
      provider: 'codex',
      model: 'gpt-6-luna',
      effort: 'high',
      cost: 0.97,
      handoff: 'A denser table with inline bars; the phone layout stacks the bars under each row.',
      shots: ['01KDESIGNVSHOT00000000003', '01KDESIGNVSHOT00000000004'],
      run: '01KDESIGNVRUNX000000000001',
    },
  ];
  const shotName = (v: (typeof variants)[number], i: number) => `${v.name}-${i === 0 ? '1280' : '390'}.png`;
  const item: Record<string, unknown> = {
    ...seeded.items[0],
    id,
    type: 'approval',
    gate: 'design',
    status: 'open',
    urgency: 'normal',
    blocking: false,
    project_id: project.id,
    run_id: null,
    node_id: null,
    account_id: null,
    dedup_key: null,
    default_option: null,
    auto_resolve_at: null,
    answer: null,
    thread: [],
    task_ids: [design!.id, claude!.id, codex!.id],
    title: `Pick a design for ${design!.key}: Design the registry usage page`,
    context: [
      `2 variants of the design **${design!.key} Design the registry usage page** are ready: pick the one to build.`,
      ...variants.map(
        (v) =>
          `## Variant ${v.name} — ${v.task.key}\n\n${v.provider} ${v.model} (${v.effort}) · cost $${v.cost.toFixed(2)} · folder \`docs/design/proposals/${design!.key}/${v.name}/\``,
      ),
    ].join('\n\n'),
    options: [
      ...variants.map((v) => ({ key: `pick:${v.name}`, label: `Pick ${v.name}` })),
      { key: 'changes', label: 'Request changes', description: 'Every variant goes back to its design run.' },
      ...variants.map((v) => ({
        key: `changes:${v.name}`,
        label: `Request changes to ${v.name}`,
        description: `Only variant ${v.name} goes back to its design run with your text; the others wait.`,
      })),
    ],
    created_by: 'run:01KDESIGNRUN00000000000002',
    created_at: at,
    updated_at: at,
  };
  await page.goto(`${base()}/`);
  await settle(page);
  const png = await page.screenshot();
  await page.route('**/api/v1/inbox?**', async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const url = new URL(r.request().url());
    const res = await r.fetch().catch(() => null);
    const body = (await res?.json().catch(() => null)) as { items: Record<string, unknown>[] } | null;
    if (!res || !body) return r.abort().catch(() => undefined);
    const type = url.searchParams.get('type');
    const extra = (!type || type === 'approval') && url.searchParams.get('status') === item.status ? [item] : [];
    return r.fulfill({ response: res, json: { ...body, items: [...extra, ...body.items] } });
  });
  await page.route(`**/api/v1/inbox/${id}`, (r) => r.fulfill({ json: item }));
  for (const v of variants) {
    await page.route(`**/api/v1/tasks/${v.task.id}`, async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      const res = await r.fetch();
      const task = await res.json();
      return r.fulfill({ response: res, json: { ...task, handoff: v.handoff } });
    });
    await page.route(`**/api/v1/tasks/${v.task.id}/attachments**`, (r) =>
      r.fulfill({
        json: {
          items: v.shots.map((sid, i) => ({
            id: sid,
            project_id: project.id,
            run_id: v.run,
            task_ids: [v.task.id],
            kind: 'screenshot',
            name: shotName(v, i),
            mime: 'image/png',
            size: png.length,
            sha256: 'x',
            created_by: `run:${v.run}`,
            created_at: at,
            expires_at: '2027-01-01T00:00:00.000Z',
          })),
          next_cursor: null,
        },
      }),
    );
    for (const sid of v.shots) {
      await page.route(`**/api/v1/artifacts/${sid}/content`, (r) => r.fulfill({ body: png, contentType: 'image/png' }));
    }
  }
  // The variants' runs: the column shows provider, model, effort and cost.
  await page.route('**/api/v1/runs?**', async (r) => {
    const url = new URL(r.request().url());
    const v = variants.find((x) => url.searchParams.get('filter[task_ids]') === x.task.id);
    if (!v) return r.fallback();
    return r.fulfill({
      json: {
        items: [
          {
            id: v.run,
            project_id: project.id,
            mode: 'design',
            status: 'succeeded',
            provider: v.provider,
            model: v.model,
            effort: v.effort,
            task_ids: [v.task.id],
            usage: { input: 1000, output: 500, cache_read: 0, cache_write: 0, cost_usd: v.cost },
            created_at: at,
          },
        ],
        next_cursor: null,
      },
    });
  });
  const answers: unknown[] = [];
  await page.route(`**/api/v1/inbox/${id}/answer`, async (r) => {
    const body = r.request().postDataJSON() as { option?: string; text?: string };
    answers.push(body);
    Object.assign(item, {
      status: 'resolved',
      answer: { option: body.option ?? null, text: body.text ?? null, by: 'owner', at },
    });
    await r.fulfill({ json: item });
  });

  await page.goto(`${base()}/inbox?item=${id}`);
  await settle(page);
  const col = (name: string) => page.getByTestId(`variant-${name}`);
  await expect(page.getByTestId('design-variants').getByRole('heading')).toHaveCount(2);
  await expect(col('claude')).toContainText('claude · claude-opus-5-5 · high');
  await expect(col('codex')).toContainText('codex · gpt-6-luna · high');
  await expect(col('claude')).toContainText('$1.84');
  await expect(col('codex').getByRole('button', { name: /^View codex-/ })).toHaveCount(2);
  await expect(col('codex').locator('img').first()).toHaveJSProperty('complete', true);
  await col('claude').getByText('Summary').click();
  await expect(col('claude')).toContainText('中文 / العربية');
  await expect(page.getByText('Pick makes that variant the design')).toBeVisible();
  // Pick sits in the columns; the option buttons only request changes.
  const options = page.locator('section:has(> h3:text-is("Options"))');
  await expect(options.getByRole('button', { name: /^Pick/ })).toHaveCount(0);
  await check(page, w, info, 'inbox-design-variants');
  await col('codex').getByRole('button', { name: 'View codex-390.png' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await check(page, w, info, 'inbox-design-variants-lightbox');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);

  // Request changes to one variant needs a text first.
  await options.getByRole('button', { name: /Request changes to claude/ }).click();
  await expect(page.getByText('What should change?')).toBeVisible();
  const answer = page.getByRole('button', { name: 'Answer', exact: true });
  await expect(answer).toBeDisabled();
  await page.getByPlaceholder(/Describe the changes/).fill('Larger type in the table.');
  await check(page, w, info, 'inbox-design-variants-changes');
  await options.getByRole('button', { name: /Request changes to claude/ }).click(); // unpick
  // Pick codex answers at once, with the note typed so far.
  await col('codex').getByRole('button', { name: 'Pick codex' }).click();
  await expect.poll(() => answers).toEqual([{ option: 'pick:codex', text: 'Larger type in the table.' }]);
  await expect(col('codex')).toContainText('picked');
  await check(page, w, info, 'inbox-design-variants-picked');
  expect(w.problems).toEqual([]);
});

test('inbox: a Re-login account item offers Re-login with the credential dialog (task 555)', async ({ page }, info) => {
  const w = watch(page);
  const accounts = await api<{ items: { id: string; name: string; secret: string | null }[] }>(page, '/accounts');
  const vault = accounts.items.find((a) => a.secret)!;
  const items = await api<{ items: { id: string; type: string }[] }>(page, '/inbox?status=open');
  // Not a system health item: those get a Mute section of their own (VM-145).
  const target = items.items.find((i) => i.type !== 'health')!.id;
  // Seeded items carry no account: present one as a re-login item of a vault account (only the API shape is mocked).
  await page.route(`**/api/v1/inbox/${target}`, async (r) => {
    const res = await r.fetch();
    const item = await res.json();
    return r.fulfill({
      response: res,
      json: { ...item, title: `Re-login account ${vault.name}`, account_id: vault.id, node_id: null },
    });
  });
  await page.goto(`${base()}/inbox?item=${target}`);
  await settle(page);
  const section = page.locator('section:has(> h3:text-is("Account"))');
  await expect(section).toContainText(`Store a fresh credential for ${vault.name}`);
  await check(page, w, info, 'inbox-relogin');
  await section.getByRole('button', { name: 'Re-login' }).click();
  await expect(page.getByRole('dialog', { name: new RegExp(vault.name) })).toBeVisible();
  await check(page, w, info, 'inbox-relogin-dialog');
});

test('inbox: an owner check shows its steps as a checklist; Failed needs a note, Done answers (VM-139)', async ({
  page,
}, info) => {
  const w = watch(page);
  const items = await api<{ items: { id: string; type: string }[] }>(page, '/inbox?status=open');
  // Not a system health item: those get a Mute section of their own (VM-145).
  const target = items.items.find((i) => i.type !== 'health')!.id;
  const steps = [
    '1. Run `scripts/gitea-it.sh` on the host — it starts a throwaway Gitea, runs the integration test and removes it again; a very long line that has to wrap on a phone without scrolling sideways',
    '2. Відкрийте http://10.0.1.20:3100 і перевірте, що 日本語 і кирилиця читаються',
    '3. Check that the dashboard shows the new node',
  ].join('\n');
  // The build section the master writes for a check from a running run (VM-276).
  const build = [
    '## How to get this build',
    'Not merged yet: the work is on the run branch, pushed 2026-12-01 18:20 UTC.',
    '- `workspace`: branch `vibem/run-01M8RJ0018YGCE6V72JHRQVAS7` at `0123456789ab` (3 commits)',
    '',
    'Test it without touching your checkout — in your clone of each repo:',
    '```sh',
    'git fetch origin vibem/run-01M8RJ0018YGCE6V72JHRQVAS7 && git worktree add --detach /tmp/sh-14-workspace FETCH_HEAD',
    'cd /tmp/sh-14-workspace   # install, then the steps above; afterwards:',
    'git worktree remove /tmp/sh-14-workspace',
    '```',
  ].join('\n');
  const answers: unknown[] = [];
  // Seeded items have no owner check: present one as `wait-owner` writes it (only the API shape is mocked).
  await page.route(`**/api/v1/inbox/${target}`, async (r) => {
    const res = await r.fetch();
    const item = await res.json();
    return r.fulfill({
      response: res,
      json: {
        ...item,
        type: 'owner_task',
        title: 'Owner check needed: SH-14 Gitea integration on the host',
        context: `## Steps for the owner\n${steps}\n\n## Already verified by run:01JDEMO\nUnit tests and the fixtures e2e.\n\n${build}\n\nAnswer **Done** when it works, or **Failed** with what you saw: the task is verified or goes back to ready with your note.`,
        options: [
          { key: 'done', label: 'Done — it works' },
          { key: 'failed', label: 'Failed' },
        ],
        default_option: null,
        status: 'open',
        answer: null,
      },
    });
  });
  await page.route(`**/api/v1/inbox/${target}/answer`, async (r) => {
    answers.push(r.request().postDataJSON());
    await r.fulfill({ json: { ok: true } });
  });
  await page.goto(`${base()}/inbox?item=${target}`);
  await settle(page);
  const list = page.getByRole('list', { name: 'Steps' });
  await expect(list.getByRole('checkbox')).toHaveCount(3);
  await list.getByRole('checkbox').first().check();
  await expect(page.getByText('1 of 3 checked')).toBeVisible();
  await expect(page.getByText('Already verified by')).toBeVisible();
  await expect(page.getByText('Answer **Done**')).toHaveCount(0);
  const buildBlock = page.getByTestId('owner-check-build');
  await expect(buildBlock).toContainText('Not merged yet: the work is on the run branch');
  await expect(buildBlock.locator('pre')).toContainText('git worktree add --detach /tmp/sh-14-workspace FETCH_HEAD');
  await expect(buildBlock).not.toContainText('```');
  // Inline code is code, never raw backticks — in the build section and the steps (VM-315).
  await expect(buildBlock.locator('code', { hasText: 'vibem/run-01M8RJ0018YGCE6V72JHRQVAS7' })).toBeVisible();
  await expect(buildBlock).not.toContainText('`');
  // The repo line is a list item, not a literal '- ' (VM-637).
  await expect(buildBlock.getByRole('listitem').filter({ hasText: 'workspace' })).toBeVisible();
  await expect(buildBlock).not.toContainText('- workspace');
  await expect(list.locator('code', { hasText: 'scripts/gitea-it.sh' })).toBeVisible();
  await expect(list).not.toContainText('`');
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await buildBlock.getByRole('button', { name: 'Copy' }).click();
  await expect(buildBlock.getByRole('button', { name: 'Copied' })).toBeVisible();
  await check(page, w, info, 'inbox-owner-check');
  // Failed without a note asks for one; with a note it answers.
  await page.getByRole('button', { name: 'Failed', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Say what failed' })).toBeVisible();
  expect(answers).toEqual([]);
  await page.getByLabel('What you saw (needed for Failed)').fill('step 1: port 3118 busy');
  await page.getByRole('button', { name: 'Failed', exact: true }).click();
  await expect.poll(() => answers).toEqual([{ option: 'failed', text: 'step 1: port 3118 busy' }]);
  await page.getByRole('button', { name: 'Done — it works' }).click();
  await expect.poll(() => answers.length).toBe(2);
  expect(answers[1]).toEqual({ option: 'done', text: 'step 1: port 3118 busy' });
  await expect(page.getByRole('button', { name: 'Discuss', exact: true })).toBeVisible();
  // Refetches after the answers may still be in the mocked handler when the page closes ("Response has been disposed").
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('inbox: in danger mode an owner check offers Take this check, which hands it to the global controller (VM-460)', async ({
  page,
}, info) => {
  const w = watch(page);
  const items = await api<{ items: { id: string; type: string }[] }>(page, '/inbox?status=open');
  const target = items.items.find((i) => i.type !== 'health')!.id;
  const ownerCheck = {
    type: 'owner_task',
    title: 'Owner check needed: SH-15 Host runtime units — перевірка на хості',
    context:
      '## Steps for the owner\n1. Run `scripts/host-it.sh` on the host (needs sudo -n; units vibem-run-it-*, stopped and reset afterwards)\n\nAnswer **Done** when it works, or **Failed** with what you saw.',
    options: [
      { key: 'done', label: 'Done — it works' },
      { key: 'failed', label: 'Failed' },
    ],
    default_option: null,
    status: 'open',
    answer: null,
  };
  await page.route(`**/api/v1/inbox/${target}`, async (r) => {
    const res = await r.fetch();
    return r.fulfill({ response: res, json: { ...(await res.json()), ...ownerCheck } });
  });
  // Danger mode is shown as on (only the state is mocked: turning it on needs the password, VM-471's test does).
  let danger = false;
  await page.route('**/api/v1/config/danger', async (r) => {
    if (r.request().method() !== 'GET' || !danger) return r.fallback();
    const res = await r.fetch();
    const state = await res.json();
    return r.fulfill({
      response: res,
      json: {
        ...state,
        active: [
          {
            switch: 'danger_mode',
            layer: 'global',
            project_id: null,
            project_name: null,
            until: new Date(Date.now() + 90 * 60_000).toISOString(),
            banner: 'Danger mode: the global controller acts as you on the host',
            node: null,
          },
        ],
      },
    });
  });
  const takes: string[] = [];
  await page.route(`**/api/v1/inbox/${target}/take`, async (r) => {
    takes.push(r.request().method());
    await r.fulfill({ json: { ok: true, run_id: '01JTAKERUN00000000000000000' } });
  });
  // Off: no Take button.
  await page.goto(`${base()}/inbox?item=${target}`);
  await settle(page);
  await expect(page.getByRole('button', { name: 'Discuss', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Take this check' })).toHaveCount(0);
  // On: the button, in danger red, next to Discuss.
  danger = true;
  await page.reload();
  await settle(page);
  const take = page.getByRole('button', { name: 'Take this check' });
  await expect(take).toBeVisible();
  await expect(take).toHaveAttribute('title', /runs the steps on the host and answers with evidence/);
  await check(page, w, info, 'inbox-owner-check-take');
  await take.click();
  await expect.poll(() => takes).toEqual(['POST']);
  await expect(page).toHaveURL(/\/controller$/);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('automations: a webhook signing secret is pasted into the vault, never echoed (VM-82)', async ({ page }, info) => {
  const w = watch(page);
  const bodies: unknown[] = [];
  await page.route('**/api/v1/automations', async (r) => {
    if (r.request().method() !== 'POST') return r.continue();
    bodies.push(r.request().postDataJSON());
    return r.fulfill({ status: 400, json: { error: { code: 'validation_failed', message: 'stopped by the test' } } });
  });
  await page.goto(`${base()}/settings?section=automations`);
  await settle(page);
  await page.getByRole('button', { name: 'Add rule' }).click();
  const dialog = page.getByRole('dialog', { name: 'New rule' });
  await dialog.getByLabel('Name').fill('notify ci');
  await dialog.getByPlaceholder('run.ended, task.updated').fill('run.ended');
  await dialog.locator('label:has-text("Then") select').selectOption('webhook');
  await dialog.getByPlaceholder('https://example.com/hooks/vibemachine').fill('https://hooks.example.test/in');
  await dialog.getByLabel('Signing secret (optional) value').fill('pasted-hmac-0123456789');
  await expect(dialog.getByText('Stored encrypted in the vault for you')).toBeVisible();
  await check(page, w, info, 'automation-webhook-secret');
  await dialog.getByRole('button', { name: 'Add rule' }).click();
  await expect.poll(() => bodies.length).toBe(1);
  expect((bodies[0] as { then: unknown }).then).toEqual({
    kind: 'webhook',
    url: 'https://hooks.example.test/in',
    secret: { value: 'pasted-hmac-0123456789' },
  });
});

test('projects table: names are never cut by their pills, workshop/dormant pills visible, task not cramped (VM-384)', async ({
  page,
}, info) => {
  const w = watch(page);
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/projects`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.reload();
    await settle(page);
    const rows = page.locator('main li[data-row], main ul.divide-y > li');
    expect(await rows.count()).toBeGreaterThan(1);
    // Every name link shows its whole text (the seed's longest, the Cyrillic one, wraps onto two lines at most).
    const names = await page.locator('main ul.divide-y > li a[title]').evaluateAll((els) =>
      els
        .filter((e) => (e as HTMLElement).offsetParent !== null && e.getAttribute('href')?.startsWith('/projects/'))
        .map((e) => {
          // Cut = a line box of the text lies outside the link's box (line-clamp / truncate hide it).
          const el = e as HTMLElement;
          const box = el.getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(el);
          const cut = [...range.getClientRects()].some((r) => r.bottom > box.bottom + 1 || r.right > box.right + 1);
          return { name: el.title, cut };
        }),
    );
    expect(names.length).toBeGreaterThan(1);
    for (const n of names) if (n.name.length < 60) expect(n.cut, `name "${n.name}" cut`).toBe(false);
    const tcl = page.locator('main ul.divide-y > li', { hasText: 'TCL TV cleanup' });
    await expect(tcl.getByText('TCL TV cleanup', { exact: true })).toBeVisible();
    await expect(tcl.getByText('workshop', { exact: true })).toBeVisible();
    await expect(tcl.getByText('dormant', { exact: true })).toBeVisible();
    await check(page, w, info, `projects-names-${theme}`);
  }
  await page.evaluate(() => localStorage.removeItem('vm-theme'));
});

test('interaction: clicking empty space in a Projects row opens the project (task 534)', async ({ page }) => {
  await page.goto(`${base()}/projects`);
  await settle(page);
  const row = page.locator('li[data-row]', { has: page.locator('a[data-row-link][href="/projects/shop"]') });
  await expect(row).toHaveCount(1);
  const box = (await row.boundingBox())!;
  // The far right edge of the row, away from the name link.
  await row.click({ position: { x: box.width - 6, y: box.height / 2 } });
  await expect(page).toHaveURL(/\/projects\/shop(\/|$)/);
});

test('interaction: new project dialog', async ({ page }, info) => {
  const w = watch(page);
  await page.goto(`${base()}/projects`);
  await settle(page);
  await page.getByRole('button', { name: /^new/i }).first().click();
  await page.getByRole('menuitem', { name: /product/i }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await check(page, w, info, 'new-project-dialog');
});

test('interaction: new workshop dialog derives the name (task 331)', async ({ page }, info) => {
  const w = watch(page);
  await page.goto(`${base()}/projects`);
  await settle(page);
  await page.getByRole('button', { name: /^new/i }).first().click();
  await page.getByRole('menuitem', { name: /workshop/i }).click();
  const dialog = page.getByRole('dialog');
  await dialog
    .getByRole('textbox')
    .first()
    .fill('Please tweak the Lenovo tablet: disable the launcher feed. Keep it fast.');
  await expect(dialog.getByLabel('Name')).toHaveValue('Tweak the Lenovo tablet');
  // Attachments go with the first message (task 551).
  await dialog
    .locator('input[type=file]')
    .first()
    .setInputFiles({
      name: 'notes.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('launcher feed: off'),
    });
  await expect(dialog).toContainText('notes.txt');
  await dialog.getByRole('button', { name: 'Add repo' }).click();
  await check(page, w, info, 'new-workshop-dialog');
});

test('interaction: run a runbook asks for its inputs (task 331)', async ({ page }, info) => {
  const w = watch(page);
  await page.goto(`${base()}/projects/tcl-tv-cleanup/runbooks`);
  await settle(page);
  await page
    .getByRole('article', { name: 'Runbook Re-apply debloat' })
    .getByRole('button', { name: 'Run now' })
    .click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('button', { name: 'Run now' })).toBeDisabled();
  await dialog.getByLabel('Input ip').fill('10.0.1.61');
  await expect(dialog.getByRole('button', { name: 'Run now' })).toBeEnabled();
  await check(page, w, info, 'runbook-run-dialog');
});

test('workshop Runs empty state names chat sessions and runbook runs, no scheduler or Run now (VM-394)', async ({
  page,
}, info) => {
  const w = watch(page);
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/projects/tcl-tv-cleanup/runs`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.reload();
    await settle(page);
    const empty = page.locator('section').filter({ has: page.getByRole('heading', { name: 'No runs yet' }) });
    await expect(empty).toContainText('Chat sessions and runbook runs of this workshop appear here.');
    await expect(empty).not.toContainText(/scheduler|Run now/);
    await empty.getByRole('link', { name: 'Open the chat' }).scrollIntoViewIfNeeded();
    await check(page, w, info, `workshop-runs-empty-${theme}`);
  }
  await page.locator('section').getByRole('link', { name: 'Open the chat' }).click();
  await expect(page).toHaveURL(/\/projects\/tcl-tv-cleanup\/chats/);
  expect(w.problems, 'workshop-runs-empty: errors').toEqual([]);
});

test('workshop pages show no scheduler banner; product pages and the dashboard keep it (VM-707)', async ({
  page,
}, info) => {
  const w = watch(page);
  const banner = page.getByRole('status').filter({ hasText: 'Scheduler is off' });
  // The seeded master runs with the scheduler off: a product project and the dashboard say so.
  for (const path of ['/projects/shop', '/']) {
    await page.goto(`${base()}${path}`);
    await settle(page);
    await expect(banner, path).toBeVisible();
    await expect(banner, path).toContainText('runs start only manually (Run now)');
  }
  // A workshop is not scheduled (chat and runbooks): none of its tabs shows the banner.
  for (const tab of ['', '/runs', '/runbooks', '/chats']) {
    await page.goto(`${base()}/projects/tcl-tv-cleanup${tab}`);
    await settle(page);
    await expect(page.getByRole('heading', { name: 'TCL TV cleanup' }).first()).toBeVisible();
    await expect(banner, `workshop${tab || ' chat'}`).toHaveCount(0);
  }
  await check(page, w, info, 'workshop-no-scheduler-banner');
  expect(w.problems, 'workshop-no-scheduler-banner: errors').toEqual([]);
});

test('workshop Chat tab: DESIGN tabs, a composer, the right column with runbooks, repos and summaries (VM-712)', async ({
  page,
}, info) => {
  const w = watch(page);
  const phone = info.project.name === 'phone';
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/projects/tcl-tv-cleanup`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.reload();
    await settle(page);
    // Tabs: Chat · Files · Runbooks · Memory · Terminal · Settings, then More (closed).
    const tabs = page.getByRole('navigation', { name: 'Project sections' });
    await expect(tabs.getByRole('link')).toHaveText(['Chat', 'Files', 'Runbooks', 'Memory', 'Terminal', 'Settings']);
    await expect(tabs.getByRole('link', { name: 'Chat' })).toHaveAttribute('aria-current', 'page');
    const more = tabs.getByRole('button', { name: 'More' });
    await expect(more).toHaveAttribute('aria-expanded', 'false');
    await expect(page.getByRole('navigation', { name: 'More project sections' })).toHaveCount(0);
    // The composer starts a chat directly; the summary strip stays above it.
    await expect(page.getByRole('region', { name: 'Where we left off' })).toBeVisible();
    const composer = page.getByRole('form', { name: 'Start a chat' });
    await expect(composer).toBeVisible();
    await expect(composer).toContainText('Wakes the workshop');
    await expect(composer.getByRole('button', { name: 'Send' })).toBeDisabled();
    // Right column (below the composer on phones).
    const side = page.getByRole('complementary', { name: 'Workshop' });
    const debloat = side.getByRole('listitem', { name: 'Runbook Re-apply debloat' });
    await expect(debloat.getByRole('button', { name: 'Run Re-apply debloat now' })).toBeVisible();
    await expect(debloat.getByRole('radiogroup')).toBeVisible();
    await expect(debloat).toContainText('last run never');
    const firmware = side.getByRole('listitem', { name: 'Runbook Firmware check' });
    await expect(firmware).toContainText('on demand');
    await expect(firmware.getByRole('radiogroup')).toHaveCount(0);
    const reconnect = side.getByRole('listitem', { name: 'Runbook Check ads after reconnect' });
    await expect(reconnect).toContainText('when TCL TV comes online');
    await expect(reconnect.getByRole('radiogroup')).toBeVisible();
    const repo = side.getByRole('listitem', { name: 'Repo uad' });
    await expect(repo).toContainText('tools/uad');
    await expect(repo).toContainText('github.com/0x192/universal-android-debloater');
    await expect(repo).toContainText('read-only');
    await expect(repo).toContainText('fetched when a chat starts');
    await expect(side.getByRole('region', { name: 'Memory · chat summaries' })).toContainText(
      'the ads are back after the update',
    );
    const [c, s] = [await composer.boundingBox(), await side.boundingBox()];
    if (phone) expect(s!.y).toBeGreaterThan(c!.y + c!.height - 1);
    else expect(s!.x).toBeGreaterThan(c!.x + c!.width - 1);
    // No horizontal scrolling and nothing in the column wider than it.
    const overflow = await page.evaluate(() => {
      const aside = document.querySelector('aside[aria-label="Workshop"]')!;
      const box = aside.getBoundingClientRect();
      const wide = [...aside.querySelectorAll('*')].some((el) => el.getBoundingClientRect().right > box.right + 1);
      return { page: document.documentElement.scrollWidth > window.innerWidth, wide };
    });
    expect(overflow).toEqual({ page: false, wide: false });
    await check(page, w, info, `workshop-chat-tab-${theme}`);
  }
  // Run now with inputs asks for them first.
  const side = page.getByRole('complementary', { name: 'Workshop' });
  await side.getByRole('button', { name: 'Run Re-apply debloat now' }).click();
  const dialog = page.getByRole('dialog', { name: 'Run “Re-apply debloat”' });
  await expect(dialog.getByRole('textbox', { name: 'Input ip' })).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  // Options… carries the typed message into New chat.
  const composer = page.getByRole('form', { name: 'Start a chat' });
  await composer.getByRole('textbox').fill('Check the firmware version');
  await expect(composer.getByRole('button', { name: 'Send' })).toBeEnabled();
  await composer.getByRole('button', { name: 'Options…' }).click();
  const newChat = page.getByRole('dialog', { name: 'New chat' });
  await expect(newChat.getByRole('textbox', { name: 'First message' })).toHaveValue('Check the firmware version');
  await newChat.getByRole('button', { name: 'Cancel' }).click();
  // More opens the product tabs; one of them keeps the row open and More marked.
  const tabs = page.getByRole('navigation', { name: 'Project sections' });
  await tabs.getByRole('button', { name: 'More' }).click();
  const moreRow = page.getByRole('navigation', { name: 'More project sections' });
  await expect(moreRow.getByRole('link')).toHaveText([
    'Controller',
    'Board',
    'Runs',
    'Inbox',
    'Repos',
    'Automations',
    'Containers',
  ]);
  await moreRow.getByRole('link', { name: 'Repos' }).click();
  await expect(page).toHaveURL(/\/projects\/tcl-tv-cleanup\/repos$/);
  await expect(
    page.getByRole('navigation', { name: 'More project sections' }).getByRole('link', { name: 'Repos' }),
  ).toHaveAttribute('aria-current', 'page');
  await check(page, w, info, 'workshop-more-repos');
  // Terminal is a tab of its own: the terminal pane without the workbench sub-tabs; Files keeps Browser · Files.
  await tabs.getByRole('link', { name: 'Terminal' }).click();
  await expect(page).toHaveURL(/\/workbench\/terminal$/);
  await expect(tabs.getByRole('link', { name: 'Terminal' })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('navigation', { name: 'Workbench sections' })).toHaveCount(0);
  await tabs.getByRole('link', { name: 'Files' }).click();
  await expect(page.getByRole('navigation', { name: 'Workbench sections' }).getByRole('link')).toHaveText([
    'Browser',
    'Files',
  ]);
  await page.evaluate(() => localStorage.removeItem('vm-theme'));
  expect(w.problems, 'workshop-chat-tab: errors').toEqual([]);
});

test('workshop runbooks: cards size to content, the policy switch only with a schedule (VM-429)', async ({
  page,
}, info) => {
  const w = watch(page);
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/projects/tcl-tv-cleanup/runbooks`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.reload();
    await settle(page);
    const debloat = page.getByRole('article', { name: 'Runbook Re-apply debloat' });
    const firmware = page.getByRole('article', { name: 'Runbook Firmware check' });
    await expect(firmware).toContainText('on demand only');
    await expect(firmware.getByRole('radiogroup')).toHaveCount(0);
    await expect(firmware).not.toContainText('When scheduled');
    await expect(debloat).toContainText('When scheduled');
    // A device trigger (VM-31): shown on the card, and its runs follow the ask | auto switch.
    const reconnect = page.getByRole('article', { name: 'Runbook Check ads after reconnect' });
    await expect(reconnect).toContainText('when TCL TV comes online');
    await expect(reconnect).toContainText('When triggered');
    await expect(reconnect.getByRole('radiogroup')).toBeVisible();
    if (theme === 'light') {
      await reconnect.getByRole('button', { name: 'Edit Check ads after reconnect' }).click();
      const dialog = page.getByRole('dialog');
      const device = dialog.getByRole('textbox', { name: /Run when this device comes online/ });
      await expect(device).toHaveValue('TCL TV');
      // A required input with a trigger: nobody could give its value.
      await dialog.getByRole('button', { name: 'Input' }).click();
      await dialog.getByRole('textbox', { name: 'Input 1 name' }).fill('ip');
      await expect(dialog).toContainText('A device trigger needs a default for every input (ip).');
      await expect(dialog.getByRole('button', { name: 'Save' })).toBeDisabled();
      await settle(page);
      await check(page, w, info, 'workshop-runbook-trigger-dialog');
      await dialog.getByRole('button', { name: 'Cancel' }).click();
    }
    // Side by side on desktop: the short card keeps its own height.
    const [a, b] = [await debloat.boundingBox(), await firmware.boundingBox()];
    if (info.project.name === 'desktop') expect(b!.height).toBeLessThan(a!.height - 20);
    await check(page, w, info, `workshop-runbooks-${theme}`);
  }
  // A product's empty Runbooks tab uses product copy (the example of the TV workshop belongs there only).
  await page.goto(`${base()}/projects/shop/runbooks`);
  await settle(page);
  const empty = page
    .locator('section')
    .filter({ has: page.getByRole('heading', { name: 'No runbooks yet' }) })
    .last();
  await expect(empty).toContainText('Ask the controller');
  await expect(empty).not.toContainText(/TV|in a chat/);
});

test('interaction: command palette (desktop)', async ({ page }, info) => {
  test.skip(info.project.name === 'phone', 'keyboard shortcut is desktop only');
  const w = watch(page);
  await page.goto(`${base()}/`);
  await settle(page);
  await page.keyboard.press('Control+k');
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.type('cart');
  await page.waitForTimeout(600);
  await check(page, w, info, 'command-palette');
});

test('command palette: actions of the open project; Create task opens the form (task 385)', async ({ page }, info) => {
  test.skip(info.project.name === 'phone', 'keyboard shortcut is desktop only');
  const w = watch(page);
  await page.goto(`${base()}/projects/shop/board`);
  await settle(page);
  await page.keyboard.press('Control+k');
  const palette = page.getByRole('dialog', { name: 'Command palette' });
  const actions = palette.getByRole('group', { name: 'Actions' });
  await expect(actions.getByRole('option', { name: /Run now · Shop/ })).toBeVisible();
  await expect(actions.getByRole('option', { name: /Create task in Shop/ })).toBeVisible();
  await check(page, w, info, 'command-palette-actions');
  await actions.getByRole('option', { name: /Create task in Shop/ }).click();
  await expect(page.getByRole('dialog', { name: 'New task' })).toBeVisible();
  await expect(page).not.toHaveURL(/new=1/);
});

test('New task without a title: Title marked invalid, focused and scrolled into view (VM-418)', async ({
  page,
}, info) => {
  const w = watch(page);
  // Shorter than the form at 1280 too (the audit saw it at 800 px height), so Title leaves the screen on submit.
  if (info.project.name === 'desktop') await page.setViewportSize({ width: 1280, height: 700 });
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/projects/shop/board?new=1`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.reload();
    await settle(page);
    const dialog = page.getByRole('dialog', { name: 'New task' });
    const title = dialog.getByRole('textbox', { name: 'Title' });
    await expect(title).toBeFocused();
    await expect(title).not.toHaveAttribute('aria-invalid');
    const create = dialog.getByRole('button', { name: 'Create task' });
    await create.scrollIntoViewIfNeeded();
    await expect(title, `${theme}: Title still on screen before submit`).not.toBeInViewport();
    await create.click();
    await expect(title).toHaveAttribute('aria-invalid', 'true');
    await expect(title).toBeFocused();
    await expect(title).toBeInViewport();
    const error = dialog.getByRole('alert').filter({ hasText: 'The title is required.' });
    await expect(error).toBeVisible();
    await expect(error).toBeInViewport();
    await expect(title).toHaveAccessibleDescription('The title is required.');
    // Red border: the theme's --red, not the plain border colour.
    const colors = await title.evaluate((el) => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--red)';
      document.body.append(probe);
      const red = getComputedStyle(probe).color;
      probe.remove();
      return { border: getComputedStyle(el).borderTopColor, red };
    });
    expect(colors.border, `${theme}: Title border`).toBe(colors.red);
    await check(page, w, info, `new-task-empty-title-${theme}`);
    // Typing clears the mark; nothing was created.
    await title.fill('x');
    await expect(title).not.toHaveAttribute('aria-invalid');
    await expect(error).toHaveCount(0);
  }
});

test('command palette: actions are matched by their verb (task 400)', async ({ page }, info) => {
  test.skip(info.project.name === 'phone', 'keyboard shortcut is desktop only');
  const w = watch(page);
  await page.goto(`${base()}/projects/shop/board`);
  await settle(page);
  const palette = page.getByRole('dialog', { name: 'Command palette' });
  const actions = palette.getByRole('group', { name: 'Actions' });
  await page.keyboard.press('Control+k');
  await page.keyboard.type('pause');
  await expect(actions.getByRole('option', { name: /Pause · Shop/ })).toBeVisible();
  await check(page, w, info, 'command-palette-verb');
  await actions.getByRole('option', { name: /Pause · Shop/ }).click();
  await expect(palette).toBeHidden();
  // Put it back: 'resume' now offers Resume · Shop.
  await page.keyboard.press('Control+k');
  await page.keyboard.type('resume');
  await actions.getByRole('option', { name: /Resume · Shop/ }).click();
  await expect(palette).toBeHidden();
  await page.keyboard.press('Control+k');
  await page.keyboard.type('run now');
  await expect(actions.getByRole('option', { name: /Run now · Shop/ })).toBeVisible();
});

test("command palette: 'history' jumps to History like 'activity' and 'jobs' (VM-1244)", async ({ page }, info) => {
  test.skip(info.project.name === 'phone', 'the palette is desktop only (phones open the Search page)');
  const w = watch(page);
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.reload();
    await settle(page);
    const palette = page.getByRole('dialog', { name: 'Command palette' });
    await page.keyboard.press('Control+k');
    await page.keyboard.type('history');
    const jump = palette.getByRole('group', { name: 'Jump to' });
    await expect(jump.getByRole('option').first()).toContainText('History');
    await expect(jump.getByRole('option').first()).toContainText('page');
    await check(page, w, info, `vm1244-palette-history-${theme}`);
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/activity\/history$/);
  }
  expect(w.problems).toEqual([]);
});

test('project header follows a pause/resume made elsewhere without a reload (task 502)', async ({ page }, info) => {
  test.skip(info.project.name === 'phone', 'live update is viewport-independent');
  const w = watch(page);
  await page.goto(`${base()}/projects/shop/board`);
  await settle(page);
  const header = page.locator('#main');
  await expect(header.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
  try {
    expect((await page.request.post(`${base()}/api/v1/projects/shop/pause`)).ok(), 'pause').toBe(true);
    await expect(header.getByRole('button', { name: 'Resume', exact: true })).toBeVisible({ timeout: loadMs(5000) });
    expect((await page.request.post(`${base()}/api/v1/projects/shop/resume`)).ok(), 'resume').toBe(true);
    await expect(header.getByRole('button', { name: 'Pause', exact: true })).toBeVisible({ timeout: loadMs(5000) });
  } finally {
    await page.request.post(`${base()}/api/v1/projects/shop/resume`);
  }
  expect(w.problems).toEqual([]);
});

test('settings: approvals from notifications — switch, per-channel override, warning (task 488)', async ({
  page,
}, info) => {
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
  await expect(page.getByText('Approvals are answered in VibeMachine only; notifications link to them.')).toBeVisible();
  await check(page, w, info, 'settings-notifications-approvals');
  expect(w.problems).toEqual([]);
});

test('activity: actor and time filters (task 385)', async ({ page }, info) => {
  const w = watch(page);
  await page.goto(`${base()}/activity`);
  await settle(page);
  await page.getByLabel('Actor').selectOption('owner');
  await page.getByLabel('Time range').selectOption('7d');
  await settle(page);
  await expect(page.getByRole('button', { name: 'Clear filters' })).toBeVisible();
  await check(page, w, info, 'activity-filtered');
});

test('activity: config rows link to History with "undo"; job, node, milestone and project rows link too (VM-381)', async ({
  page,
}, info) => {
  const w = watch(page);
  const shop = await api<Item>(page, '/projects/shop');
  const node = (await api<{ items: { id: string }[] }>(page, '/nodes')).items[0]!;
  // Every row under test is added to the real first page: the seeded global config change is 10 min old, and on a
  // busy worker master the tests before this one push it off the first 100 rows (VM-1375).
  await page.route('**/api/v1/activity?**', async (r) => {
    const url = new URL(r.request().url());
    const res = await r.fetch();
    if (url.searchParams.get('cursor') || url.searchParams.get('type') || url.searchParams.get('project')) {
      return r.fulfill({ response: res });
    }
    const body = (await res.json()) as { items: object[]; next_cursor: string | null };
    const ts = new Date().toISOString();
    const ev = (n: number, type: string, summary: string, extra: object) => ({
      id: `01JDVM381EV0000000000000${n}`,
      seq: 1_000_000 + n,
      ts,
      type,
      actor: 'owner',
      project_id: null,
      summary,
      data: {},
      run_id: null,
      task_id: null,
      node_id: null,
      schema_version: 1,
      request_id: null,
      trace_id: null,
      ...extra,
    });
    const added = [
      ev(15, 'config.changed', 'global config changed: schedule.timezone', {
        data: { layer: 'global', paths: ['schedule.timezone'] },
      }),
      ev(10, 'config.changed', 'config of Shop changed: limits.max_parallel_runs', {
        project_id: shop.id,
        data: { layer: 'project', paths: ['limits.max_parallel_runs'] },
      }),
      ev(11, 'job.finished', 'job backup succeeded', { data: { job: { id: 'JOBVM381' } } }),
      ev(12, 'node.status', 'node is unreachable (no heartbeat)', { node_id: node.id, actor: 'system' }),
      ev(13, 'milestone.done', 'milestone M1 done: Checkout', { project_id: shop.id, data: { id: 'MSVM381' } }),
      ev(14, 'project.created', 'project Shop created (shop)', { project_id: shop.id }),
    ];
    return r.fulfill({ json: { ...body, items: [...added, ...body.items] } });
  });
  await page.goto(`${base()}/activity`);
  await settle(page);
  // Tests that ran earlier on this worker's master leave real rows with the same text (project settings saves, the
  // timezone change in History): the injected rows lead the first page, so the first match is the one under test
  // (VM-736: strict mode found 3).
  const row = (text: string) => page.getByRole('listitem').filter({ hasText: text }).first();
  const global = row('global config changed: schedule.timezone');
  await expect(global.getByRole('link', { name: 'undo →' })).toHaveAttribute('href', '/activity/history');
  await expect(row('config of Shop changed').getByRole('link', { name: 'undo →' })).toHaveAttribute(
    'href',
    '/activity/history?entity=project&project=shop',
  );
  await expect(row('job backup succeeded').getByRole('link', { name: 'job →' })).toHaveAttribute(
    'href',
    '/activity/jobs?job=JOBVM381',
  );
  await expect(row('node is unreachable (no heartbeat)').getByRole('link', { name: 'node →' })).toHaveAttribute(
    'href',
    `/nodes/${node.id}`,
  );
  await expect(row('milestone M1 done: Checkout').getByRole('link', { name: 'milestone →' })).toHaveAttribute(
    'href',
    '/projects/shop/milestones?m=MSVM381',
  );
  await expect(row('project Shop created (shop)').getByRole('link', { name: 'project →' })).toHaveAttribute(
    'href',
    '/projects/shop',
  );
  await check(page, w, info, 'activity-contextual-links');
  // The links open History on the right entity.
  await global.getByRole('link', { name: 'undo →' }).click();
  await expect(page).toHaveURL(/\/history$/);
  await expect(page.getByLabel('Entity type')).toHaveValue('config');
  await page.goBack();
  await settle(page);
  await row('config of Shop changed').getByRole('link', { name: 'undo →' }).click();
  await expect(page).toHaveURL(/\/history\?entity=project&project=shop$/);
  await expect(page.getByLabel('Entity type')).toHaveValue('project');
  await expect(page.getByLabel('Project', { exact: true })).toHaveValue('shop');
  await check(page, w, info, 'activity-undo-project-history');
  expect(w.problems).toEqual([]);
});

test('interaction: more menu (phone)', async ({ page }, info) => {
  test.skip(info.project.name !== 'phone', 'the More tab is the phone navigation');
  const w = watch(page);
  await page.goto(`${base()}/more`);
  await check(page, w, info, 'more');
});

test('navigation: Activity, Jobs and History are one entry at the bottom opening one page with three tabs; old links open the right tab (VM-1006)', async ({
  page,
}, info) => {
  const w = watch(page);
  const phone = info.project.name === 'phone';
  const nav = page.getByRole('navigation', { name: 'Main' });
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.reload();
    await settle(page);
    if (phone) {
      // Phones: the entry sits in More.
      await page.goto(`${base()}/more`);
      await settle(page);
      await page.getByRole('link', { name: 'Activity · Jobs · History' }).click();
    } else {
      // Desktop: no separate Activity or Jobs entries; one entry below the main list, above About.
      await expect(nav.getByRole('link', { name: 'Jobs', exact: true })).toHaveCount(0);
      await expect(nav.getByRole('link', { name: 'Activity', exact: true })).toHaveCount(0);
      const entry = nav.getByRole('link', { name: 'Activity · Jobs · History' });
      const about = nav.getByRole('link', { name: /About/ }).first();
      expect((await entry.boundingBox())!.y).toBeLessThan((await about.boundingBox())!.y);
      expect((await entry.boundingBox())!.y).toBeGreaterThan(
        (await nav.getByRole('link', { name: 'Settings', exact: true }).boundingBox())!.y,
      );
      await entry.click();
    }
    await expect(page).toHaveURL(/\/activity$/);
    const tabs = page.getByRole('navigation', { name: 'Activity, jobs and history' });
    await expect(tabs.getByRole('link', { name: 'Activity' })).toHaveAttribute('aria-current', 'page');
    await settle(page);
    await check(page, w, info, `vm1006-activity-${theme}`);
    await tabs.getByRole('link', { name: 'Jobs' }).click();
    await expect(page).toHaveURL(/\/activity\/jobs$/);
    await expect(tabs.getByRole('link', { name: 'Jobs' })).toHaveAttribute('aria-current', 'page');
    await settle(page);
    await check(page, w, info, `vm1006-jobs-${theme}`);
    await tabs.getByRole('link', { name: 'History' }).click();
    await expect(page).toHaveURL(/\/activity\/history$/);
    await settle(page);
    await check(page, w, info, `vm1006-history-${theme}`);
  }
  // Old links keep their filters and item ids.
  const jobs = (await api<{ items: { id: string }[] }>(page, '/jobs?limit=5')).items;
  await page.goto(`${base()}/jobs?job=${jobs[0]!.id}`);
  await expect(page).toHaveURL(new RegExp(`/activity/jobs\\?job=${jobs[0]!.id}$`));
  await expect(
    page.getByRole('navigation', { name: 'Activity, jobs and history' }).getByRole('link', { name: 'Jobs' }),
  ).toHaveAttribute('aria-current', 'page');
  await page.goto(`${base()}/history?entity=project&project=shop`);
  await expect(page).toHaveURL(/\/activity\/history\?entity=project&project=shop$/);
  await page.goto(`${base()}/activity?type=run.ended`);
  await expect(page).toHaveURL(/\/activity\?type=run\.ended$/);
});

test('navigation: one name and one icon per destination — History, the hub icon in More, Dashboard on the tab bar (VM-1245)', async ({
  page,
}, info) => {
  const w = watch(page);
  const phone = info.project.name === 'phone';
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.reload();
    await settle(page);
    // The History tab opens a page titled History; the Activity card carries no second History link.
    await page.goto(`${base()}/activity`);
    await settle(page);
    await expect(page.getByRole('link', { name: 'History & undo' })).toHaveCount(0);
    // The hub tab is the one History link; config rows keep their contextual 'undo →' link there (VM-381).
    await expect(page.locator('main').getByRole('link', { name: 'History', exact: true })).toHaveCount(1);
    await check(page, w, info, `vm1245-activity-${theme}`);
    await page
      .getByRole('navigation', { name: 'Activity, jobs and history' })
      .getByRole('link', { name: 'History' })
      .click();
    await expect(page).toHaveURL(/\/activity\/history$/);
    await expect(page).toHaveTitle(/^History\b/);
    await expect(page.getByText('History & undo', { exact: true })).toHaveCount(0);
    await settle(page);
    await check(page, w, info, `vm1245-history-${theme}`);
    if (phone) {
      // The tab bar names the page Dashboard; More draws the sidebar's Activity icon for the hub.
      const tabs = page.getByRole('navigation', { name: 'Main' });
      await expect(tabs.getByRole('link', { name: 'Dashboard', exact: true })).toBeVisible();
      await expect(tabs.getByRole('link', { name: 'Home', exact: true })).toHaveCount(0);
      await page.goto(`${base()}/more`);
      await settle(page);
      const row = page.getByRole('link', { name: 'Activity · Jobs · History' });
      await expect(row.locator('svg.lucide-activity')).toHaveCount(1);
      await expect(row.locator('svg.lucide-history')).toHaveCount(0);
      await check(page, w, info, `vm1245-more-${theme}`);
    } else {
      const entry = page
        .getByRole('navigation', { name: 'Main' })
        .getByRole('link', { name: 'Activity · Jobs · History' });
      await expect(entry.locator('svg.lucide-activity')).toHaveCount(1);
    }
  }
});

test('sidebar: same width and icon boxes on every page, both states, no layout shift (task 369)', async ({
  page,
}, info) => {
  test.skip(info.project.name === 'phone', 'the sidebar is desktop only');
  const w = watch(page);
  const pages = [
    '/',
    '/inbox',
    '/projects',
    '/projects/shop/board',
    '/projects/shop/runs',
    '/nodes',
    '/accounts',
    '/jobs',
    '/settings',
  ];
  const measure = () =>
    page.evaluate(() => {
      const nav = document.querySelector('nav[aria-label="Main"]') as HTMLElement;
      // The sidebar rows' pin buttons (VM-47) are not nav icons.
      const icons = [...nav.querySelectorAll('svg:not([data-pin-toggle] svg)')].map((s) => {
        const r = s.getBoundingClientRect();
        return `${Math.round(r.width)}x${Math.round(r.height)}`;
      });
      return { width: nav.getBoundingClientRect().width, icons: [...new Set(icons.slice(1))] };
    });
  for (const rail of [false, true]) {
    await page.goto(`${base()}/`);
    await page.evaluate((r) => localStorage.setItem('vm-rail', r ? '1' : '0'), rail);
    let first: { width: number; icons: string[] } | null = null;
    for (const path of pages) {
      // Layout shifts while the page loads (CLS of the whole navigation).
      await page.goto(`${base()}${path}`);
      await page.evaluate(() => {
        const g = window as unknown as { __cls: number; __other: string[] };
        g.__cls = 0;
        g.__other = [];
        new PerformanceObserver((l) => {
          for (const e of l.getEntries() as unknown as {
            value: number;
            hadRecentInput: boolean;
            sources: { node: Node | null }[];
          }[]) {
            if (e.hadRecentInput) continue;
            const inNav = e.sources.some(
              (x) => x.node instanceof Element && !!x.node.closest('nav[aria-label="Main"]'),
            );
            if (inNav) g.__cls += e.value;
            else g.__other.push(e.sources.map((x) => (x.node as Element | null)?.tagName ?? '?').join(','));
          }
        }).observe({ type: 'layout-shift', buffered: true });
      });
      await settle(page);
      const m = await measure();
      expect(m.width, `${path}: sidebar width`).toBe(rail ? 56 : 232);
      expect(m.icons, `${path}: nav icon boxes`).toEqual(['18x18']);
      if (first) expect(m).toEqual(first);
      first = m;
      const cls = await page.evaluate(() => (window as unknown as { __cls: number }).__cls);
      expect(cls, `${path}: sidebar layout shift`).toBe(0);
    }
    mkdirSync(join(SHOTS, info.project.name), { recursive: true });
    await page.screenshot({ path: join(SHOTS, info.project.name, `sidebar-${rail ? 'rail' : 'full'}.png`) });
  }
  expect(w.problems).toEqual([]);
});

test('sidebar: All projects link visible at 1280x800 with many projects (task 397)', async ({ page }, info) => {
  test.skip(info.project.name === 'phone', 'the sidebar is desktop only');
  const w = watch(page);
  await page.setViewportSize({ width: 1280, height: 800 });
  // Seven extra idle projects on top of the seeded ones (list answer only; nothing is created on the master).
  await page.route(/\/api\/v1\/projects\?/, async (r) => {
    const res = await r.fetch();
    const body = (await res.json()) as { items: Record<string, unknown>[] };
    const tpl = body.items[0]!;
    const extra = Array.from({ length: 7 }, (_, i) => ({
      ...tpl,
      id: `01JIDLE00000000000000000${i}X`,
      slug: `idle-${i + 1}`,
      name: `Idle ${i + 1}`,
      status: 'active',
      priority: 50 + i,
    }));
    await r.fulfill({ response: res, json: { ...body, items: [...body.items, ...extra] } });
  });
  await page.goto(`${base()}/`);
  await settle(page);
  const link = page.locator('nav[aria-label="Main"]').getByRole('link', { name: /^All projects \(\d+\)$/ });
  await expect(link).toBeVisible();
  const box = (await link.boundingBox())!;
  const footer = (await page.locator('nav[aria-label="Main"] > div').last().boundingBox())!;
  expect(box.y + box.height, 'All projects link below the list area').toBeLessThanOrEqual(footer.y + 1);
  const scroll = await page.evaluate(() => {
    const ul = document.querySelector('nav[aria-label="Main"] ul') as HTMLElement;
    return ul.scrollHeight - ul.clientHeight;
  });
  expect(scroll, 'sidebar list needs scrolling').toBeLessThanOrEqual(1);
  await check(page, w, info, 'sidebar-many-projects');
});

/** Pinned sidebar projects (task 539): the names in the sidebar's Pinned group, top to bottom. */
const pinnedNames = (page: Page) =>
  page
    .locator('nav[aria-label="Main"] ul[aria-label="Pinned projects"] > li')
    .evaluateAll((els) => els.map((e) => (e as HTMLElement).innerText.split('\n')[0]!.trim()));

async function setPins(page: Page, pinned: string[]): Promise<void> {
  const r = await page.request.patch(`${base()}/api/v1/preferences`, { data: { pinned_projects: pinned } });
  expect(r.ok(), 'PATCH /preferences').toBe(true);
}

const LONG = 'Квартирна бухгалтерія — облік комунальних платежів і лічильників';

test('pins: pin from the header and the list menu, drag + keyboard reorder synced, rail initials (task 539)', async ({
  page,
  browser,
}, info) => {
  test.skip(info.project.name === 'phone', 'the sidebar is desktop only');
  const w = watch(page);
  const before = await api<{ pinned_projects: string[] }>(page, '/preferences');
  try {
    await setPins(page, ['sync-music']);
    await page.goto(`${base()}/projects/shop/board`);
    await settle(page);
    await expect.poll(() => pinnedNames(page)).toEqual(['Sync Music']);
    // Header pin icon.
    await page.locator('#main').getByRole('button', { name: 'Pin project' }).click();
    await expect.poll(() => pinnedNames(page)).toEqual(['Sync Music', 'Shop']);
    await expect(page.locator('#main').getByRole('button', { name: 'Unpin project' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    // Projects list row menu.
    await page.goto(`${base()}/projects`);
    await settle(page);
    await page.getByRole('button', { name: `${LONG} actions` }).click();
    await page.getByRole('menuitem', { name: 'Pin project' }).click();
    await expect.poll(() => pinnedNames(page)).toEqual(['Sync Music', 'Shop', LONG]);
    // Pinned projects lead the list.
    const firstRows = await page
      .locator('#main [data-row] [data-row-link]')
      .evaluateAll((els) => els.slice(0, 3).map((e) => (e as HTMLElement).innerText.trim()));
    expect(firstRows).toEqual(['Sync Music', 'Shop', LONG]);

    // Drag the last pinned project to the top (pointer drag, as on the board).
    const zone = page.locator('nav[aria-label="Main"] ul[aria-label="Pinned projects"]');
    const items = zone.locator('> li');
    const from = (await items.nth(2).boundingBox())!;
    const to = (await items.nth(0).boundingBox())!;
    const saved = page.waitForResponse(
      (r) => r.url().endsWith('/api/v1/preferences') && r.request().method() === 'PATCH',
    );
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2 - 10, { steps: 3 });
    await page.mouse.move(to.x + to.width / 2, to.y + 4, { steps: 8 });
    await expect(page.getByTestId('pin-slot')).toBeVisible();
    mkdirSync(join(SHOTS, info.project.name), { recursive: true });
    await page.screenshot({ path: join(SHOTS, info.project.name, 'pins-dragging.png') });
    await page.mouse.up();
    expect((await saved).ok()).toBe(true);
    await expect.poll(() => pinnedNames(page)).toEqual([LONG, 'Sync Music', 'Shop']);

    // Persists after a reload and in another browser context (stored on the master).
    await page.reload();
    await settle(page);
    await expect.poll(() => pinnedNames(page)).toEqual([LONG, 'Sync Music', 'Shop']);
    const other = await browser.newContext({ storageState: process.env.VIBEM_E2E_STATE! });
    try {
      const p2 = await other.newPage();
      await p2.goto(`${base()}/`);
      await expect.poll(() => pinnedNames(p2)).toEqual([LONG, 'Sync Music', 'Shop']);
    } finally {
      await other.close();
    }

    // Keyboard reorder: Alt+↑ on Shop.
    await zone.getByRole('link', { name: /Shop/ }).focus();
    await page.keyboard.press('Alt+ArrowUp');
    await expect.poll(() => pinnedNames(page)).toEqual([LONG, 'Shop', 'Sync Music']);
    await expect(zone.getByRole('link', { name: /Shop/ })).toBeFocused();

    // Context menu of a sidebar item: Unpin.
    await zone.getByRole('link', { name: /Sync Music/ }).click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Unpin project' }).click();
    await expect.poll(() => pinnedNames(page)).toEqual([LONG, 'Shop']);
    await check(page, w, info, 'pins-sidebar');

    // Collapsed rail: pinned projects as initials with tooltips.
    await page.evaluate(() => localStorage.setItem('vm-rail', '1'));
    await page.reload();
    await settle(page);
    const rail = page.locator('nav[aria-label="Main"] [data-pinned-rail]');
    await expect(rail).toHaveCount(2);
    expect(
      await rail.evaluateAll((els) =>
        els.map((e) => [(e as HTMLElement).innerText.split('\n')[0]!.trim(), e.getAttribute('title')]),
      ),
    ).toEqual([
      ['КБ', LONG],
      ['SH', 'Shop'],
    ]);
    await page.screenshot({ path: join(SHOTS, info.project.name, 'pins-rail.png') });
    // The rail reorders by dragging too (VM-40): Shop to the top.
    const railItems = page.locator('nav[aria-label="Main"] ul[aria-label="Pinned projects"] > li');
    const railUrl = page.url();
    const rf = (await railItems.nth(1).boundingBox())!;
    const rt = (await railItems.nth(0).boundingBox())!;
    const railSaved = page.waitForResponse(
      (r) => r.url().endsWith('/api/v1/preferences') && r.request().method() === 'PATCH',
    );
    await page.mouse.move(rf.x + rf.width / 2, rf.y + rf.height / 2);
    await page.mouse.down();
    await page.mouse.move(rf.x + rf.width / 2, rf.y + rf.height / 2 - 10, { steps: 3 });
    await page.mouse.move(rt.x + rt.width / 2, rt.y + 4, { steps: 8 });
    await expect(page.getByTestId('pin-slot')).toBeVisible();
    await page.screenshot({ path: join(SHOTS, info.project.name, 'pins-rail-dragging.png') });
    await page.mouse.up();
    expect((await railSaved).ok()).toBe(true);
    await expect.poll(() => rail.evaluateAll((els) => els.map((e) => e.getAttribute('title')))).toEqual(['Shop', LONG]);
    expect(page.url(), 'a drag never opens the project').toBe(railUrl);
    await page.evaluate(() => localStorage.setItem('vm-rail', '0'));
  } finally {
    await setPins(page, before.pinned_projects);
  }
  expect(w.problems).toEqual([]);
});

/** Slugs of the sidebar's unpinned project rows, top to bottom. */
const recentSlugs = (page: Page) =>
  page
    .locator('nav[aria-label="Main"] [data-sidebar-project]:not([data-pinned] *)')
    .evaluateAll((els) => els.map((e) => e.getAttribute('data-sidebar-project')!));

test('sidebar: clicking projects never reorders them; pin/unpin from the row button and a long press (VM-47)', async ({
  page,
  browser,
}, info) => {
  test.skip(info.project.name === 'phone', 'the sidebar is desktop only (phone pins via the Projects list menu)');
  const w = watch(page);
  const before = await api<{ pinned_projects: string[] }>(page, '/preferences');
  try {
    await setPins(page, []);
    await page.goto(`${base()}/`);
    await page.evaluate(() => localStorage.removeItem('vm-recent-projects'));
    await page.reload();
    await settle(page);
    const order = await recentSlugs(page);
    expect(order.length, 'sidebar projects').toBeGreaterThanOrEqual(3);
    // Open the last, then the middle, then the first row: nothing moves (the recent order is read once per load).
    for (const slug of [order.at(-1)!, order[1]!, order[0]!]) {
      await page.locator(`nav[aria-label="Main"] [data-sidebar-project="${slug}"] > a`).click();
      await expect(page).toHaveURL(new RegExp(`/projects/${slug}/board`));
      await settle(page);
      expect(await recentSlugs(page), `after opening ${slug}`).toEqual(order);
    }

    // The pin button appears on hover and pins; on the pinned row it unpins.
    const row = page.locator(`nav[aria-label="Main"] [data-sidebar-project="${order[1]}"]`);
    const toggle = row.locator('[data-pin-toggle]');
    await expect(toggle).toBeHidden();
    await row.hover();
    await expect(toggle).toBeVisible();
    mkdirSync(join(SHOTS, info.project.name), { recursive: true });
    await page.screenshot({ path: join(SHOTS, info.project.name, 'sidebar-pin-hover.png') });
    await toggle.click();
    await expect.poll(() => pinnedNames(page)).toHaveLength(1);
    expect(await recentSlugs(page)).not.toContain(order[1]);
    const pinnedRow = page.locator(`nav[aria-label="Main"] [data-pinned] [data-sidebar-project="${order[1]}"]`);
    await pinnedRow.hover();
    await expect(pinnedRow.getByRole('button', { name: /^Unpin / })).toHaveAttribute('aria-pressed', 'true');
    await page.screenshot({ path: join(SHOTS, info.project.name, 'sidebar-unpin-hover.png') });
    await pinnedRow.getByRole('button', { name: /^Unpin / }).click();
    await expect.poll(() => pinnedNames(page)).toEqual([]);
    // A mouse click leaves no pin button on the clicked row; keyboard focus on the row's link shows it.
    await page.mouse.move(900, 700);
    await expect(toggle).toBeHidden();
    await page.keyboard.press('Shift');
    await row.locator('> a').focus();
    await expect(toggle).toBeVisible();
    await check(page, w, info, 'sidebar-pin-button');

    // A touch tablet (the sidebar from 768 px): the pin button is always shown; a long press opens the item menu.
    const tablet = await browser.newContext({
      storageState: process.env.VIBEM_E2E_STATE!,
      viewport: { width: 1024, height: 768 },
      hasTouch: true,
      isMobile: true,
    });
    try {
      const t = await tablet.newPage();
      const tw = watch(t);
      await t.goto(`${base()}/`);
      await t.evaluate(() => localStorage.setItem('vm-rail', '0'));
      await t.reload();
      await settle(t);
      const slug = (await recentSlugs(t))[0]!;
      const trow = t.locator(`nav[aria-label="Main"] [data-sidebar-project="${slug}"]`);
      await expect(trow.locator('[data-pin-toggle]')).toBeVisible();
      const box = (await trow.locator('> a').boundingBox())!;
      const cdp = await tablet.newCDPSession(t);
      const point = [{ x: box.x + 40, y: box.y + box.height / 2 }];
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: point });
      await t.waitForTimeout(700);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await expect(t.getByRole('menuitem', { name: 'Pin project' })).toBeVisible();
      expect(t.url(), 'the long press does not navigate').toBe(`${base()}/`);
      await t.screenshot({ path: join(SHOTS, info.project.name, 'sidebar-tablet-longpress.png') });
      await t.getByRole('menuitem', { name: 'Pin project' }).click();
      await expect.poll(() => pinnedNames(t)).toHaveLength(1);
      await t.screenshot({ path: join(SHOTS, info.project.name, 'sidebar-tablet-pinned.png') });
      // The collapsed rail (the default below 1100 px): a long press on a pinned initial opens Unpin.
      await t.evaluate(() => localStorage.removeItem('vm-rail'));
      await t.reload();
      await settle(t);
      const initial = t.locator('nav[aria-label="Main"] [data-pinned-rail]').first();
      const ib = (await initial.boundingBox())!;
      const ip = [{ x: ib.x + ib.width / 2, y: ib.y + ib.height / 2 }];
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: ip });
      await t.waitForTimeout(700);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await expect(t.getByRole('menuitem', { name: 'Unpin project' })).toBeVisible();
      await t.screenshot({ path: join(SHOTS, info.project.name, 'sidebar-tablet-rail-longpress.png') });
      await t.getByRole('menuitem', { name: 'Unpin project' }).click();
      await expect(t.locator('nav[aria-label="Main"] [data-pinned-rail]')).toHaveCount(0);
      await t.evaluate(() => localStorage.setItem('vm-rail', '0'));
      expect(tw.problems).toEqual([]);
    } finally {
      await tablet.close();
    }
  } finally {
    await setPins(page, before.pinned_projects);
  }
  expect(w.problems).toEqual([]);
});

test('pins: archiving a pinned project drops it from the sidebar (task 539)', async ({ page }, info) => {
  test.skip(info.project.name === 'phone', 'the sidebar is desktop only');
  const w = watch(page);
  const before = await api<{ pinned_projects: string[] }>(page, '/preferences');
  const created = await page.request.post(`${base()}/api/v1/projects`, { data: { name: 'Pin archive probe' } });
  expect(created.ok(), `create project: ${created.status()} ${await created.text()}`).toBe(true);
  const project = (await created.json()) as { id: string; slug: string };
  try {
    await setPins(page, [...before.pinned_projects, project.id]);
    await page.goto(`${base()}/`);
    await settle(page);
    await expect.poll(() => pinnedNames(page)).toContain('Pin archive probe');
    expect((await page.request.post(`${base()}/api/v1/projects/${project.id}/archive`)).ok(), 'archive').toBe(true);
    // The project event refetches the pins: gone without a reload, and after one.
    await expect.poll(() => pinnedNames(page), { timeout: loadMs(8000) }).not.toContain('Pin archive probe');
    await page.reload();
    await settle(page);
    expect(await pinnedNames(page)).not.toContain('Pin archive probe');
    const prefs = await api<{ pinned_projects: string[] }>(page, '/preferences');
    expect(prefs.pinned_projects).not.toContain(project.id);
  } finally {
    await setPins(page, before.pinned_projects);
  }
  expect(w.problems).toEqual([]);
});

test('pins: phone Projects list shows pinned projects first (task 539)', async ({ page }, info) => {
  test.skip(info.project.name !== 'phone', 'phone order');
  const w = watch(page);
  const before = await api<{ pinned_projects: string[] }>(page, '/preferences');
  try {
    await setPins(page, ['tcl-tv-cleanup', 'sync-music']);
    await page.goto(`${base()}/projects`);
    await settle(page);
    const rows = await page
      .locator('#main [data-row] [data-row-link]')
      .evaluateAll((els) => els.slice(0, 2).map((e) => (e as HTMLElement).innerText.trim()));
    expect(rows).toEqual(['TCL TV cleanup', 'Sync Music']);
    await check(page, w, info, 'pins-projects-phone');
  } finally {
    await setPins(page, before.pinned_projects);
  }
});

test('history: revert a global config change and preview an undo (task 381)', async ({ page }, info) => {
  const w = watch(page);
  const get = async () => {
    const r = await page.request.get(`${base()}/api/v1/config`);
    expect(r.ok()).toBe(true);
    return (await r.json()) as { version: number; data: { schedule?: { timezone?: string } } };
  };
  const patch = async (timezone: string | null) => {
    const cur = await get();
    const r = await page.request.patch(`${base()}/api/v1/config`, {
      data: { schedule: { timezone } },
      headers: { 'if-match': `"${cur.version}"` },
    });
    expect(r.ok(), 'PATCH /config').toBe(true);
  };
  const tz = (await get()).data.schedule?.timezone ?? null;
  // Two versions, so the newest one has a predecessor to revert to (the seed writes config without history).
  await patch('Asia/Tokyo');
  await patch('America/Lima');
  try {
    await page.goto(`${base()}/history?entity=config`);
    await settle(page);
    await expect(page.getByLabel('Changes')).toContainText('+ schedule.timezone: "America/Lima"');
    await check(page, w, info, 'history-config-change');
    await page.getByRole('button', { name: /^Revert to v\d+$/ }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Revert' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect.poll(async () => (await get()).data.schedule?.timezone ?? null).toBe('Asia/Tokyo');
    // Undo preview for the owner over the last 10 minutes lists something and applies nothing.
    await page.getByLabel('Range').selectOption('10m');
    await page.getByRole('button', { name: 'Preview' }).click();
    await expect(page.getByText(/^Preview · /)).toBeVisible();
    expect((await get()).data.schedule?.timezone ?? null).toBe('Asia/Tokyo');
    await check(page, w, info, 'history-undo-preview');
  } finally {
    await patch(tz);
  }
});

test('history: a revert that would turn a danger switch back on is refused with the reason inline (VM-603, VM-656)', async ({
  page,
}, info) => {
  const w = watch(page);
  const danger = (on: boolean) =>
    page.request.post(`${base()}/api/v1/config/danger`, {
      data: on
        ? { switch: 'allow_approvals', on: true, password: 'e2e-owner-password', revert_after_minutes: 30 }
        : { switch: 'allow_approvals', on: false },
    });
  expect((await danger(true)).ok(), 'switch on').toBe(true);
  try {
    expect((await danger(false)).ok(), 'switch off').toBe(true);
    await page.goto(`${base()}/history?entity=config`);
    await settle(page);
    // The newest version turned the switch off; reverting to the one before would turn it on.
    await expect(page.getByLabel('Changes')).toContainText('controllers.allow_approvals');
    await page.getByRole('button', { name: /^Revert to v\d+$/ }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Revert' }).click();
    await expect(page.getByText(/danger switches are turned on only with the owner password/)).toBeVisible();
    await expect(page.getByText(/a revert may only turn them off/)).toBeVisible();
    // The dialog closes so the reason is readable, and the raw key keeps its case (VM-656).
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByText(/Controllers\.allow_approvals/)).toHaveCount(0);
    const state = (await (await page.request.get(`${base()}/api/v1/config/danger`)).json()) as {
      active: { switch: string }[];
    };
    expect(state.active.map((a) => a.switch)).not.toContain('allow_approvals');
    await check(page, w, info, 'history-revert-danger-refused');
  } finally {
    await danger(false);
  }
  expect(w.problems).toEqual([]);
});

test('accounts: Today column, 14-day token bars and the + Account dialog (task 393)', async ({ page }, info) => {
  const w = watch(page);
  await page.goto(`${base()}/accounts`);
  await settle(page);
  await expect(page.getByRole('img', { name: /^Daily tokens per account / })).toBeVisible();
  if (info.project.name === 'desktop') await expect(page.getByRole('columnheader', { name: 'Today' })).toBeVisible();
  await check(page, w, info, 'accounts-usage');
  await page.getByRole('button', { name: 'Account', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  // The wizard (task 527): method first; a pasted token is required before Add.
  await dialog.getByRole('button').filter({ hasText: 'Paste a setup token' }).click();
  await dialog.getByLabel('Name').fill('claude-alt');
  await expect(dialog.getByRole('button', { name: 'Add account' })).toBeDisabled();
  await check(page, w, info, 'accounts-add-dialog');
  await dialog.getByRole('button', { name: 'Close' }).last().click();
  await expect(dialog).toHaveCount(0);
});

test('accounts: a limited account shows ok once its reset passed, until HH:MM while inside it (VM-452)', async ({
  page,
}, info) => {
  const w = watch(page);
  // Two accounts the master has not re-read since: one reset an hour ago, one still inside its window.
  await page.route(/\/api\/v1\/accounts(\?.*)?$/, async (r) => {
    const res = await r.fetch();
    const body = (await res.json()) as { items: Record<string, unknown>[] };
    const [first, second] = body.items;
    const at = (ms: number) => new Date(Date.now() + ms).toISOString();
    const items = body.items.map((a) =>
      a === first
        ? { ...a, state: 'limited', limited_until: at(-3_600_000), state_reason: null }
        : a === second
          ? { ...a, state: 'limited', limited_until: at(2 * 3_600_000), state_reason: null }
          : a,
    );
    await r.fulfill({ response: res, json: { ...body, items } });
  });
  await page.goto(`${base()}/accounts`);
  await settle(page);
  await expect(page.getByText('limited', { exact: true }).filter({ visible: true })).toHaveCount(1);
  await expect(page.getByText(/^until (\w{3} )?\d\d?:\d\d( [AP]M)?$/).filter({ visible: true })).toHaveCount(1);
  await check(page, w, info, 'accounts-limit-reset');
  await page.goto(`${base()}/`);
  await settle(page);
  await expect(page.getByText('limited', { exact: true }).filter({ visible: true })).toHaveCount(1);
  await check(page, w, info, 'dashboard-limit-reset');
});

test('accounts: a page left open across a limit reset turns limited into ok without a reload (VM-482)', async ({
  page,
}, info) => {
  const w = watch(page);
  // The first account's limit resets 6 s after the page loads; the master has not re-read it (the mocked list keeps
  // returning the stored `limited`), so only the page's own clock can turn the pill.
  let until: string | null = null;
  await page.route(/\/api\/v1\/accounts(\?.*)?$/, async (r) => {
    const res = await r.fetch();
    const body = (await res.json()) as { items: Record<string, unknown>[] };
    until ??= new Date(Date.now() + 6_000).toISOString();
    const items = body.items.map((a, i) =>
      i === 0
        ? { ...a, state: 'limited', limited_until: until, state_reason: null }
        : // The seed's other limited account would keep its pill: shown ok here, only one account counts.
          a.state === 'limited'
          ? { ...a, state: 'ok', limited_until: null, state_reason: null }
          : a,
    );
    await r.fulfill({ response: res, json: { ...body, items } });
  });
  for (const path of ['/accounts', '/']) {
    until = null;
    await page.goto(`${base()}${path}`);
    await settle(page);
    const limited = page.getByText('limited', { exact: true }).filter({ visible: true });
    await expect(limited).toHaveCount(1);
    await expect(limited).toHaveCount(0, { timeout: loadMs(12_000) });
    await check(page, w, info, `limit-reset-live${path === '/' ? '-dashboard' : ''}`);
  }
});

test('settings: add a secret in the dialog, see it in the table, delete it (task 386)', async ({ page }, info) => {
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
});

test('settings: Basic shows few settings, Advanced the rest, a preset stages its values, help (tasks 547, 548)', async ({
  page,
}, info) => {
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
});

test('settings: the Daily budget switch turns on with a USD amount, saves, and off saves null (task 558)', async ({
  page,
}, info) => {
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
});

test('project settings: grouped settings, a jump to an Advanced key opens Advanced and highlights it (task 550)', async ({
  page,
}, info) => {
  const w = watch(page);
  await page.goto(`${base()}/projects/shop/settings?setting=stall.cooldown_minutes`);
  await settle(page);
  await expect(
    page.getByRole('radiogroup', { name: 'Settings shown' }).getByRole('radio', { name: 'Advanced' }),
  ).toHaveAttribute('aria-checked', 'true');
  const row = page.locator('[data-setting="stall.cooldown_minutes"]');
  await expect(row).toBeInViewport();
  await expect(row).toHaveClass(/vm-flash/);
  await expect(page.getByRole('region', { name: 'How agents work' })).toBeVisible();
  await check(page, w, info, 'project-settings-jump');
});

test("Git providers count only the owner's projects, not the internal global-controller one (VM-421)", async ({
  page,
}, info) => {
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
    const row = page.getByRole('list', { name: 'Git providers' }).getByRole('listitem').filter({ hasText: 'builtin' });
    if (info.project.name === 'phone') await expect(row).toContainText(`Built-in · ${n} projects`);
    else await expect(row.locator('span.text-right')).toHaveText(String(n));
    await check(page, w, info, `settings-git-provider-count-${theme}`);
  }
});

test('settings search: test cadence on the platform and in a project, jump with highlight; project search scoped (task 549, VM-1020)', async ({
  page,
}, info) => {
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
});

test('project settings cosmetics: links blue, delete dialog copy, secret name error, empty memory card (VM-427)', async ({
  page,
}, info) => {
  test.setTimeout(120_000);
  const w = watch(page);
  const shop = await api<Item>(page, '/projects/shop');
  const colorOf = (css: string) =>
    page.evaluate((v) => {
      const probe = document.createElement('span');
      probe.style.color = v;
      document.body.append(probe);
      const c = getComputedStyle(probe).color;
      probe.remove();
      return c;
    }, css);
  // The deletion plan with one live run and memory entries; memory stats of a project without measured runs.
  await page.route(`**/api/v1/projects/${shop.id}/deletion-plan*`, async (route) => {
    const res = await route.fetch();
    const body = (await res.json()) as { db: Record<string, number> };
    await route.fulfill({ response: res, json: { ...body, live_runs: 1, db: { ...body.db, memory: 9 } } });
  });
  await page.route(`**/api/v1/projects/${shop.id}/memory-stats*`, (route) =>
    route.fulfill({
      json: { last: 50, modes: [], overall: null, suggestion: null, reason: '0 of the last 0 ended runs measured' },
    }),
  );
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.goto(`${base()}/projects/shop/settings`);
    await settle(page);
    const blue = await colorOf('var(--blue)');
    // Memory from data without runs: one sentence, no 'last 50 runs', no '0 of the last 0'.
    await expect(page.getByTestId('memory-stats-empty')).toHaveText(
      'No run of this project has measured its peak memory yet; a suggestion needs 5 such runs.',
    );
    await expect(page.getByText('last 50 runs')).toHaveCount(0);
    await expect(page.getByText(/0 of the last 0/)).toHaveCount(0);
    await check(page, w, info, `settings427-general-${theme}`);
    await page.goto(`${base()}/projects/shop/settings?section=danger`);
    await settle(page);
    // Full machine access: the Settings link is a blue link (shown while no node allows it).
    const link = page.getByRole('link', { name: 'Settings', exact: true }).filter({ visible: true });
    for (const l of await link.all()) {
      if ((await l.getAttribute('href')) === '/nodes')
        expect(await l.evaluate((e) => getComputedStyle(e).color)).toBe(blue);
    }
    // Delete dialog: 'memory entries', 'stop it' for one run, the note aligned with the dialog text.
    await page.getByRole('button', { name: /^Delete project/ }).click();
    const dialog = page.getByRole('dialog', { name: /^Delete Shop/ });
    await expect(dialog).toContainText('9 memory entries');
    const live = dialog.getByText('1 run still live — stop it before deleting.');
    await expect(live).toBeVisible();
    const data = dialog.getByRole('heading', { name: 'Data' });
    expect(Math.abs((await live.boundingBox())!.x - (await data.boundingBox())!.x), 'note aligned').toBeLessThan(2);
    await check(page, w, info, `settings427-delete-${theme}`);
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    // Add secret: an invalid name turns the field and the rule red and says why.
    await page.goto(`${base()}/projects/shop/settings?section=secrets`);
    await settle(page);
    await page.getByRole('button', { name: 'Add secret' }).first().click();
    const add = page.getByRole('dialog', { name: 'Add secret' });
    await add.getByLabel('Secret name').fill('my secret with spaces!');
    await add.getByLabel('Secret value').fill('x');
    await expect(add.getByText(/^Not a valid name: Letters, digits/)).toBeVisible();
    await expect(add.getByLabel('Secret name')).toHaveAttribute('aria-invalid', 'true');
    await expect(add.getByRole('button', { name: 'Save secret' })).toBeDisabled();
    await check(page, w, info, `settings427-secret-${theme}`);
    await add.getByLabel('Secret name').fill('GOOD_NAME');
    await expect(add.getByText(/^Not a valid name/)).toHaveCount(0);
    await add.getByRole('button', { name: 'Cancel' }).click();
  }
});

test('memory cosmetics: decision tag not orange, kind chips wrap on phones, short run ids in tags (VM-428)', async ({
  page,
}, info) => {
  const w = watch(page);
  const colorOf = (css: string) =>
    page.evaluate((v) => {
      const probe = document.createElement('span');
      probe.style.color = v;
      document.body.append(probe);
      const c = getComputedStyle(probe).color;
      probe.remove();
      return c;
    }, css);
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.goto(`${base()}/projects/shop/memory`);
    await settle(page);
    const accent = await colorOf('var(--ac)');
    const decision = page.getByText('decision', { exact: true }).filter({ visible: true }).first();
    await expect(decision).toBeVisible();
    expect(await decision.evaluate((e) => getComputedStyle(e).color)).not.toBe(accent);
    // Every kind chip is inside the viewport (they wrap instead of scrolling sideways).
    for (const name of ['All', 'State', 'Decisions', 'Facts', 'Summaries', 'Notes']) {
      await expect(page.getByRole('button', { name: new RegExp(`^${name}`) }).first()).toBeInViewport({ ratio: 1 });
    }
    // Run tags: the short id of the runs list, never the raw lowercase ULID (on run summaries: their chip is off by
    // default since VM-1018).
    await page.getByRole('button', { name: 'Summaries', exact: true }).click();
    await expect(page).toHaveURL(/kinds=state%2Cdecision%2Cfact%2Crun_summary|kinds=state,decision,fact,run_summary/);
    await expect(page.getByText(/#run:[0-9a-z]{26}/)).toHaveCount(0);
    await expect(page.getByText(/#run [0-9a-z]{8}/).first()).toBeVisible();
    await check(page, w, info, `memory428-${theme}`);
  }
});

test('danger mode workspace keys are editable in Settings; the switches stay read-only (VM-561)', async ({
  page,
}, info) => {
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
});

test('run page: the owner’s messages (run.input) show in the transcript (task 552)', async ({ page }, info) => {
  const w = watch(page);
  await page.goto(`${base()}/projects/shop`);
  const runId = await page.evaluate(async () => {
    const r = (await (await fetch('/api/v1/activity?type=run.input&limit=50')).json()) as {
      items: { run_id: string; data: { text: string } }[];
    };
    return r.items.find((e) => e.data.text.startsWith('Rename the CLI flag'))!.run_id;
  });
  await page.goto(`${base()}/projects/shop/runs/${runId}`);
  await settle(page);
  const transcript = page.getByRole('region', { name: 'Transcript' }).or(page.locator('[aria-label="Transcript"]'));
  await expect(transcript.first()).toContainText('Rename the CLI flag --dry to --dry-run');
  // VM-368: owner chat messages are bubbles headed 'owner · HH:mm:ss', not the 'owner · message' steer box.
  await expect(transcript.first()).toContainText(/owner · \d{2}:\d{2}:\d{2}/);
  await expect(transcript.first()).not.toContainText('owner · message');
  await check(page, w, info, 'run-owner-messages');
});

test('interaction: job drawer with log (task 375)', async ({ page }, info) => {
  const w = watch(page);
  await page.goto(`${base()}/jobs`);
  await settle(page);
  // The row (table on desktop, card on the phone), not the kind filter chip of the same name.
  await page
    .locator('tbody button:visible, li > button:visible')
    .filter({ hasText: /^prune/ })
    .first()
    .click();
  await expect(page.locator('[aria-label="Job details"]')).toBeVisible();
  await expect(page.getByText('planning prune of 12 objects')).toBeVisible();
  await check(page, w, info, 'jobs-drawer');
});

test('screen provisioning: machines being added and a plan waiting for approval (task 512)', async ({ page }, info) => {
  const w = watch(page);
  await page.goto(`${base()}/nodes`);
  await settle(page);
  const card = page.locator('section', { hasText: 'Machines being added' });
  await expect(card).toBeVisible();
  await expect(card.getByText('gpu box', { exact: true })).toBeVisible();
  // The whole name shows on the phone too (task 516: it was cut to "g…").
  const name = card.getByText('gpu box', { exact: true });
  expect(await name.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await check(page, w, info, 'nodes-provisioning');
  const sessions = await api<{ items: { id: string; probe_name: string }[] }>(page, '/provisions');
  const gpu = sessions.items.find((s) => s.probe_name === 'gpu box')!;
  await page.goto(`${base()}/nodes/provisions/${gpu.id}`);
  await settle(page);
  await expect(page.getByRole('heading', { name: 'Provisioning gpu box' })).toBeVisible();
  await expect(page.getByText('kernel / drivers').first()).toBeVisible();
  await expect(page.getByText('GeForce RTX 4070')).toBeVisible();
  await check(page, w, info, 'provision-session');
  expect(w.problems).toEqual([]);
});

test('provisioning: the owner answers the agent from the session page (VM-202)', async ({ page }, info) => {
  const w = watch(page);
  const sessions = await api<{ items: { id: string; probe_name: string }[] }>(page, '/provisions');
  const gpu = sessions.items.find((s) => s.probe_name === 'gpu box')!;
  // The seeded session has no agent: give it a seeded run (its transcript loads for real) and catch the message.
  const runs = await api<{ items: { id: string }[] }>(page, '/runs?limit=1');
  const runId = runs.items[0]!.id;
  await page.route(`**/api/v1/provisions/${gpu.id}`, async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    try {
      const res = await r.fetch();
      const body = (await res.json()) as Record<string, unknown>;
      await r.fulfill({ response: res, json: { ...body, status: 'inspecting', run_id: runId } });
    } catch {
      // The poll outlived the test (page closing).
    }
  });
  const sent: unknown[] = [];
  await page.route(`**/api/v1/runs/${runId}/input`, async (r) => {
    sent.push(r.request().postDataJSON());
    await r.fulfill({ status: 200, json: { id: runId } });
  });
  await page.goto(`${base()}/nodes/provisions/${gpu.id}`);
  await settle(page);
  const box = page.getByRole('textbox', { name: 'Message the provisioning agent' });
  await expect(box).toBeVisible();
  await box.fill('Use Docker CE from docker.com — не из пакетов Debian, please.');
  await check(page, w, info, 'provision-message');
  // Enter sends on the desktop; phones (Enter = new line) use the send button.
  if (info.project.name === 'phone') await page.getByRole('button', { name: 'Send to the agent' }).click();
  else await box.press('Enter');
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toEqual({ text: 'Use Docker CE from docker.com — не из пакетов Debian, please.' });
  await expect(box).toHaveValue('');
  expect(w.problems).toEqual([]);
});

test('provisioning: the plan approval in the inbox links its session and messages the agent (VM-205)', async ({
  page,
}, info) => {
  const w = watch(page);
  const sessions = await api<{ items: { id: string; probe_name: string }[] }>(page, '/provisions');
  const gpu = sessions.items.find((s) => s.probe_name === 'gpu box')!;
  const runs = await api<{ items: { id: string }[] }>(page, '/runs?limit=1');
  const runId = runs.items[0]!.id;
  // The seed has no plan card: an open item becomes the plan's confirmation, and the session points at it, its agent
  // running.
  const open = await api<{ items: { id: string }[] }>(page, '/inbox?status=open&limit=1');
  const itemId = open.items[0]!.id;
  await page.route(`**/api/v1/inbox/${itemId}`, async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    try {
      const res = await r.fetch();
      const body = (await res.json()) as Record<string, unknown>;
      await r.fulfill({
        response: res,
        json: {
          ...body,
          type: 'approval',
          gate: 'confirm',
          project_id: null,
          task_ids: [],
          title: 'Approve the provisioning plan for "gpu box"',
          context:
            'Turn gpu-box into a node: Docker, the vibem user, the NVIDIA driver and the node service.\n\n' +
            's1. Install Docker\n   why: Runs need a container runtime.\n   changes: docker.io',
          options: [
            { key: 'approve', label: 'Approve' },
            { key: 'reject', label: 'Reject' },
          ],
        },
      });
    } catch {
      // The poll outlived the test (page closing).
    }
  });
  await page.route('**/api/v1/provisions?*', async (r) => {
    try {
      const res = await r.fetch();
      const body = (await res.json()) as { items: { id: string }[] };
      const items = body.items.map((s) =>
        s.id === gpu.id ? { ...s, status: 'awaiting_approval', run_id: runId, inbox_id: itemId } : s,
      );
      await r.fulfill({ response: res, json: { ...body, items } });
    } catch {
      // The poll outlived the test (page closing).
    }
  });
  const sent: unknown[] = [];
  await page.route(`**/api/v1/runs/${runId}/input`, async (r) => {
    sent.push(r.request().postDataJSON());
    await r.fulfill({ status: 200, json: { id: runId } });
  });
  await page.goto(`${base()}/inbox?item=${itemId}`);
  await settle(page);
  const link = page.getByRole('link', { name: 'Open the session page: gpu box' });
  await expect(link).toBeVisible();
  const box = page.getByRole('textbox', { name: 'Message the provisioning agent' });
  await expect(box).toBeVisible();
  await box.fill('Use Docker CE from docker.com — не из пакетов Debian, please.');
  await check(page, w, info, 'inbox-provision-plan');
  await page.getByRole('button', { name: 'Send to the agent' }).click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toEqual({ text: 'Use Docker CE from docker.com — не из пакетов Debian, please.' });
  // One click to the session page.
  await link.click();
  await expect(page).toHaveURL(new RegExp(`/nodes/provisions/${gpu.id}$`));
  await expect(page.getByRole('heading', { name: 'Provisioning gpu box' })).toBeVisible();
  expect(w.problems).toEqual([]);
});

test('provisioning: Retry a failed step and Reopen a done one, with their dialogs (VM-294)', async ({ page }, info) => {
  const w = watch(page);
  const sessions = await api<{ items: { id: string; probe_name: string }[] }>(page, '/provisions');
  const gpu = sessions.items.find((s) => s.probe_name === 'gpu box')!;
  // The seeded plan waits for approval: show it executing, s1 done, s2 failed with a long note.
  await page.route(`**/api/v1/provisions/${gpu.id}`, async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    try {
      const res = await r.fetch();
      const body = (await res.json()) as { plan: { steps: Record<string, unknown>[] } & Record<string, unknown> };
      const at = new Date().toISOString();
      const steps = body.plan.steps.map((st, i) =>
        i === 0
          ? { ...st, status: 'done', note: 'node container started', finished_at: at }
          : i === 1
            ? {
                ...st,
                status: 'failed',
                approved_at: at,
                note: 'EACCES: permission denied, mkdir /data/runtime — the node container restarts every 10 s (журнал узла)',
                finished_at: at,
              }
            : st,
      );
      await r.fulfill({
        response: res,
        json: { ...body, status: 'executing', plan: { ...body.plan, approved_at: at, approved_by: 'owner', steps } },
      });
    } catch {
      // The poll outlived the test (page closing).
    }
  });
  const retried: string[] = [];
  await page.route(`**/api/v1/provisions/${gpu.id}/steps/*/retry`, async (r) => {
    retried.push(r.request().url().split('/steps/')[1]!.split('/')[0]!);
    await r.fulfill({ status: 200, json: {} });
  });
  await page.goto(`${base()}/nodes/provisions/${gpu.id}`);
  await settle(page);
  await expect(page.getByRole('button', { name: 'Retry step s2' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Reopen step s1' })).toBeVisible();
  await check(page, w, info, 'provision-retry');
  await page.getByRole('button', { name: 'Retry step s2' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('EACCES');
  await check(page, w, info, 'provision-retry-dialog');
  await dialog.getByRole('button', { name: 'Retry step' }).click();
  await expect(dialog).toHaveCount(0);
  await page.getByRole('button', { name: 'Reopen step s1' }).click();
  await expect(page.getByRole('dialog')).toContainText('goes back to approved');
  await check(page, w, info, 'provision-reopen-dialog');
  await page.getByRole('dialog').getByRole('button', { name: 'Reopen step' }).click();
  await expect.poll(() => retried).toEqual(['s2', 's1']);
  expect(w.problems).toEqual([]);
});

test('provisioning: a revised plan shows kept steps dimmed and the new steps to approve (VM-228)', async ({
  page,
}, info) => {
  const w = watch(page);
  const sessions = await api<{ items: { id: string; probe_name: string }[] }>(page, '/provisions');
  const gpu = sessions.items.find((s) => s.probe_name === 'gpu box')!;
  // The seeded plan waits for approval: make it a revision that keeps s1 (done) and s2 (skipped).
  await page.route(`**/api/v1/provisions/${gpu.id}`, async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    try {
      const res = await r.fetch();
      const body = (await res.json()) as { plan: { steps: Record<string, unknown>[] } & Record<string, unknown> };
      const at = new Date().toISOString();
      const steps = body.plan.steps.map((st, i) =>
        i === 0
          ? { ...st, status: 'done', note: 'node container started', finished_at: at }
          : i === 1
            ? { ...st, status: 'skipped', note: 'already present — пропущено' }
            : st,
      );
      await r.fulfill({ response: res, json: { ...body, status: 'awaiting_approval', plan: { ...body.plan, steps } } });
    } catch {
      // The poll outlived the test (page closing).
    }
  });
  await page.goto(`${base()}/nodes/provisions/${gpu.id}`);
  await settle(page);
  await expect(page.getByText('New steps to approve')).toBeVisible();
  const kept = page.getByRole('list', { name: 'Kept steps' }).getByRole('listitem');
  await expect(kept).toHaveCount(2);
  await expect(kept.first()).toContainText('kept');
  expect(Number(await kept.first().evaluate((el) => getComputedStyle(el).opacity))).toBeLessThan(1);
  await expect(page.getByRole('list', { name: 'New steps' }).getByRole('listitem').first()).toBeVisible();
  await check(page, w, info, 'provision-revised');
  await page.getByRole('button', { name: 'Approve revised plan…' }).click();
  await expect(page.getByRole('dialog')).toContainText('Approve the revised plan');
  await check(page, w, info, 'provision-revised-approve');
  expect(w.problems).toEqual([]);
});

test('add node: bootstrap line, the machine shows up, manual join command (task 422)', async ({ page }, info) => {
  const w = watch(page);
  await page.goto(`${base()}/nodes`);
  await settle(page);
  await page.getByRole('button', { name: 'Add node' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('radio', { name: 'Autonomous (recommended)' })).toHaveAttribute('aria-checked', 'true');
  await expect(dialog.getByText('Virtualisation (VT-x / AMD-V)', { exact: false })).toBeVisible();
  await check(page, w, info, 'add-node');
  // Task 522: the name placeholder is not cut at any width.
  const input = dialog.getByLabel('Machine name');
  expect(await input.evaluate((el: HTMLInputElement) => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(await input.evaluate((el: HTMLInputElement) => el.getBoundingClientRect().width)).toBeGreaterThan(150);
  const name = `nuc ${info.project.name}`;
  await dialog.getByLabel('Machine name').fill(name);
  await dialog.getByRole('button', { name: 'Create bootstrap line' }).click();
  const line = dialog.getByLabel('bootstrap line', { exact: true });
  await expect(line).toContainText('| sudo sh');
  const text = (await line.innerText()).trim();
  expect(text).toMatch(/^curl -fsSL http:\/\/\S+:\d+\/bootstrap\/\S+ \| sudo sh$/);
  // Opened over loopback (VM-201): the master picks another address when it knows one, and says so either way.
  await expect(dialog.getByText(/You reached the master over loopback|Only a loopback address/)).toBeVisible();
  await expect(dialog.getByText('Waiting for the machine to run the line…')).toBeVisible();
  // The machine runs the line: its probe registers with the token (it never connects here, so it shows offline).
  const token = /\/bootstrap\/(\S+) /.exec(text)![1]!;
  const reg = await page.request.post(`${base()}/api/v1/probes/register`, {
    data: { token, hello: { proto: 1, version: '0.4.0', hostname: 'nuc', arch: 'amd64', os: 'Debian GNU/Linux 12' } },
  });
  expect(reg.status()).toBe(201);
  await expect(dialog.getByText(name, { exact: true })).toBeVisible({ timeout: loadMs(10_000) });
  await expect(dialog.getByRole('button', { name: 'Start provisioning' })).toBeDisabled();
  await check(page, w, info, 'add-node-machine');
  // Manual: a join token and the Docker command.
  await dialog.getByRole('radio', { name: 'Manual' }).click();
  await dialog.getByRole('button', { name: 'Create join token' }).click();
  const cmd = dialog.getByLabel('join command', { exact: true });
  await expect(cmd).toContainText('docker compose -p vibem-node --profile node up -d --build');
  await expect(cmd).toContainText('VIBEM_JOIN_TOKEN=');
  // VM-408: opened over loopback, the command uses an address the master picked, or says the loopback one cannot work.
  const url = /VIBEM_MASTER_URL=(\S+)/.exec(await cmd.innerText())![1]!;
  const loopback = /^https?:\/\/(localhost|127\.|\[::1\])/.test(url);
  if (new URL(base()).hostname === '127.0.0.1' || loopback)
    await expect(dialog.getByText(/You reached the master over loopback|Only a loopback address/)).toBeVisible();
  await check(page, w, info, 'add-node-manual');
  await dialog.getByRole('button', { name: 'Close', exact: true }).last().click();
  await expect(dialog).toHaveCount(0);
  expect(w.problems).toEqual([]);
});

/** True when the text `needle` inside `el` renders on one line (not split by a wrap). */
async function onOneLine(page: Page, selector: string, needle: string): Promise<boolean> {
  return page
    .locator(selector)
    .first()
    .evaluate((el, n) => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let t = walker.nextNode(); t; t = walker.nextNode()) {
        const at = (t.textContent ?? '').indexOf(n);
        if (at < 0) continue;
        const range = document.createRange();
        range.setStart(t, at);
        range.setEnd(t, at + n.length);
        const tops = new Set([...range.getClientRects()].map((r) => Math.round(r.top)));
        return tops.size === 1;
      }
      return false;
    }, needle);
}

test('nodes list, Add node and Remove node dialogs: cosmetics at every width and theme (VM-703)', async ({
  page,
}, info) => {
  test.setTimeout(180_000);
  const w = watch(page);
  const phone = info.project.name === 'phone';
  let empty = false;
  await page.route('**/api/v1/nodes?*', async (r) => {
    if (!empty || r.request().method() !== 'GET') return r.fallback();
    const res = await r.fetch();
    const body = (await res.json()) as { items: unknown[] };
    await r.fulfill({ response: res, json: { ...body, items: [] } });
  });
  const nodes = await api<{ items: { id: string; name: string }[] }>(page, '/nodes');
  const widths = phone ? [390] : [1280, 1920];
  for (const theme of ['light', 'dark'] as const) {
    for (const width of widths) {
      const tag = `vm703-${theme}${width === 1920 ? '-1920' : ''}`;
      if (!phone) await page.setViewportSize({ width, height: 900 });
      empty = false;
      await page.goto(`${base()}/nodes`);
      await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
      await page.reload();
      await settle(page);
      // Machines being added: "Open" is a link colour (--blue), the pills sit next to the name, not ~550 px away.
      const card = page.locator('section', { hasText: 'Machines being added' });
      const open = card.getByText('Open', { exact: true }).first();
      await expect(open).toBeVisible();
      const [openColor, blue] = await open.evaluate((el) => {
        const probe = document.createElement('span');
        probe.style.color = 'var(--blue)';
        el.parentElement!.appendChild(probe);
        const c = getComputedStyle(probe).color;
        probe.remove();
        return [getComputedStyle(el).color, c];
      });
      expect(openColor, `${tag}: Open link colour`).toBe(blue);
      const row = card.locator('li').filter({ has: page.getByRole('link', { name: /Provisioning session of/ }) });
      const nameBox = (await row.first().locator('div').first().boundingBox())!;
      const linkBox = (await row.first().getByRole('link').boundingBox())!;
      if (!phone) expect(linkBox.x - nameBox.x, `${tag}: pills far from the name`).toBeLessThanOrEqual(24 * 16 + 16);
      // Phone: the cluster summary takes the whole row; the buttons go below it.
      const summary = page.getByLabel('Cluster summary');
      const main = (await page.locator('#main').boundingBox())!;
      const sBox = (await summary.boundingBox())!;
      if (phone) expect(sBox.width, `${tag}: summary squeezed`).toBeGreaterThan(main.width - 64);
      await check(page, w, info, `${tag}-nodes`);

      // Add node: plain bullets, a mono docs path, no jump between the methods.
      await page.getByRole('button', { name: 'Add node' }).first().click();
      const dialog = page.getByRole('dialog');
      await expect(dialog.getByRole('list', { name: 'Owner steps' })).toBeVisible();
      await expect(dialog).not.toContainText('☐');
      expect(
        await dialog.getByRole('list', { name: 'Owner steps' }).evaluate((el) => getComputedStyle(el).listStyleType),
      ).toBe('disc');
      const top = (await dialog.boundingBox())!.y;
      await check(page, w, info, `${tag}-add-node`);
      await dialog.getByRole('radio', { name: 'Manual' }).click();
      await expect(dialog.getByRole('button', { name: 'Create join token' })).toBeVisible();
      expect(Math.abs((await dialog.boundingBox())!.y - top), `${tag}: dialog jumped`).toBeLessThanOrEqual(1);
      const docs = dialog.getByText('docs/INSTALL-NODE.md', { exact: true }).first();
      expect(await docs.evaluate((el) => getComputedStyle(el).fontFamily)).toMatch(/mono/i);
      await dialog.getByRole('radio', { name: 'Autonomous (recommended)' }).click();
      expect(Math.abs((await dialog.boundingBox())!.y - top), `${tag}: dialog jumped back`).toBeLessThanOrEqual(1);
      await dialog.getByRole('radio', { name: 'Manual' }).click();
      await dialog.getByRole('button', { name: 'Create join token' }).click();
      const cmd = dialog.getByLabel('join command', { exact: true });
      await expect(cmd).toContainText('VIBEM_JOIN_TOKEN=');
      // One variable per line, never split inside a name.
      for (const name of [
        'VIBEM_MASTER_URL',
        'VIBEM_JOIN_TOKEN',
        'VIBEM_JOIN_CA_SHA256',
        'docker compose -p vibem-node',
      ])
        if ((await cmd.innerText()).includes(name))
          expect(await onOneLine(page, '[role=dialog] pre[aria-label="join command"]', name), `${tag}: ${name}`).toBe(
            true,
          );
      // Sentence case: a loopback note starts with a capital letter.
      const note = dialog.getByText(/reached the master over loopback|loopback address of the master/i);
      if ((await note.count()) > 0) expect(await note.first().innerText()).toMatch(/^[A-Z]/);
      await check(page, w, info, `${tag}-add-node-manual`);
      await dialog.getByRole('button', { name: 'Close', exact: true }).last().click();
      await expect(dialog).toHaveCount(0);

      // Empty Nodes: a full-width empty state with Add node inside it.
      empty = true;
      await page.reload();
      await settle(page);
      const box = page.locator('section', { hasText: 'No node has joined yet' }).last();
      await expect(box.getByRole('button', { name: 'Add node' })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Add node' })).toHaveCount(1);
      const tokens = page.locator('section', { hasText: 'Join tokens' }).last();
      const eBox = (await box.boundingBox())!;
      const tBox = (await tokens.boundingBox())!;
      expect(Math.abs(eBox.width - tBox.width), `${tag}: empty state narrower than the cards`).toBeLessThanOrEqual(2);
      await check(page, w, info, `${tag}-nodes-empty`);
      empty = false;

      // Remove node: the compose project name is not split.
      await page.goto(`${base()}/nodes/${nodes.items[0]!.id}`);
      await settle(page);
      await page.getByRole('button', { name: 'Remove node…' }).click();
      await expect(dialog).toContainText('The machine keeps its data');
      expect(
        await onOneLine(page, '[role=dialog]', 'docker compose -p vibem-node down'),
        `${tag}: compose command split`,
      ).toBe(true);
      await check(page, w, info, `${tag}-node-remove`);
      await dialog.getByRole('button', { name: 'Cancel' }).click();
    }
  }
  expect(w.problems).toEqual([]);
});

test('nodes: join tokens — empty, a long non-Latin name, revoke with a confirmation (VM-186)', async ({
  page,
}, info) => {
  const w = watch(page);
  // Start from none (other tests create some); the secret never shows on the page.
  const before = await api<{ items: { id: string }[] }>(page, '/tokens?filter[scope][eq]=join&limit=500');
  for (const t of before.items) expect((await page.request.delete(`${base()}/api/v1/tokens/${t.id}`)).ok()).toBe(true);
  await page.goto(`${base()}/nodes`);
  await settle(page);
  await expect(page.getByText('No unused join tokens.', { exact: false })).toBeVisible();
  await check(page, w, info, 'nodes-join-tokens-empty');
  const name = `garage nuc ${info.project.name} — запасной узел в мастерской на втором этаже`;
  const created = await page.request.post(`${base()}/api/v1/nodes/tokens`, { data: { name } });
  expect(created.ok()).toBe(true);
  const secret = ((await created.json()) as { secret: string }).secret;
  await page.reload();
  await settle(page);
  const list = page.getByRole('list', { name: 'Join tokens' });
  await expect(list.getByText(name)).toBeVisible();
  await expect(list).toContainText('expires in');
  expect(await page.locator('body').innerText()).not.toContain(secret);
  await list.scrollIntoViewIfNeeded();
  await check(page, w, info, 'nodes-join-tokens');
  await list.getByRole('button', { name: `Revoke ${name}` }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('cannot join with this token any more');
  await check(page, w, info, 'nodes-join-tokens-revoke');
  await dialog.getByRole('button', { name: 'Revoke', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText('No unused join tokens.', { exact: false })).toBeVisible();
  expect((await api<{ items: unknown[] }>(page, '/tokens?filter[scope][eq]=join&limit=500')).items).toEqual([]);
});

test('provisioning: the agent state pill on the session page and in Machines being added (VM-185)', async ({
  page,
}, info) => {
  const w = watch(page);
  const sessions = await api<{ items: { id: string; probe_name: string }[] }>(page, '/provisions');
  const target = sessions.items.find((x) => x.probe_name === 'gpu box')!;
  // The seed has no agent runs: the master's answer gets one waiting for the owner (list) and working (detail).
  const withAgent = (state: string) => async (r: Route) => {
    if (r.request().method() !== 'GET') return r.fallback();
    try {
      const res = await r.fetch();
      const body = (await res.json()) as { items?: Record<string, unknown>[] } & Record<string, unknown>;
      const set = (x: Record<string, unknown>) =>
        x.id === target.id ? { ...x, agent: { state, run_status: 'running' } } : x;
      await r.fulfill({ response: res, json: body.items ? { ...body, items: body.items.map(set) } : set(body) });
    } catch {
      // The poll outlived the test (page closing).
    }
  };
  await page.route('**/api/v1/provisions?**', withAgent('waiting'));
  await page.route('**/api/v1/provisions', withAgent('waiting'));
  await page.route(`**/api/v1/provisions/${target.id}`, withAgent('working'));
  await page.goto(`${base()}/nodes`);
  await settle(page);
  const row = page.getByRole('link', { name: 'Provisioning session of gpu box' });
  await expect(row.getByText('Agent waiting', { exact: true })).toBeVisible();
  await row.scrollIntoViewIfNeeded();
  await check(page, w, info, 'provision-agent-waiting');
  await page.goto(`${base()}/nodes/provisions/${target.id}`);
  await settle(page);
  await expect(page.getByTestId('agent-state')).toHaveText('Agent working');
  await check(page, w, info, 'provision-agent-working');
});

test('node detail: Remove node… — confirmed by name, a refusal shows its reason (VM-274)', async ({ page }, info) => {
  const w = watch(page);
  const nodes = await api<{ items: { id: string; name: string }[] }>(page, '/nodes');
  const node = nodes.items[0]!;
  // The seeded node stays: the master answers the removal with the busy refusal here (the CLI e2e removes for real).
  await page.route(`**/api/v1/nodes/${node.id}`, async (r) => {
    // Idle as the page last saw it; a run started since makes the master refuse (the race this test shows).
    if (r.request().method() === 'GET') return idleNodeGet(r);
    if (r.request().method() !== 'DELETE') return r.fallback();
    await r.fulfill({
      status: 409,
      json: {
        error: {
          code: 'conflict',
          message: `node ${node.name} has 1 active run(s): 01M8RUN0000000000000000001 — stop them or drain the node first`,
          details: { reason: 'node_busy' },
        },
      },
    });
  });
  await page.goto(`${base()}/nodes/${node.id}`);
  await settle(page);
  await page.getByRole('button', { name: 'Remove node…' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('The machine keeps its data');
  const confirm = dialog.getByRole('button', { name: 'Remove node', exact: true });
  await expect(confirm).toBeDisabled();
  await dialog.getByLabel('Node name to confirm').fill('not-it');
  await expect(confirm).toBeDisabled();
  await dialog.getByLabel('Node name to confirm').fill(node.name);
  await expect(confirm).toBeEnabled();
  await check(page, w, info, 'node-remove-dialog');
  await confirm.click();
  await expect(dialog).toContainText('stop them or drain the node first');
  await check(page, w, info, 'node-remove-refused');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toHaveCount(0);
});

test('node detail: Remove node… on an online node with active runs names them and stays disabled (VM-610)', async ({
  page,
}, info) => {
  const w = watch(page);
  const nodes = await api<{ items: { id: string; name: string }[] }>(page, '/nodes');
  const node = nodes.items[0]!;
  const deletes: string[] = [];
  await page.route(`**/api/v1/nodes/${node.id}`, async (r) => {
    if (r.request().method() === 'DELETE') {
      deletes.push(r.request().url());
      return r.fulfill({ status: 500, json: { error: { code: 'internal', message: 'must not be asked' } } });
    }
    if (r.request().method() !== 'GET') return r.fallback();
    const res = await r.fetch();
    const n = freshNode((await res.json()) as Record<string, unknown>) as { runs_resources: Record<string, unknown> };
    await r.fulfill({
      response: res,
      json: { ...n, status: 'ready', runs_resources: { ...n.runs_resources, active_runs: 2, work_runs: 2 } },
    });
  });
  await page.goto(`${base()}/nodes/${node.id}`);
  await settle(page);
  await page.getByRole('button', { name: 'Remove node…' }).click();
  const dialog = page.getByRole('dialog');
  const reason = dialog.getByRole('alert');
  await expect(reason).toContainText(`${node.name} has 2 runs active`);
  await expect(reason).toContainText('Drain it');
  await dialog.getByLabel('Node name to confirm').fill(node.name);
  const confirm = dialog.getByRole('button', { name: 'Remove node', exact: true });
  await expect(confirm).toBeDisabled();
  await check(page, w, info, 'node-remove-busy');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toHaveCount(0);
  expect(deletes).toEqual([]);
});

test('node detail: a removed node is not asked for again (no 404 after Remove node, VM-281)', async ({
  page,
}, info) => {
  const w = watch(page);
  const nodes = await api<{ items: { id: string; name: string }[] }>(page, '/nodes');
  const node = nodes.items[0]!;
  // The seeded node stays: the removal is stubbed, and from then on the master would answer 404 for it.
  let removed = false;
  const after: string[] = [];
  await page.route(new RegExp(`/api/v1/nodes/${node.id}(/[^?]*)?(\\?.*)?$`), async (r) => {
    const method = r.request().method();
    if (method === 'DELETE') {
      removed = true;
      return r.fulfill({ status: 200, json: { id: node.id, name: node.name, removed: true, wiped: false, notes: [] } });
    }
    if (!removed) {
      const path = new URL(r.request().url()).pathname;
      return method === 'GET' && path.endsWith(`/nodes/${node.id}`) ? idleNodeGet(r) : r.fallback();
    }
    after.push(`${method} ${new URL(r.request().url()).pathname}`);
    return r.fulfill({ status: 404, json: { error: { code: 'not_found', message: `node ${node.id} not found` } } });
  });
  const notFound: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error' && m.text().includes('404')) notFound.push(m.text());
  });
  await page.goto(`${base()}/nodes/${node.id}`);
  await settle(page);
  await page.getByRole('button', { name: 'Remove node…' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Node name to confirm').fill(node.name);
  await dialog.getByRole('button', { name: 'Remove node', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`${base()}/nodes/?$`));
  await settle(page);
  // The list refresh and the node.removed live event come and go: still nothing asked about the removed node.
  await page.waitForTimeout(1500);
  expect(after).toEqual([]);
  expect(notFound).toEqual([]);
  await check(page, w, info, 'node-removed-list');
});

/** The seeded node with a heartbeat of now and without the offline problem (it gets no real heartbeats). */
const freshNode = (n: Record<string, unknown>): Record<string, unknown> => {
  const hb = n.last_heartbeat as Record<string, unknown> | null | undefined;
  // A stale node keeps an owner cordon as unreachable + cordon_reason (VM-557): fresh, it is cordoned again.
  const status = n.status === 'unreachable' ? (n.cordon_reason ? 'cordoned' : 'ready') : n.status;
  const problems = (n.problems as { code: string }[] | undefined)?.filter((p) => p.code !== 'unreachable');
  return { ...n, status, problems, last_heartbeat: hb ? { ...hb, at: new Date().toISOString() } : hb };
};

/**
 * The node page's GET of the seeded node answered as an idle node (no active runs): Remove is offered then (VM-610:
 * an online node with active runs gets a disabled Remove), for the dialog tests that stub the removal itself.
 */
test('node header, Overview and Runs tab: cosmetics online, unreachable, long name, active runs (VM-704)', async ({
  page,
}, info) => {
  test.setTimeout(240_000);
  const w = watch(page);
  const phone = info.project.name === 'phone';
  const node = (await api<{ items: { id: string; name: string }[] }>(page, '/nodes')).items[0]!;
  const LONG = 'build-server-in-the-basement-next-to-the-washing-machine-0123';
  let variant: 'online' | 'unreachable' | 'long' = 'online';
  await page.route(`**/api/v1/nodes/${node.id}`, async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const res = await r.fetch();
    const n = (await res.json()) as { last_heartbeat: { at: string } | null; status: string; name: string };
    const hb = n.last_heartbeat ? { ...n.last_heartbeat, at: new Date().toISOString() } : null;
    await r.fulfill({
      response: res,
      json:
        variant === 'unreachable'
          ? { ...n, status: 'unreachable' }
          : {
              ...n,
              status: 'ready',
              cordon_reason: null,
              last_heartbeat: hb,
              ...(variant === 'long' ? { name: LONG } : {}),
            },
    });
  });
  const widths = phone ? [390] : [1280, 1920];
  for (const theme of ['light', 'dark'] as const) {
    for (const width of widths) {
      const tag = `vm704-${theme}${width === 1920 ? '-1920' : ''}`;
      if (!phone) await page.setViewportSize({ width, height: 900 });
      variant = 'online';
      await page.goto(`${base()}/nodes/${node.id}`);
      await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
      await page.reload();
      await settle(page);
      // One track length for the bars of the Live card.
      const live = page.locator('section', { has: page.getByRole('heading', { name: 'Live', exact: true }) });
      const bars = await live.getByRole('meter').evaluateAll((els) => els.map((e) => e.getBoundingClientRect().width));
      expect(bars.length, `${tag}: meters`).toBe(3);
      expect(Math.max(...bars) - Math.min(...bars), `${tag}: bar lengths ${bars.join(', ')}`).toBeLessThanOrEqual(1);
      // Tile sub lines are never cut.
      const tiles = page.getByTestId('node-tiles');
      const cut = await tiles
        .locator('span.text-tx2')
        .evaluateAll((els) =>
          els
            .filter((e) => e.scrollHeight > e.clientHeight + 1 || e.scrollWidth > e.clientWidth + 1)
            .map((e) => e.textContent),
        );
      expect(cut, `${tag}: cut tile lines`).toEqual([]);
      // RAM: the header chip's total is the Live card's total.
      const liveRam = (
        await live.getByRole('meter', { name: 'RAM' }).locator('xpath=following-sibling::span').innerText()
      ).trim();
      const total = /\/(.+)$/.exec(liveRam)?.[1];
      if (total)
        await expect(
          page.locator('h1').locator('xpath=ancestor::section[1]').getByText(total, { exact: true }).first(),
        ).toBeVisible();
      // Phone header: name, facts, then the actions — the facts are not split by the buttons.
      const facts = (await page.getByTestId('node-facts').boundingBox())!;
      const remove = (await page.getByRole('button', { name: 'Remove node…' }).boundingBox())!;
      if (phone)
        expect(remove.y, `${tag}: actions inside the facts`).toBeGreaterThanOrEqual(facts.y + facts.height - 1);
      // Active runs: mode pill, short id like the runs list, one dash.
      const runs = page.locator('section', { has: page.getByRole('heading', { name: 'Active runs' }) });
      const rows = runs.locator('li');
      if ((await rows.count()) > 0) {
        const text = await rows.first().innerText();
        expect(text, `${tag}: run row`).toMatch(/\b(dev|test|merge|controller|chat|terminal|research|design)\b/);
        expect(text).toMatch(/run [0-9a-z]{8}/);
        // The usage line (cpu / mem / disk) uses one dash for "no value".
        const usage = await rows.locator('div.font-mono').allInnerTexts();
        expect(usage.join('\n'), `${tag}: mixed dashes`).not.toContain('—');
      }
      // Pending updates: a version never breaks inside itself (when it fits a line).
      const updates = page.locator('section', { has: page.getByRole('heading', { name: 'Pending updates' }) });
      if ((await updates.count()) > 0) {
        const split = await updates.locator('li span.font-mono span').evaluateAll((els) =>
          els
            .filter((e) => {
              const r = document.createRange();
              r.selectNodeContents(e);
              const tops = new Set([...r.getClientRects()].map((x) => Math.round(x.top)));
              return tops.size > 1 && e.scrollWidth <= (e.parentElement?.clientWidth ?? 0);
            })
            .map((e) => e.textContent),
        );
        expect(split, `${tag}: versions broken`).toEqual([]);
      }
      await check(page, w, info, `${tag}-overview`);
      await page.goto(`${base()}/nodes/${node.id}/runs`);
      await settle(page);
      await check(page, w, info, `${tag}-runs`);

      // Unreachable: one word for the state on the page.
      variant = 'unreachable';
      await page.goto(`${base()}/nodes/${node.id}`);
      await settle(page);
      await expect(tiles.getByText('unreachable', { exact: true })).toBeVisible();
      await expect(tiles.getByText('offline', { exact: true })).toHaveCount(0);
      await check(page, w, info, `${tag}-unreachable`);

      // A long name wraps on the phone (no cut) and has a title.
      variant = 'long';
      await page.reload();
      await settle(page);
      const h1 = page.locator('h1', { hasText: LONG });
      await expect(h1).toHaveAttribute('title', LONG);
      if (phone) expect(await h1.evaluate((e) => e.scrollWidth <= e.clientWidth + 1)).toBe(true);
      await check(page, w, info, `${tag}-long-name`);
    }
  }
  expect(w.problems).toEqual([]);
});

test('node System, Devices and Resources tabs: cosmetics at every width and theme (VM-705)', async ({ page }, info) => {
  test.setTimeout(240_000);
  const w = watch(page);
  const phone = info.project.name === 'phone';
  const node = (await api<{ items: { id: string }[] }>(page, '/nodes')).items[0]!;
  const widths = phone ? [390] : [1280, 1920];
  for (const theme of ['light', 'dark'] as const) {
    for (const width of widths) {
      const tag = `vm705-${theme}${width === 1920 ? '-1920' : ''}`;
      if (!phone) await page.setViewportSize({ width, height: 900 });
      await page.goto(`${base()}/nodes/${node.id}/system`);
      await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
      await page.reload();
      await settle(page);
      // Docker is a card with a header like System, not a bare heading over a dashed box.
      const docker = page.getByRole('region', { name: 'Docker' });
      await expect(docker.getByRole('heading', { name: 'Docker', level: 2 })).toBeVisible();
      await expect(docker.getByLabel('Containers summary')).toBeVisible();
      expect(await docker.locator('.border-dashed').count(), `${tag}: dashed empty box`).toBe(0);
      // Disks: the long path is cut, its filesystem stays visible; TB-sized disks in TB, one precision.
      const disks = page.getByRole('list', { name: 'Mounts' });
      const long = disks.getByRole('listitem').filter({ hasText: '/mnt/very/long' });
      const fs = long.getByText('btrfs', { exact: true });
      await expect(fs).toBeVisible();
      const [fsBox, rowBox] = [(await fs.boundingBox())!, (await long.boundingBox())!];
      expect(fsBox.x + fsBox.width, `${tag}: fs cut`).toBeLessThanOrEqual(rowBox.x + rowBox.width + 1);
      await expect(long).toContainText('2.0 TB free of 3.6 TB');
      await expect(disks).toContainText('293 GB free of 469 GB');
      await check(page, w, info, `${tag}-system`);

      // Devices: one row layout — name and facts first, then pills and Edit…; the GPU's Edit dialog uses its model.
      await page.goto(`${base()}/nodes/${node.id}/devices`);
      await settle(page);
      const rows = page.getByRole('list', { name: 'Devices' }).getByRole('listitem');
      const n = await rows.count();
      for (let i = 0; i < n; i++) {
        const row = rows.nth(i);
        const name = (await row.locator('span.font-\\[600\\]').first().boundingBox())!;
        const edit = (await row.getByRole('button', { name: /^Edit / }).boundingBox())!;
        expect(
          await row
            .locator('span.font-\\[600\\]')
            .first()
            .evaluate((e) => e.scrollWidth <= e.clientWidth + 1),
        ).toBe(true);
        if (phone) expect(edit.y, `${tag}: row ${i} Edit beside the name`).toBeGreaterThan(name.y + name.height - 1);
        const unplugged = row.getByText('unplugged', { exact: true });
        if (phone && (await unplugged.count()))
          expect((await unplugged.boundingBox())!.y, `${tag}: unplugged in the name line`).toBeGreaterThan(name.y + 4);
      }
      await check(page, w, info, `${tag}-devices`);
      await page.getByRole('button', { name: 'Edit NVIDIA GeForce RTX 4060 Ti' }).click();
      const dialog = page.getByRole('dialog');
      await expect(dialog.getByRole('heading', { name: 'Device: NVIDIA GeForce RTX 4060 Ti' })).toBeVisible();
      await expect(dialog.getByRole('textbox').first()).toHaveAttribute('placeholder', 'NVIDIA GeForce RTX 4060 Ti');
      await check(page, w, info, `${tag}-device-dialog`);
      await dialog.getByRole('button', { name: 'Cancel' }).click();

      // Resources: the GPU name is not cut, the controls row sits under it at every width; 24 h starts "yesterday".
      await page.goto(`${base()}/nodes/${node.id}/resources`);
      await settle(page);
      const gpu = page.getByRole('list', { name: 'GPUs' }).getByRole('listitem').first();
      const title = gpu.getByText('NVIDIA GeForce RTX 4060 Ti', { exact: true });
      expect(await title.evaluate((e) => e.scrollWidth <= e.clientWidth + 1), `${tag}: GPU name cut`).toBe(true);
      const tBox = (await title.boundingBox())!;
      const controls = (await gpu.getByTestId('gpu-controls').boundingBox())!;
      expect(controls.y, `${tag}: controls beside the name`).toBeGreaterThan(tBox.y + tBox.height - 1);
      await expect(page.getByText(/^yesterday \d{2}:\d{2} – now$/)).toBeVisible();
      await check(page, w, info, `${tag}-resources`);
    }
  }
  expect(w.problems).toEqual([]);
});

test('node Logs and Settings tabs: cosmetics at every width and theme (VM-706)', async ({ page }, info) => {
  test.setTimeout(240_000);
  const w = watch(page);
  const phone = info.project.name === 'phone';
  const node = (await api<{ items: { id: string }[] }>(page, '/nodes')).items[0]!;
  const widths = phone ? [390] : [1280, 1920];
  for (const theme of ['light', 'dark'] as const) {
    for (const width of widths) {
      const tag = `vm706-${theme}${width === 1920 ? '-1920' : ''}`;
      if (!phone) await page.setViewportSize({ width, height: 900 });
      await page.goto(`${base()}/nodes/${node.id}/logs`);
      await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
      await page.reload();
      await settle(page);
      // Logs: the dark terminal surface in both themes, local times, the cursor on the latest line.
      const log = page.getByRole('log', { name: 'Node log' });
      await expect(log.getByRole('listitem').first()).toBeVisible();
      expect(await log.evaluate((e) => getComputedStyle(e).backgroundColor), `${tag}: log surface`).toBe(
        'rgb(11, 13, 16)',
      );
      const times = await log.locator('time').allInnerTexts();
      for (const t of times) expect(t, `${tag}: log time`).toMatch(/^(\d{1,2} [A-Z][a-z]{2} )?\d{2}:\d{2}:\d{2}$/);
      await expect(log.locator('[data-log-cursor]')).toHaveCount(1);
      await expect(log.getByRole('listitem').last().locator('[data-log-cursor]')).toHaveCount(1);
      await check(page, w, info, `${tag}-logs`);

      // Settings: 'Max terminals', named defaults in the Effective column, the index follows scrolling.
      await page.goto(`${base()}/nodes/${node.id}/settings`);
      await settle(page);
      const card = page.getByTestId('node-settings');
      await expect(card.getByText('Max terminals', { exact: true })).toBeVisible();
      await expect(card.getByText('Max terminal terminals')).toHaveCount(0);
      const dev = card.locator('[data-key="max_runs_per_mode.dev"]');
      await expect(dev.locator('span.font-mono').first()).toHaveText('no limit');
      const index = card.getByRole('navigation', { name: 'Settings sections' });
      await expect(index.getByRole('button', { name: 'Capacity & reserve' })).toHaveAttribute('aria-current', 'page');
      await check(page, w, info, `${tag}-settings`);
      // Scroll (not click) to Runtime & isolation: the index marks it.
      await card
        .getByRole('region', { name: 'Runtime & isolation' })
        .evaluate((e) => e.scrollIntoView({ block: 'start' }));
      await expect(index.getByRole('button', { name: 'Runtime & isolation' })).toHaveAttribute('aria-current', 'page');
      await expect(index.getByRole('button', { name: 'Capacity & reserve' })).not.toHaveAttribute(
        'aria-current',
        'page',
      );
      await check(page, w, info, `${tag}-settings-scrolled`);
    }
  }
  expect(w.problems).toEqual([]);
});

async function idleNodeGet(r: Route): Promise<void> {
  const res = await r.fetch();
  const n = (await res.json()) as { runs_resources?: Record<string, unknown> };
  const runs_resources = n.runs_resources ? { ...n.runs_resources, active_runs: 0, work_runs: 0, runs: [] } : undefined;
  await r.fulfill({ response: res, json: { ...n, runs_resources } });
}

test('node detail: a cordoned node says why and Uncordon brings it back; Drain drains it until uncordoned (VM-450, VM-5)', async ({
  page,
}, info) => {
  const w = watch(page);
  const nodes = await api<{ items: { id: string; name: string }[] }>(page, '/nodes');
  const node = nodes.items[0]!;
  // A failed earlier attempt may have left it cordoned.
  await page.request.post(`${base()}/api/v1/nodes/${node.id}/uncordon`, { data: {} });
  // The seeded node gets no heartbeats: late in the full suite it is offline, whose banner and problem would hide
  // the cordon. Its answers are kept fresh for the whole test (as the other node tests do).
  let stubCordon = true;
  let stubDraining = true;
  await page.route(new RegExp(`/api/v1/nodes/${node.id}$`), async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const res = await r.fetch();
    const body = (await res.json()) as Record<string, unknown>;
    const fresh = freshNode(body);
    // The drain (VM-5, VM-676): whether the master answers it with `draining` depends on what earlier tests in this
    // worker left — the seeded runs may have ended (drained at once: cordoned with `drain`), or the node is offline
    // (the drain is held: unreachable with `drain`). Until the test's Uncordon the node is answered as one that still
    // has an active run, so it is draining whatever ran before.
    const drainingNow =
      stubDraining && body.cordon_reason === 'drain' ? { ...fresh, status: 'draining', cordon_reason: null } : fresh;
    // The master's own protocol cordon (its longest reason text): the node's answer is stubbed with that reason.
    await r.fulfill({
      response: res,
      json: stubCordon ? { ...fresh, status: 'cordoned', cordon_reason: 'protocol_mismatch' } : drainingNow,
    });
  });
  await page.goto(`${base()}/nodes/${node.id}`);
  await settle(page);
  await expect(page.getByRole('status').filter({ hasText: 'Cordoned — no new runs' })).toContainText(
    'Its protocol does not match this master: update the node',
  );
  await check(page, w, info, 'node-cordoned-protocol');
  stubCordon = false;
  // The owner's cordon, for real: Cordon, then Uncordon.
  await page.reload();
  await settle(page);
  await page.getByRole('button', { name: 'Cordon', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Cordoned' })).toContainText(
    'Cordoned by the owner: it stays cordoned until uncordoned.',
  );
  await check(page, w, info, 'node-cordoned-owner');
  // The header's button (the Problems card offers the same fix).
  await page.getByRole('button', { name: 'Uncordon' }).first().click();
  await expect(page.getByRole('button', { name: 'Cordon', exact: true })).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: 'Cordoned' })).toHaveCount(0);
  expect((await api<{ status: string }>(page, `/nodes/${node.id}`)).status).not.toBe('cordoned');
  // Drain (VM-5): a confirmation naming the node; with active runs it is draining (no new runs, they finish, then it
  // stays cordoned) — Drain is disabled meanwhile and Uncordon ends the drain. The real drain is sent; the page sees
  // the node with an active run (stubDraining above), so the test does not depend on the seeded runs still running.
  await page.getByRole('button', { name: 'Drain', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: `Drain ${node.name}?` });
  await expect(dialog).toContainText('Then it stays cordoned until you uncordon it.');
  await check(page, w, info, 'node-drain-dialog');
  await dialog.getByRole('button', { name: 'Drain node' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('status').filter({ hasText: 'Draining' })).toContainText(
    'Draining — no new runs; active runs finish, then it stays cordoned',
  );
  await expect(page.getByRole('button', { name: 'Drain', exact: true })).toBeDisabled();
  await check(page, w, info, 'node-draining');
  // The real node has the drain (draining, drained or held while offline).
  const drained = await api<{ status: string; cordon_reason: string | null }>(page, `/nodes/${node.id}`);
  expect(drained.status === 'draining' || drained.cordon_reason === 'drain').toBe(true);
  stubDraining = false;
  await page.getByRole('button', { name: 'Uncordon' }).first().click();
  await expect(page.getByRole('button', { name: 'Drain', exact: true })).toBeEnabled();
  await expect(page.getByRole('status').filter({ hasText: 'Draining' })).toHaveCount(0);
  expect((await api<{ cordon_reason: string | null }>(page, `/nodes/${node.id}`)).cordon_reason).toBeNull();
  expect(w.problems).toEqual([]);
});

test('nodes: the main problem in the list, every problem on the node page (VM-469)', async ({ page }, info) => {
  const w = watch(page);
  const real = freshNode((await api<{ items: Record<string, unknown>[] }>(page, '/nodes')).items[0]!);
  const mismatch = {
    code: 'protocol_mismatch',
    severity: 'error',
    title: 'Protocol mismatch — update needed',
    message:
      "steamdeck-бухгалтерія-з-дуже-довгою-назвою runs VibeMachine 0.3.9, which does not speak this master's node protocol (33–34): update the node. It is uncordoned by itself once it reconnects with a compatible version.",
    since: new Date(Date.now() - 3 * 3600_000).toISOString(),
    fix: { action: 'uncordon', label: 'Uncordon' },
  };
  const update = {
    code: 'node_image_outdated',
    severity: 'info',
    title: 'Update available',
    message: '0.4.1 (a1b2c3d4) is available on the stable channel',
    since: null,
    fix: null,
  };
  const offline = {
    code: 'unreachable',
    severity: 'error',
    title: 'Offline — no heartbeat',
    message: 'It stopped sending heartbeats: new runs go to other nodes; check the machine and the node service.',
    since: '2026-12-01T22:10:00.000Z',
    fix: null,
  };
  const deck = {
    ...real,
    id: '01NDECK0000000000000000000',
    name: 'steamdeck-бухгалтерія-з-дуже-довгою-назвою',
    status: 'cordoned',
    cordon_reason: 'protocol_mismatch',
    vibem_version: '0.3.9',
    problems: [mismatch, update],
  };
  const vps = {
    ...real,
    id: '01NVPS00000000000000000000',
    name: 'vps-offline',
    status: 'unreachable',
    problems: [offline],
  };
  await page.route(/\/api\/v1\/nodes(\?.*)?$/, async (r) => {
    const res = await r.fetch();
    const body = (await res.json()) as { items: unknown[] };
    const items = (body.items as Record<string, unknown>[]).map(freshNode);
    await r.fulfill({ response: res, json: { ...body, items: [...items, deck, vps] } });
  });
  await page.route(/\/api\/v1\/nodes\/01NDECK0000000000000000000$/, (r) => r.fulfill({ json: deck }));
  await page.goto(`${base()}/nodes`);
  await settle(page);
  await expect(page.getByText('Protocol mismatch — update needed').filter({ visible: true })).toHaveCount(1);
  await expect(page.getByText('Offline — no heartbeat').filter({ visible: true })).toHaveCount(1);
  // The main problem's fix on the list (VM-5): Uncordon on the cordoned node's row, none on the offline one.
  await expect(
    page.getByRole('button', { name: 'Uncordon steamdeck-бухгалтерія-з-дуже-довгою-назвою' }).filter({ visible: true }),
  ).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Uncordon vps-offline' })).toHaveCount(0);
  await check(page, w, info, 'nodes-problems');
  await page.goto(`${base()}/nodes/01NDECK0000000000000000000`);
  await settle(page);
  const card = page.getByRole('list', { name: 'Problems' });
  await expect(card.getByRole('listitem')).toHaveCount(2);
  await expect(card.getByRole('listitem').first()).toContainText('since 3 h ago');
  await expect(card.getByRole('button', { name: 'Uncordon' })).toBeVisible();
  await check(page, w, info, 'node-problems');
  expect(w.problems).toEqual([]);
});

test('node logs: the last lines a disconnected node sent, level filter, download, live follow (VM-470)', async ({
  page,
}, info) => {
  const w = watch(page);
  const node = (await api<{ items: { id: string; name: string }[] }>(page, '/nodes')).items[0]!;
  await page.goto(`${base()}/nodes/${node.id}/logs`);
  await settle(page);
  await expect(page.getByRole('link', { name: 'Logs' })).toHaveAttribute('aria-current', 'page');
  const log = page.getByRole('log', { name: 'Node log' });
  // The seeded node never connected to this master: the lines it sent last, and no Live.
  await expect(log.getByRole('listitem')).toHaveCount(10);
  await expect(page.getByText(`${node.name} is not connected`)).toBeVisible();
  await expect(log).toContainText('деплой у «бухгалтерія»: ціль prod-pi готова');
  await expect(page.getByRole('switch', { name: 'Live' })).toBeDisabled();
  await check(page, w, info, 'node-logs');
  await page.getByRole('radio', { name: 'Errors' }).click();
  await expect(log.getByRole('listitem')).toHaveCount(1);
  await expect(log.getByRole('listitem')).toContainText('image pull failed');
  await page.getByRole('radio', { name: 'Warnings' }).click();
  await expect(log.getByRole('listitem')).toHaveCount(3);
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Download the shown lines' }).click(),
  ]);
  expect(download.suggestedFilename()).toMatch(new RegExp(`^${node.name}-node-\\d{8}-\\d{6}\\.log$`));
  const text = readFileSync(await download.path(), 'utf8')
    .split('\n')
    .filter(Boolean);
  expect(text).toHaveLength(3);
  expect(text[0]).toMatch(/^\S+Z {2}WARN {3}disconnected \(1006\)/);

  // A connected node of protocol 36 (stubbed): Live follows its NDJSON stream.
  const live = (seq: number, level: string, text: string) =>
    JSON.stringify({ seq, at: new Date(Date.now() - (3 - seq) * 1000).toISOString(), level, text });
  await page.route(/\/api\/v1\/nodes\/[^/]+\/logs\?/, async (r) => {
    if (r.request().url().includes('follow=true')) {
      return r.fulfill({
        contentType: 'application/x-ndjson',
        body: `${live(1, 'info', 'state connected')}\n${live(2, 'error', 'heartbeat failed: socket hang up')}\n`,
      });
    }
    const res = await r.fetch();
    const body = (await res.json()) as Record<string, unknown>;
    return r.fulfill({ response: res, json: { ...body, connected: true, live: true, live_reason: null } });
  });
  await page.reload();
  await settle(page);
  await page.getByRole('radio', { name: 'All' }).click();
  await expect(page.getByText(`${node.name} is not connected`)).toHaveCount(0);
  await page.getByRole('switch', { name: 'Live' }).click();
  await expect(log.getByRole('listitem')).toHaveCount(2);
  await expect(log).toContainText('heartbeat failed: socket hang up');
  // The stub's stream ends at once, as when the node disconnects.
  await expect(page.getByText('The live follow ended: the node disconnected.')).toBeVisible();
  await check(page, w, info, 'node-logs-live');
  expect(w.problems).toEqual([]);
});

test('project settings: Memory from data — peaks per mode, the suggestion, Apply (VM-442)', async ({ page }, info) => {
  const w = watch(page);
  const stats = {
    last: 50,
    modes: [
      { mode: 'dev', runs: 31, p50_mb: 1180, p95_mb: 2950, max_mb: 3420, oom: 1 },
      { mode: 'test', runs: 12, p50_mb: 2300, p95_mb: 4100, max_mb: 4400, oom: 0 },
      { mode: 'controller', runs: 4, p50_mb: 420, p95_mb: 610, max_mb: 610, oom: 0 },
    ],
    overall: { runs: 47, p50_mb: 1350, p95_mb: 4100, max_mb: 4400, oom: 1 },
    suggestion: { request_mb: 1792, limit_mb: 5248 },
    reason: null,
  };
  await page.route(/\/api\/v1\/projects\/[^/]+\/memory-stats(\?.*)?$/, (r) => r.fulfill({ json: stats }));
  // Apply is captured (the seeded project's config stays as it is for the other tests).
  const patches: unknown[] = [];
  const current = await api<unknown>(page, '/projects/shop/config?effective=1&explain=1');
  await page.route(/\/api\/v1\/projects\/[^/]+\/config(\?.*)?$/, async (r) => {
    if (r.request().method() !== 'PATCH') return r.fallback();
    patches.push(r.request().postDataJSON());
    await r.fulfill({ json: current });
  });
  await page.goto(`${base()}/projects/shop/settings`);
  await settle(page);
  const table = page.getByRole('table', { name: 'Peak memory per mode' });
  await expect(table.getByRole('row')).toHaveCount(5);
  await expect(page.getByTestId('memory-suggestion')).toContainText('request 1.8 GB');
  await check(page, w, info, 'project-memory-stats');
  await page
    .getByText('Memory from data', { exact: true })
    .locator('xpath=ancestor::*[.//table][1]')
    .screenshot({ path: `${SHOTS}/${info.project.name}/project-memory-stats-card.png` });
  await page.getByRole('button', { name: 'Apply', exact: true }).click();
  await expect.poll(() => patches.length).toBe(1);
  expect(patches[0]).toEqual({ resources: { requests: { memory_mb: 1792 }, limits: { memory_mb: 5248 } } });
  expect(w.problems).toEqual([]);
});

test('node detail: Remove node… — Wipe the machine, then what stays (VM-275)', async ({ page }, info) => {
  const w = watch(page);
  const nodes = await api<{ items: { id: string; name: string }[] }>(page, '/nodes');
  const node = nodes.items[0]!;
  // The seeded node stays: the master's answer is stubbed (the CLI e2e and master tests remove for real).
  const asked: string[] = [];
  await page.route(new RegExp(`/api/v1/nodes/${node.id}(\\?.*)?$`), async (r) => {
    if (r.request().method() === 'GET') return idleNodeGet(r);
    if (r.request().method() !== 'DELETE') return r.fallback();
    asked.push(new URL(r.request().url()).search);
    await r.fulfill({
      status: 200,
      json: {
        id: node.id,
        name: node.name,
        removed: true,
        wiped: true,
        wipe: {
          container: 'vibem-node',
          volumes: ['vibem-node-data'],
          data_dir: '/var/lib/vibemachine/node',
          notes: [],
        },
        notes: [
          'its compose project vibem-node stays defined (docker compose -p vibem-node down there tidies it)',
          'Docker images stay on the machine (docker image prune -a there frees them)',
        ],
      },
    });
  });
  await page.goto(`${base()}/nodes/${node.id}`);
  await settle(page);
  await page.getByRole('button', { name: 'Remove node…' }).click();
  const dialog = page.getByRole('dialog');
  const choice = dialog.getByRole('radiogroup', { name: 'On the machine' });
  await expect(choice.getByRole('radio', { name: 'Keep data' })).toHaveAttribute('aria-checked', 'true');
  await choice.getByRole('radio', { name: 'Wipe the machine' }).click();
  await expect(dialog).toContainText('deletes everything it keeps on the machine');
  await expect(dialog).not.toContainText('The machine keeps its data');
  const confirm = dialog.getByRole('button', { name: 'Remove and wipe' });
  await expect(confirm).toBeDisabled();
  await dialog.getByLabel('Node name to confirm').fill(node.name);
  await check(page, w, info, 'node-remove-wipe');
  await confirm.click();
  await expect(dialog.getByTestId('node-removed')).toContainText(
    'The machine is wiping /var/lib/vibemachine/node and removing container vibem-node.',
  );
  await expect(dialog.getByRole('list', { name: 'What stays' }).getByRole('listitem')).toHaveCount(2);
  expect(asked).toEqual(['?wipe=true']);
  await check(page, w, info, 'node-remove-wiped');
  await dialog.getByRole('button', { name: 'Done' }).click();
  await expect(page).toHaveURL(/\/nodes$/);
  expect(w.problems).toEqual([]);
});

test('node detail: auto-update state in the header — channel, available, updating (VM-440)', async ({ page }, info) => {
  const w = watch(page);
  const nodes = await api<{ items: { id: string }[] }>(page, '/nodes');
  const nodeId = nodes.items[0]!.id;
  const set = (value: string | null) =>
    page.request.patch(`${base()}/api/v1/nodes/${nodeId}`, {
      data: { settings: { 'maintenance.auto_update': value } },
    });
  try {
    await page.goto(`${base()}/nodes/${nodeId}`);
    await settle(page);
    // Off (the default): nothing in the header.
    await expect(page.getByTestId('auto-update')).toHaveCount(0);
    expect((await set('latest')).ok()).toBe(true);
    await page.reload();
    await settle(page);
    const state = page.getByTestId('auto-update');
    // This seeded master has no node image of its build in the registry: no target, the tooltip says why.
    await expect(state).toContainText('auto-update latest · no target yet');
    expect(await state.getAttribute('title')).toMatch(/nothing to update to|no node image|without a build stamp/);
    // What the node answers once a target exists (stubbed: the seeded master builds no node images).
    const target = {
      version: '0.4.1',
      commit: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      image: 'reg/vibemachine:0.4.1-arm64',
    };
    let extra: Record<string, unknown> = {
      update_available: true,
      reason: 'runs 0.4.0 (aaaaaaaa); 0.4.1 (bbbbbbbb) is available',
    };
    await page.route(`**/api/v1/nodes/${nodeId}`, async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      const res = await r.fetch();
      const body = (await res.json()) as { auto_update: Record<string, unknown> };
      await r.fulfill({ response: res, json: { ...body, auto_update: { ...body.auto_update, target, ...extra } } });
    });
    await page.reload();
    await settle(page);
    await expect(state).toContainText('auto-update latest · 0.4.1 (bbbbbbbb) available');
    await check(page, w, info, 'node-auto-update-available');
    extra = {
      update_available: true,
      reason: 'runs 0.4.0 (aaaaaaaa); 0.4.1 (bbbbbbbb) is available',
      in_progress: { version: '0.4.1', commit: target.commit, since: new Date().toISOString() },
    };
    await page.reload();
    await settle(page);
    await expect(state).toContainText('updating to 0.4.1 (bbbbbbbb)');
    await check(page, w, info, 'node-auto-update-updating');
    expect(w.problems).toEqual([]);
  } finally {
    await set(null);
  }
});

test('node update: list pill, banner, dialog and the update job with its log (VM-464)', async ({ page }, info) => {
  const w = watch(page);
  const nodes = await api<{ items: { id: string; name: string }[] }>(page, '/nodes');
  const nodeId = nodes.items[0]!.id;
  const jobId = '01KUPDATEJ0B0000000000000A';
  // The seeded master has no node refused for its protocol: the update state is stubbed on the node views.
  let update: Record<string, unknown> = {
    available: true,
    reason: 'cordoned: protocol 30 ≠ 33',
    node: { from: '0.3.9 (aaaaaaaa, protocol 30)', to: '0.4.0 (bbbbbbbb, protocol 33)' },
    run_image: { from: null, to: 'prod-bbbbbbbbbbbb' },
    protocol_mismatch: { proto: 30, master_proto: 33, at: new Date().toISOString() },
    in_process: false,
    job: null,
  };
  await page.route('**/api/v1/nodes**', async (r) => {
    const url = new URL(r.request().url());
    if (r.request().method() !== 'GET') return r.fallback();
    const list = url.pathname.endsWith('/api/v1/nodes');
    const one = url.pathname.endsWith(`/api/v1/nodes/${nodeId}`);
    if (!list && !one) return r.fallback();
    const res = await r.fetch();
    const body = (await res.json()) as { items?: { id: string }[] } & Record<string, unknown>;
    if (one) return r.fulfill({ response: res, json: { ...body, update } });
    return r.fulfill({
      response: res,
      json: { ...body, items: body.items!.map((n) => (n.id === nodeId ? { ...n, update } : n)) },
    });
  });
  const posted: unknown[] = [];
  await page.route(`**/api/v1/nodes/${nodeId}/image-update`, async (r) => {
    posted.push(r.request().postDataJSON());
    const job = {
      id: jobId,
      version: 1,
      kind: 'node.update',
      scope: 'node',
      project_id: null,
      node_id: nodeId,
      runs_on: 'master',
      status: 'queued',
      params: {},
      progress: { percent: 0, message: null },
      result: null,
      error: null,
      attempt: 0,
      max_attempts: 1,
      key: null,
      created_by: 'owner',
      cancel_requested: false,
      next_attempt_at: null,
      created_at: new Date().toISOString(),
      started_at: null,
      ended_at: null,
    };
    await r.fulfill({ status: 202, json: { job_id: jobId, job } });
  });
  await page.goto(`${base()}/nodes`);
  await settle(page);
  await expect(page.getByTestId('update-pill').first()).toHaveText('update available');
  await check(page, w, info, 'nodes-update-available');
  await page.goto(`${base()}/nodes/${nodeId}`);
  await settle(page);
  const banner = page.getByTestId('update-banner');
  await expect(banner).toContainText('Update available');
  await expect(banner).toContainText('node 0.3.9 (aaaaaaaa, protocol 30) → 0.4.0 (bbbbbbbb, protocol 33)');
  await check(page, w, info, 'node-update-banner');
  await banner.getByRole('button', { name: 'Update node' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('The master refused this node (protocol 30 ≠ 33)');
  await check(page, w, info, 'node-update-dialog');
  await dialog.getByRole('button', { name: 'Update node' }).click();
  await expect(dialog).toHaveCount(0);
  expect(posted).toEqual([{}]);
  // Running: the banner links the job; the System tab shows its log.
  update = {
    ...update,
    available: false,
    reason: 'an update is in progress',
    job: { id: jobId, status: 'running', created_at: new Date().toISOString(), ended_at: null },
  };
  await page.route(`**/api/v1/jobs/${jobId}`, async (r) => {
    await r.fulfill({
      json: {
        id: jobId,
        version: 2,
        kind: 'node.update',
        scope: 'node',
        project_id: null,
        node_id: nodeId,
        runs_on: 'master',
        status: 'running',
        params: {},
        progress: { percent: 60, message: 'waiting for the node to come back' },
        result: null,
        error: null,
        attempt: 1,
        max_attempts: 1,
        key: null,
        created_by: 'owner',
        cancel_requested: false,
        next_attempt_at: null,
        created_at: new Date().toISOString(),
        started_at: new Date().toISOString(),
        ended_at: null,
      },
    });
  });
  await page.route(`**/api/v1/jobs/${jobId}/logs**`, async (r) => {
    const lines = [
      'updating deck from 0.3.9 (aaaaaaaa, protocol 30) to 0.4.0 (bbbbbbbb, protocol 33): 192.0.2.10:3100/vibemachine/vibemachine:0.4.0-amd64 and run image 192.0.2.10:3100/vibemachine/vibemachine-run:prod-bbbbbbbbbbbb-amd64',
      'node image 192.0.2.10:3100/vibemachine/vibemachine:0.4.0-amd64 is in the registry',
      'deck was refused for protocol 30: the update offer goes out when it connects again (its restart policy brings it back within a minute)',
      'the update offer went out: the node pulls the images and replaces its container',
    ];
    await r.fulfill({
      json: {
        items: lines.map((line, i) => ({ seq: i + 1, at: new Date().toISOString(), attempt: 1, line })),
        next_cursor: null,
      },
    });
  });
  await page.goto(`${base()}/nodes/${nodeId}/system`);
  await settle(page);
  await expect(page.getByTestId('update-banner')).toContainText('Updating');
  await expect(page.getByTestId('update-log')).toContainText('the update offer went out');
  await expect(page.getByText('60% · waiting for the node to come back')).toBeVisible();
  await check(page, w, info, 'node-update-running');
  expect(w.problems).toEqual([]);
});

test('add node: an agent that cannot start keeps the dialog with the reason, retry and Start anyway (VM-179)', async ({
  page,
}, info) => {
  const w = watch(page);
  const sessions = await api<{ items: { id: string; probe_name: string }[] }>(page, '/provisions');
  // Navigation after a successful retry lands on a real session page.
  const target = sessions.items.find((x) => x.probe_name === 'gpu box')!;
  await page.goto(`${base()}/nodes`);
  await settle(page);
  await page.getByRole('button', { name: 'Add node' }).click();
  const dialog = page.getByRole('dialog');
  const name = `deck ${info.project.name}`;
  await dialog.getByLabel('Machine name').fill(name);
  await dialog.getByRole('button', { name: 'Create bootstrap line' }).click();
  const text = (await dialog.getByLabel('bootstrap line', { exact: true }).innerText()).trim();
  const token = /\/bootstrap\/(\S+) /.exec(text)![1]!;
  const reg = await page.request.post(`${base()}/api/v1/probes/register`, {
    data: { token, hello: { proto: 1, version: '0.4.0', hostname: 'deck', arch: 'amd64', os: 'SteamOS' } },
  });
  expect(reg.status()).toBe(201);
  // The seeded master has no connected probe or node: the probe shows connected, the session start is answered here.
  await page.route('**/api/v1/probes?**', async (r) => {
    try {
      const res = await r.fetch();
      const body = (await res.json()) as { items: { name: string; status: string }[] };
      for (const p of body.items) if (p.name === name) p.status = 'connected';
      await r.fulfill({ response: res, json: body });
    } catch {
      // The poll outlived the test (page closing).
    }
  });
  const short = 'not enough allocatable resources (memory: 4096 MB requested by 2 active runs + 2048 MB > 6014 MB)';
  const refused = `the agent could not start: no node can take the run: master: ${short}`;
  await page.route('**/api/v1/provisions', async (r) => {
    if (r.request().method() !== 'POST') return r.fallback();
    await r.fulfill({ status: 201, json: { id: target.id, status: 'inspecting', run_id: null, error: refused } });
  });
  const sent: unknown[] = [];
  await page.route(`**/api/v1/provisions/${target.id}/agent`, async (r) => {
    const body = r.request().postDataJSON() as { force?: boolean };
    sent.push(body);
    if (!body.force) {
      return r.fulfill({
        status: 409,
        json: {
          error: {
            code: 'conflict',
            message: `no node can take the run: master: ${short}`,
            details: { reason: 'no_placement', forceable: true, force_node: 'master', overcommit: short },
          },
        },
      });
    }
    return r.fulfill({
      status: 200,
      json: { id: target.id, status: 'inspecting', run_id: '01M8PZZZZZZZZZZZZZZZZZZZZZ', error: null },
    });
  });
  await dialog.getByRole('button', { name: 'Start provisioning' }).click({ timeout: loadMs(10_000) });
  const alert = dialog.getByRole('alert');
  await expect(alert).toContainText(refused);
  await expect(alert.getByTestId('start-anyway')).toContainText('overcommits the node by 130 MB');
  await check(page, w, info, 'add-node-agent-refused');
  // A plain retry is refused again (the reason stays), Start anyway goes through and opens the session.
  await alert.getByRole('button', { name: 'Start the agent' }).click();
  await expect.poll(() => sent.length).toBe(1);
  await expect(alert.getByTestId('start-anyway')).toContainText('overcommits master by 130 MB');
  await alert.getByRole('button', { name: 'Start anyway' }).click();
  await expect(page).toHaveURL(new RegExp(`/nodes/provisions/${target.id}$`));
  expect(sent).toEqual([{}, { force: true }]);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  expect(w.problems).toEqual([]);
});

test('remove a machine being added: confirm by name, undo only when online, nothing left (VM-182)', async ({
  page,
}, info) => {
  const w = watch(page);
  // A machine of its own (the seeded ones serve other tests): a provisioning token, its probe registers (offline).
  const name = `scrap ${info.project.name}`;
  const created = await page.request.post(`${base()}/api/v1/nodes/provision-tokens`, { data: { name } });
  expect(created.status()).toBe(201);
  const { token } = (await created.json()) as { token: string };
  const reg = await page.request.post(`${base()}/api/v1/probes/register`, {
    data: { token, hello: { proto: 1, version: '0.4.0', hostname: 'scrap', arch: 'amd64', os: 'Debian GNU/Linux 12' } },
  });
  expect(reg.status()).toBe(201);
  await page.goto(`${base()}/nodes`);
  await settle(page);
  await page.getByRole('button', { name: `Remove ${name}` }).click();
  const dialog = page.getByRole('dialog');
  // Offline: undoing on the machine is not possible; the button waits for the typed name.
  await expect(dialog.getByRole('checkbox')).toBeDisabled();
  await expect(dialog.getByText('The probe is offline, so this is not possible now.')).toBeVisible();
  const remove = dialog.getByRole('button', { name: 'Remove', exact: true });
  await expect(remove).toBeDisabled();
  await dialog.getByLabel('Machine name to confirm').fill(name);
  await check(page, w, info, 'remove-machine');
  await remove.click();
  await expect(dialog.getByRole('status')).toContainText(`${name} removed: 0 provisioning sessions deleted.`);
  await dialog.getByRole('button', { name: 'Close', exact: true }).last().click();
  await expect(page.getByRole('button', { name: `Remove ${name}` })).toHaveCount(0);
  const probes = await api<{ items: { name: string }[] }>(page, '/probes');
  expect(probes.items.map((p) => p.name)).not.toContain(name);
  expect(w.problems).toEqual([]);
});

test('screen provisioning: after the join — smoke test, node recipe, probe removed (task 511)', async ({
  page,
}, info) => {
  const w = watch(page);
  const sessions = await api<{ items: { id: string; probe_name: string }[] }>(page, '/provisions');
  const old = sessions.items.find((s) => s.probe_name === 'old-box')!;
  await page.goto(`${base()}/nodes/provisions/${old.id}`);
  await settle(page);
  await expect(page.getByText('After the join')).toBeVisible();
  await expect(page.getByText('smoke test failed')).toBeVisible();
  await expect(page.getByText('no usable /dev/kvm')).toBeVisible();
  await expect(page.getByText('probe removed', { exact: true })).toBeVisible();
  await check(page, w, info, 'provision-after-join');
  expect(w.problems).toEqual([]);
});

test('provisioning: approve the plan, then the dangerous step on its own (task 512)', async ({ page }, info) => {
  test.skip(info.project.name === 'phone', 'one approval flow is enough (the screen test covers the phone layout)');
  const w = watch(page);
  const sessions = await api<{ items: { id: string; probe_name: string }[] }>(page, '/provisions');
  const lab = sessions.items.find((s) => s.probe_name === 'lab pc')!;
  await page.goto(`${base()}/nodes/provisions/${lab.id}`);
  await settle(page);
  await page.getByRole('button', { name: 'Approve plan…' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText('Also approve these dangerous steps')).toBeVisible();
  await expect(dialog.getByText('Allow the node port')).toBeVisible();
  await check(page, w, info, 'provision-approve-dialog');
  await dialog.getByRole('button', { name: 'Approve plan', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  // The plan runs; the network step still waits for its own approval.
  await expect(page.getByText('approved by owner', { exact: false })).toBeVisible({ timeout: loadMs(5000) });
  const approveStep = page.getByRole('button', { name: 'Approve step s3' });
  await expect(approveStep).toBeVisible();
  await check(page, w, info, 'provision-executing');
  // A dangerous step gets a second look (task 516): Back leaves it pending, the dialog's button approves it.
  await approveStep.click();
  const stepDialog = page.getByRole('dialog');
  await expect(stepDialog.getByText('Rollback')).toBeVisible();
  await check(page, w, info, 'provision-step-dialog');
  await stepDialog.getByRole('button', { name: 'Back' }).click();
  await expect(stepDialog).toHaveCount(0);
  await expect(approveStep).toBeVisible();
  await approveStep.click();
  await stepDialog.getByRole('button', { name: 'Approve step', exact: true }).click();
  await expect(approveStep).toHaveCount(0, { timeout: loadMs(5000) });
  const detail = await api<{ status: string; plan: { steps: { id: string; status: string }[] } }>(
    page,
    `/provisions/${lab.id}`,
  );
  expect(detail.status).toBe('executing');
  expect(detail.plan.steps.map((s) => s.status)).toEqual(['approved', 'approved', 'approved', 'approved']);
  expect(w.problems).toEqual([]);
});

test('provisioning: the agent refused for taken resources offers Start anyway with the overcommit (VM-177)', async ({
  page,
}, info) => {
  const w = watch(page);
  const sessions = await api<{ items: { id: string; probe_name: string }[] }>(page, '/provisions');
  const gpu = sessions.items.find((s) => s.probe_name === 'gpu box')!;
  // The session's stored error, as a refused agent start leaves it (the seeded master has no node to refuse it).
  const error =
    'the agent could not start: no node can take the run: master: not enough allocatable resources ' +
    '(memory: 4096 MB requested by 2 active runs + 2048 MB > 6014 MB)';
  await page.route(`**/api/v1/provisions/${gpu.id}`, async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const res = await r.fetch();
    await r.fulfill({ response: res, json: { ...(await res.json()), run_id: null, error } });
  });
  const sent: unknown[] = [];
  await page.route(`**/api/v1/provisions/${gpu.id}/agent`, async (r) => {
    sent.push(r.request().postDataJSON());
    await r.fulfill({ status: 409, json: { error: { code: 'conflict', message: 'stop here', details: {} } } });
  });
  await page.goto(`${base()}/nodes/provisions/${gpu.id}`);
  await settle(page);
  const anyway = page.getByTestId('start-anyway');
  await expect(anyway).toContainText('Starting anyway overcommits the node by 130 MB; runs may be OOM-killed.');
  await check(page, w, info, 'provision-start-anyway');
  await anyway.getByRole('button', { name: 'Start anyway' }).click();
  await expect.poll(() => sent).toEqual([{ force: true }]);
  // The plain retry sends no force.
  await page.getByRole('button', { name: 'Start the agent' }).click();
  await expect.poll(() => sent.length).toBe(2);
  expect(sent[1]).toEqual({});
  expect(w.problems).toEqual([]);
});

// ── Chat attachments (task 537) ────────────────────────────────────────────────────────────────────────────────
// The seeded master has no node, so the message route is intercepted: the test checks what the composer sends and
// feeds the stored refs back as the master would (a `run.input` event with attachments, artifact content). That the
// CLI receives the image as a stream-json image block is covered by packages/master/test/attachments.e2e.test.ts.

interface SentMessage {
  text: string;
  attachments?: { name: string; mime?: string; data: string }[];
}

/** Intercepts `POST …/controller` (records the body, answers with the session) and plays the master's side back. */
async function interceptController(page: Page): Promise<{ sent: () => SentMessage | null }> {
  let sent: SentMessage | null = null;
  const session = await api<{ id: string; project_id: string }>(page, '/projects/shop/controller');
  await page.route('**/api/v1/projects/*/controller', async (r) => {
    if (r.request().method() !== 'POST') return r.fallback();
    sent = r.request().postDataJSON() as SentMessage;
    await r.fulfill({ json: session });
  });
  await page.route('**/api/v1/activity?*', async (r) => {
    const url = new URL(r.request().url());
    if (!sent || url.searchParams.get('type') !== 'run.input' || url.searchParams.get('run') !== session.id) {
      return r.fallback();
    }
    const res = await r.fetch();
    const body = (await res.json()) as { items: Record<string, unknown>[] };
    const msg: SentMessage = sent;
    body.items.unshift({
      ...body.items[0],
      id: '01M8E2E0000000000000000E01',
      ts: new Date().toISOString(),
      actor: 'owner',
      data: {
        text: msg.text,
        attachments: (msg.attachments ?? []).map((a, i) => ({
          artifact_id: `01M8E2E00000000000000ART${i}`,
          name: `153012-${a.name}`,
          mime: a.mime ?? 'application/octet-stream',
          size: Buffer.from(a.data, 'base64').length,
          kind: (a.mime ?? '').startsWith('image/') ? 'image' : 'file',
          path: `attachments/2026-11-29/153012-${a.name}`,
        })),
      },
    });
    await r.fulfill({ response: res, json: body });
  });
  await page.route('**/api/v1/artifacts/*/content', async (r) => {
    const m = /ART(\d+)\/content/.exec(r.request().url());
    const a = m && sent?.attachments?.[Number(m[1])];
    if (!a) return r.fallback();
    await r.fulfill({ body: Buffer.from(a.data, 'base64'), contentType: a.mime ?? 'application/octet-stream' });
  });
  return { sent: () => sent };
}

/** Pastes a generated PNG (`w`×`h`, drawn noise so it does not compress away) into the composer's textarea. */
async function pastePng(page: Page, w: number, h: number): Promise<void> {
  await page.evaluate(
    async ([width, height]) => {
      const c = document.createElement('canvas');
      c.width = width!;
      c.height = height!;
      const g = c.getContext('2d')!;
      g.fillStyle = '#f4f1ea';
      g.fillRect(0, 0, width!, height!);
      g.fillStyle = '#d9541e';
      g.fillRect(0, 0, width!, Math.round(height! / 6));
      for (let i = 0; i < 40; i++) {
        g.fillStyle = `hsl(${(i * 37) % 360} 60% 60%)`;
        g.fillRect((i * 53) % width!, (i * 97) % height!, width! / 8, height! / 10);
      }
      g.fillStyle = '#222';
      g.font = `${Math.round(height! / 8)}px sans-serif`;
      g.fillText('Checkout error 500', width! / 10, height! / 2);
      const blob = await new Promise<Blob>((res) => c.toBlob((b) => res(b!), 'image/png'));
      const dt = new DataTransfer();
      dt.items.add(new File([blob], 'image.png', { type: 'image/png' }));
      const ta = document.querySelector('textarea[aria-label="Message"]')!;
      ta.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    },
    [w, h],
  );
}

test('chat attachments: paste a PNG and drop a log into the controller composer, send, see them in the transcript (task 537)', async ({
  page,
}, info) => {
  test.skip(
    info.project.name === 'phone',
    'paste and drag & drop are desktop gestures; the phone picker has its own test',
  );
  const w = watch(page);
  const ctl = await interceptController(page);
  await page.goto(`${base()}/projects/shop/controller`);
  await settle(page);
  const box = page.locator('textarea[aria-label="Message"]');
  await box.click();
  await pastePng(page, 640, 400);
  await expect(page.getByTestId('attachment-thumb')).toHaveCount(1);
  // Drag a log file onto the composer.
  await page.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File(['npm ERR! code 1\nnpm ERR! missing script: build\n'], 'build.log', { type: 'text/plain' }));
    const form = document.querySelector('textarea[aria-label="Message"]')!.closest('form')!;
    for (const type of ['dragenter', 'dragover', 'drop']) {
      form.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }));
    }
  });
  const tray = page.getByLabel('Attachments');
  await expect(tray.getByText('build.log')).toBeVisible();
  await expect(tray.getByText(/^pasted-\d{4}-\d{2}-\d{2}-\d{6}\.png$/)).toBeVisible();
  await box.fill('Why does the checkout build fail?');
  await check(page, w, info, 'chat-attachments-composer');
  // Remove works before sending: drop the log, add it again.
  await tray.getByRole('button', { name: 'Remove build.log' }).click();
  await expect(tray.getByText('build.log')).toHaveCount(0);
  await page.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File(['npm ERR! code 1\nnpm ERR! missing script: build\n'], 'build.log', { type: 'text/plain' }));
    const form = document.querySelector('textarea[aria-label="Message"]')!.closest('form')!;
    form.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
  });
  await expect(tray.getByText('build.log')).toBeVisible();
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect.poll(() => ctl.sent()).not.toBeNull();
  const sent = ctl.sent()!;
  expect(sent.text).toBe('Why does the checkout build fail?');
  expect(sent.attachments!.map((a) => [a.mime, a.name.replace(/\d/g, '0')])).toEqual([
    ['image/png', 'pasted-0000-00-00-000000.png'],
    ['text/plain', 'build.log'],
  ]);
  expect(Buffer.from(sent.attachments![0]!.data, 'base64').subarray(1, 4).toString()).toBe('PNG');
  expect(Buffer.from(sent.attachments![1]!.data, 'base64').toString()).toContain('missing script: build');
  // Sent: the composer is empty again, the transcript shows the image inline and the log as a chip.
  await expect(page.getByTestId('attachment-thumb')).toHaveCount(0);
  const image = page.getByTestId('owner-image').first();
  await expect(image).toBeVisible();
  expect(await image.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBe(640);
  await expect(page.getByRole('link', { name: /153012-build\.log/ })).toBeVisible();
  await image.scrollIntoViewIfNeeded();
  await check(page, w, info, 'chat-attachments-sent');
});

test('chat attachments: annotate a pasted screenshot (rectangle, arrow, text, blur) and send it; the blur is burned in (VM-1004)', async ({
  page,
}, info) => {
  test.skip(info.project.name === 'phone', 'paste is a desktop gesture; the editor itself is the same on phones');
  const w = watch(page);
  const ctl = await interceptController(page);
  await page.goto(`${base()}/projects/shop/controller`);
  await settle(page);
  await page.locator('textarea[aria-label="Message"]').click();
  await pastePng(page, 640, 400);
  const tray = page.getByLabel('Attachments');
  await expect(page.getByTestId('attachment-thumb')).toHaveCount(1);
  await tray.getByTestId('attachment-annotate').click();
  const dialog = page.getByRole('dialog', { name: /^Annotate pasted-/ });
  const canvas = dialog.getByTestId('annotate-canvas');
  await expect(canvas).toBeVisible();
  const save = dialog.getByRole('button', { name: 'Save', exact: true });
  await expect(save).toBeDisabled();
  const drag = async (fx1: number, fy1: number, fx2: number, fy2: number) => {
    const b = (await canvas.boundingBox())!;
    await page.mouse.move(b.x + b.width * fx1, b.y + b.height * fy1);
    await page.mouse.down();
    await page.mouse.move(b.x + b.width * fx2, b.y + b.height * fy2, { steps: 4 });
    await page.mouse.up();
  };
  // Rectangle is the default tool.
  await drag(0.1, 0.05, 0.45, 0.3);
  await dialog.getByRole('radio', { name: 'Arrow' }).click();
  await drag(0.9, 0.95, 0.7, 0.7);
  await dialog.getByRole('radio', { name: 'Text' }).click();
  await dialog.getByLabel('Text', { exact: true }).fill('500 here');
  const box = (await canvas.boundingBox())!;
  await page.mouse.click(box.x + box.width * 0.55, box.y + box.height * 0.08);
  // Blur over the "Checkout error 500" line (drawn at half height).
  await dialog.getByRole('radio', { name: 'Blur' }).click();
  await drag(0.05, 0.38, 0.6, 0.58);
  await expect(canvas).toHaveAttribute('aria-label', /with 4 marks$/);
  await check(page, w, info, 'chat-annotate');
  await save.click();
  await expect(dialog).toHaveCount(0);
  await expect(tray.getByText(/-annotated\.png$/)).toBeVisible();
  await expect(tray.locator('li').first()).toContainText('annotated');
  await page.locator('textarea[aria-label="Message"]').fill('The error is marked');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect.poll(() => ctl.sent()).not.toBeNull();
  const a = ctl.sent()!.attachments![0]!;
  expect(a.mime).toBe('image/png');
  expect(a.name).toMatch(/^pasted-\d{4}-\d{2}-\d{2}-\d{6}-annotated\.png$/);
  // The pixels that were sent: inside the blurred band every run of one colour is whole 8 px blocks (no text edges).
  const rows = await page.evaluate(async (data) => {
    const img = new Image();
    img.src = `data:image/png;base64,${data}`;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.naturalWidth;
    c.height = img.naturalHeight;
    const g = c.getContext('2d')!;
    g.drawImage(img, 0, 0);
    const out: number[][] = [];
    for (let y = 176; y < 220; y += 3) {
      const d = g.getImageData(64, y, 256, 1).data;
      const runs: number[] = [];
      let len = 1;
      for (let x = 1; x < 256; x++) {
        const same = d[x * 4] === d[x * 4 - 4] && d[x * 4 + 1] === d[x * 4 - 3] && d[x * 4 + 2] === d[x * 4 - 2];
        if (same) len++;
        else {
          runs.push(len);
          len = 1;
        }
      }
      runs.push(len);
      out.push(runs);
    }
    return out;
  }, a.data);
  expect(rows.some((r) => r.length >= 3)).toBe(true);
  for (const r of rows) for (const len of r.slice(1, -1)) expect(len % 8).toBe(0);
});

test('chat attachments: an oversized image is downscaled in the browser before sending (task 537)', async ({
  page,
}, info) => {
  test.skip(info.project.name === 'phone', 'one downscale check is enough');
  const w = watch(page);
  const ctl = await interceptController(page);
  await page.goto(`${base()}/projects/shop/controller`);
  await settle(page);
  await page.locator('textarea[aria-label="Message"]').click();
  await pastePng(page, 3200, 1800);
  const thumb = page.getByLabel('Attachments').locator('li').first();
  await expect(thumb).toContainText('downscaled from 3200×1800');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect.poll(() => ctl.sent()).not.toBeNull();
  const [img] = ctl.sent()!.attachments!;
  const size = await page.evaluate(async (data) => {
    const bmp = await createImageBitmap(await (await fetch(`data:image/png;base64,${data}`)).blob());
    return [bmp.width, bmp.height];
  }, img!.data);
  expect(size).toEqual([2000, 1125]);
  expect(Buffer.from(img!.data, 'base64').length).toBeLessThanOrEqual(5 * 1024 * 1024);
  expect(w.problems).toEqual([]);
});

test('chat attachments: the phone composer has the photo and file pickers (task 537)', async ({ page }, info) => {
  test.skip(info.project.name === 'desktop', 'the phone layout');
  const w = watch(page);
  await page.goto(`${base()}/projects/shop/controller`);
  await settle(page);
  // The camera/gallery picker takes images only; the paperclip takes any file.
  await expect(page.getByTestId('attach-photos')).toHaveAttribute('accept', 'image/*');
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  await page.getByTestId('attach-photos').setInputFiles({ name: 'photo.png', mimeType: 'image/png', buffer: png });
  await page
    .getByTestId('attach-files')
    .setInputFiles({ name: 'server.log', mimeType: 'text/plain', buffer: Buffer.from('GET /checkout 500\n') });
  const tray = page.getByLabel('Attachments');
  await expect(tray.getByTestId('attachment-thumb')).toHaveCount(1);
  await expect(tray.getByText('server.log')).toBeVisible();
  // Both pickers are touch-sized (44 px) next to the message box.
  const pick = await page.getByRole('button', { name: 'Attach a photo' }).boundingBox();
  expect(pick!.height).toBeGreaterThanOrEqual(44);
  await check(page, w, info, 'chat-attachments-phone');
});

test('model picker: search, custom id with a warning, saved; New chat lists the chosen provider (task 560)', async ({
  page,
}, info) => {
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
});

test('rename an account and a git provider inline; the pool order and the old names follow (VM-46)', async ({
  page,
}, info) => {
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
});

test('rename a vault secret (its users follow) and an API token from Settings (VM-105)', async ({ page }, info) => {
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
  expect((await call('/secrets', { name: `E2E_TAKEN_${tag}`, value: 'e2e-taken-value-0123456789' })).status).toBe(201);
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

test('model picker in policy rules, provider profiles and a task’s model override (VM-100)', async ({ page }, info) => {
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
});

test('node detail: rename from the header; the old name still opens it (VM-102)', async ({ page }, info) => {
  const w = watch(page);
  const nodes = await api<{ items: (Item & { name: string })[] }>(page, '/nodes');
  const node = nodes.items[0]!;
  const renamed = `${node.name}-${info.project.name}`;
  await page.goto(`${base()}/nodes/${node.id}`);
  await settle(page);
  await page.getByRole('button', { name: `Rename ${node.name}` }).click();
  const dialog = page.getByRole('dialog');
  const input = dialog.getByRole('textbox', { name: 'New name' });
  await input.fill(renamed);
  await check(page, w, info, 'node-rename');
  await dialog.getByRole('button', { name: 'Rename' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('heading', { level: 1, name: renamed })).toBeVisible();
  const old = await api<{ id: string; name: string }>(page, `/nodes/${node.name}`);
  expect(old).toMatchObject({ id: node.id, name: renamed });
  // Back to the seeded name (other screens use it).
  await page.getByRole('button', { name: `Rename ${renamed}` }).click();
  await page.getByRole('dialog').getByRole('textbox', { name: 'New name' }).fill(node.name);
  await page.getByRole('dialog').getByRole('button', { name: 'Rename' }).click();
  await expect(page.getByRole('heading', { level: 1, name: node.name })).toBeVisible();
  expect(w.problems, 'node rename: errors').toEqual([]);
});

// Settings › Diagnostics and the node page's self-test card (task VM-123). The self-test is mocked: a real run on
// the shared seeded master would raise inbox items other screens count.
test('diagnostics: empty, Run now, failing checks with long fixes and non-Latin names; node card', async ({
  page,
}, info) => {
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
});

test('diagnostics git proxy card (VM-857): idle from the real master, busy with long and non-Latin names, error', async ({
  page,
}, info) => {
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
});

// VM-69: adding a repo whose remote is empty shows the master's warnings until dismissed; the form never autofills
// the default branch. The answer is mocked (the seeded master cannot reach a real remote).
test('repos: adding an empty remote shows its warning', async ({ page }, info) => {
  const w = watch(page);
  await page.route('**/api/v1/projects/*/repos', async (r) => {
    if (r.request().method() !== 'POST') return r.fallback();
    const body = r.request().postDataJSON() as { name: string; remote: string };
    expect(body).not.toHaveProperty('default_branch');
    await r.fulfill({
      status: 201,
      json: {
        id: '01JZZZZZZZZZZZZZZZZZZZZZZZ',
        version: 1,
        project_id: '01JZZZZZZZZZZZZZZZZZZZZZZY',
        name: body.name,
        role: 'code',
        remote: body.remote,
        path: body.name,
        default_branch: 'main',
        readonly: false,
        push_allow: ['origin'],
        push_deny: [],
        agent_branch_pattern: 'vibem/run-{run}',
        merge_to: 'main',
        credential: null,
        mirrors: [],
        provider_access: false,
        warnings: [
          {
            code: 'remote_empty',
            message: 'the remote is empty: the first run starts without history and its merge creates main',
          },
        ],
      },
    });
  });
  await page.goto(`${base()}/projects/shop/repos`);
  await page.getByRole('button', { name: 'Add repo' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel('Default branch')).toHaveAttribute('autocomplete', 'off');
  await dialog.getByLabel('Repo name').fill('внутрішній-репозиторій-з-дуже-довгою-назвою');
  await dialog.getByLabel('Remote').fill('https://git.example/agent/vibemachine-internal.git');
  await dialog.getByRole('button', { name: 'Add', exact: true }).click();
  const note = page.getByRole('status').filter({ hasText: 'remote is not ready yet' });
  await expect(note).toBeVisible();
  await expect(note).toContainText('the first run starts without history');
  await check(page, w, info, 'project-repos-remote-warning');
  await note.getByRole('button', { name: 'Dismiss' }).click();
  await expect(note).toHaveCount(0);
});

// VM-73: a long To do column (70 tasks with 1–4 line titles, labels, deps, flags) — cards never overlap at any
// scroll position, the page itself does not scroll vertically, each column does. The task list is mocked from a
// seeded task (the shared seeded master keeps its counts).
test('board: card keys never wrap, with a lane badge and the source tag (VM-354)', async ({ page }, info) => {
  const w = watch(page);
  await page.goto(`${base()}/projects/sync-music/board`);
  await settle(page);
  const keys = page.locator('article [data-task-key]');
  await expect(keys.first()).toBeVisible();
  // One line of 11 px mono text: a wrapped key ("SM-" / "4") is two lines high.
  const heights = await keys.evaluateAll((els) =>
    els.map((e) => ({
      key: e.textContent?.trim(),
      h: e.getBoundingClientRect().height,
      lh: parseFloat(getComputedStyle(e).lineHeight) || 16,
    })),
  );
  expect(heights.length).toBeGreaterThan(3);
  for (const k of heights) expect(k.h, `${k.key} wraps`).toBeLessThan(k.lh * 1.5);
  await check(page, w, info, 'board-card-keys');
  expect(w.problems).toEqual([]);
});

test('board: long columns never overlap cards; only the columns scroll', async ({ page }, info) => {
  const w = watch(page);
  const projects = await api<{ items: (Item & { slug?: string })[] }>(page, '/projects?limit=100');
  const shop = projects.items.find((p) => p.slug === 'shop')!;
  const seeded = await api<{ items: Record<string, unknown>[] }>(page, `/projects/${shop.id}/tasks?limit=1`);
  const t0 = seeded.items[0]!;
  const words = 'split repo into public and internal clean the public tree move internal docs scripts'.split(' ');
  const tasks = Array.from({ length: 70 }, (_, i) => ({
    ...t0,
    id: `01JZZZZZZZZZZZZZZZZZZZ${String(i).padStart(4, '0')}`,
    key: `VM-${100 + i}`,
    title: `${i % 7 === 3 ? 'Імпорт показників лічильників — ' : ''}${words.slice(0, 3 + ((i * 5) % 14)).join(' ')} (${i})`,
    status: i < 55 ? 'ready' : i < 62 ? 'backlog' : i < 66 ? 'in_progress' : 'done',
    priority: i % 4,
    labels: i % 3 === 0 ? ['m5', 'owner', 'bug'] : [],
    depends_on: i % 5 === 0 ? [t0.id] : [],
    owner_review: i % 6 === 0,
    version: 1,
  }));
  await page.route(`**/api/v1/projects/${shop.id}/tasks?*`, (r) =>
    r.request().method() === 'GET' ? r.fulfill({ json: { items: tasks, next_cursor: null } }) : r.fallback(),
  );
  // The node of the shop's live run is unreachable (VM-753): the project header gains a "node … unreachable" line
  // once the node list arrives, after the board measured its height; the board re-measures, the page still does not
  // scroll (it scrolled 17 px on a phone). Stubbed rather than waited for, so the case is always covered.
  await page.route(/\/api\/v1\/nodes(\?.*)?$/, async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const res = await r.fetch();
    const body = (await res.json()) as { items: Record<string, unknown>[] };
    const stale = (n: Record<string, unknown>) => {
      const hb = n.last_heartbeat as Record<string, unknown> | null | undefined;
      const at = new Date(Date.now() - 600_000).toISOString();
      return { ...n, status: 'unreachable', last_heartbeat: hb ? { ...hb, at } : hb };
    };
    await r.fulfill({ response: res, json: { ...body, items: body.items.map(stale) } });
  });
  await page.goto(`${base()}/projects/shop/board`);
  const todo = page.locator('section[data-column="todo"]');
  await expect(todo.getByText('VM-100', { exact: true })).toBeVisible();
  await expect(page.getByTestId('project-node-down')).toBeVisible();
  await quiet(page);
  const overlaps = () =>
    todo.evaluate((col) => {
      const boxes = [...col.querySelectorAll('article')].map((a) => a.getBoundingClientRect());
      let bad = 0;
      for (let i = 0; i < boxes.length; i++)
        for (let j = i + 1; j < boxes.length; j++) {
          const a = boxes[i]!;
          const b = boxes[j]!;
          if (a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5 && a.left < b.right && b.left < a.right) bad++;
        }
      // Separator and zones also never overlap the cards above them.
      const sep = col.querySelector('[role="separator"]')!.getBoundingClientRect();
      const ready = col.querySelector('[data-drop-zone="todo"]')!.getBoundingClientRect();
      return { bad, cards: boxes.length, sepBelowReady: sep.top >= ready.bottom - 0.5 };
    });
  expect(await overlaps()).toEqual({ bad: 0, cards: 62, sepBelowReady: true });
  // The page does not scroll vertically; the column does.
  const scroll = () =>
    page.evaluate(() => {
      const main = document.getElementById('main')!;
      const list = document.querySelector('section[data-column="todo"] .overflow-y-auto')!;
      return {
        page: main.scrollHeight - main.clientHeight,
        doc: document.documentElement.scrollHeight - document.documentElement.clientHeight,
        column: list.scrollHeight - list.clientHeight,
      };
    });
  const s = await scroll();
  expect(s.page, 'main scrolls').toBeLessThanOrEqual(1);
  expect(s.doc, 'document scrolls').toBeLessThanOrEqual(1);
  expect(s.column).toBeGreaterThan(500);
  await check(page, w, info, 'board-long-column');
  // Scrolled half-way and to the end: still no overlap.
  for (const at of [0.5, 1]) {
    await todo.locator('.overflow-y-auto').evaluate((el, f) => (el.scrollTop = el.scrollHeight * f), at);
    await page.waitForTimeout(100);
    expect((await overlaps()).bad).toBe(0);
  }
  await check(page, w, info, 'board-long-column-scrolled');
});

// VM-114: a slow upward swipe in a long chat stays where the owner left it, also while content keeps growing (rows
// measured, text streamed); at the end new content follows again. Touch via CDP at 390 px (phone project).
test('chat: slow upward swipe is not snapped back to the end', async ({ page, browserName }, info) => {
  test.skip(info.project.name !== 'phone' || browserName !== 'chromium', 'touch emulation on the phone project');
  const w = watch(page);
  const shop = await api<Item>(page, '/projects/shop');
  const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
  const chat = runs.find((r) => r.mode === 'chat' && r.status === 'idle')!;
  await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
  await settle(page);
  const main = page.locator('#main');
  const fromEnd = () => main.evaluate((m) => m.scrollHeight - m.clientHeight - m.scrollTop);
  await expect.poll(fromEnd, { timeout: loadMs(5000) }).toBeLessThan(2);
  /** Content growth like streamed text: a block appended to the transcript list. */
  const grow = (px: number) =>
    page.evaluate((h) => {
      const list = document.querySelector('[data-vkey]')!.parentElement!;
      const d = document.createElement('div');
      d.style.height = `${h}px`;
      d.dataset.grow = '1';
      list.appendChild(d);
    }, px);
  const cdp = await page.context().newCDPSession(page);
  const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', y: number) =>
    cdp.send('Input.dispatchTouchEvent', {
      type,
      touchPoints: type === 'touchEnd' ? [] : [{ x: 195, y }],
    });
  let y = 300;
  await touch('touchStart', y);
  // 80 px in 4 px steps: inside the old 120 px "near the end" zone the whole time, growth every other frame.
  for (let i = 0; i < 20; i++) {
    y += 4; // slow: finger moving down = content up
    await touch('touchMove', y);
    // Headless touch emulation does not scroll the page by itself: scroll like the finger would.
    await main.evaluate((m) => (m.scrollTop -= 4));
    if (i % 2 === 0) await grow(40);
    await page.waitForTimeout(16);
  }
  await page.waitForTimeout(100);
  expect(await fromEnd(), 'still up while the finger is down').toBeGreaterThan(40);
  await touch('touchEnd', y);
  await grow(200);
  await page.waitForTimeout(400);
  const away = await fromEnd();
  expect(away, 'stayed up after a slow swipe with growth').toBeGreaterThan(40);
  await check(page, w, info, 'chat-slow-swipe-up');
  // Back at the very end, growth follows again.
  await main.evaluate((m) => m.scrollTo({ top: m.scrollHeight }));
  await page.waitForTimeout(100);
  await grow(300);
  await expect.poll(fromEnd, { timeout: loadMs(3000) }).toBeLessThan(2);
});

// VM-770: a side mode no node may run — the urgent health item in the Inbox and the warning on ready board cards.
test('no node runs design tasks: health item in the Inbox, warning on the ready card (VM-770)', async ({
  page,
}, info) => {
  const w = watch(page);
  const shop = await api<Item>(page, '/projects/shop');
  const at = new Date().toISOString();
  // The scheduler is off on test masters: the item and the status are stubbed with the master's own wording.
  const seeded = await api<{ items: Record<string, unknown>[] }>(page, '/inbox?status=open&type=health&limit=1');
  const reason =
    'design run: no node can take the run: pi5-master: design runs not allowed (node setting runtime.allowed_modes)';
  const item = {
    ...seeded.items[0],
    id: '01KVM770DESIGN000000000001',
    type: 'health',
    status: 'open',
    urgency: 'urgent',
    project_id: shop.id,
    run_id: null,
    node_id: null,
    account_id: null,
    options: [],
    default_option: null,
    answer: null,
    muted_until: null,
    dedup_key: `placement:${shop.id}:design`,
    title: 'Design runs cannot start in Shop',
    context: [
      `Since ${at.slice(0, 10)} ${at.slice(11, 16)} UTC no design run of Shop could start, though design tasks are ready:`,
      '',
      `> ${reason}`,
      '',
      'Waiting design tasks: SH-90.',
      'Parents held back by them: SH-3 (waits for SH-90).',
      '',
      "Fix: allow design runs on a node (node page → Placement → Allowed modes), or change the task's type.",
      '',
      'This item resolves itself when a design run of the project starts or no ready design task is left.',
    ].join('\n'),
    thread: [],
    created_at: at,
    updated_at: at,
  };
  await page.route('**/api/v1/inbox?**', async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const url = new URL(r.request().url());
    const res = await r.fetch();
    const body = (await res.json()) as { items: Record<string, unknown>[] };
    const type = url.searchParams.get('type');
    const status = url.searchParams.get('status');
    const add = (!type || type === 'health') && (!status || status === 'open');
    return r.fulfill({ response: res, json: { ...body, items: add ? [item, ...body.items] : body.items } });
  });
  await page.route(`**/api/v1/inbox/${item.id}`, (r) => r.fulfill({ json: item }));
  await page.goto(`${base()}/inbox?type=health&item=${item.id}`);
  await settle(page);
  await expect(page.getByText('Design runs cannot start in Shop').filter({ visible: true }).first()).toBeVisible();
  await expect(
    page
      .getByText(/allow design runs on a node/)
      .filter({ visible: true })
      .first(),
  ).toBeVisible();
  await expect(
    page
      .getByText(/Parents held back by them: SH-3/)
      .filter({ visible: true })
      .first(),
  ).toBeVisible();
  await check(page, w, info, 'inbox-health-design-nowhere');

  // The board: a ready design task gets the warning with a link to the nodes; the scheduler status says why.
  const status = await api<{ projects: Record<string, unknown>[] }>(page, '/scheduler');
  await page.route('**/api/v1/scheduler', (r) =>
    r.fulfill({
      json: {
        ...status,
        projects: [
          {
            project_id: shop.id,
            slug: 'shop',
            state: 'waiting',
            reason: 'ready design work cannot start: no node allows design runs',
            side: [
              {
                mode: 'design',
                state: 'waiting',
                reason,
                runs: 0,
                nowhere: { reason: 'no node allows design runs', types: ['design'] },
              },
            ],
          },
        ],
      },
    }),
  );
  await page.route(`**/api/v1/projects/${shop.id}/tasks?**`, async (r) => {
    const res = await r.fetch();
    const body = (await res.json()) as { items: Record<string, unknown>[] };
    const first = body.items[0]!;
    const design = {
      ...first,
      id: '01KVM770DESIGNTASK00000001',
      key: 'SH-90',
      title: 'Draw the checkout page',
      type: 'design',
      status: 'ready',
      mode: 'any',
      labels: [],
      depends_on: [],
      parent_id: null,
      milestone_id: null,
      waiting_on: null,
    };
    return r.fulfill({ response: res, json: { ...body, items: [design, ...body.items] } });
  });
  await page.goto(`${base()}/projects/shop/board`);
  await settle(page);
  const card = page.getByRole('article', { name: 'SH-90 Draw the checkout page' });
  const warning = card.getByTestId('mode-nowhere');
  await expect(warning).toHaveText('no node runs design tasks');
  await expect(warning).toHaveAttribute('href', '/nodes');
  // Only that card: other ready tasks have other types.
  await expect(page.getByTestId('mode-nowhere')).toHaveCount(1);
  await card.scrollIntoViewIfNeeded();
  await check(page, w, info, 'board-design-nowhere');
  await warning.click();
  await expect(page).toHaveURL(/\/nodes$/);
  expect(w.problems, 'design-nowhere: errors').toEqual([]);
});

// VM-117: runs that cannot start for a reason the owner must fix show a banner under the project header.
test('project: runs cannot start banner', async ({ page }, info) => {
  const w = watch(page);
  const shop = await api<Item>(page, '/projects/shop');
  const status = await api<{ projects: Record<string, unknown>[] }>(page, '/scheduler');
  await page.route('**/api/v1/scheduler', (r) =>
    r.fulfill({
      json: {
        ...status,
        projects: [
          {
            project_id: shop.id,
            slug: 'shop',
            state: 'waiting',
            reason: 'dev run cannot start: no node can take the run',
            cannot_start: {
              reason:
                "no node can take the run: pi5-master: run limits above the node's per-run max (cpus 4 CPUs > 3 CPUs, memory 6656 MB > 6014 MB)",
              since: new Date().toISOString(),
            },
          },
        ],
      },
    }),
  );
  await page.goto(`${base()}/projects/shop/board`);
  const banner = page.getByTestId('project-cannot-start');
  await expect(banner).toBeVisible();
  await expect(banner).toContainText('memory 6656 MB > 6014 MB');
  await check(page, w, info, 'project-cannot-start');
});

test('inbox: agent decisions — filter, low urgency last, OK / Change / Discuss, states in the task drawer (VM-97)', async ({
  page,
}, info) => {
  const w = watch(page);
  // The open list puts the low-urgency agent decision after every other item.
  await page.goto(`${base()}/inbox`);
  await settle(page);
  // Grouped (VM-929): in every task group the agent decisions (FYI, low urgency) follow the cards that need you —
  // as cards, or rolled into one bundle row.
  const groups = page.getByTestId('inbox-task');
  let decisions = 0;
  for (const g of await groups.all()) {
    const cards = await g.locator('article, [data-testid="fyi-bundle"]').allInnerTexts();
    const first = cards.findIndex((c) => /agent decision/.test(c));
    if (first < 0) continue;
    decisions++;
    expect(cards.slice(first).every((c) => /agent decision/.test(c))).toBe(true);
  }
  expect(decisions).toBeGreaterThan(0);
  // The Agent decisions type chip (VM-929: one chip row at every width).
  const chip = page.getByRole('group', { name: 'Types' }).getByRole('button', { name: /^agent decisions/i });
  await chip.click();
  await expect(page).toHaveURL(/type=assumption/);
  await check(page, w, info, 'inbox-agent-decisions');
  const items = await api<{ items: { id: string; title: string }[] }>(page, '/inbox?status=open&type=assumption');
  const target = items.items[0]!;
  const answers: unknown[] = [];
  let discussed = 0;
  // Answers and Discuss are recorded, not applied: the seeded master stays the same for the other tests.
  await page.route(`**/api/v1/inbox/${target.id}/answer`, async (r) => {
    answers.push(r.request().postDataJSON());
    const res = await page.request.get(`${base()}/api/v1/inbox/${target.id}`);
    await r.fulfill({ json: await res.json() });
  });
  await page.route(`**/api/v1/inbox/${target.id}/discuss`, async (r) => {
    discussed++;
    await r.fulfill({ json: { ok: true, run_id: null } });
  });
  await page.goto(`${base()}/inbox?type=assumption&item=${target.id}`);
  await settle(page);
  // In the opened item: list cards and bundle rows say "confirms itself in …" too (VM-1200, other tests' items).
  const opened = page.getByTestId('inbox-expanded');
  await expect(opened.getByText(/^confirms itself/)).toBeVisible();
  await expect(opened.getByText(/An agent decided this on its own/)).toBeVisible();
  await check(page, w, info, 'inbox-agent-decision-detail');
  // Change needs a text first (phones too: picking Change never answers on its own).
  await page.getByRole('button', { name: /^B\s*Change/ }).click();
  await expect(page.getByText('What should be done instead?')).toBeVisible();
  const send = page.getByRole('button', { name: 'Answer', exact: true });
  await expect(send).toBeDisabled();
  await page.getByPlaceholder(/Describe the change/).fill('Use the national rates for Ukraine too');
  await check(page, w, info, 'inbox-agent-decision-change');
  await send.click();
  await expect.poll(() => answers).toEqual([{ option: 'change', text: 'Use the national rates for Ukraine too' }]);
  // OK answers right away, on a phone and on desktop (VM-210).
  await page.goto(`${base()}/inbox?type=assumption&item=${target.id}`);
  await settle(page);
  await page.getByRole('button', { name: /^A\s*OK/ }).click();
  await expect.poll(() => answers.at(-1)).toEqual({ option: 'ok' });
  expect(answers).toHaveLength(2);
  // Discuss opens the discussion beside the list (VM-932), still in the inbox; the card goes to the controller.
  await page.goto(`${base()}/inbox?type=assumption&item=${target.id}`);
  await settle(page);
  await page.getByRole('button', { name: 'Discuss', exact: true }).click();
  await expect(page.getByTestId('discuss-panel')).toBeVisible();
  await expect.poll(() => discussed).toBe(1);
  await expect(page).toHaveURL(new RegExp(`/inbox\\?.*discuss=${target.id}`));
  // The task drawer shows each assumption's inbox state.
  const tasks = await api<{ items: { key: string; title: string }[] }>(page, '/projects/shop/tasks');
  const vat = tasks.items.find((t) => t.title === 'Checkout: apply VAT per country')!;
  await page.goto(`${base()}/projects/shop/board?task=${vat.key}`);
  await settle(page);
  const drawer = page.locator('[aria-label="Task details"]').first();
  await expect(drawer).toBeVisible();
  for (const state of ['open', 'OK', 'auto']) {
    await expect(drawer.getByRole('link', { name: state, exact: true })).toBeVisible();
  }
  await drawer.getByText('Assumptions').scrollIntoViewIfNeeded();
  await check(page, w, info, 'board-drawer-assumptions');
  expect(w.problems).toEqual([]);
});

test('automations tab cosmetics: one button style, shared inputs, clause chips, whole names (VM-426)', async ({
  page,
}, info) => {
  test.setTimeout(120_000);
  const w = watch(page);
  const phone = info.project.name === 'phone';
  const colorOf = (css: string) =>
    page.evaluate((v) => {
      const probe = document.createElement('span');
      probe.style.color = v;
      document.body.append(probe);
      const c = getComputedStyle(probe).color;
      probe.remove();
      return c;
    }, css);
  const bg = (l: ReturnType<Page['locator']>) => l.evaluate((el) => getComputedStyle(el).backgroundColor);
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.goto(`${base()}/projects/shop/automations`);
    await settle(page);
    const accent = await colorOf('var(--ac)');
    const s1 = await colorOf('var(--s1)');
    const rules = page.getByRole('region', { name: 'Automations' });
    const schedules = page.getByRole('region', { name: 'Schedules' });
    // The add actions share one (secondary) style; no orange button on the tab.
    const adds = [
      rules.getByRole('button', { name: 'Add rule' }),
      schedules.getByRole('button', { name: 'Add schedule' }),
    ];
    const looks = await Promise.all(adds.map(bg));
    expect(new Set(looks).size, `add buttons ${looks.join(' | ')}`).toBe(1);
    const orange = await page
      .locator('#main section[aria-label="Automations"] button, #main section[aria-label="Schedules"] button')
      .evaluateAll((els, ac) => els.filter((e) => getComputedStyle(e).backgroundColor === ac).length, accent);
    expect(orange, 'orange buttons on the Automations tab').toBe(0);
    await expect(schedules.getByText(/^\d+ schedules? · times in /)).toBeVisible();
    // Rule clauses: chips with the keyword in the accent colour.
    const when = rules.locator('[data-clause="WHEN"]').first();
    await expect(when).toBeVisible();
    expect(
      await when
        .locator('span')
        .first()
        .evaluate((el) => getComputedStyle(el).color),
    ).toBe(accent);
    await expect(rules.locator('[data-clause="THEN"]').first()).toBeVisible();
    // Names are never cut (phones: the buttons move to a row of their own).
    for (const region of [rules, schedules]) {
      const names = await region
        .getByRole('button', { name: /^Edit / })
        .evaluateAll((els) => els.map((e) => (e.getAttribute('aria-label') ?? '').slice(5)));
      expect(names.length).toBeGreaterThan(0);
      for (const name of names) {
        const el = region.locator(`[title="${name.replace(/"/g, '\\"')}"]`).first();
        const cut = await el.evaluate((e) => e.scrollWidth > e.clientWidth + 1);
        expect(cut, `${name} cut`).toBe(false);
      }
    }
    await check(page, w, info, `automations426-${theme}`);

    // Dialogs: the shared input (on s1) and the accent checkbox.
    await rules.getByRole('button', { name: 'Add rule' }).click();
    const rule = page.getByRole('dialog').last();
    const ruleName = rule.locator('input:not([type=checkbox])').first();
    expect(await bg(ruleName)).toBe(s1);
    expect((await ruleName.boundingBox())!.height).toBe(phone ? 44 : 36);
    await check(page, w, info, `automations426-rule-dialog-${theme}`);
    await rule.getByRole('button', { name: 'Cancel' }).click();
    await schedules.getByRole('button', { name: 'Add schedule' }).click();
    const sched = page.getByRole('dialog').last();
    expect(await bg(sched.locator('input:not([type=checkbox])').first())).toBe(s1);
    await check(page, w, info, `automations426-schedule-dialog-${theme}`);
    await sched.getByRole('button', { name: 'Cancel' }).click();
  }
});

test('settings small bugs: Check for updates says why it is off, phone Skills list scrolls with the page, MCP drawer (VM-422)', async ({
  page,
}, info) => {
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
});

test('rename an MCP server in its drawer and a skill through its SKILL.md name (VM-104)', async ({ page }, info) => {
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
});

test('usage: the Tokens tile sub line adds up to its value, cache included (VM-366)', async ({ page }, info) => {
  const w = watch(page);
  await page.goto(`${base()}/usage`);
  // The KPI card: label, value, sub line.
  const tile = page.locator('section:has(> div:text-is("Tokens"))');
  await expect(tile).toContainText(/ cache/);
  const num = (t: string) => {
    const m = /([\d.]+)([kM]?)/.exec(t)!;
    return Number(m[1]) * (m[2] === 'M' ? 1e6 : m[2] === 'k' ? 1e3 : 1);
  };
  const value = num((await tile.locator('.font-mono:not([data-delta])').innerText()).trim());
  const sub = (await tile.locator('.line-clamp-2').innerText()).replace(/\s+/g, ' ');
  const parts = sub.split(' · ');
  expect(parts.map((p) => p.replace(/^[\d.]+[kM]? /, ''))).toEqual(['in', 'out', 'cache']);
  const sum = parts.map(num).reduce((a, b) => a + b, 0);
  expect(Math.abs(sum - value) / value).toBeLessThan(0.05);
  await check(page, w, info, 'usage-tokens-subline');
});

test('usage: where the money goes - work vs sessions, groups with links, top tasks and runs (VM-1009)', async ({
  page,
}, info) => {
  const w = watch(page);
  const since = new Date(Math.floor(Date.now() / 60_000) * 60_000 - 30 * 86_400_000).toISOString();
  type B = {
    groups: { key: string | null; label: string; context?: { project_id: string | null } }[];
    work: { cost_usd: number };
    sessions: { cost_usd: number };
  };
  const q = (g: string, kind = 'all', limit = 12) =>
    api<B>(page, `/usage/breakdown?group_by=${g}&kind=${kind}&limit=${limit}&since=${encodeURIComponent(since)}`);
  const [projects, tasks, runs] = await Promise.all([q('project'), q('task', 'work', 11), q('run', 'all', 11)]);
  // The seed carries run usage in the range (VM-1007).
  expect(projects.groups.length).toBeGreaterThan(0);
  await page.goto(`${base()}/usage?range=30d`);
  await settle(page);
  const split = page.getByTestId('usage-split');
  await expect(split).toContainText('Worker runs');
  await expect(split).toContainText('Controllers and chats');
  const table = page.getByTestId('usage-spend');
  await expect(table.locator('tr[data-spend-group]')).toHaveCount(projects.groups.length);
  // Project names link to their project (the global controller to its page).
  expect(await table.locator('a').count()).toBeGreaterThan(0);
  const named = tasks.groups.filter((g) => g.key !== null).length;
  if (named) await expect(page.getByTestId('usage-top-tasks').locator('li')).toHaveCount(Math.min(named, 10));
  const top = page.getByTestId('usage-top-runs');
  await expect(top.locator('li')).toHaveCount(Math.min(runs.groups.filter((g) => g.key !== null).length, 10));
  await expect(top.locator('a[href*="/runs/"], a[href="/controller"]').first()).toBeVisible();
  await check(page, w, info, 'usage-spend');
  // Lanes, worker runs only: the URL keeps both; a lane links to the board's lanes view.
  await page.getByRole('button', { name: 'Lanes', exact: true }).click();
  await page.getByRole('button', { name: 'Worker runs', exact: true }).click();
  await expect(page).toHaveURL(/spend=lane/);
  await expect(page).toHaveURL(/kind=work/);
  const lanes = await q('lane', 'work');
  await expect(table.locator('tr[data-spend-group]')).toHaveCount(lanes.groups.length);
  if (lanes.groups.some((g) => g.key !== null && g.context))
    await expect(table.locator('a[href*="view=lanes"]').first()).toBeVisible();
  await check(page, w, info, 'usage-spend-lanes');
  await page.evaluate(() => localStorage.setItem('vm-theme', 'dark'));
  await page.reload();
  await settle(page);
  await check(page, w, info, 'usage-spend-lanes-dark');
  await page.evaluate(() => localStorage.removeItem('vm-theme'));
});

test('usage: efficiency - cache, wasted spend with its runs, cost per finished task and per-day trend (VM-1010)', async ({
  page,
}, info) => {
  const w = watch(page);
  const since = new Date(Math.floor(Date.now() / 60_000) * 60_000 - 30 * 86_400_000).toISOString();
  type E = {
    wasted: { runs: { run_id: string }[]; reasons: { reason: string; runs: number }[] };
    finished_tasks: { by_type: unknown[] };
    throughput: { done: number }[];
  };
  const e = await api<E>(page, `/usage/efficiency?since=${encodeURIComponent(since)}`);
  await page.goto(`${base()}/usage?range=30d`);
  await settle(page);
  const section = page.getByTestId('usage-efficiency');
  for (const label of ['Cache reads', 'Wasted spend', 'Cost per finished task', 'Tasks done'])
    await expect(section.locator(`section:has(> div:text-is("${label}"))`)).toBeVisible();
  await expect(section.getByTestId('usage-done-chart')).toBeVisible();
  if (e.wasted.runs.length) {
    const runs = section.getByTestId('usage-wasted-runs').locator('li');
    await expect(runs).toHaveCount(e.wasted.runs.length);
    // Each wasted run links to the run (or the controller page).
    await expect(runs.first().locator('a').first()).toHaveAttribute('href', /\/runs\/|\/controller/);
    await expect(section.getByTestId('usage-waste-reasons').locator('li')).toHaveCount(
      e.wasted.reasons.filter((r) => r.runs > 0).length,
    );
  } else await expect(section).toContainText('No wasted spend in this range.');
  if (e.throughput.some((d) => d.done > 0)) await expect(section.getByTestId('usage-cost-trend')).toBeVisible();
  await section.scrollIntoViewIfNeeded();
  await check(page, w, info, 'usage-efficiency');
  await page.evaluate(() => localStorage.setItem('vm-theme', 'dark'));
  await page.reload();
  await settle(page);
  await page.getByTestId('usage-efficiency').scrollIntoViewIfNeeded();
  await check(page, w, info, 'usage-efficiency-dark');
  await page.evaluate(() => localStorage.removeItem('vm-theme'));
});

test('usage: nodes - CPU, memory used vs reserved, disk and run charts per node, runs of a hovered bucket (VM-1011)', async ({
  page,
}, info) => {
  const w = watch(page);
  type R = { nodes: { name: string; samples: unknown[] }[]; runs: unknown[] };
  for (const range of ['24h', '7d', '30d'] as const) {
    const r = await api<R>(page, `/usage/nodes?range=${range}`);
    await page.goto(`${base()}/usage?range=${range}`);
    await settle(page);
    const blocks = page.getByTestId('usage-node');
    await expect(blocks).toHaveCount(r.nodes.length);
    const withData = r.nodes.findIndex((n) => n.samples.length > 0);
    if (withData < 0) continue;
    const block = blocks.nth(withData);
    for (const label of ['CPU', 'Memory', 'Disk', 'Runs'])
      await expect(block.locator(`span:text-is("${label}")`)).toBeVisible();
    await expect(block.locator('svg[role="img"]')).toHaveCount(4);
    await expect(block.getByText('reserved by runs')).toBeVisible();
    if (range !== '7d') continue;
    // Hovering a chart's right end shows that bucket in every chart and the runs active in it.
    await block.scrollIntoViewIfNeeded();
    const chart = block.locator('svg[role="img"]').first();
    const box = (await chart.boundingBox())!;
    await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2);
    await expect(block.getByText(/^Runs active /)).toBeVisible();
    await expect(block.getByLabel('Active runs').or(block.getByText(/^No runs on /))).toBeVisible();
    await check(page, w, info, 'usage-nodes');
  }
  await page.evaluate(() => localStorage.setItem('vm-theme', 'dark'));
  await page.goto(`${base()}/usage?range=24h`);
  await settle(page);
  await page
    .getByTestId('usage-node')
    .first()
    .scrollIntoViewIfNeeded()
    .catch(() => undefined);
  await check(page, w, info, 'usage-nodes-dark');
  await page.evaluate(() => localStorage.removeItem('vm-theme'));
});

test('usage: Runs and Average run tiles agree with the runs list; sessions are no failures (VM-410)', async ({
  page,
}, info) => {
  const w = watch(page);
  const since = new Date(Math.floor(Date.now() / 60_000) * 60_000 - 7 * 86_400_000).toISOString();
  type R = { mode: string; status: string; started_at: string | null; ended_at: string | null };
  const runs = await api<R[] | { items: R[] }>(page, `/runs?since=${encodeURIComponent(since)}&limit=500`);
  const list = Array.isArray(runs) ? runs : runs.items;
  const ended = ['succeeded', 'failed', 'stopped', 'lost', 'yielded', 'limited'];
  const work = list.filter((r) => !['chat', 'controller'].includes(r.mode) && ended.includes(r.status));
  const ok = work.filter((r) => r.status === 'succeeded').length;
  const timed = list.filter(
    (r) => ended.includes(r.status) && r.started_at && r.ended_at && r.ended_at >= r.started_at,
  ).length;
  // The seed has stopped/failed chat and controller sessions: they must not drag the rate down.
  expect(list.some((r) => ['chat', 'controller'].includes(r.mode) && r.status !== 'running')).toBe(true);
  await page.goto(`${base()}/usage`);
  const tile = (label: string) => page.locator(`section:has(> div:text-is("${label}"))`);
  await expect(tile('Runs')).toContainText(`${Math.round((ok / work.length) * 100)}% of ${work.length} succeeded`);
  await expect(tile('Average run')).toContainText(`${timed} timed run`);
  await check(page, w, info, 'usage-kpis-sessions');
  await page.evaluate(() => localStorage.setItem('vm-theme', 'dark'));
  await page.reload();
  await expect(tile('Runs')).toContainText(`of ${work.length} succeeded`);
  await check(page, w, info, 'usage-kpis-sessions-dark');
  await page.evaluate(() => localStorage.removeItem('vm-theme'));
});

test('usage: the Runs tile shows tasks verified per test run (VM-511)', async ({ page }, info) => {
  const w = watch(page);
  // The seed's two ended test runs of Sync Music verified or rejected 3 + 2 tasks; other tests may add test runs to
  // the shared master, so the tile is compared with the stats of the page's own range.
  const since = new Date(Math.floor(Date.now() / 60_000) * 60_000 - 7 * 86_400_000).toISOString();
  type S = { groups: { key: Record<string, string | null>; test_tasks?: { runs: number; tasks: number } }[] };
  const stats = await api<S>(page, `/runs/stats?group_by=project_id&since=${encodeURIComponent(since)}`);
  const sum = { runs: 0, tasks: 0 };
  for (const g of stats.groups) {
    sum.runs += g.test_tasks?.runs ?? 0;
    sum.tasks += g.test_tasks?.tasks ?? 0;
  }
  expect(sum.runs).toBeGreaterThanOrEqual(2);
  expect(sum.tasks).toBeGreaterThanOrEqual(5);
  const mean = sum.tasks / sum.runs;
  const n = mean.toFixed(mean >= 10 || Number.isInteger(mean) ? 0 : 1);
  await page.goto(`${base()}/usage`);
  const tile = page.locator('section:has(> div:text-is("Runs"))');
  await expect(tile).toContainText(`${n} task${n === '1' ? '' : 's'} per test run`);
  await check(page, w, info, 'usage-test-tasks');
});

test('search: only query hits are marked, never Markdown bold of a memory body (VM-359)', async ({ page }, info) => {
  const w = watch(page);
  await page.goto(`${base()}/search?q=cart`);
  const results = page.getByRole('list', { name: 'Search results' });
  // The seeded "Project state" memory has `**in progress**` right before the "cart" hit.
  const state = results.getByRole('listitem').filter({ hasText: 'Project state' });
  await expect(state).toContainText('in progress');
  await expect(state.locator('mark')).toHaveText(['cart']);
  const snippets = results.locator('li a > span.line-clamp-2');
  expect(await snippets.count()).toBeGreaterThan(1);
  for (const text of await snippets.allTextContents()) expect(text).not.toContain('**');
  const words = (await snippets.allTextContents()).flatMap((t) => t.match(/\bcart\w*/gi) ?? []);
  const marks = await results.locator('mark').allTextContents();
  expect(marks.length).toBe(words.length);
  for (const m of marks) expect(m).toMatch(/^cart\w*$/i);
  await check(page, w, info, 'search-bold-not-marked');
});

test('search cosmetics: full titles on phones, no orange inbox pill, plain snippets, every chip counted (VM-379)', async ({
  page,
}, info) => {
  const w = watch(page);
  const phone = info.project.name === 'phone';
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.goto(`${base()}/search?q=checkout`);
    await settle(page);
    const results = page.getByRole('list', { name: 'Search results' });
    await expect(results.getByRole('listitem').first()).toBeVisible();
    // Titles are never cut on a phone (they wrap; the meta goes below).
    if (phone) {
      const cut = await results
        .locator('li a > span:first-child > span.font-semibold')
        .evaluateAll((els) => els.filter((e) => e.scrollWidth > e.clientWidth + 1).length);
      expect(cut, `${theme}: truncated titles`).toBe(0);
    }
    // No orange type pill: inbox results use a neutral tone.
    const acColour = await page.evaluate(() => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--ac)';
      document.body.append(probe);
      const c = getComputedStyle(probe).color;
      probe.remove();
      return c;
    });
    const inboxPill = results.getByText('inbox', { exact: true }).first();
    await expect(inboxPill).toBeVisible();
    expect(await inboxPill.evaluate((e) => getComputedStyle(e).color)).not.toBe(acColour);
    // Snippets have no leading Markdown block markers.
    for (const text of await results.locator('li a > span.line-clamp-2').allTextContents()) {
      expect(text, `${theme}: snippet '${text}'`).not.toMatch(/(^|\n)\s*…?\s*(#{1,6}|[-*+]|>)\s/);
    }
    await check(page, w, info, `vm379-search-${theme}`);
    // Counts stay on every type chip after picking one; Files shows a dash.
    const filters = page.getByRole('group', { name: 'Filters' });
    await filters.getByRole('button', { name: /^Tasks/ }).click();
    await settle(page);
    for (const label of ['Tasks', 'Inbox', 'Memory']) {
      await expect(filters.getByRole('button', { name: new RegExp(`^${label}`) })).toHaveText(
        new RegExp(`^${label}\\s*\\d+$`),
      );
    }
    await expect(filters.getByRole('button', { name: 'Files' })).toHaveText(/^Files\s*–$/);
    await check(page, w, info, `vm379-search-tasks-${theme}`);
  }
});

test('history cosmetics: words unbroken, real line breaks, title as typed, More active on phones (VM-380)', async ({
  page,
}, info) => {
  const w = watch(page);
  const phone = info.project.name === 'phone';
  const shop = await api<Item>(page, '/projects/shop');
  const tasks = (await api<{ items: { id: string; title: string }[] }>(page, `/projects/${shop.id}/tasks?limit=200`))
    .items;
  const vat = tasks.find((t) => t.title === 'Checkout: apply VAT per country')!;
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.goto(`${base()}/history?entity=task&project=shop&id=${vat.id}&v=1`);
    await settle(page);
    // The title keeps its case.
    const title = page.getByText(/^task · SHO-\d+ Checkout: apply VAT per country$/);
    await expect(title).toBeVisible();
    expect(await title.evaluate((e) => getComputedStyle(e).textTransform)).toBe('none');
    // The multi-line description renders as lines, no literal \n; diff lines wrap at word boundaries.
    const changes = page.getByLabel('Changes');
    const description = changes.locator('div').filter({ hasText: 'description:' });
    await expect(description).toContainText('gross.');
    await expect(description).not.toContainText('\\n');
    expect((await description.innerText()).split('\n').length).toBeGreaterThan(1);
    const breaks = await changes
      .locator('div')
      .evaluateAll((els) => els.map((e) => getComputedStyle(e).wordBreak).filter((b) => b === 'break-all').length);
    expect(breaks).toBe(0);
    // The page note is prose, not mono.
    const note = page.getByText('every version is kept', { exact: false });
    expect(await note.evaluate((e) => getComputedStyle(e).fontFamily)).not.toMatch(/mono/i);
    if (phone) {
      await expect(page.getByRole('navigation').getByRole('link', { name: 'More' })).toHaveAttribute(
        'aria-current',
        'page',
      );
    }
    await check(page, w, info, `vm380-history-${theme}`);
  }
});

test('jobs cosmetics: dark log with cursor, sentence-case headers, progress readable, phone card actions (VM-432)', async ({
  page,
}, info) => {
  const w = watch(page);
  const phone = info.project.name === 'phone';
  const jobs = (await api<{ items: { id: string; kind: string; status: string }[] }>(page, '/jobs?limit=200')).items;
  const running = jobs.find((j) => j.kind === 'image_build' && j.status === 'running')!;
  const failed = jobs.find((j) => j.kind === 'prune' && j.status === 'failed')!;
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.goto(`${base()}/jobs`);
    await settle(page);
    if (!phone) {
      const header = page.locator('thead th').first();
      expect(await header.evaluate((e) => getComputedStyle(e).textTransform)).toBe('none');
      const progress = page.getByTitle('step 7/11 · installing playwright browsers').first();
      expect(await progress.evaluate((e) => e.scrollWidth <= e.clientWidth + 1), `${theme}: progress cut`).toBe(true);
    } else {
      const runningCard = page.getByRole('group', { name: 'Actions of image_build' }).first();
      await expect(runningCard.getByRole('button', { name: 'Logs' })).toBeVisible();
      await expect(runningCard.getByRole('button', { name: 'Cancel' })).toBeVisible();
      const failedCard = page.getByRole('group', { name: 'Actions of prune' }).first();
      await expect(failedCard.getByRole('button', { name: 'Retry' })).toBeVisible();
      await expect(failedCard.getByRole('button', { name: 'Logs' })).toBeVisible();
      await expect(page.locator('li').filter({ hasText: 'image_build' }).first()).toContainText(/ ago|just now/);
    }
    await check(page, w, info, `vm432-jobs-${theme}`);
    // Drawer of the running job: the log is a terminal surface in both themes, the latest line has the cursor.
    await page.goto(`${base()}/jobs?job=${running.id}`);
    await settle(page);
    const log = page.getByRole('region', { name: 'Job log' }).locator('pre');
    await expect(log).toContainText('playwright install');
    expect(await log.evaluate((e) => getComputedStyle(e).backgroundColor)).toBe('rgb(11, 13, 16)');
    await expect(log.locator('[data-log-cursor]')).toHaveCount(1);
    await check(page, w, info, `vm432-drawer-running-${theme}`);
    // Drawer of the failed job: the error is flush with the log.
    await page.goto(`${base()}/jobs?job=${failed.id}`);
    await settle(page);
    const drawer = page.getByRole('complementary', { name: 'Job details' });
    const error = drawer.getByText('docker: permission denied', { exact: false }).first();
    const [errorBox, logBox] = await Promise.all([
      error.boundingBox(),
      drawer.getByRole('region', { name: 'Job log' }).boundingBox(),
    ]);
    expect(Math.abs(errorBox!.x - logBox!.x)).toBeLessThanOrEqual(1);
    await check(page, w, info, `vm432-drawer-failed-${theme}`);
  }
});

test('usage and accounts cosmetics: aligned columns, N buckets, names, mono ids, limit cells, footer Start (VM-433)', async ({
  page,
}, info) => {
  const w = watch(page);
  const phone = info.project.name === 'phone';
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    // Usage: N bars for an N-day range, distinct 24 h labels, a fixed-width project select.
    await page.goto(`${base()}/usage?range=24h`);
    await settle(page);
    const axis = page.locator('div.justify-between.font-mono.text-tx3').first();
    const labels = await axis.locator('span').allInnerTexts();
    expect(labels[0], `${theme}: 24 h start and end differ`).not.toBe(labels[2]);
    await page.goto(`${base()}/usage`);
    await settle(page);
    const select = page.getByRole('combobox', { name: 'Project' });
    if (!phone) expect((await select.boundingBox())!.width).toBeLessThanOrEqual(241);
    // Most expensive runs: project names, costs in one column, a status cue on phones.
    const top = page.locator('section, div').filter({ has: page.getByText('Most expensive runs', { exact: true }) });
    const rows = top.last().locator('ul > li');
    expect(await rows.count()).toBeGreaterThan(1);
    const text = await rows.allInnerTexts();
    expect(text.join('\n')).not.toMatch(/\bsync-music\b|\bkvartyrna-bukhhalteriia\b/);
    const costs = rows.locator('span.w-\\[64px\\]');
    const xs = await costs.evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().right)));
    expect(new Set(xs).size, `${theme}: costs in one column`).toBe(1);
    if (phone) expect(await rows.locator('[role="img"]').count()).toBe(await rows.count());
    // Breakdown › Models: model names in mono.
    await page.goto(`${base()}/usage?by=model`);
    await settle(page);
    const model = page.locator('table td').first().locator('span, a').first();
    expect(await model.evaluate((e) => getComputedStyle(e).fontFamily)).toMatch(/mono/i);
    await check(page, w, info, `vm433-usage-${theme}`);

    // Accounts: the vault secret whole; two limit lines without a dangling separator; the rank on the name's line.
    await page.goto(`${base()}/accounts`);
    await settle(page);
    const secret = page.getByTitle('CLAUDE_SETUP_TOKEN').filter({ visible: true }).first();
    await expect(secret).toBeVisible();
    expect(await secret.evaluate((e) => e.scrollWidth <= e.clientWidth + 1)).toBe(true);
    const via = page
      .getByText(/tok via VibeMachine$/)
      .filter({ visible: true })
      .first();
    expect((await via.innerText()).trim()).toMatch(/^\S+ tok via VibeMachine$/);
    await check(page, w, info, `vm433-accounts-${theme}`);
    // Logins per node: the secret name in mono.
    await page.getByRole('radio', { name: 'Logins per node' }).click();
    if (!phone) {
      const name = page.locator('table').getByText('CLAUDE_SETUP_TOKEN', { exact: true }).first();
      await expect(name).toHaveCSS('font-family', /mono/i);
    }
    // Add account › Log in here: Start in the footer, like the other methods' primary action.
    await page.getByRole('button', { name: 'Account', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button').filter({ hasText: 'Log in here' }).click();
    await expect(dialog.locator('footer').getByRole('button', { name: 'Start', exact: true })).toBeVisible();
    await check(page, w, info, `vm433-add-login-${theme}`);
    await dialog.getByRole('button', { name: 'Back' }).click();
    await page.keyboard.press('Escape');
  }
  if (!phone) {
    // 1920: the board's tab divider ends at the content edges; Breakdown and Most expensive runs side by side.
    await page.setViewportSize({ width: 1920, height: 1000 });
    await page.goto(`${base()}/projects/shop/board`);
    await settle(page);
    const nav = page.getByRole('navigation', { name: 'Project sections' });
    const head = page.getByTestId('project-head').locator('h1').first();
    const [navBox, headBox] = await Promise.all([nav.boundingBox(), head.boundingBox()]);
    expect(Math.abs(navBox!.x - headBox!.x)).toBeLessThanOrEqual(1);
    await check(page, w, info, 'vm433-board-1920');
    await page.goto(`${base()}/usage`);
    await settle(page);
    const [b, t] = await Promise.all([
      page.getByText('Breakdown', { exact: true }).boundingBox(),
      page.getByText('Most expensive runs', { exact: true }).boundingBox(),
    ]);
    expect(Math.abs(b!.y - t!.y)).toBeLessThanOrEqual(2);
    await check(page, w, info, 'vm433-usage-1920');
  }
});

test('task attachments: no empty line above run screenshots, the run named once (VM-549)', async ({ page }, info) => {
  const w = watch(page);
  // The seeded design task with its run's screenshots (its key depends on the seed order).
  const music = await api<Item>(page, '/projects/sync-music');
  const tasks = (await api<{ items: { key: string; title: string }[] }>(page, `/projects/${music.id}/tasks?limit=200`))
    .items;
  const design = tasks.find((t) => t.title === 'Design the playlist export page')!;
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.goto(`${base()}/projects/sync-music/board?task=${design.key}`);
    await settle(page);
    const drawer = page.locator('[aria-label="Task details"]').first();
    const group = drawer.getByText(/^from run [0-9a-z]{8}$/).first();
    await group.scrollIntoViewIfNeeded();
    await expect(group).toBeVisible();
    await expect(drawer.getByText(/run run/)).toHaveCount(0);
    await expect(drawer.getByText('No files attached to this task yet.')).toHaveCount(0);
    await check(page, w, info, `vm549-attachments-${theme}`);
  }
});

test('inbox context renders Markdown: code, bold, no backticks (VM-572)', async ({ page }, info) => {
  const w = watch(page);
  const items = (await api<{ items: { id: string; context: string }[] }>(page, '/inbox?status=open&limit=200')).items;
  const withCode = items.find((i) => /`[^`\n]+`/.test(i.context))!;
  expect(withCode, 'a seeded open item with inline code in its context').toBeTruthy();
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.goto(`${base()}/inbox?item=${withCode.id}`);
    await settle(page);
    const context = page.locator('section:has(> h3:text-is("Context"))').filter({ visible: true }).first();
    await expect(context.locator('code').first()).toBeVisible();
    await expect(context).not.toContainText('`');
    await check(page, w, info, `vm572-inbox-context-${theme}`);
  }
});

test('search transcripts: a run hit after the gc backfill opens the run (VM-9)', async ({ page }, info) => {
  const w = watch(page);
  const gc = await page.request.post(`${base()}/api/v1/system/gc`, { data: {} });
  expect(gc.ok()).toBe(true);
  const { job_id } = (await gc.json()) as { job_id: string };
  await expect
    .poll(async () => (await api<{ status: string }>(page, `/jobs/${job_id}`)).status, { timeout: loadMs(30_000) })
    .toBe('succeeded');
  await page.goto(`${base()}/search?q=redirect&types=run`);
  const results = page.getByRole('list', { name: 'Search results' });
  const hit = results.getByRole('link').first();
  await expect(hit).toContainText('chat run');
  await expect(hit).toContainText('redirect');
  await check(page, w, info, 'search-transcripts');
  await hit.click();
  await expect(page).toHaveURL(/\/runs\/[0-9A-Z]{26}/);
});

test('settings: full machine access — Danger zone card, confirm, project and node badges, refusal hint (VM-36)', async ({
  page,
}, info) => {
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
});

test('settings: test machines — node switch in Runtime & isolation, project switch in the Danger zone with the allowing nodes (VM-664)', async ({
  page,
}, info) => {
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
          (await api<{ effective_settings?: Record<string, unknown> }>(page, `/nodes/${node.id}`)).effective_settings?.[
            'runtime.allow_test_machines'
          ],
      )
      .toBe(true);

    // Back in the project: the node is listed; turning the switch on asks first.
    await page.goto(`${base()}/projects/shop/settings?section=danger`);
    await settle(page);
    await expect(card.getByTestId('test-machine-nodes')).toContainText(`Nodes that allow test machines: ${node.name}`);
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
});

test('board: tasks waiting for the owner sit below a "Waiting for you" divider in In progress, tinted, with what to do (VM-339)', async ({
  page,
}, info) => {
  const w = watch(page);
  const projects = await api<{ items: (Item & { slug?: string })[] }>(page, '/projects?limit=100');
  const shop = projects.items.find((p) => p.slug === 'shop')!;
  const seeded = await api<{ items: Record<string, unknown>[] }>(page, `/projects/${shop.id}/tasks?limit=1`);
  const t0 = seeded.items[0]!;
  const id = (n: number) => `01JWAITOWNER000000000000${String(n).padStart(2, '0')}`;
  const item = (n: number) => `01JWAITITEM0000000000000${String(n).padStart(2, '0')}`;
  const task = (n: number, over: Record<string, unknown>) => ({
    ...t0,
    id: id(n),
    key: `VM-${900 + n}`,
    priority: 1,
    labels: [],
    depends_on: [],
    owner_review: false,
    attempts: 0,
    waiting_on: null,
    version: 1,
    ...over,
  });
  const tasks = [
    task(1, { status: 'in_progress', title: 'Board: drag cards between columns' }),
    task(2, { status: 'blocked', title: 'Deploy to the dev instance (needs a token)' }),
    task(3, {
      status: 'waiting',
      waiting_on: item(3),
      priority: 0,
      title: 'Host runtime: systemd units for runs',
    }),
    task(4, {
      status: 'waiting',
      waiting_on: item(4),
      title: 'Імпорт показників лічильників — перевірка на телефоні власника',
    }),
    // Waiting on another project's request: today's look, not "Waiting for you".
    task(5, { status: 'waiting', waiting_on: '01JWAITREQUEST00000000000001', title: 'Wait for the shared login task' }),
    task(6, { status: 'ready', title: 'Something to do next' }),
  ];
  const now = Date.now();
  const inboxItem = (n: number, hoursAgo: number, steps: string) => ({
    id: item(n),
    project_id: shop.id,
    type: 'owner_task',
    title: `Owner check needed: VM-${900 + n} …`,
    context: `## Steps for the owner\n${steps}\n\nAnswer **Done** when it works, or **Failed** with what you saw.`,
    status: 'open',
    urgency: 'normal',
    blocking: false,
    options: [
      { key: 'done', label: 'Done — it works' },
      { key: 'failed', label: 'Failed' },
    ],
    default_option: null,
    answer: null,
    task_ids: [id(n)],
    run_id: null,
    created_by: 'run:01JRUN',
    created_at: new Date(now - hoursAgo * 3_600_000).toISOString(),
    updated_at: new Date(now - hoursAgo * 3_600_000).toISOString(),
  });
  const items = [
    inboxItem(
      3,
      14,
      '1. Run scripts/host-it.sh on the host (needs sudo -n; units vibem-run-it-*, stopped and reset afterwards) and paste the summary line',
    ),
    inboxItem(4, 50, '- Відкрийте дошку на телефоні й перевірте, що картки не перекриваються'),
  ];
  await page.route(`**/api/v1/projects/${shop.id}/tasks?*`, (r) =>
    r.request().method() === 'GET' ? r.fulfill({ json: { items: tasks, next_cursor: null } }) : r.fallback(),
  );
  await page.route('**/api/v1/inbox?*', (r) => {
    const url = new URL(r.request().url());
    if (r.request().method() !== 'GET' || url.searchParams.get('project') !== shop.id) return r.fallback();
    return r.fulfill({ json: { items, next_cursor: null } });
  });
  const phone = info.project.name === 'phone';
  await page.goto(`${base()}/projects/shop/board`);
  if (phone) await page.getByRole('tab', { name: /In progress/ }).click();
  const col = page.locator('section[data-column="in_progress"]');
  await expect(col.getByText('VM-901', { exact: true })).toBeVisible();
  const waiting = col.getByRole('list', { name: 'Waiting for you' });
  await expect(col.getByRole('separator').filter({ hasText: 'Waiting for you' })).toContainText('2');
  // Below the working cards, P0 first; the request-waiting and blocked cards stay above with today's look.
  await expect(waiting.locator('article')).toHaveCount(2);
  expect(await waiting.locator('article').evaluateAll((a) => a.map((x) => x.getAttribute('aria-label')))).toEqual([
    'VM-903 Host runtime: systemd units for runs',
    'VM-904 Імпорт показників лічильників — перевірка на телефоні власника',
  ]);
  const working = col.locator('[data-drop-zone="in_progress"] article');
  await expect(working).toHaveCount(3);
  await expect(working.and(page.locator('[data-owner-wait]'))).toHaveCount(0);
  const toBottom = async () => {
    await col.locator('.overflow-y-auto').evaluate((el) => (el.scrollTop = el.scrollHeight));
    await page.waitForTimeout(100);
  };
  const note = waiting.getByTestId('owner-wait-note').first();
  await expect(note).toContainText('Owner check: Run scripts/host-it.sh on the host');
  await expect(note).toContainText('waiting 14 h');
  await expect(waiting.getByTestId('owner-wait-note').nth(1)).toContainText('waiting 2 d');
  // At most two lines of note text (plus the age line).
  const lines = await note
    .locator('span.line-clamp-2')
    .evaluate((el) => Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight)));
  expect(lines).toBeLessThanOrEqual(2);
  await toBottom();
  await waiting.screenshot({ path: join(SHOTS, info.project.name, 'board-waiting-for-you-cards.png') });
  await check(page, w, info, 'board-waiting-for-you');
  // The "Blocked / waiting" chip (`?stuck=1`; on phones behind the filter toggle) still narrows to blocked + waiting.
  await page.goto(`${base()}/projects/shop/board?stuck=1`);
  if (phone) await page.getByRole('tab', { name: /In progress/ }).click();
  await expect(col.getByText('VM-902', { exact: true })).toBeVisible();
  await expect(col.getByText('VM-901', { exact: true })).toHaveCount(0);
  await expect(waiting.locator('article')).toHaveCount(2);
  if (!phone) await expect(page.getByRole('button', { name: /Blocked \/ waiting/ })).toBeVisible();
  // Dark theme: the tint stays readable.
  await page.evaluate(() => localStorage.setItem('vm-theme', 'dark'));
  await page.reload();
  if (phone) await page.getByRole('tab', { name: /In progress/ }).click();
  await expect(waiting.locator('article')).toHaveCount(2);
  await toBottom();
  await waiting.screenshot({ path: join(SHOTS, info.project.name, 'board-waiting-for-you-cards-dark.png') });
  await check(page, w, info, 'board-waiting-for-you-dark');
  await page.evaluate(() => localStorage.removeItem('vm-theme'));
  // List view: the same note line.
  await page.goto(`${base()}/projects/shop/board?view=list`);
  await expect(page.getByTestId('owner-wait-note')).toHaveCount(2);
  await check(page, w, info, 'board-waiting-for-you-list');
  // Classic columns: the Waiting column's cards carry the note.
  await page.evaluate(() => localStorage.setItem('vm-board', JSON.stringify({ columns: 'classic' })));
  await page.goto(`${base()}/projects/shop/board`);
  if (phone) await page.getByRole('tab', { name: /Waiting/ }).click();
  await expect(page.locator('section[data-column="waiting"]').getByTestId('owner-wait-note')).toHaveCount(2);
  await check(page, w, info, 'board-waiting-for-you-classic');
  await page.evaluate(() => localStorage.removeItem('vm-board'));
  // The note opens the inbox item.
  await page.goto(`${base()}/projects/shop/board`);
  if (phone) await page.getByRole('tab', { name: /In progress/ }).click();
  await waiting.getByTestId('owner-wait-note').first().click();
  await expect(page).toHaveURL(new RegExp(`/inbox\\?item=${item(3)}`));
});

/** Serves `/api/v1/health` with `web_build` from `id()` (a fake deploy, VM-343); the rest stays real. */
async function fakeBuild(page: Page, id: () => string): Promise<void> {
  await page.route(/\/api\/v1\/health(\?.*)?$/, async (route) => {
    const response = await route.fetch();
    const health = (await response.json()) as Record<string, unknown>;
    return route.fulfill({ response, json: { ...health, web_build: id() } });
  });
}

/** Counts the page's full loads (a self-reload is one more). */
function countLoads(page: Page): { n: number } {
  const loads = { n: 0 };
  page.on('load', () => loads.n++);
  return loads;
}

const askForUpdate = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event('focus')));

test('self-update: an idle page reloads once on a new build, keeps route and scroll, no reload loop (VM-343)', async ({
  page,
}, info) => {
  const w = watch(page);
  const real = (await api<{ web_build: string | null }>(page, '/health')).web_build;
  expect(real, 'the built UI names its build id').toMatch(/^[A-Za-z0-9._-]+$/);
  // Every build ships its own service worker (the id is stamped into sw.js).
  expect(await (await page.request.get(`${base()}/sw.js`)).text()).toContain(`vibem-shell-\${BUILD}`);
  expect(await (await page.request.get(`${base()}/sw.js`)).text()).toContain(`const BUILD = '${real}'`);
  let served = real!;
  await fakeBuild(page, () => served);
  const loads = countLoads(page);
  const url = `${base()}/activity?q=`;
  await page.goto(url);
  await settle(page);
  // The service worker of this build took over at once (skipWaiting + clients.claim) with its own shell cache.
  if (await page.evaluate(() => window.isSecureContext && 'serviceWorker' in navigator)) {
    await page.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: loadMs(10_000) });
    expect(await page.evaluate(() => caches.keys())).toContain(`vibem-shell-${real}`);
  }
  const top = await page.evaluate(() => {
    const main = document.getElementById('main')!;
    main.scrollTop = Math.min(300, main.scrollHeight - main.clientHeight);
    return main.scrollTop;
  });
  expect(loads.n).toBe(1);
  // A deploy: the master now serves another build. The next check reloads the page by itself.
  served = 'fake-build-2';
  await Promise.all([page.waitForEvent('load'), askForUpdate(page)]);
  await settle(page);
  expect(page.url()).toBe(url);
  await expect.poll(() => page.evaluate(() => document.getElementById('main')!.scrollTop)).toBeGreaterThan(top - 3);
  // Still the old bundle after the reload (a cache in between): only the banner, no second reload.
  const banner = page.getByTestId('update-banner');
  await expect(banner).toContainText('VibeMachine was updated');
  await expect(banner.getByRole('button', { name: 'Reload' })).toBeVisible();
  await askForUpdate(page);
  await page.waitForTimeout(1500);
  expect(loads.n).toBe(2);
  await check(page, w, info, 'update-banner-stuck');
  await page.unroute(/\/api\/v1\/health(\?.*)?$/);
});

test('self-update: mid-edit (dialog, composer) the banner shows and the page reloads once the edit ends (VM-343)', async ({
  page,
}, info) => {
  const w = watch(page);
  const real = (await api<{ web_build: string | null }>(page, '/health')).web_build!;
  let served = real;
  await fakeBuild(page, () => served);
  const loads = countLoads(page);
  const banner = page.getByTestId('update-banner');

  // 1. An unsaved dialog: ticked a checkbox in the node's Allowed modes dialog.
  const id = (await api<{ items: Item[] }>(page, '/nodes')).items[0]!.id;
  await page.goto(`${base()}/nodes/${id}/settings`);
  await settle(page);
  await page
    .getByTestId('node-settings')
    .locator('[data-key="runtime.allowed_modes"]')
    .getByRole('button', { name: 'Edit Allowed modes' })
    .click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('checkbox', { name: 'research', exact: true }).click();
  served = 'fake-build-dialog';
  await askForUpdate(page);
  await expect(banner).toContainText('VibeMachine was updated');
  await expect(banner).toContainText('reloads by itself when you finish this edit');
  await page.waitForTimeout(2500);
  expect(loads.n).toBe(1);
  await expect(dialog).toBeVisible();
  await page.screenshot({ path: join(SHOTS, info.project.name, 'update-banner-held-viewport.png') });
  await check(page, w, info, 'update-banner-held');
  // Cancel ends the edit: the page reloads by itself, on the same route.
  await Promise.all([page.waitForEvent('load'), dialog.getByRole('button', { name: 'Cancel' }).click()]);
  await settle(page);
  expect(new URL(page.url()).pathname).toBe(`/nodes/${id}/settings`);
  expect(loads.n).toBe(2);

  // 2. A typed composer message: held until the text is sent or cleared.
  await page.goto(`${base()}/controller`);
  await settle(page);
  const before = loads.n;
  const text = page.getByRole('textbox', { name: /message/i }).last();
  await text.fill('half-typed message');
  await text.blur();
  served = 'fake-build-composer';
  await askForUpdate(page);
  await expect(banner).toContainText('reloads by itself when you finish this edit');
  await page.waitForTimeout(2500);
  expect(loads.n).toBe(before);
  await Promise.all([page.waitForEvent('load'), text.fill('')]);
  await settle(page);
  expect(new URL(page.url()).pathname).toBe('/controller');

  // 3. A save, send or upload in flight (a held mutation): no reload until it finished.
  await page.goto(`${base()}/nodes/${id}/settings`);
  await settle(page);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  await page.route(new RegExp(`/api/v1/nodes/${id}$`), async (route) => {
    if (route.request().method() !== 'PATCH') return route.continue();
    await gate;
    return route.abort();
  });
  await page
    .getByTestId('node-settings')
    .locator('[data-key="runtime.allowed_modes"]')
    .getByRole('button', { name: 'Edit Allowed modes' })
    .click();
  await dialog.getByRole('checkbox', { name: 'research', exact: true }).click();
  await dialog.getByRole('button', { name: 'Save' }).click();
  const held = loads.n;
  served = 'fake-build-upload';
  await askForUpdate(page);
  await expect(banner).toContainText('reloads by itself when you finish this edit');
  await page.waitForTimeout(2000);
  expect(loads.n).toBe(held);
  release();
  await page.unroute(new RegExp(`/api/v1/nodes/${id}$`));
  // The failed save keeps the dialog open: still mid-edit until it is closed.
  await Promise.all([
    page.waitForEvent('load'),
    dialog.getByRole('button', { name: 'Cancel' }).click({ timeout: loadMs(5_000) }),
  ]);
  expect(w.problems.filter((p) => !p.includes('/api/v1/nodes/'))).toEqual([]);
  await page.unroute(/\/api\/v1\/health(\?.*)?$/);
});

test('health: a node that stops heartbeating keeps one open offline item through the next self-test (VM-352)', async ({
  page,
}, info) => {
  test.setTimeout(150_000);
  const w = watch(page);
  const node = (await api<{ items: (Item & { name: string })[] }>(page, '/nodes')).items[0]!;
  // The seeded node never connects: the master marks it unreachable within about a minute of its start.
  await expect
    .poll(async () => (await api<{ status: string }>(page, `/nodes/${node.id}`)).status, { timeout: loadMs(120_000) })
    .toBe('unreachable');
  const key = `doctor:node.connection@${node.id}`;
  const openItems = async () =>
    (
      await api<{ items: (Item & { dedup_key?: string; title: string })[] }>(page, '/inbox?status=open&type=health')
    ).items.filter((i) => i.dedup_key === key);
  await expect.poll(async () => (await openItems()).length).toBe(1);
  // Earlier tests in this worker's master may have ended an earlier outage of the node (VM-450 cordons and uncordons
  // it, which resolves the item; VM-484): only recoveries from now on count.
  const recovered = async () =>
    (await api<{ items: { id: string; summary?: string }[] }>(page, '/activity?type=inbox.resolved&limit=200')).items
      .filter((e) => (e.summary ?? '').includes(`${node.name} is offline (recovered`))
      .map((e) => e.id);
  const earlier = await recovered();
  const run = await page.request.post(`${base()}/api/v1/doctor/run`, { data: {} });
  expect(run.ok()).toBe(true);
  const report = (await run.json()) as { report: { checks: { id: string; node_id: string | null; status: string }[] } };
  // Diagnostics says what the Nodes pages say.
  expect(report.report.checks.find((c) => c.id === 'node.connection' && c.node_id === node.id)?.status).toBe('fail');
  const after = await openItems();
  expect(after.map((i) => i.title)).toEqual([`Node ${node.name} is offline`]);
  expect((await recovered()).filter((id) => !earlier.includes(id))).toEqual([]);

  await page.goto(`${base()}/inbox`);
  await settle(page);
  await expect(page.getByText(`Node ${node.name} is offline`).first()).toBeVisible();
  await check(page, w, info, 'health-node-offline-inbox');
  await page.goto(`${base()}/activity`);
  await settle(page);
  await expect(page.getByText(/is offline \(recovered/)).toHaveCount(earlier.length);
  await page.goto(`${base()}/settings/diagnostics`);
  await settle(page);
  await expect(page.getByText(`${node.name} is unreachable`, { exact: false }).first()).toBeVisible();
  await check(page, w, info, 'health-node-offline-diagnostics');
});

test('inbox: updates are one calm digest with Update all and a resolved daily summary, not red health (VM-486)', async ({
  page,
}, info) => {
  const w = watch(page);
  const items = (
    await api<{ items: (Item & { type: string; title: string; dedup_key?: string; urgency: string })[] }>(
      page,
      '/inbox?status=open&type=update',
    )
  ).items;
  // Built by the master at start from the seeded node's OS updates and tool check: one item for all of it.
  expect(items.map((i) => [i.dedup_key, i.urgency])).toEqual([['updates', 'low']]);
  expect(items[0]!.title).toBe(
    'Updates available: lighthouse 12.9.0, playwright 1.65.0 on pi5-master · 3 OS updates (1 security), reboot required on pi5-master',
  );
  const health = (await api<{ items: { title: string }[] }>(page, '/inbox?status=open&type=health')).items;
  expect(health.filter((i) => /OS update|Tool update:/.test(i.title))).toEqual([]);

  await page.goto(`${base()}/inbox?type=update`);
  await settle(page);
  const card = page.getByText(items[0]!.title).first();
  await expect(card).toBeVisible();
  await expect(page.getByRole('button', { name: 'Update all' }).first()).toBeVisible();
  await check(page, w, info, 'inbox-updates-digest');
  // The seeded node is not connected: Update all says so instead of pretending.
  const apply = page.waitForResponse((r) => r.url().endsWith('/api/v1/updates/apply'));
  await page.getByRole('button', { name: 'Update all' }).first().click();
  expect((await apply).status()).toBe(409);
  await expect(page.getByText('none of the nodes with offered updates is connected').first()).toBeVisible();
  // The item itself: commands per line.
  await card.click();
  await expect(page.getByText('vibem tool update playwright --node pi5-master --version 1.65.0').first()).toBeVisible();
  await check(page, w, info, 'inbox-updates-digest-detail');

  // Today's automatic updates: one resolved, calm entry.
  await page.goto(`${base()}/inbox?view=archive&type=update`);
  await settle(page);
  await expect(page.getByText(/^Updated claude 2\.1\.333 → 2\.1\.334 on pi5-master/).first()).toBeVisible();
  await check(page, w, info, 'inbox-updates-applied');
});

test('research side mode: runs list mode, the side slot under the project header, board type filter (VM-224)', async ({
  page,
}, info) => {
  const w = watch(page);
  const created = await page.request.post(`${base()}/api/v1/projects/shop/tasks`, {
    data: { title: 'Compare message queues for the order events', type: 'research', allow_duplicate: true },
  });
  expect(created.ok()).toBe(true);
  const task = (await created.json()) as { id: string; key: string };
  try {
    // The scheduler card: a research line beside the work line (the e2e master has no connected node).
    const status = await api<{ projects: { slug: string; side?: { mode: string; state: string }[] }[] }>(
      page,
      '/scheduler',
    );
    expect(status.projects.find((p) => p.slug === 'shop')?.side?.map((s) => s.mode)).toEqual(['research', 'design']);
    await page.goto(`${base()}/projects/shop/board?type=research`);
    await settle(page);
    // Folded into the summary by default (VM-737): expand it.
    await page.getByTestId('project-scheduler-toggle').filter({ visible: true }).click();
    await expect(page.locator('[data-testid="project-side-line"][data-mode="research"]')).toContainText('Research ·');
    // Design has no ready task here: its idle slot is not shown (VM-521).
    await expect(page.locator('[data-testid="project-side-line"][data-mode="design"]')).toHaveCount(0);
    // Board: only research tasks.
    await expect(page.getByLabel('Type')).toHaveValue('research');
    await expect(page.getByText('Compare message queues for the order events').first()).toBeVisible();
    await expect(page.getByText('SH-12', { exact: true })).toHaveCount(0);
    await check(page, w, info, 'research-board-filter');
    // Runs list: research is a mode of the select.
    await page.goto(`${base()}/projects/shop/runs`);
    await settle(page);
    await page.getByLabel('Mode').selectOption('research');
    await expect(page).toHaveURL(/mode=research/);
    await settle(page);
    await check(page, w, info, 'research-runs-filter');
  } finally {
    await page.request.patch(`${base()}/api/v1/tasks/${task.id}`, {
      data: { status: 'cancelled', reason: 'e2e cleanup of the research filter test' },
    });
  }
});

test('research tasks filed for an asking task: Filed for / Research links in the task drawer (VM-225)', async ({
  page,
}, info) => {
  const w = watch(page);
  const post = async (data: object) => {
    const res = await page.request.post(`${base()}/api/v1/projects/shop/tasks`, {
      data: { ...data, allow_duplicate: true },
    });
    expect(res.ok()).toBe(true);
    return (await res.json()) as { id: string; key: string };
  };
  const asking = await post({ title: 'Pick the queue for order events' });
  const research = await post({
    title: 'Compare queues for the order events',
    type: 'research',
    for_task_id: asking.key,
    allow_tasks: true,
  });
  try {
    await page.goto(`${base()}/projects/shop/board?task=${research.key}`);
    await settle(page);
    const drawer = page.locator('[aria-label="Task details"]').first();
    await expect(drawer).toBeVisible();
    await expect(drawer).toContainText('Filed for');
    await expect(drawer).toContainText('Files tasks');
    await check(page, w, info, 'research-filed-for');
    await drawer.getByRole('button', { name: new RegExp(asking.key) }).click();
    await expect(drawer.getByTestId('task-filed-for')).toContainText(research.key);
    await check(page, w, info, 'research-asking-task');
  } finally {
    for (const t of [research, asking]) {
      await page.request.patch(`${base()}/api/v1/tasks/${t.id}`, {
        data: { status: 'cancelled', reason: 'e2e cleanup of the research link test' },
      });
    }
  }
});

test('settings: research runs — provider, model and effort rows; research in the prompt builder (VM-262)', async ({
  page,
}, info) => {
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
});

test('prompt builder: the dev Testing group shows and saves verification and allow e2e (VM-1123)', async ({
  page,
}, info) => {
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
});

test('settings: review-queue gate switch next to the test threshold, default on (VM-305)', async ({ page }, info) => {
  const w = watch(page);
  await page.goto(`${base()}/settings?setting=alternation.review_gate`);
  await settle(page);
  const row = page.locator('[data-setting="alternation.review_gate"]');
  await expect(row).toBeVisible();
  await expect(row).toContainText('Stop dev runs at a full review queue');
  await expect(row.getByRole('switch')).toBeChecked();
  await row.screenshot({ path: join(SHOTS, info.project.name, 'settings-review-gate-row.png') });
  await check(page, w, info, 'settings-review-gate');
});

test('design side mode: settings rows that save, the design prompt per project with revert, runs list, task screenshots (VM-522)', async ({
  page,
}, info) => {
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
});

test('prompt builder cosmetics: provenance edge, block header, reflowed text, runtime pill, inputs on s1, merge label (VM-733)', async ({
  page,
}, info) => {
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
});

test('prompt builder: merge runs take every pending branch — Merge tasks per run, plan-first steps (VM-327)', async ({
  page,
}, info) => {
  const w = watch(page);
  await page.goto(`${base()}/settings/prompts`);
  await settle(page);
  await page.getByRole('radiogroup', { name: 'Mode' }).getByRole('radio', { name: 'merge' }).click();
  await expect(page.getByText('Merge tasks per run')).toBeVisible();
  await expect(page.getByText(/Plan first/).first()).toBeVisible();
  await check(page, w, info, 'prompts-merge-batch');
});

test('prompt builder: Reset to global deletes the project prompt, the preview follows the global one (VM-151)', async ({
  page,
}, info) => {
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
});

test('prompt builder: project prompt overrides beyond builder modes — controller reset, merge-rules deleted (VM-563)', async ({
  page,
}, info) => {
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
});

test('run details: a research run that raised its task limit shows "Task limit raised 10 → 36" (VM-445)', async ({
  page,
}, info) => {
  const w = watch(page);
  const projects = await api<{ items: { id: string; slug: string }[] }>(page, '/projects');
  const music = projects.items.find((p) => p.slug === 'sync-music')!;
  const runs = await api<{ items: { id: string; mode: string }[] }>(page, `/runs?project=${music.id}&limit=50`);
  const audit = runs.items.find((r) => r.mode === 'research')!;
  await page.goto(`${base()}/projects/sync-music/runs/${audit.id}?tab=details`);
  await settle(page);
  const row = page.getByText('raised 10 → 36: 36 findings in the UI audit');
  await row.scrollIntoViewIfNeeded();
  await expect(row).toBeVisible();
  await check(page, w, info, 'run-guard-raise');
  // Its permissions as fixed at its start (VM-900): role, what differs from the defaults, layer, expiry, danger.
  const perms = page.locator('dl').filter({ has: page.getByText('Fixed at start') });
  await page.getByText('Fixed at start').scrollIntoViewIfNeeded();
  await expect(perms).toContainText('Research runs');
  await expect(perms).toContainText('nodes.host_exec allow');
  await expect(perms).toContainText('dangerous');
  await expect(perms).toContainText('memory.write deny');
  await expect(perms).toContainText('artifacts.delete allow · global');
  await check(page, w, info, 'run-permissions');
});

test('board: Start run on a task — drawer button, confirm with the preview, errors in place, card and list ⋮ (VM-499)', async ({
  page,
}, info) => {
  test.setTimeout(120_000);
  const w = watch(page);
  const phone = info.project.name === 'phone';
  const projects = await api<{ items: (Item & { slug?: string })[] }>(page, '/projects?limit=100');
  const shop = projects.items.find((p) => p.slug === 'shop')!;
  const seeded = await api<{ items: Record<string, unknown>[] }>(page, `/projects/${shop.id}/tasks?limit=1`);
  const t0 = seeded.items[0]!;
  const id = (n: number) => `01JSTARTTASK000000000000${String(n).padStart(2, '0')}`;
  const runId = (n: number) => `01JSTARTRVN000000000000${String(n).padStart(3, '0')}`;
  const task = (n: number, over: Record<string, unknown>) => ({
    ...t0,
    id: id(n),
    key: `VM-${910 + n}`,
    priority: 1,
    labels: [],
    depends_on: [],
    parent_id: null,
    milestone_id: null,
    owner_review: false,
    attempts: 0,
    waiting_on: null,
    handoff: null,
    assumptions: [],
    version: 1,
    ...over,
  });
  const tasks = [
    task(1, { status: 'ready', title: 'Імпорт показників лічильників: старт агента прямо з картки задачі' }),
    task(2, { status: 'review', title: 'Cart badge shows the stale count after login' }),
    task(3, { status: 'in_progress', title: 'Checkout: VAT per country (a run holds it)' }),
    task(4, { status: 'done', title: 'Product schema' }),
  ];
  const now = new Date().toISOString();
  const run = (n: number, taskN: number, mode = 'dev') => ({
    id: runId(n),
    project_id: shop.id,
    mode,
    status: 'running',
    provider: 'claude',
    model: 'claude-opus-5-5',
    effort: 'high',
    task_ids: [id(taskN)],
    commits: [],
    node_id: null,
    lane_id: null,
    created_at: now,
    started_at: now,
    ended_at: null,
  });
  const runs = [run(1, 3)];
  const starts: unknown[] = [];
  await page.route(`**/api/v1/projects/${shop.id}/tasks?*`, (r) =>
    r.request().method() === 'GET' ? r.fulfill({ json: { items: tasks, next_cursor: null } }) : r.fallback(),
  );
  await page.route('**/api/v1/tasks/VM-91*', (r) => {
    const key = new URL(r.request().url()).pathname.split('/').pop();
    const t = tasks.find((x) => x.key === key);
    return r.request().method() === 'GET' && t ? r.fulfill({ json: t }) : r.fallback();
  });
  await page.route('**/api/v1/runs?*', (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const q = decodeURIComponent(new URL(r.request().url()).search);
    const taskFilter = /filter\[task_ids\]=([0-9A-Z]+)/.exec(q)?.[1];
    if (!taskFilter && !q.includes(`project=${shop.id}`)) return r.fallback();
    const items = taskFilter ? runs.filter((x) => x.task_ids.includes(taskFilter)) : runs;
    return r.fulfill({ json: { items, next_cursor: null } });
  });
  // Ready nodes for the select: fixed (other tests cordon and change the seeded node).
  await page.route('**/api/v1/nodes?*', (r) =>
    r.request().method() === 'GET'
      ? r.fulfill({
          json: {
            items: [
              { id: '01JN0DE0000000000000000001', name: 'pi5-master', status: 'ready' },
              { id: '01JN0DE0000000000000000002', name: 'steamdeck', status: 'cordoned' },
            ],
            next_cursor: null,
          },
        })
      : r.fallback(),
  );
  // The preview: auto places on pi5-master in lane B; a chosen node is full (a forceable refusal).
  await page.route(`**/api/v1/projects/${shop.id}/runs/preview`, (r) => {
    const body = r.request().postDataJSON() as { task: string; node?: string };
    if (body.node) {
      // A refusal answers 200 with it (VM-1256), like the master.
      return r.fulfill({
        json: {
          refused: {
            code: 'conflict',
            message:
              'no node can take the run: pi5-master: not enough allocatable resources (memory: 2048 MB requested by 2 runs + 4096 MB > 5120 MB)',
            details: {
              reason: 'no_placement',
              forceable: true,
              force_node: 'pi5-master',
              overcommit: 'not enough allocatable resources (memory: 2048 MB requested by 2 runs + 4096 MB > 5120 MB)',
            },
          },
        },
      });
    }
    const review = body.task === 'VM-912';
    return r.fulfill({
      json: {
        mode: review ? 'test' : 'dev',
        mode_reason: review ? 'task in review' : 'task',
        provider: 'claude',
        model: review ? 'claude-sonnet-5-5' : 'claude-opus-5-5',
        effort: review ? 'low' : 'high',
        model_reason: review ? 'mode profile' : 'lane B model',
        node: { id: '01JN0DE0000000000000000001', name: 'pi5-master' },
        lane: review ? null : { id: '01JLANE0000000000000000001', key: 'B', name: 'Nodes and resources' },
        runtime: 'docker',
        overcommit: null,
        placement: ['pi5-master: chosen'],
      },
    });
  });
  await page.route(`**/api/v1/projects/${shop.id}/runs`, (r) => {
    if (r.request().method() !== 'POST') return r.fallback();
    const body = r.request().postDataJSON() as { task: string };
    starts.push(body);
    const n = tasks.find((t) => t.key === body.task)!;
    const created = {
      ...run(
        10 + starts.length,
        Number(n.key.slice(3)) - 910,
        (n as { status?: unknown }).status === 'review' ? 'test' : 'dev',
      ),
      status: 'queued',
    };
    runs.unshift(created);
    return r.fulfill({ status: 201, json: created });
  });

  const drawer = page.locator('[aria-label="Task details"]');
  const dialog = page.getByRole('dialog', { name: /Start a run on/ });
  const openDialog = async () => {
    await page.goto(`${base()}/projects/shop/board?task=VM-911`);
    await expect(drawer.getByRole('button', { name: 'Run this task now…' })).toBeVisible();
    await drawer.getByRole('button', { name: 'Run this task now…' }).click();
    await expect(dialog.getByTestId('start-run-mode')).toContainText('task');
  };
  // Drawer of a ready task: Run this task now… (VM-956; Start run… before)
  await openDialog();
  await expect(dialog.getByTestId('start-run-mode')).toContainText('dev');
  await expect(dialog.getByTestId('start-run-model')).toContainText('claude · claude-opus-5-5 · high');
  await expect(dialog.getByTestId('start-run-model')).toContainText('lane B model');
  await expect(dialog.getByLabel('Node')).toHaveValue('');
  await expect(dialog.getByLabel('Node').locator('option').first()).toHaveText('Auto (pi5-master)');
  // Only ready nodes are offered.
  await expect(dialog.getByLabel('Node').locator('option')).toHaveText(['Auto (pi5-master)', 'pi5-master']);
  await expect(dialog.getByTestId('start-run-lane')).toContainText('Nodes and resources');
  await check(page, w, info, 'start-run-dialog');
  // Dark theme.
  await page.evaluate(() => localStorage.setItem('vm-theme', 'dark'));
  await openDialog();
  await check(page, w, info, 'start-run-dialog-dark');
  await page.evaluate(() => localStorage.removeItem('vm-theme'));
  await openDialog();
  // A chosen node that is full: the refusal in place, Start anyway for the owner, Start run disabled.
  await dialog.getByLabel('Node').selectOption({ label: 'pi5-master' });
  await expect(dialog.getByRole('alert')).toContainText('not enough allocatable resources');
  await expect(dialog.getByTestId('start-anyway')).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Start run', exact: true })).toBeDisabled();
  await check(page, w, info, 'start-run-dialog-refused');
  // Back to auto, Start run: POST {task}, the dialog closes, the note links the run, the drawer shows the run on it.
  await dialog.getByLabel('Node').selectOption('');
  await expect(dialog.getByTestId('start-run-lane')).toContainText('Nodes and resources');
  await dialog.getByRole('button', { name: 'Start run', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(starts).toEqual([{ task: 'VM-911' }]);
  const started = drawer.getByRole('status').filter({ hasText: 'Dev run started.' });
  await expect(started).toBeVisible();
  await expect(started.getByRole('link', { name: 'Open the run' })).toHaveAttribute(
    'href',
    `/projects/shop/runs/${runId(11)}`,
  );
  await expect(drawer.getByRole('link', { name: /Run on it/ })).toBeVisible();
  await expect(drawer.getByRole('button', { name: 'Run this task now…' })).toHaveCount(0);
  await check(page, w, info, 'start-run-started');
  await page.evaluate(() => localStorage.setItem('vm-theme', 'dark'));
  await page.reload();
  await expect(drawer.getByRole('link', { name: /Run on it/ })).toBeVisible();
  await check(page, w, info, 'start-run-held-dark');
  await page.evaluate(() => localStorage.removeItem('vm-theme'));
  // A done task offers nothing.
  await page.goto(`${base()}/projects/shop/board?task=VM-914`);
  await expect(drawer.getByText('Product schema')).toBeVisible();
  await expect(drawer.getByTestId('task-start-run')).toHaveCount(0);

  // Kanban card ⋮: Start run… on the review task (a test run), the run link on a held one, nothing on a done one.
  await page.goto(`${base()}/projects/shop/board`);
  if (phone) await page.getByRole('tab', { name: /Review/ }).click();
  await page.getByRole('button', { name: 'Move VM-912 to…' }).click();
  const menu = page.getByRole('menu', { name: 'VM-912 actions' });
  await expect(menu.getByRole('menuitem', { name: 'Start run…' })).toBeVisible();
  await check(page, w, info, 'start-run-card-menu');
  await menu.getByRole('menuitem', { name: 'Start run…' }).click();
  await expect(dialog.getByTestId('start-run-mode')).toContainText('task in review');
  await expect(dialog.getByTestId('start-run-lane')).toContainText('none (test run)');
  await check(page, w, info, 'start-run-card-dialog');
  await dialog.getByRole('button', { name: 'Start run', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(starts).toEqual([{ task: 'VM-911' }, { task: 'VM-912' }]);
  await expect(page.getByRole('status').filter({ hasText: 'Test run started.' })).toBeVisible();
  if (phone) await page.getByRole('tab', { name: /In progress/ }).click();
  await page.getByRole('button', { name: 'Move VM-913 to…' }).click();
  await expect(
    page.getByRole('menu', { name: 'VM-913 actions' }).getByRole('menuitem', { name: 'Open the dev run' }),
  ).toHaveAttribute('href', `/projects/shop/runs/${runId(1)}`);
  await page.keyboard.press('Escape');
  if (phone) await page.getByRole('tab', { name: /Done/ }).click();
  await page.getByRole('button', { name: 'Move VM-914 to…' }).click();
  await expect(page.getByRole('menu', { name: 'VM-914 actions' }).getByText('Run', { exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');

  // List rows: a ⋮ where there is a run to start or to open, none on a done task.
  await page.goto(`${base()}/projects/shop/board?view=list`);
  await expect(page.getByRole('button', { name: 'Actions for VM-911' })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Actions for VM-/ })).toHaveCount(3);
  await expect(page.getByRole('button', { name: 'Actions for VM-914' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Actions for VM-911' }).click();
  await expect(
    page.getByRole('menu', { name: 'VM-911 actions' }).getByRole('menuitem', { name: 'Open the dev run' }),
  ).toBeVisible();
  await check(page, w, info, 'start-run-list-menu');
  await page.evaluate(() => localStorage.setItem('vm-theme', 'dark'));
  await page.reload();
  await page.getByRole('button', { name: 'Actions for VM-911' }).click();
  await check(page, w, info, 'start-run-list-menu-dark');
  await page.evaluate(() => localStorage.removeItem('vm-theme'));
});

test('project pages: Integrations › Git link, no project group on a project inbox, sleeping chats in Runs, stuck lane linked, dormant workshop status (VM-1260)', async ({
  page,
}, info) => {
  test.setTimeout(loadMs(120_000));
  const w = watch(page);
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    // Repos: git providers live under Integrations.
    await page.goto(`${base()}/projects/shop/repos`);
    await settle(page);
    await expect(page.locator('main a[href="/integrations/git"]')).toHaveText('Integrations › Git');
    // A project's own inbox: no project group head repeating the page; OK all sits by Select.
    await page.goto(`${base()}/projects/shop/inbox`);
    await settle(page);
    await expect(page.locator('main [aria-controls^="inbox-project-"]')).toHaveCount(0);
    await expect(page.locator('main [data-testid="inbox-project"]')).toHaveCount(1);
    await check(page, w, info, `vm1260-inbox-${theme}`);
    // One word for an idle session: sleeping, in Chats and in Runs.
    for (const tab of ['chats', 'runs']) {
      await page.goto(`${base()}/projects/shop/${tab}`);
      await settle(page);
      await expect(
        page.locator('main').getByText('sleeping', { exact: true }).locator('visible=true').first(),
      ).toBeVisible();
      await expect(page.locator('main').getByText('idle', { exact: true })).toHaveCount(0);
    }
    // Lanes tab: the stuck lane's merge task is a link, stuck in red.
    await page.goto(`${base()}/projects/sync-music/lanes`);
    await settle(page);
    const paused = page.getByTestId('lane-paused').first();
    await expect(paused.getByRole('link', { name: /^SM-\d+$/ })).toBeVisible();
    await expect(paused.getByTestId('lane-stuck')).toContainText('stuck:');
    await check(page, w, info, `vm1260-lanes-${theme}`);
    // A dormant workshop is dormant in its settings too.
    await page.goto(`${base()}/projects/tcl-tv-cleanup/settings`);
    await settle(page);
    await expect(page.locator('main dt', { hasText: /^Status$/ }).locator('xpath=following-sibling::dd[1]')).toHaveText(
      'dormant',
    );
  }
  expect(w.problems).toEqual([]);
});

test('Lanes tab with lanes off (parallel.max_lanes 1): no + Lane the master would refuse, a link to the setting, no "0 of 1" (VM-1259)', async ({
  page,
}, info) => {
  test.setTimeout(loadMs(60_000));
  const w = watch(page);
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.goto(`${base()}/projects/kvartyrna-bukhhalteriia/lanes`);
    await settle(page);
    const tab = page.getByRole('region', { name: 'Lanes tab' });
    await expect(tab.getByTestId('lanes-limit')).toContainText('Lanes off');
    await expect(tab.getByTestId('lanes-limit')).not.toContainText('0 of 1');
    await expect(tab.getByRole('button', { name: /\+ Lane/ })).toHaveCount(0);
    await expect(tab.getByRole('link', { name: 'Allow lanes…' })).toHaveAttribute(
      'href',
      '/projects/kvartyrna-bukhhalteriia/settings?section=models',
    );
    await check(page, w, info, `vm1259-lanes-off-${theme}`);
  }
  await page.getByRole('region', { name: 'Lanes tab' }).getByRole('link', { name: 'Allow lanes…' }).click();
  await expect(page).toHaveURL(/\/projects\/kvartyrna-bukhhalteriia\/settings\?section=models$/);
  expect(w.problems).toEqual([]);
});

test('start confirm with no node to take the run: the refusal shows, the preview answers 200 and the console stays clean (VM-1256)', async ({
  page,
}, info) => {
  test.setTimeout(loadMs(90_000));
  const w = watch(page);
  // The seeded node never connects: every start is refused (no_placement). The refusal is an expected state of the
  // confirm, so the preview answers 200 with it (VM-616) — no "Failed to load resource" line in the console.
  const failed: string[] = [];
  page.on('response', (r) => {
    if (r.url().includes('/runs/preview') && r.status() >= 400) failed.push(`${r.status()} ${r.url()}`);
  });
  page.on('console', (m) => {
    if (m.type() === 'error') failed.push(`console: ${m.text()}`);
  });
  const drawer = page.locator('[aria-label="Task details"]');
  const dialog = page.getByRole('dialog', { name: /Start a run on/ });
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.goto(`${base()}/projects/shop/board?task=SHO-2`);
    await drawer.getByRole('button', { name: 'Run this task now…' }).click();
    await expect(dialog.getByRole('alert')).toContainText(/no node can take the run/i);
    await expect(dialog.getByRole('button', { name: 'Start run' })).toBeDisabled();
    // Every field change asks again; still no failed request.
    await dialog.getByLabel('Mode').selectOption('test');
    await expect(dialog.getByRole('alert')).toBeVisible();
    await check(page, w, info, `vm1256-start-refused-${theme}`);
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toHaveCount(0);
  }
  expect(failed).toEqual([]);
  expect(w.problems).toEqual([]);
});

test('Run now: every mode, the start dialog with task, node modes/memory and overcommit; Run this task now on a design task (VM-956)', async ({
  page,
}, info) => {
  test.setTimeout(120_000);
  const w = watch(page);
  const projects = await api<{ items: (Item & { slug?: string })[] }>(page, '/projects?limit=100');
  const shop = projects.items.find((p) => p.slug === 'shop')!;
  const seeded = await api<{ items: Record<string, unknown>[] }>(page, `/projects/${shop.id}/tasks?limit=1`);
  const t0 = seeded.items[0]!;
  const id = (n: number) => `01JRUNNOWTASK00000000000${String(n).padStart(2, '0')}`;
  const task = (n: number, over: { status: string; type: string; title: string }) => ({
    ...t0,
    id: id(n),
    key: `VM-${950 + n}`,
    priority: 1,
    labels: [],
    depends_on: [],
    parent_id: null,
    milestone_id: null,
    owner_review: false,
    attempts: 0,
    waiting_on: null,
    handoff: null,
    assumptions: [],
    version: 1,
    ...over,
  });
  const tasks = [
    task(1, { status: 'ready', type: 'feature', title: 'Checkout: VAT per country' }),
    task(2, { status: 'ready', type: 'design', title: 'Інбокс: макети картки питання з довгою назвою для телефону' }),
    task(3, { status: 'ready', type: 'research', title: 'Which payment provider has the lowest fees?' }),
    task(4, { status: 'review', type: 'bug', title: 'Cart badge shows the stale count after login' }),
  ];
  const now = new Date().toISOString();
  const starts: Record<string, unknown>[] = [];
  const previews: Record<string, unknown>[] = [];
  await page.route(`**/api/v1/projects/${shop.id}/tasks?*`, (r) =>
    r.request().method() === 'GET' ? r.fulfill({ json: { items: tasks, next_cursor: null } }) : r.fallback(),
  );
  await page.route('**/api/v1/tasks/VM-95*', (r) => {
    const key = new URL(r.request().url()).pathname.split('/').pop();
    const t = tasks.find((x) => x.key === key);
    return r.request().method() === 'GET' && t ? r.fulfill({ json: t }) : r.fallback();
  });
  await page.route('**/api/v1/nodes?*', (r) =>
    r.request().method() === 'GET'
      ? r.fulfill({
          json: {
            items: [
              {
                id: '01JN0DE0000000000000000001',
                name: 'pi5-master',
                status: 'ready',
                labels: {},
                effective_settings: { 'runtime.allowed_modes': [...NODE_RUN_MODES] },
                effective_resources: { allocatable: { memory_mb: 6144 } },
                runs_resources: { requested: { memory_mb: 6144 } },
                last_heartbeat: { ram: { total_mb: 8192, free_mb: 1024 } },
              },
              {
                id: '01JN0DE0000000000000000002',
                name: 'steamdeck',
                status: 'ready',
                labels: {},
                effective_settings: { 'runtime.allowed_modes': ['dev', 'test', 'merge', 'chat', 'terminal'] },
                effective_resources: { allocatable: { memory_mb: 12288 } },
                runs_resources: { requested: { memory_mb: 2048 } },
                last_heartbeat: { ram: { total_mb: 16384, free_mb: 9216 } },
              },
            ],
            next_cursor: null,
          },
        })
      : r.fallback(),
  );
  // The preview: a design/research run fits pi5-master only when forced (its allocatable memory is taken).
  await page.route(`**/api/v1/projects/${shop.id}/runs/preview`, (r) => {
    const body = r.request().postDataJSON() as { mode?: string; task?: string; node?: string; force?: boolean };
    previews.push(body);
    const t = tasks.find((x) => x.key === body.task);
    const mode = body.mode ?? (t?.type === 'design' || t?.type === 'research' ? t.type : 'dev');
    if ((mode === 'design' || mode === 'research') && !body.force) {
      // A refusal answers 200 with it (VM-1256), like the master.
      return r.fulfill({
        json: {
          refused: {
            code: 'conflict',
            message: `no node can take the run: pi5-master: not enough allocatable resources (memory: 6144 MB requested by 3 runs + 2048 MB > 6144 MB); steamdeck: mode ${mode} not allowed`,
            details: {
              reason: 'no_placement',
              forceable: true,
              force_node: 'pi5-master',
              overcommit: 'not enough allocatable resources (memory: 6144 MB requested by 3 runs + 2048 MB > 6144 MB)',
            },
          },
        },
      });
    }
    return r.fulfill({
      json: {
        mode,
        mode_reason: body.mode ? `forced ${mode}` : t ? `${t.type} task` : 'default',
        provider: 'claude',
        model: 'claude-opus-5-5',
        effort: 'high',
        model_reason: 'mode profile',
        node: { id: '01JN0DE0000000000000000001', name: 'pi5-master' },
        lane: null,
        runtime: 'docker',
        overcommit: body.force ? 'memory: 6144 MB requested by 3 runs + 2048 MB > 6144 MB' : null,
        placement: ['pi5-master: chosen'],
      },
    });
  });
  await page.route(`**/api/v1/projects/${shop.id}/runs`, (r) => {
    if (r.request().method() !== 'POST') return r.fallback();
    const body = r.request().postDataJSON() as Record<string, unknown>;
    starts.push(body);
    return r.fulfill({
      status: 201,
      json: {
        id: `01JRUNNOWRUN00000000000${String(starts.length).padStart(3, '0')}`,
        project_id: shop.id,
        mode: (body.mode as string | undefined) ?? 'design',
        status: 'queued',
        provider: 'claude',
        model: 'claude-opus-5-5',
        effort: 'high',
        task_ids: [],
        commits: [],
        node_id: null,
        lane_id: null,
        created_at: now,
        started_at: null,
        ended_at: null,
      },
    });
  });

  // Run now ▾ offers every mode and the dialog.
  await page.goto(`${base()}/projects/shop/board`);
  const head = page.getByTestId('project-head');
  await head
    .getByRole('button', { name: /^Run now/ })
    .first()
    .click();
  const menu = head.getByRole('menu');
  for (const label of ['Auto', 'Dev', 'Test', 'Merge', 'Research', 'Design', 'Choose task, node…']) {
    await expect(menu.getByRole('menuitem', { name: new RegExp(`^${label}`) })).toBeVisible();
  }
  await check(page, w, info, 'vm956-run-now-menu');
  await menu.getByRole('menuitem', { name: /^Choose task, node…/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Start a run' });
  await expect(dialog).toBeVisible();
  const modeSelect = dialog.getByLabel('Mode');
  await expect(modeSelect.locator('option')).toHaveText(['Auto', 'Dev', 'Test', 'Merge', 'Research', 'Design']);
  // Design: the task picker lists only design tasks; the node list says steamdeck does not take design.
  await modeSelect.selectOption('design');
  await expect(dialog.getByLabel('Task').locator('option')).toHaveText([
    'Any (the agent picks the next one)',
    `VM-952 · ${tasks[1]!.title}`,
  ]);
  await dialog.getByLabel('Task').selectOption('VM-952');
  const nodes = dialog.getByTestId('start-run-nodes');
  await expect(nodes.locator('[data-node="steamdeck"]')).toContainText('design not allowed · modes: dev, test, merge');
  await expect(nodes.locator('[data-node="steamdeck"]')).toContainText('10 GB free of 12 GB for runs');
  await expect(nodes.locator('[data-node="steamdeck"]')).toContainText('RAM 7.0 GB / 16 GB used');
  await expect(nodes.locator('[data-node="pi5-master"]')).toContainText('modes: dev, test, merge, research, design');
  await expect(nodes.locator('[data-node="pi5-master"]')).toContainText('0 MB free of 6.0 GB for runs');
  await expect(dialog.getByLabel('Node').locator('option')).toHaveText([
    'Auto',
    'pi5-master · 0 MB free of 6.0 GB',
    'steamdeck · 10 GB free of 12 GB · design not allowed',
  ]);
  // Refused: allocatable memory taken. The owner's overcommit checkbox maps to force, with its warning.
  await expect(dialog.getByRole('alert')).toContainText('not enough allocatable resources');
  await expect(dialog.getByRole('button', { name: 'Start run', exact: true })).toBeDisabled();
  await check(page, w, info, 'vm956-dialog-refused');
  await dialog.getByLabel(/overcommit/).check();
  await expect(dialog.getByRole('note')).toContainText('Overcommits pi5-master');
  await expect(dialog.getByRole('note')).toContainText('OOM-killed');
  await expect(dialog.getByTestId('start-run-mode')).toContainText('forced design');
  await expect(dialog.getByRole('button', { name: 'Start run', exact: true })).toBeEnabled();
  expect(previews.at(-1)).toEqual({ mode: 'design', task: 'VM-952', force: true });
  await check(page, w, info, 'vm956-dialog-overcommit');
  await dialog.getByRole('button', { name: 'Start run', exact: true }).click();
  await expect(page).toHaveURL(/\/projects\/shop\/runs\/01JRUNNOWRUN00000000000001$/);
  expect(starts).toEqual([{ mode: 'design', task: 'VM-952', force: true }]);

  // Research with a chosen task and node, no overcommit: the mode switch drops a task of another type.
  await page.goto(`${base()}/projects/shop/board`);
  await head
    .getByRole('button', { name: /^Run now/ })
    .first()
    .click();
  await head
    .getByRole('menu')
    .getByRole('menuitem', { name: /^Choose task, node…/ })
    .click();
  await modeSelect.selectOption('design');
  await dialog.getByLabel('Task').selectOption('VM-952');
  await modeSelect.selectOption('research');
  await expect(dialog.getByLabel('Task')).toHaveValue('');
  await dialog.getByLabel('Task').selectOption('VM-953');
  await dialog.getByLabel(/overcommit/).check();
  await dialog.getByLabel('Node').selectOption('01JN0DE0000000000000000001');
  await expect(dialog.getByTestId('start-run-mode')).toContainText('forced research');
  await dialog.getByRole('button', { name: 'Start run', exact: true }).click();
  await expect(page).toHaveURL(/\/runs\/01JRUNNOWRUN00000000000002$/);
  expect(starts.at(-1)).toEqual({ mode: 'research', task: 'VM-953', node: '01JN0DE0000000000000000001', force: true });

  // One click on a menu mode starts right away with that mode (research had no item before).
  await page.goto(`${base()}/projects/shop/board`);
  await head
    .getByRole('button', { name: /^Run now/ })
    .first()
    .click();
  await head
    .getByRole('menu')
    .getByRole('menuitem', { name: /^Research/ })
    .click();
  await expect(page).toHaveURL(/\/runs\/01JRUNNOWRUN00000000000003$/);
  expect(starts.at(-1)).toEqual({ mode: 'research' });

  // Task drawer: Run this task now… on a design task, the mode preselected from the task type.
  await page.goto(`${base()}/projects/shop/board?task=VM-952`);
  const drawer = page.locator('[aria-label="Task details"]');
  await drawer.getByRole('button', { name: 'Run this task now…' }).click();
  const onTask = page.getByRole('dialog', { name: 'Start a run on VM-952' });
  await expect(onTask.getByLabel('Mode')).toHaveValue('design');
  await expect(onTask.getByLabel('Mode').locator('option:checked')).toHaveText('Design (from the task)');
  await expect(onTask.getByLabel('Task')).toHaveCount(0);
  await expect(onTask.getByTestId('start-run-nodes')).toContainText('design not allowed');
  await check(page, w, info, 'vm956-drawer-design');
  // The task's own mode is left to the master (no --mode); forced overcommit starts it.
  await onTask.getByLabel(/overcommit/).check();
  await expect(onTask.getByTestId('start-run-mode')).toContainText('design task');
  expect(previews.at(-1)).toEqual({ task: 'VM-952', force: true });
  await onTask.getByRole('button', { name: 'Start run', exact: true }).click();
  await expect(onTask).toBeHidden();
  expect(starts.at(-1)).toEqual({ task: 'VM-952', force: true });
  // A ready feature task preselects dev; choosing research forces it.
  await page.goto(`${base()}/projects/shop/board?task=VM-951`);
  await drawer.getByRole('button', { name: 'Run this task now…' }).click();
  const onFeature = page.getByRole('dialog', { name: 'Start a run on VM-951' });
  await expect(onFeature.getByLabel('Mode')).toHaveValue('dev');
  await onFeature.getByLabel('Mode').selectOption('research');
  await onFeature.getByLabel(/overcommit/).check();
  await expect(onFeature.getByTestId('start-run-mode')).toContainText('forced research');
  await onFeature.getByRole('button', { name: 'Start run', exact: true }).click();
  await expect(onFeature).toBeHidden();
  expect(starts.at(-1)).toEqual({ mode: 'research', task: 'VM-951', force: true });
});

test('inbox: open node info items are gray — their options and Resolve in the row, no Got it (VM-488)', async ({
  page,
}, info) => {
  const w = watch(page);
  const seeded = await api<{ items: Record<string, unknown>[] }>(page, '/inbox?status=open&limit=1');
  const at = new Date().toISOString();
  const base0 = {
    ...seeded.items[0],
    type: 'node',
    status: 'open',
    urgency: 'low',
    blocking: false,
    project_id: null,
    run_id: null,
    node_id: null,
    account_id: null,
    task_ids: [],
    gate: null,
    default_option: null,
    answer: null,
    muted_until: null,
    auto_resolve_after: null,
    auto_resolve_at: null,
    thread: [],
    created_by: 'system',
    created_at: at,
    updated_at: at,
  };
  const items = new Map<string, Record<string, unknown>>([
    [
      '01KT00XXPDATES0000000000A1',
      {
        ...base0,
        id: '01KT00XXPDATES0000000000A1',
        title: 'Tool updates available: 3 on master, steamdeck',
        context:
          '- master: playwright 1.65.1 → 1.65.2, playwright-firefox 1.65.1 → 1.65.2\n- steamdeck: playwright-webkit 1.65.1 → 1.65.2\n\nThese tools have the update policy `notify`. Update all installs every update listed here (smoke-tested; running sessions keep their version).',
        options: [{ key: 'update_all', label: 'Update all' }],
        dedup_key: 'tool-updates-available',
      },
    ],
    [
      '01KT00XXPDATES0000000000A2',
      {
        ...base0,
        id: '01KT00XXPDATES0000000000A2',
        title: 'Tools updated on master, steamdeck: 4 updates',
        context:
          '- master: claude 2.1.330 → 2.1.331, codex 0.176.0 → 0.177.0\n- steamdeck: claude 2.1.330 → 2.1.331, codex 0.176.0 → 0.177.0\n\nInstalled and smoke-tested by the scheduled tool check (policy `auto`). Nothing to do — this note resolves on its own.',
        options: [],
        dedup_key: 'tool-updates:2026-12-02T03:00:00.000Z',
        auto_resolve_after: 4320,
        auto_resolve_at: new Date(Date.now() + 3 * 86_400_000).toISOString(),
      },
    ],
  ]);
  await page.route('**/api/v1/inbox?**', async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const url = new URL(r.request().url());
    const status = url.searchParams.get('status');
    const type = url.searchParams.get('type');
    const res = await r.fetch();
    const body = (await res.json()) as { items: Record<string, unknown>[] };
    const extra = [...items.values()].filter((i) => (!type || type === 'node') && i.status === status);
    return r.fulfill({ response: res, json: { ...body, items: [...extra, ...body.items] } });
  });
  const posted: unknown[] = [];
  for (const id of items.keys()) {
    await page.route(`**/api/v1/inbox/${id}`, (r) => r.fulfill({ json: items.get(id) }));
    await page.route(`**/api/v1/inbox/${id}/answer`, (r) => {
      posted.push(['answer', id, r.request().postDataJSON()]);
      items.set(id, {
        ...items.get(id)!,
        status: 'resolved',
        answer: { option: 'update_all', text: null, by: 'owner', at },
      });
      return r.fulfill({ json: items.get(id) });
    });
    await page.route(`**/api/v1/inbox/${id}/resolve`, (r) => {
      posted.push(['resolve', id]);
      items.set(id, { ...items.get(id)!, status: 'resolved' });
      return r.fulfill({ json: items.get(id) });
    });
  }
  const row = (title: string) => page.locator('article').filter({ hasText: title }).first();
  const available = row('Tool updates available: 3 on master, steamdeck');
  const updated = row('Tools updated on master, steamdeck: 4 updates');
  for (const theme of ['light', 'dark'] as const) {
    if (theme === 'dark') await page.evaluate(() => localStorage.setItem('vm-theme', 'dark'));
    await page.goto(`${base()}/inbox?type=node`);
    await settle(page);
    await expect(available).toBeVisible();
    // Not red: the gray edge of info items, no Got it.
    const edge = await available.evaluate((el) => getComputedStyle(el).borderLeftColor);
    const red = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--red').trim());
    expect(edge).not.toBe(red);
    await expect(available.getByTestId('got-it')).toHaveCount(0);
    await expect(available.getByRole('button', { name: 'Update all', exact: true })).toBeVisible();
    await expect(updated.getByRole('button', { name: 'Resolve', exact: true })).toBeVisible();
    await check(page, w, info, `inbox-tool-updates${theme === 'dark' ? '-dark' : ''}`);
  }
  await page.evaluate(() => localStorage.removeItem('vm-theme'));
  // The detail reads as a note with one line per node.
  // The row itself, not its first button: that is Discuss since VM-932 (VM-1117).
  await updated.getByRole('button', { name: /Tools updated on master, steamdeck/ }).click();
  await expect(page.getByText('claude 2.1.330 → 2.1.331, codex 0.176.0 → 0.177.0').first()).toBeVisible();
  // Its auto-resolve in 3 days names the day, not a bare clock that reads as already past (VM-612).
  const day = await page.evaluate(() =>
    new Date(Date.now() + 3 * 86_400_000).toLocaleString('en-GB', { day: 'numeric', month: 'short' }),
  );
  await expect(page.getByText(new RegExp(`^default applies ${day}, \\d\\d:\\d\\d$`)).first()).toBeVisible();
  await check(page, w, info, 'inbox-tool-updates-detail');
  await page.goto(`${base()}/inbox?type=node`);
  await settle(page);
  await available.getByRole('button', { name: 'Update all', exact: true }).click();
  await expect(available).toHaveCount(0);
  await updated.getByRole('button', { name: 'Resolve', exact: true }).click();
  await expect(updated).toHaveCount(0);
  expect(posted).toEqual([
    ['answer', '01KT00XXPDATES0000000000A1', { option: 'update_all' }],
    ['resolve', '01KT00XXPDATES0000000000A2'],
  ]);
});

test('lanes: the project header names each stream that does not run and why (VM-184)', async ({ page }, info) => {
  const w = watch(page);
  // The e2e master runs no scheduler (no node): the per-stream status is mocked on the real response.
  await page.route('**/api/v1/scheduler', async (r) => {
    const res = await r.fetch();
    const body = (await res.json()) as { projects: { slug: string; streams?: unknown[] }[] };
    for (const p of body.projects) {
      if (p.slug !== 'sync-music') continue;
      p.streams = [
        { stream: 'A', lane_id: null, state: 'running', reason: 'dev run 4KQ9ZX running' },
        { stream: 'B', lane_id: null, state: 'waiting', reason: 'paused: merge conflict: SM-12' },
        {
          stream: 'C',
          lane_id: null,
          state: 'waiting',
          reason:
            'cannot start: no node can take the run: steamdeck: at its run limit (capacity.max_runs 1); pi: too hot (81 °C ≥ 80 °C)',
        },
        {
          stream: 'main',
          lane_id: null,
          state: 'idle',
          reason: 'no actionable dev task in the main stream: SM-6 waits for SM-7 (waiting)',
        },
      ];
    }
    await r.fulfill({ response: res, json: body });
  });
  await page.goto(`${base()}/projects/sync-music/board`);
  await settle(page);
  // Folded into the summary by default (VM-737): expand it.
  const toggle = page.getByTestId('project-scheduler-toggle').filter({ visible: true });
  await expect(toggle).toHaveText('2 streams waiting, 1 idle');
  await toggle.click();
  const lines = page.getByTestId('project-stream-line');
  await expect(lines).toHaveCount(3);
  await expect(lines.nth(0)).toContainText('Lane B · waiting: paused: merge conflict: SM-12');
  await expect(lines.nth(1)).toContainText('capacity.max_runs 1');
  await expect(lines.nth(2)).toContainText('Main stream · idle:');
  await check(page, w, info, 'lanes-streams-status');
});

test('screen accounts: accounts per role — per-mode lists in Settings, role chips on Accounts (VM-503)', async ({
  page,
}, info) => {
  const w = watch(page);
  const accounts = (await api<{ items: (Item & { name: string; provider: string })[] }>(page, '/accounts')).items;
  const claude = accounts.find((a) => a.provider === 'claude')!;
  const codex = accounts.find((a) => a.provider === 'codex')!;
  const setLimits = (limits: unknown) => page.request.patch(`${base()}/api/v1/config`, { data: { limits } });
  try {
    // An account of another provider than the mode's is refused with the reason.
    const wrong = await setLimits({ accounts: { design: [codex.name] } });
    expect(wrong.status()).toBe(400);
    expect(await wrong.text()).toContain(`${codex.name} is a codex account, but design runs use claude`);
    expect(
      (
        await setLimits({
          accounts: { design: [claude.name], controller: [claude.name] },
          reserved_accounts: [claude.name],
        })
      ).ok(),
    ).toBe(true);
    await page.goto(`${base()}/accounts`);
    await settle(page);
    const roles = page.getByLabel(`Roles of ${claude.name}`).filter({ visible: true });
    await expect(roles).toBeVisible();
    await expect(roles.getByText('reserved', { exact: true })).toBeVisible();
    await expect(roles.getByText('design', { exact: true })).toBeVisible();
    await expect(roles.getByText('controller', { exact: true })).toBeVisible();
    await expect(page.getByLabel(`Roles of ${codex.name}`)).toHaveCount(0);
    await check(page, w, info, 'accounts-roles');
    // Settings › Limits: one account list per mode and the reserved accounts.
    await page.goto(`${base()}/settings?section=limits`);
    await settle(page);
    const advanced = page.getByRole('radio', { name: 'Advanced' });
    if (await advanced.count()) await advanced.first().click();
    await expect(page.getByText('Accounts (design runs)').filter({ visible: true }).first()).toBeVisible();
    await expect(page.getByText('Accounts (global controller)').filter({ visible: true }).first()).toBeVisible();
    await expect(page.getByText('the common account order').filter({ visible: true }).first()).toBeVisible();
    await expect(page.getByText('Reserved accounts').filter({ visible: true }).first()).toBeVisible();
    await check(page, w, info, 'settings-limits-accounts-per-role');
    // A close-up of the per-mode lists for the review: the viewport with the lists in its middle (#main scrolls).
    await page
      .getByText('Accounts (design runs)')
      .filter({ visible: true })
      .first()
      .evaluate((el) => el.scrollIntoView({ block: 'center' }));
    await page.screenshot({ path: join(SHOTS, info.project.name, 'settings-limits-accounts-per-role-closeup.png') });
  } finally {
    await setLimits({
      accounts: { design: [], controller: [] },
      reserved_accounts: [],
    });
  }
  expect(w.problems).toEqual([]);
});

test('settings on phones: Save bar on the tab bar, long token/secret names keep their actions on the card, danger time off the key (VM-407)', async ({
  page,
}, info) => {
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
});

// VM-411: the master refuses to remove the workspace repo, so its card offers no Remove; other repos keep theirs.
test('repos: the workspace repo card has no Remove button, a code repo keeps it (VM-411)', async ({ page }, info) => {
  const w = watch(page);
  // A workspace and a code repo (mocked: the seeded Shop has none and cannot reach a real remote).
  const repo = (id: string, name: string, role: 'workspace' | 'code', path: string) => ({
    id,
    version: 1,
    project_id: '01JZZZZZZZZZZZZZZZZZZZZZZY',
    name,
    role,
    remote: `https://git.example/agent/${name}.git`,
    path,
    default_branch: 'main',
    readonly: false,
    push_allow: ['origin'],
    push_deny: [],
    agent_branch_pattern: 'vibem/run-{run}',
    merge_to: 'main',
    credential: null,
    mirrors: [],
  });
  await page.route(/\/api\/v1\/projects\/[^/]+\/repos(\?.*)?$/, async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const res = await r.fetch();
    const json = (await res.json()) as { items: unknown[] } | unknown[];
    const items = [
      repo('01JZZZZZZZZZZZZZZZZZZZZZZW', 'workspace', 'workspace', '.'),
      repo('01JZZZZZZZZZZZZZZZZZZZZZZX', 'api', 'code', 'repos/api'),
    ];
    await r.fulfill({ response: res, json: Array.isArray(json) ? items : { ...json, items } });
  });
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/projects/shop/repos`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.reload();
    await settle(page);
    await expect(page.getByRole('button', { name: 'Edit workspace' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Remove workspace' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Remove api' })).toBeVisible();
    await check(page, w, info, `vm411-repos-workspace-no-remove-${theme}`);
  }
});

// VM-481: the compact Lanes panel — one item per lane, details on click, collapsible (remembered), collapsed on phones.
test('board: compact Lanes panel — 5 lanes fit in a strip, details on click, collapse remembered, phone collapsed (VM-481)', async ({
  page,
}, info) => {
  test.setTimeout(120_000);
  const w = watch(page);
  const phone = info.project.name === 'phone';
  // Five open lanes: the three seeded ones plus two with many owned paths and a long justification (mocked).
  await page.route(/\/api\/v1\/projects\/[^/]+\/lanes\?/, async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const res = await r.fetch();
    const body = (await res.json()) as { items: Record<string, unknown>[] };
    const base0 = body.items[0]!;
    const extra = (key: string, name: string) => ({
      ...base0,
      id: `01JZZZZZZZZZZZZZZZZZZZLAN${key}`,
      key,
      name,
      tasks: [],
      paused: null,
      idle_reason: 'no actionable dev task in the lane',
      progress: { total: 7, done: 2, open: 5 },
      owned_paths: Array.from({ length: 10 }, (_, i) => `packages/master/src/${name.toLowerCase()}-${i}/**`),
      justification: `${name}: `.concat(
        'disjoint from the other lanes; its dependency chain stays inside the lane. '.repeat(5),
      ),
    });
    await r.fulfill({
      response: res,
      json: { ...body, items: [...body.items, extra('D', 'Registry'), extra('E', 'Deployments')] },
    });
  });
  await page.route(/\/api\/v1\/projects\/[^/]+\/config\?/, async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const res = await r.fetch();
    const json = (await res.json()) as { effective?: { parallel?: Record<string, unknown> } };
    if (json.effective?.parallel) json.effective.parallel.max_lanes = 5;
    await r.fulfill({ response: res, json });
  });
  await page.goto(`${base()}/projects/sync-music/board`);
  await page.evaluate(() => localStorage.removeItem('vm-lanes-panel'));
  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.evaluate(() => localStorage.removeItem('vm-lanes-panel'));
    await page.reload();
    await settle(page);
    const panel = page.getByRole('region', { name: 'Lanes' });
    const toggle = panel.getByRole('button', { name: 'Lanes', exact: true });
    await expect(panel).toContainText('5 of 5');
    const viewport = page.viewportSize()!;
    if (phone) {
      // Phones: collapsed to the header line by default; the first Kanban card is on the first screen.
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      await expect(panel.getByRole('list', { name: 'Open lanes' })).toHaveCount(0);
      await expect(panel.getByTestId('lanes-collapsed').getByRole('button')).toHaveCount(5);
      const card = page.locator('article [data-task-key]').first();
      await expect(card).toBeVisible();
      expect((await card.boundingBox())!.y, 'first card on the first screen').toBeLessThan(viewport.height - 60);
      await check(page, w, info, `vm481-lanes-phone-collapsed-${theme}`);
      await toggle.click();
    }
    // Open: one compact item per lane, the strip at most ~120 px with the header; the toolbar on the first screen.
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const items = panel.getByRole('list', { name: 'Open lanes' }).getByRole('listitem');
    await expect(items).toHaveCount(5);
    if (!phone) {
      expect((await panel.boundingBox())!.height, 'panel height').toBeLessThanOrEqual(120);
      const kanban = page
        .getByRole('radio', { name: 'Kanban' })
        .or(page.getByRole('button', { name: 'Kanban' }))
        .first();
      expect((await kanban.boundingBox())!.y, 'toolbar on the first screen').toBeLessThan(viewport.height - 40);
    }
    // The paused lane names its merge task as a link.
    const laneB = items.filter({ hasText: 'paused' }).first();
    await expect(laneB.getByRole('link', { name: /^SM-\d+$/ })).toHaveAttribute('href', /board\?task=SM-\d+$/);
    await check(page, w, info, `vm481-lanes-strip-${theme}`);
    // Details of one lane on click: owned paths, why, its tasks link, Close lane…; a second click hides them.
    await items.filter({ hasText: 'Registry' }).getByRole('button').click();
    const details = panel.getByRole('article', { name: 'Lane D details' });
    await expect(details).toBeVisible();
    await expect(details).toContainText('packages/master/src/registry-9/**');
    await expect(details).toContainText('its dependency chain stays inside the lane');
    await expect(details.getByRole('button', { name: 'Close lane…' })).toBeVisible();
    await expect(details.getByRole('link', { name: 'Its 7 tasks in the Lanes view' })).toHaveAttribute(
      'href',
      '/projects/sync-music/board?view=lanes&lane=D',
    );
    await check(page, w, info, `vm481-lanes-details-${theme}`);
    await details.getByRole('button', { name: 'Close lane…' }).click();
    await expect(page.getByRole('dialog', { name: 'Close lane D?' })).toBeVisible();
    await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
    await items.filter({ hasText: 'Registry' }).getByRole('button').click();
    await expect(details).toHaveCount(0);
    // Collapse: the header line only, remembered across a reload.
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await page.reload();
    await settle(page);
    await expect(
      page.getByRole('region', { name: 'Lanes' }).getByRole('button', { name: 'Lanes', exact: true }),
    ).toHaveAttribute('aria-expanded', 'false');
    await expect(page.getByRole('list', { name: 'Open lanes' })).toHaveCount(0);
    await check(page, w, info, `vm481-lanes-collapsed-${theme}`);
  }
  // A lane's tasks: the Lanes view filtered to it, Show all lanes back.
  await page.evaluate(() => localStorage.removeItem('vm-lanes-panel'));
  await page.goto(`${base()}/projects/sync-music/board?view=lanes&lane=A`);
  await settle(page);
  const board = page.getByRole('table', { name: 'Lanes board' });
  await expect(board.getByText('Playlist sync: conflict dialog')).toBeVisible();
  await expect(board.getByText('Docs: supported players matrix')).toHaveCount(0);
  await check(page, w, info, 'vm481-lanes-view-one-lane');
  await page.getByRole('link', { name: 'Show all lanes' }).click();
  await expect(board.getByText('Docs: supported players matrix')).toBeVisible();
});

test('board: a lane paused on a merge task whose run was lost shows as stuck in the strip, details and Lanes view (VM-632)', async ({
  page,
}, info) => {
  const w = watch(page);
  const phone = info.project.name === 'phone';
  // The API: seeded lane B waits for a merge task in review whose merge run was lost.
  const lane = await api<{ paused: { reason: string } | null; stuck?: string }>(page, '/projects/sync-music/lanes/B');
  const key = /SM-\d+/.exec(lane.paused?.reason ?? '')?.[0];
  expect(key, JSON.stringify(lane)).toBeTruthy();
  expect(lane.stuck).toBe(`its run was lost (${key} in review)`);
  await page.goto(`${base()}/projects/sync-music/board`);
  await page.evaluate(() => localStorage.removeItem('vm-lanes-panel'));
  await page.reload();
  await settle(page);
  const panel = page.getByRole('region', { name: 'Lanes' });
  if (phone) {
    // Collapsed on phones: lane B's dot says paused, stuck.
    await expect(panel.getByTestId('lanes-collapsed').getByLabel('paused, stuck')).toHaveCount(1);
    await panel.getByRole('button', { name: 'Lanes', exact: true }).click();
  }
  const item = panel.getByRole('list', { name: 'Open lanes' }).getByRole('listitem').filter({ hasText: 'paused' });
  await expect(item).toContainText('paused (stuck): merge conflict:');
  await expect(item.getByRole('link', { name: key! })).toHaveAttribute('href', new RegExp(`board\\?task=${key}$`));
  await check(page, w, info, 'vm632-lane-stuck-strip');
  await item.getByRole('button').first().click();
  const details = panel.getByRole('article', { name: 'Lane B details' });
  await expect(details.getByTestId('lane-stuck')).toHaveText(`· stuck: its run was lost (${key} in review)`);
  await check(page, w, info, 'vm632-lane-stuck-details');
  // The Lanes view: lane B's row header says paused · stuck.
  await page.goto(`${base()}/projects/sync-music/board?view=lanes`);
  await settle(page);
  await expect(page.getByRole('table', { name: 'Lanes board' }).getByText('paused · stuck')).toBeVisible();
  await check(page, w, info, 'vm632-lanes-view-stuck');
});

test('board: an ordered lane lists its tasks in order, the next one marked; drag or Alt+↑ reorders, add and remove edit the list (VM-863)', async ({
  page,
}, info) => {
  const w = watch(page);
  const phone = info.project.name === 'phone';
  type L = { version: number; ordered: boolean; tasks: { key: string; title: string }[] };
  const before = await api<L>(page, '/projects/sync-music/lanes/A');
  expect(before.ordered).toBe(true);
  const keys = before.tasks.map((t) => t.key);
  expect(keys).toHaveLength(3);
  const keysNow = async () => (await api<L>(page, '/projects/sync-music/lanes/A')).tasks.map((t) => t.key);
  await page.goto(`${base()}/projects/sync-music/board`);
  await page.evaluate(() => localStorage.setItem('vm-lanes-panel', 'open'));
  await page.reload();
  await settle(page);
  const panel = page.getByRole('region', { name: 'Lanes' });
  await panel
    .getByRole('list', { name: 'Open lanes' })
    .getByRole('listitem')
    .first()
    .getByRole('button')
    .first()
    .click();
  const details = panel.getByRole('article', { name: 'Lane A details' });
  const order = details.getByRole('region', { name: 'Lane A task order' });
  await expect(order).toContainText('strict: runs take the first unfinished task');
  const rows = order.locator('[data-drag-item]');
  await expect(rows).toHaveCount(3);
  // Seeded: done, in progress, ready — the in-progress one is next.
  await expect(rows.nth(1)).toContainText('next');
  await check(page, w, info, 'vm863-lane-order');
  try {
    if (phone) {
      // Keyboard move (Alt+↑): the last task goes up one place.
      await rows.nth(2).focus();
      await page.keyboard.press('Alt+ArrowUp');
    } else {
      // Drag the last task to the top.
      const from = (await rows.nth(2).boundingBox())!;
      const to = (await rows.nth(0).boundingBox())!;
      await page.mouse.move(from.x + 40, from.y + from.height / 2);
      await page.mouse.down();
      await page.mouse.move(from.x + 40, from.y - 10, { steps: 5 });
      await page.mouse.move(to.x + 40, to.y + 2, { steps: 10 });
      await page.mouse.up();
    }
    const moved = phone ? [keys[0], keys[2], keys[1]] : [keys[2], keys[0], keys[1]];
    await expect.poll(keysNow).toEqual(moved);
    await expect(rows.first()).toContainText(moved[0]!);
    await check(page, w, info, 'vm863-lane-order-moved');
    // Add a free task first, then remove it again.
    const add = order.getByRole('combobox', { name: 'Task to add to lane A' });
    const option = (await add.locator('option').nth(1).getAttribute('value'))!;
    await add.selectOption(option);
    await order.getByRole('combobox', { name: 'Where to add it' }).selectOption('start');
    await order.getByRole('button', { name: 'Add', exact: true }).click();
    await expect.poll(keysNow).toEqual([option, ...moved]);
    await order.getByRole('button', { name: `Remove ${option} from the lane` }).click();
    await expect.poll(keysNow).toEqual(moved);
  } finally {
    // The seeded order back for the other tests of this worker's master.
    const now = await api<L>(page, '/projects/sync-music/lanes/A');
    const res = await page.request.patch(`${base()}/api/v1/projects/sync-music/lanes/A`, {
      data: { tasks: keys },
      headers: { 'if-match': `"${now.version}"` },
    });
    expect(res.ok()).toBe(true);
  }
});

test('board lanes: an expanded lane collapses on an outside click; the counter opens the Lanes tab with every lane setting (VM-1014)', async ({
  page,
}, info) => {
  test.setTimeout(120_000);
  const w = watch(page);
  type L = {
    version: number;
    name: string;
    owned_paths: string[];
    model: string | null;
    node: string | null;
    ordered: boolean;
    order_policy: string;
    wait_for_merge: boolean;
    tasks: { key: string }[];
  };
  const before = await api<L>(page, '/projects/sync-music/lanes/A');
  await page.goto(`${base()}/projects/sync-music/board`);
  await page.evaluate(() => localStorage.setItem('vm-lanes-panel', 'open'));
  await page.reload();
  await settle(page);
  const panel = page.getByRole('region', { name: 'Lanes' });
  await panel
    .getByRole('list', { name: 'Open lanes' })
    .getByRole('listitem')
    .first()
    .getByRole('button')
    .first()
    .click();
  const details = panel.getByRole('article', { name: 'Lane A details' });
  await expect(details).toBeVisible();
  // A click inside the details keeps them; one outside the panel collapses them.
  await details.getByRole('region', { name: 'Lane A task order' }).click({ position: { x: 5, y: 5 } });
  await expect(details).toBeVisible();
  // Outside: the page body (a pointer press on no control of the panel).
  await page.locator('body').dispatchEvent('pointerdown');
  await expect(details).toBeHidden();
  await check(page, w, info, 'vm1014-lane-collapsed');

  // The counter opens the Lanes tab.
  await panel.getByRole('link', { name: /parallel lanes/ }).click();
  await expect(page).toHaveURL(/\/projects\/sync-music\/lanes$/);
  const tab = page.getByRole('region', { name: 'Lanes tab' });
  await expect(tab.getByTestId('lanes-limit')).toContainText('(owner-set)');
  await expect(tab.getByRole('link', { name: 'Settings → Models' })).toBeVisible();
  const a = tab.getByRole('article', { name: 'Lane A settings' });
  await expect(a).toBeVisible();
  await settle(page);
  await check(page, w, info, 'vm1014-lanes-tab');
  const now = async () => api<L>(page, '/projects/sync-music/lanes/A');
  try {
    // Name, owned paths, preferred model and node, saved together.
    await a.getByRole('textbox', { name: 'Lane A name' }).fill(`${before.name} renamed`);
    await a
      .getByRole('textbox', { name: 'Lane A owned paths' })
      .fill([...before.owned_paths, 'docs/lane-a.md'].join('\n'));
    await a.getByRole('combobox', { name: 'Lane A preferred node' }).fill('');
    await a.getByRole('textbox', { name: 'Lane A preferred model' }).fill('claude-haiku-5-5');
    await a.getByRole('button', { name: 'Save', exact: true }).click();
    await expect
      .poll(async () => {
        const l = await now();
        return [l.name, l.owned_paths.at(-1), l.model];
      })
      .toEqual([`${before.name} renamed`, 'docs/lane-a.md', 'claude-haiku-5-5']);
    await expect(a.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
    // Order settings: policy and wait-for-merge, then unordered and ordered again.
    const order = a.getByRole('region', { name: 'Lane A task order' });
    const policy = before.order_policy === 'stop' ? 'skip' : 'stop';
    await order.getByRole('combobox', { name: 'When the first task is held' }).selectOption(policy);
    await expect.poll(async () => (await now()).order_policy).toBe(policy);
    await order.getByRole('checkbox', { name: 'wait for merge' }).click(); // controlled: flips once the master answers
    await expect.poll(async () => (await now()).wait_for_merge).toBe(!before.wait_for_merge);
    await order.getByRole('button', { name: 'Unordered' }).click();
    await expect.poll(async () => (await now()).ordered).toBe(false);
    await order.getByRole('button', { name: 'Run in this order' }).click();
    await expect.poll(async () => (await now()).ordered).toBe(true);
    // Close lane… asks first; Cancel keeps it open.
    await a.getByRole('button', { name: 'Close lane…' }).click();
    const dialog = page.getByRole('dialog', { name: /Close lane A/ });
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(a).toBeVisible();
  } finally {
    // The seeded lane back for the other tests of this worker's master.
    const l = await now();
    const res = await page.request.patch(`${base()}/api/v1/projects/sync-music/lanes/A`, {
      data: {
        name: before.name,
        owned_paths: before.owned_paths,
        model: before.model,
        node: before.node,
        ordered: before.ordered,
        order_policy: before.order_policy,
        wait_for_merge: before.wait_for_merge,
        tasks: before.tasks.map((t) => t.key),
      },
      headers: { 'if-match': `"${l.version}"` },
    });
    expect(res.ok()).toBe(true);
  }
});

test('tables sort by a click on a column header, the direction toggles and the sort stays in the URL; status puts live runs first (VM-1015)', async ({
  page,
}, info) => {
  test.setTimeout(120_000);
  const w = watch(page);
  const phone = info.project.name === 'phone';
  test.skip(phone, 'header sorting is a desktop table; phones show the same order as cards');
  const rank = (s: string) =>
    ['running', 'starting', 'waiting'].includes(s) ? 0 : s === 'queued' ? 1 : s === 'succeeded' ? 5 : 3;

  // Runs: default newest first; Status sorts live runs first and succeeded ones last; a second click reverses.
  await page.goto(`${base()}/projects/sync-music/runs`);
  await settle(page);
  const runsTable = page.locator('table').first();
  await expect(runsTable.getByRole('columnheader', { name: 'Started' })).toHaveAttribute('aria-sort', 'descending');
  await runsTable.getByRole('columnheader', { name: 'Status' }).getByRole('button').click();
  await expect(page).toHaveURL(/[?&]sort=status(&|$)/);
  await expect(runsTable.getByRole('columnheader', { name: 'Status' })).toHaveAttribute('aria-sort', 'ascending');
  const statuses = async () =>
    (await runsTable.locator('tbody tr[data-run-id] td:nth-child(2)').allInnerTexts()).map(
      (t) => t.trim().split(/\s/)[0]!,
    );
  // The URL and aria-sort change before the rows are re-rendered (VM-1231): wait for the sorted rows.
  const ranks = async () => (await statuses()).map(rank);
  await expect
    .poll(async () => {
      const r = await ranks();
      return r.length > 2 && r.every((x, i) => i === 0 || r[i - 1]! <= x);
    })
    .toBe(true);
  const asc = await statuses();
  expect(rank(asc[0]!)).toBeLessThanOrEqual(rank(asc.at(-1)!));
  await check(page, w, info, 'vm1015-runs-by-status');
  await runsTable.getByRole('columnheader', { name: 'Status' }).getByRole('button').click();
  await expect(page).toHaveURL(/[?&]sort=-status(&|$)/);
  await expect(runsTable.getByRole('columnheader', { name: 'Status' })).toHaveAttribute('aria-sort', 'descending');
  await expect.poll(ranks).toEqual([...asc.map(rank)].sort((a, b) => b - a));
  // Kept on reload.
  await page.reload();
  await settle(page);
  await expect(runsTable.getByRole('columnheader', { name: 'Status' })).toHaveAttribute('aria-sort', 'descending');
  // Cost: most expensive first on the first click.
  await runsTable.getByRole('columnheader', { name: 'Cost' }).getByRole('button').click();
  await expect(page).toHaveURL(/[?&]sort=-cost(&|$)/);

  // Board list: Updated newest first by default; Prio sorts and toggles, in the URL.
  await page.goto(`${base()}/projects/sync-music/board?view=list`);
  await settle(page);
  await expect(page.locator('[data-sort="desc"]', { hasText: 'Updated' })).toBeVisible();
  await page.getByRole('button', { name: 'Prio', exact: true }).click();
  await expect(page).toHaveURL(/[?&]sort=prio(&|$)/);
  await expect(page.locator('[data-sort="asc"]', { hasText: 'Prio' })).toBeVisible();
  await page.getByRole('button', { name: /^Prio/ }).click();
  await expect(page).toHaveURL(/[?&]sort=-prio(&|$)/);
  await check(page, w, info, 'vm1015-board-list-by-prio');

  // Run artifacts: Size sorts largest first, then smallest first.
  const music = await api<Item>(page, '/projects/sync-music');
  const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${music.id}&limit=50`)).items;
  const failed = runs.find((r) => r.mode === 'test' && r.status === 'failed')!;
  await page.goto(`${base()}/projects/sync-music/runs/${failed.id}?tab=artifacts`);
  await settle(page);
  const artifacts = page.locator('table', { has: page.getByRole('columnheader', { name: 'Artifact' }) });
  await artifacts.getByRole('columnheader', { name: 'Size' }).getByRole('button').click();
  await expect(page).toHaveURL(/[?&]asort=-size(&|$)/);
  await expect(artifacts.getByRole('columnheader', { name: 'Size' })).toHaveAttribute('aria-sort', 'descending');
  await artifacts.getByRole('columnheader', { name: 'Size' }).getByRole('button').click();
  await expect(page).toHaveURL(/[?&]asort=size(&|$)/);
  await check(page, w, info, 'vm1015-artifacts-by-size');
});

test('card lists sort too: jobs by status (live first) in the table and the phone cards, memory by title; the sort stays in the URL (VM-1129)', async ({
  page,
}, info) => {
  test.setTimeout(120_000);
  const w = watch(page);
  const phone = info.project.name === 'phone';
  const rank = (s: string) =>
    s === 'running' ? 0 : s === 'queued' ? 1 : ['failed', 'cancelled'].includes(s) ? 4 : s === 'succeeded' ? 5 : 3;

  // Jobs: newest start first by default; Status puts running before queued, failed/cancelled, succeeded last.
  await page.goto(`${base()}/activity/jobs`);
  await settle(page);
  const statuses = async () =>
    (
      await page
        .locator(phone ? 'li[data-status]' : 'tbody tr[data-status]')
        .evaluateAll((els) => els.filter((e) => e.getClientRects().length).map((e) => e.getAttribute('data-status')!))
    ).map(rank);
  if (phone) {
    const bar = page.getByRole('group', { name: 'Sort by' });
    await expect(bar.locator('[data-sort="desc"]', { hasText: 'Started' })).toBeVisible();
    await bar.getByRole('button', { name: 'Status', exact: true }).click();
  } else {
    const table = page.locator('table').first();
    await expect(table.getByRole('columnheader', { name: 'Started' })).toHaveAttribute('aria-sort', 'descending');
    await table.getByRole('columnheader', { name: 'Status' }).getByRole('button').click();
    await expect(table.getByRole('columnheader', { name: 'Status' })).toHaveAttribute('aria-sort', 'ascending');
  }
  await expect(page).toHaveURL(/[?&]sort=status(&|$)/);
  const asc = await statuses();
  expect(asc.length).toBeGreaterThan(2);
  expect(asc).toEqual([...asc].sort((a, b) => a - b));
  await check(page, w, info, 'vm1129-jobs-by-status');
  await page.reload();
  await settle(page);
  expect(await statuses()).toEqual(asc);

  // Memory: a sort row above the entries; Title sorts A→Z, a second click Z→A; Created brings the default back.
  await page.goto(`${base()}/projects/shop/memory`);
  await settle(page);
  const entries = page.getByRole('region', { name: 'Entries' });
  const bar = entries.getByRole('group', { name: 'Sort by' });
  await expect(bar.locator('[data-sort="desc"]', { hasText: 'Created' })).toBeVisible();
  const titles = async () =>
    (await entries.locator('li button span.flex-1.font-semibold').allInnerTexts())
      .map((t) => t.trim())
      .filter((t) => t !== 'Project state');
  await bar.getByRole('button', { name: 'Title', exact: true }).click();
  await expect(page).toHaveURL(/[?&]sort=title(&|$)/);
  // The URL changes before the list re-renders: poll the order instead of reading it once.
  await expect
    .poll(async () => {
      const t = await titles();
      return t.length > 1 && t.join('\n') === [...t].sort((a, b) => a.localeCompare(b)).join('\n');
    })
    .toBe(true);
  const az = await titles();
  await check(page, w, info, 'vm1129-memory-by-title');
  await bar.getByRole('button', { name: /^Title/ }).click();
  await expect(page).toHaveURL(/[?&]sort=-title(&|$)/);
  await expect.poll(titles).toEqual([...az].reverse());
  await bar.getByRole('button', { name: 'Created', exact: true }).click();
  await expect(page).not.toHaveURL(/sort=/);
});

test('inbox: the morning digest is one calm item with sections and links into the app; Read closes it (VM-200)', async ({
  page,
}, info) => {
  const w = watch(page);
  const items = (
    await api<{ items: (Item & { type: string; title: string; urgency: string; options: { key: string }[] })[] }>(
      page,
      '/inbox?status=open&type=digest',
    )
  ).items;
  // Built by the master's own code from the seeded day (scripts/seed-ui.mjs).
  expect(items).toHaveLength(1);
  const digest = items[0]!;
  expect(digest).toMatchObject({ urgency: 'low', options: [{ key: 'read' }] });
  expect(digest.title).toBe('Morning digest: 1 merge · 1 milestone done · 3 waiting for you');

  await page.goto(`${base()}/inbox?type=digest`);
  await settle(page);
  await expect(page.getByText(digest.title).first()).toBeVisible();
  await check(page, w, info, 'inbox-digest');
  await page.goto(`${base()}/inbox?item=${digest.id}`);
  await settle(page);
  const body = page.getByTestId('digest-body').locator('visible=true').first();
  await expect(body.getByRole('heading', { name: 'Waiting for you' })).toBeVisible();
  await expect(body.getByRole('link', { name: 'Shop', exact: true })).toHaveAttribute('href', '/projects/shop');
  await expect(body.getByText('длинное название этапа')).toBeVisible();
  await expect(body.getByText('### ')).toHaveCount(0); // rendered, not raw markdown
  await check(page, w, info, 'inbox-digest-detail');
  // A link opens its page in place (client-side), not a new tab.
  await body.getByRole('link', { name: 'Sync Music', exact: true }).click();
  await expect(page).toHaveURL(`${base()}/projects/sync-music`);
  await page.goBack();
  await settle(page);
  // Read: answered, out of the open list.
  await page
    .getByRole('button', { name: /^A Read/ })
    .locator('visible=true')
    .first()
    .click();
  await expect
    .poll(async () => (await api<{ items: unknown[] }>(page, '/inbox?status=open&type=digest')).items.length)
    .toBe(0);
});

test('inbox: an approval answers with one click on Approve or Reject, with the note typed before; no Answer button (VM-210)', async ({
  page,
}, info) => {
  const w = watch(page);
  const items = (await api<{ items: { id: string; type: string; title: string }[] }>(page, '/inbox?status=open')).items;
  const approval = items.find((i) => i.title === 'Deploy v1.4 of Shop to production')!;
  // Answers are recorded, not applied: the seeded master stays the same for the other tests.
  const answers: unknown[] = [];
  let release: () => void = () => undefined;
  const held = new Promise<void>((r) => (release = r));
  await page.route(`**/api/v1/inbox/${approval.id}/answer`, async (r) => {
    answers.push(r.request().postDataJSON());
    await held; // keeps the answer pending: the buttons must be disabled meanwhile
    const res = await page.request.get(`${base()}/api/v1/inbox/${approval.id}`);
    await r.fulfill({ json: { ...(await res.json()), status: 'answered' } });
  });
  await page.goto(`${base()}/inbox?item=${approval.id}`);
  await settle(page);
  const detail = page.locator('section:has(> h3:text-is("Options"))');
  await expect(detail.getByTestId('answer-button')).toHaveCount(0);
  await expect(detail.getByText('Approve or Reject sends it with your note.')).toBeVisible();
  await expect(detail.getByText(/Enter sends/)).toHaveCount(0);
  await check(page, w, info, 'inbox-approval-one-click');
  const note = detail.getByPlaceholder('Explain or add constraints…');
  await note.fill('Deploy after 18:00');
  // Enter is a new line here, never an answer without Approve / Reject.
  await note.press('Enter');
  expect(answers).toEqual([]);
  const approve = detail.getByRole('button', { name: /Approve/ });
  await approve.click();
  await expect.poll(() => answers).toEqual([{ option: 'approve', text: 'Deploy after 18:00' }]);
  await expect(approve).toBeDisabled();
  await expect(detail.getByRole('button', { name: /Reject/ })).toBeDisabled();
  await detail.getByRole('button', { name: /Reject/ }).click({ force: true });
  release();
  await page.waitForTimeout(300);
  expect(answers).toHaveLength(1);
  expect(w.problems).toEqual([]);
});

test('settings: notifications — each key is edited in one place; Other notification keys skips what the cards edit (VM-360)', async ({
  page,
}, info) => {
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
});

test('settings: All keys and Notifications agree on the per-channel approval overrides (null = Default (on)) (VM-406)', async ({
  page,
}, info) => {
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
});

test('settings › updates & backups: real Back up now, then empty, filled (long names, key not included), error (VM-579)', async ({
  page,
}, info) => {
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
});

test('dashboard shows node problems: live runs on an unreachable node warn, a node row shows its main problem (VM-608)', async ({
  page,
}, info) => {
  const w = watch(page);
  // Phase 1: pi5-master is unreachable, last seen 7 min ago; the seeded running shop run is still on it.
  let mode: 'down' | 'docker' = 'down';
  const docker = {
    code: 'docker_unavailable',
    severity: 'error',
    title: 'Docker unavailable',
    message: 'The node cannot reach Docker, so container runs cannot start: start Docker on the machine.',
    since: null,
    fix: null,
  };
  await page.route(/\/api\/v1\/nodes(\?.*)?$/, async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const res = await r.fetch();
    const body = (await res.json()) as { items: Record<string, unknown>[] };
    const items = body.items.map((n) => {
      const fresh = freshNode(n);
      const hb = fresh.last_heartbeat as Record<string, unknown> | null;
      if (mode === 'down') {
        return {
          ...fresh,
          status: 'unreachable',
          last_heartbeat: hb ? { ...hb, at: new Date(Date.now() - 7 * 60_000).toISOString() } : hb,
          problems: [
            {
              code: 'unreachable',
              severity: 'error',
              title: 'Offline — no heartbeat',
              message: 'It stopped sending heartbeats.',
              since: null,
              fix: null,
            },
          ],
        };
      }
      return { ...fresh, status: 'ready', problems: [docker], last_heartbeat: hb ? { ...hb, docker_ok: false } : hb };
    });
    await r.fulfill({ response: res, json: { ...body, items } });
  });
  const runs = await api<{ items: { mode: string; status: string; node_id: string | null }[] }>(page, '/runs?limit=50');
  expect(
    runs.items.some((r) => r.status === 'running' && r.node_id),
    LIVE_SHOP_RUN,
  ).toBe(true);
  for (const theme of ['light', 'dark'] as const) {
    mode = 'down';
    await page.goto(`${base()}/`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.reload();
    await settle(page);
    const live = page.locator('section', { has: page.getByRole('heading', { name: 'Live runs', exact: true }) });
    const note = live.getByRole('note', { name: 'node unreachable' }).first();
    await expect(note).toBeVisible();
    await expect(note).toContainText('Node pi5-master unreachable · last seen 7 min ago');
    const bar = live.getByRole('progressbar').first();
    if (await bar.count()) {
      await expect(bar.locator('span')).toHaveAttribute('style', /var\(--tx3\)/);
    }
    const nodesCard = page.locator('section', { has: page.getByRole('heading', { name: 'Nodes', exact: true }) });
    await expect(nodesCard.getByText('Offline — no heartbeat')).toBeVisible();
    await check(page, w, info, `dashboard-node-down-${theme}`);

    // Phase 2: the node is back but Docker is unavailable: the row says so in red, the runs no longer warn.
    mode = 'docker';
    await page.reload();
    await settle(page);
    const problem = nodesCard.getByText('Docker unavailable', { exact: true });
    await expect(problem).toBeVisible();
    await expect(problem).toHaveCSS(
      'color',
      await page.evaluate(() => {
        const el = document.createElement('span');
        el.style.color = 'var(--red)';
        document.body.append(el);
        const c = getComputedStyle(el).color;
        el.remove();
        return c;
      }),
    );
    await expect(live.getByRole('note', { name: 'node unreachable' })).toHaveCount(0);
    await check(page, w, info, `dashboard-node-docker-${theme}`);
  }
  await page.evaluate(() => localStorage.setItem('vm-theme', 'light'));
  expect(w.problems).toEqual([]);
});

test("board live mark, runs rows, project header and the run page say when a live run's node is unreachable (VM-683, VM-1233)", async ({
  page,
}, info) => {
  const w = watch(page);
  const phone = info.project.name === 'phone';
  // pi5-master is unreachable, last seen 7 min ago; the seeded live lane run of sync-music is still on it.
  await page.route(/\/api\/v1\/nodes(\?.*)?$/, async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const res = await r.fetch();
    const body = (await res.json()) as { items: Record<string, unknown>[] };
    const items = body.items.map((n) => {
      const fresh = freshNode(n);
      const hb = fresh.last_heartbeat as Record<string, unknown> | null;
      return {
        ...fresh,
        status: 'unreachable',
        last_heartbeat: hb ? { ...hb, at: new Date(Date.now() - 7 * 60_000).toISOString() } : hb,
      };
    });
    await r.fulfill({ response: res, json: { ...body, items } });
  });
  const music = await api<Item>(page, '/projects/sync-music');
  type R = Item & { mode: string; task_ids: string[]; lane_id: string | null };
  const runs = (await api<{ items: R[] }>(page, `/runs?project=${music.id}&limit=100`)).items;
  const live = runs.find((r) => r.status === 'running' && r.lane_id && r.task_ids.length)!;
  expect(live, LIVE_SHOP_RUN).toBeTruthy();
  const task = await api<{ key: string; title: string }>(page, `/tasks/${live.task_ids[0]}`);
  const short = live.id.slice(-8).toLowerCase();
  const color = (v: string) =>
    page.evaluate((value) => {
      const probe = document.createElement('span');
      probe.style.color = value;
      document.body.append(probe);
      const c = getComputedStyle(probe).color;
      probe.remove();
      return c;
    }, v);
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.goto(`${base()}/projects/sync-music/board`);
    await settle(page);
    if (phone) await page.getByRole('tab', { name: /^In progress/ }).click();
    // Board: no accent border, the live mark red with "offline", the header line names the node.
    const card = page.locator('article[data-live="node-down"]').filter({ visible: true }).filter({ hasText: task.key });
    await expect(card).toHaveCount(1);
    await expect(card).not.toHaveCSS('border-top-color', await color('var(--ac)'));
    const mark = card.getByTestId('live-run');
    await expect(mark).toContainText(`node offline · ${live.mode} run ${short}`);
    await expect(mark).toHaveCSS('color', await color('var(--red)'));
    const header = page.getByTestId('project-node-down');
    await expect(header).toBeVisible();
    await expect(header).toContainText('node pi5-master unreachable · last seen 7 min ago');
    await expect(header).toHaveCSS('color', await color('var(--red)'));
    await check(page, w, info, `board683-node-down-${theme}`);
    // Runs tab: the live run's row (a card on phones) has a red "node offline" pill.
    await page.goto(`${base()}/projects/sync-music/runs`);
    await settle(page);
    const pill = page
      .locator(phone ? 'li' : 'tr', { hasText: short })
      .filter({ visible: true })
      .first()
      .getByTestId('run-node-down');
    await expect(pill).toContainText('node offline');
    await expect(pill.locator('[title]').first()).toHaveAttribute(
      'title',
      /node pi5-master unreachable · last seen 7 min ago/,
    );
    await check(page, w, info, `runs683-node-down-${theme}`);
    // The run page (VM-1233): red "node offline" beside the status and the node line under the facts, a still
    // "node offline" mark instead of the pulsing live dot, and steer text that says the note cannot reach the agent now.
    await page.goto(`${base()}/projects/sync-music/runs/${live.id}`);
    await settle(page);
    const runHeader = page.locator('header').filter({ has: page.getByRole('link', { name: 'All runs' }) });
    await expect(runHeader.getByTestId('run-node-down')).toContainText('node offline');
    const line = runHeader.getByTestId('run-node-down-text');
    await expect(line).toContainText('node pi5-master unreachable · last seen 7 min ago');
    await expect(line).toHaveCSS('color', await color('var(--red)'));
    await expect(page.getByTestId('transcript-offline')).toBeVisible();
    await expect(page.getByRole('region', { name: 'Transcript' }).locator('.animate-pulse')).toHaveCount(0);
    await expect(page.getByTestId('read-only-banner')).toContainText('once node pi5-master reports again');
    await expect(page.getByText('write the note now, Send works once the node reports again')).toBeVisible();
    await check(page, w, info, `run1233-node-down-${theme}`);
  }
  await page.evaluate(() => localStorage.setItem('vm-theme', 'light'));
  expect(w.problems).toEqual([]);
});

test('run page cosmetics round 3: Details usage of a run that never started, one duration format, one todo name (VM-1238)', async ({
  page,
}, info) => {
  const w = watch(page);
  type R = Item & { mode: string; status: string; started_at: string | null };
  const long = 'kvartyrna-bukhhalteriia';
  const p = await api<Item>(page, `/projects/${long}`);
  const runs = (await api<{ items: R[] }>(page, `/runs?project=${p.id}&limit=50`)).items;
  // Details › Usage of a run that failed before it started: "–" like the runs list, not 0 / 0.
  const never = runs.find((r) => r.status === 'failed' && !r.started_at)!;
  expect(never, 'a seeded run that failed before it started').toBeTruthy();
  await page.goto(`${base()}/projects/${long}/runs/${never.id}?tab=details`);
  await settle(page);
  const usage = page
    .locator('section, div')
    .filter({ has: page.getByRole('heading', { name: 'Usage', exact: true }) })
    .last();
  await expect(usage).toContainText(/Input\s*–\s*Output\s*–\s*Cache read \/ write\s*–/);
  await expect(usage).not.toContainText('0 / 0');
  await check(page, w, info, 'run1238-details-never-started');
  // Live: the control bar says how long the run ran like the header (`1h 55m`), the todo card has the transcript's
  // name, and without live data Subagent calls is "—", not 0.
  const live = runs.find((r) => r.status === 'running')!;
  expect(live, 'the seeded running run').toBeTruthy();
  await page.goto(`${base()}/projects/${long}/runs/${live.id}?tab=live`);
  await settle(page);
  const bar = page.getByLabel('Run control');
  await expect(bar).toContainText(/ran (\d+s|\d+m|\d+h \d{2}m|\d+d \d+h)/);
  await expect(bar).not.toContainText(/ran \d+ min/);
  await expect(page.getByText("Agent's plan")).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Todos', exact: true })).toBeVisible();
  await check(page, w, info, 'run1238-live');
  expect(w.problems).toEqual([]);
});

test('run page cosmetics round 2: phone tabs span the cards, Log one column and 1 CPU, Skills mono (VM-623)', async ({
  page,
}, info) => {
  test.setTimeout(90_000);
  const w = watch(page);
  type R = Item & { mode: string; status: string };
  const phone = info.project.name === 'phone';
  const runsOf = async (slug: string) => {
    const p = await api<Item>(page, `/projects/${slug}`);
    return (await api<{ items: R[] }>(page, `/runs?project=${p.id}&limit=50`)).items;
  };
  const long = 'kvartyrna-bukhhalteriia';
  const failed = (await runsOf(long)).find((r) => r.mode === 'dev' && r.status === 'failed')!;
  // No seeded run has skills: the run gets the audit's ones (long names with a hyphen and a hash).
  await page.route(`**/api/v1/runs/${failed.id}`, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const res = await route.fetch();
    const body = (await res.json()) as { stamps?: Record<string, unknown> | null };
    const skills = ['ui-testing@dec49f2a81c0', 'vibem-protocol@3f9a1c0d2b7e', 'design-review-checklist@a1b2c3d4e5f6'];
    const mcp = [{ name: 'playwright-browser', version: '0.0.41' }];
    await route.fulfill({ response: res, json: { ...body, stamps: { ...(body.stamps ?? {}), skills, mcp } } });
  });
  await page.goto(`${base()}/projects/${long}/runs/${failed.id}?tab=details`);
  await settle(page);
  const tabs = page.getByRole('radiogroup', { name: 'Run view' });
  const box = async () => (await tabs.boundingBox())!;
  const card = (await page.locator('main section.rounded-lg').first().boundingBox())!;
  const segs = await tabs.getByRole('radio').evaluateAll((els) => els.map((e) => e.getBoundingClientRect().width));
  if (phone) {
    // Full width under full-width cards, equal segments (DESIGN §4 Segmented).
    const b = await box();
    expect(Math.abs(b.x - card.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(b.x + b.width - (card.x + card.width))).toBeLessThanOrEqual(1);
    expect(Math.max(...segs) - Math.min(...segs)).toBeLessThanOrEqual(1);
  }
  // Switching tabs never changes the strip's width (the active segment is not bolder).
  const before = (await box()).width;
  await tabs.getByRole('radio', { name: /Artifacts/ }).click();
  await settle(page);
  expect(Math.abs((await box()).width - before)).toBeLessThanOrEqual(0.5);
  await tabs.getByRole('radio', { name: 'Details' }).click();
  await settle(page);
  // Skills and MCP names in mono, never broken inside a name.
  for (const label of ['Skills', 'MCP']) {
    const dd = page.locator('dt', { hasText: new RegExp(`^${label}$`) }).locator('xpath=following-sibling::dd[1]');
    await expect(dd).toBeVisible();
    expect(
      await dd
        .locator('span')
        .first()
        .evaluate((e) => getComputedStyle(e).fontFamily),
    ).toMatch(/Mono/);
    for (const name of await dd.locator('span[title]').all()) {
      const lh = parseFloat(await name.evaluate((e) => getComputedStyle(e).lineHeight)) || 20;
      expect((await name.boundingBox())!.height).toBeLessThan(lh * 1.5);
    }
  }
  await check(page, w, info, 'vm623-run-details');

  // Log: every step's detail starts at the same x (desktop), '1 CPU' never '1 CPUs', identifiers in mono.
  await page.goto(`${base()}/projects/${long}/runs/${failed.id}?tab=log`);
  await settle(page);
  const steps = page.locator('ol[aria-label="Run steps"] > li');
  await expect(steps.first()).toBeVisible();
  expect(await steps.allInnerTexts()).not.toContainEqual(expect.stringMatching(/\b1 CPUs\b/));
  if (!phone) {
    const xs = await steps.evaluateAll((lis) =>
      lis
        .map((li) => li.querySelector(':scope > div > span:nth-child(3)'))
        .filter((s): s is Element => Boolean(s?.textContent))
        .map((s) => Math.round(s.getBoundingClientRect().x)),
    );
    expect(new Set(xs).size, `detail columns ${xs.join(',')}`).toBe(1);
  }
  const ws = page.locator('[data-step="workspace"][data-state="failed"]');
  // The step output is a log viewer: the dark terminal surface in both themes.
  expect(
    await ws
      .locator('pre')
      .first()
      .evaluate((e) => getComputedStyle(e).backgroundColor),
  ).toBe('rgb(11, 13, 16)');
  await check(page, w, info, 'vm623-run-log');

  // Runs list: the failed row's chevron beside its pill (desktop); the phone disclosure inside its card.
  await page.goto(`${base()}/projects/${long}/runs`);
  await settle(page);
  if (phone) {
    const summary = page.getByText('Why it failed').first();
    const li = summary.locator('xpath=ancestor::li[1]');
    const cardBox = (await li.boundingBox())!;
    const s = (await summary.boundingBox())!;
    expect(s.y).toBeGreaterThan(cardBox.y);
    expect(s.y + s.height).toBeLessThanOrEqual(cardBox.y + cardBox.height + 0.5);
    const filter = (await page.getByRole('radiogroup', { name: 'Status' }).boundingBox())!;
    expect(Math.abs(filter.x + filter.width - (cardBox.x + cardBox.width))).toBeLessThanOrEqual(1);
  } else {
    const chevron = page.getByRole('button', { name: 'Why the run failed' }).first();
    const pill = chevron.locator('xpath=preceding-sibling::*[1]');
    const c = (await chevron.boundingBox())!;
    const p = (await pill.boundingBox())!;
    expect(Math.abs(c.y + c.height / 2 - (p.y + p.height / 2))).toBeLessThanOrEqual(2);
  }
  await check(page, w, info, 'vm623-runs-list');

  // Live on a running run: empty monitor cards left out on phones, the Now card's times in one format.
  const running = (await runsOf('shop')).find((r) => r.status === 'running')!;
  expect(running, LIVE_SHOP_RUN).toBeTruthy();
  await page.goto(`${base()}/projects/shop/runs/${running.id}?tab=live`);
  await settle(page);
  const now = page.locator('section', { has: page.getByRole('heading', { name: 'Now' }) });
  await expect(now).toBeVisible();
  if (phone) await expect(page.getByText('No browser open.')).toBeHidden();
  await check(page, w, info, 'vm623-run-live');
  await page.goto(`${base()}/projects/shop/runs/${running.id}?tab=details`);
  await settle(page);
  await check(page, w, info, 'vm623-run-details-running');
  await page.goto(`${base()}/projects/shop/runs/${running.id}?tab=transcript`);
  await settle(page);
  await check(page, w, info, 'vm623-run-transcript');
});

test('chats cosmetics: New chat controls in one style, empty and not-found states without a double frame, back link (VM-709)', async ({
  page,
}, info) => {
  test.setTimeout(90_000);
  const w = watch(page);
  const phone = info.project.name === 'phone';
  const style = (l: ReturnType<Page['locator']>) =>
    l.evaluate((e) => {
      const s = getComputedStyle(e);
      return { bg: s.backgroundColor, font: s.fontFamily, h: Math.round(e.getBoundingClientRect().height) };
    });
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/projects/shop/chats`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.reload();
    await settle(page);
    if (!phone) {
      // No chat picked: one dashed frame, not inside another card.
      const empty = page.getByRole('heading', { name: 'Pick a chat or start a new one' }).locator('xpath=..');
      await expect(empty).toBeVisible();
      expect(await empty.locator('xpath=ancestor::section').count()).toBe(0);
    }
    await check(page, w, info, `vm709-chats-${theme}`);

    // New chat: Model, Effort and Node share one surface, height and font.
    await page.getByRole('button', { name: 'New chat' }).first().click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    const model = await style(dialog.getByRole('combobox', { name: 'Model' }));
    const effort = await style(dialog.locator('label', { hasText: 'Effort' }).locator('select'));
    const node = await style(dialog.locator('label', { hasText: 'Node' }).locator('select'));
    expect(effort).toEqual(model);
    expect(node).toEqual(model);
    await check(page, w, info, `vm709-new-chat-${theme}`);
    await page.keyboard.press('Escape');

    // A stale chat id: one frame and the way back.
    await page.goto(`${base()}/projects/shop/chats/01JNOSUCHCHAT0000000000000`);
    await settle(page);
    const missing = page.getByRole('heading', { name: 'Chat not found' }).locator('xpath=..');
    await expect(missing).toBeVisible();
    expect(await missing.locator('xpath=ancestor::section').count()).toBe(0);
    if (phone) {
      // The same back link as Memory: chevron 16 px, 40 px tall.
      const back = page.locator('a', { hasText: /^Chats$/, has: page.locator('svg') }).filter({ visible: true });
      await expect(back).toBeVisible();
      expect(Math.round((await back.boundingBox())!.height)).toBe(40);
      expect(Math.round((await back.locator('svg').boundingBox())!.width)).toBe(16);
      await expect(back.locator('svg')).toHaveClass(/lucide-chevron-left/);
    }
    await check(page, w, info, `vm709-chat-not-found-${theme}`);
  }
});

test('workbench cosmetics: file header language · lines · size, modified pill, file name kept, repo select ellipsis, plain Root shell switch (VM-710)', async ({
  page,
}, info) => {
  test.setTimeout(90_000);
  const w = watch(page);
  const phone = info.project.name === 'phone';
  const longRepo = 'shop-frontend-storefront-web-application-monorepo';
  const path = 'src/a/very/deeply/nested/directory/structure/for/components/CheckoutSummary.tsx';
  const content = Array.from({ length: 182 }, (_, i) => `export const line${i} = ${i};`).join('\n') + '\n';
  // A ready node, a workspace repo with a long name and a live tree with one modified file (file APIs mocked).
  await page.route('**/api/v1/nodes?*', async (r) => {
    const res = await r.fetch();
    const body = (await res.json()) as { items: { status: string }[] };
    await r.fulfill({ response: res, json: { ...body, items: body.items.map((n) => ({ ...n, status: 'ready' })) } });
  });
  await page.route('**/api/v1/projects/*/repos?*', async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    await r.fulfill({
      json: {
        items: [
          {
            id: '01JZZZZZZZZZZZZZZZZZZZZZZZ',
            version: 1,
            project_id: '01JZZZZZZZZZZZZZZZZZZZZZZY',
            name: longRepo,
            role: 'workspace',
            remote: null,
            path: '.',
            default_branch: 'main',
            readonly: false,
            push_allow: [],
            push_deny: [],
            agent_branch_pattern: 'vibem/run-{run}',
            merge_to: 'main',
            credential: null,
            mirrors: [],
            provider_access: false,
          },
        ],
        next_cursor: null,
      },
    });
  });
  await page.route('**/api/v1/projects/*/files/tree*', (r) =>
    r.fulfill({
      json: {
        commit: 'abcdef0123456789abcdef0123456789abcdef01',
        truncated: false,
        entries: [
          { path: 'src', type: 'dir', size: null },
          { path, type: 'file', size: content.length, status: 'M' },
        ],
      },
    }),
  );
  await page.route('**/api/v1/projects/*/files/read*', (r) =>
    r.fulfill({
      json: {
        path,
        size: content.length,
        mime: 'text/x-typescript',
        encoding: 'utf8',
        content,
        too_large: false,
        hint: null,
      },
    }),
  );
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.goto(`${base()}/projects/shop/workbench/files?path=${encodeURIComponent(path)}`);
    await settle(page);
    const header = page.locator('h2', { hasText: 'CheckoutSummary.tsx' }).locator('xpath=..');
    await expect(header).toContainText(`TypeScript · 182 lines · ${(content.length / 1024).toFixed(1)} KB`);
    await expect(header).not.toContainText('text/x-typescript');
    await expect(header.getByText('modified', { exact: true })).toBeVisible();
    // The file name is visible in full; the directories are what is cut.
    const name = header.locator('h2 > span').last();
    expect(await name.evaluate((e) => e.scrollWidth <= e.clientWidth + 1)).toBe(true);
    // The repo select ends in an ellipsis and leaves room beside it on phones.
    const repo = page.getByLabel('Repository');
    expect(await repo.evaluate((e) => getComputedStyle(e).textOverflow)).toBe('ellipsis');
    if (phone) {
      const main = (await page.locator('#main').boundingBox())!;
      expect((await repo.boundingBox())!.width).toBeLessThanOrEqual(main.width / 2);
    }
    await check(page, w, info, `vm710-file-${theme}`);

    // New terminal: Root shell is a normal switch, not the Danger zone's red one.
    await page.goto(`${base()}/projects/shop/workbench/terminal`);
    await settle(page);
    const target = page.getByLabel('Terminal target').filter({ visible: true });
    const ws = await target
      .locator('option')
      .evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value).find((v) => /workspace/i.test(v)));
    if (ws) await target.selectOption(ws);
    const root = page.getByRole('switch', { name: 'Root shell' }).filter({ visible: true });
    if (await root.count()) {
      await root.click();
      const bg = await root.locator('.vm-switch-track').evaluate((e) => getComputedStyle(e).backgroundColor);
      const red = await page.evaluate(() => {
        const p = document.createElement('span');
        p.style.color = 'var(--red)';
        document.body.append(p);
        const c = getComputedStyle(p).color;
        p.remove();
        return c;
      });
      expect(bg).not.toBe(red);
      await check(page, w, info, `vm710-new-terminal-${theme}`);
      await root.click();
    }
  }
});

test('workbench files: binary and too-large files offer Download of the raw file, the hint says so (VM-692)', async ({
  page,
}, info) => {
  test.setTimeout(90_000);
  const w = watch(page);
  const font = 'assets/fonts/inter.woff2';
  const video = 'assets/big-video.bin';
  const huge = 'assets/dataset.tar';
  const files: Record<string, { size: number; mime: string; too_large: boolean; hint: string }> = {
    [font]: { size: 2048, mime: 'font/woff2', too_large: false, hint: 'Binary file (2 KB): use Download to open it.' },
    [video]: {
      size: 3_000_000,
      mime: 'application/octet-stream',
      too_large: true,
      hint: '2.9 MB is more than the 2.0 MB the viewer shows: use Download to get it.',
    },
    [huge]: {
      size: 40 * 1024 * 1024,
      mime: 'application/x-tar',
      too_large: true,
      hint: '40.0 MB is more than the 2.0 MB the viewer shows and more than the 32.0 MB a download carries: clone the repo to get it.',
    },
  };
  // A ready node, a workspace repo and its tree (file APIs mocked).
  await page.route('**/api/v1/nodes?*', async (r) => {
    const res = await r.fetch();
    const body = (await res.json()) as { items: { status: string }[] };
    await r.fulfill({ response: res, json: { ...body, items: body.items.map((n) => ({ ...n, status: 'ready' })) } });
  });
  await page.route('**/api/v1/projects/*/repos?*', async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    await r.fulfill({
      json: {
        items: [
          {
            id: '01JZZZZZZZZZZZZZZZZZZZZZZZ',
            version: 1,
            project_id: '01JZZZZZZZZZZZZZZZZZZZZZZY',
            name: 'storefront',
            role: 'workspace',
            remote: null,
            path: '.',
            default_branch: 'main',
            readonly: false,
            push_allow: [],
            push_deny: [],
            agent_branch_pattern: 'vibem/run-{run}',
            merge_to: 'main',
            credential: null,
            mirrors: [],
            provider_access: false,
          },
        ],
        next_cursor: null,
      },
    });
  });
  await page.route('**/api/v1/projects/*/files/tree*', (r) =>
    r.fulfill({
      json: {
        commit: 'abcdef0123456789abcdef0123456789abcdef01',
        truncated: false,
        entries: [
          { path: 'assets', type: 'dir', size: null },
          { path: 'assets/fonts', type: 'dir', size: null },
          ...Object.entries(files).map(([path, f]) => ({ path, type: 'file', size: f.size })),
        ],
      },
    }),
  );
  await page.route('**/api/v1/projects/*/files/read*', (r) => {
    const path = new URL(r.request().url()).searchParams.get('path')!;
    return r.fulfill({ json: { path, encoding: null, content: null, ...files[path]! } });
  });
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    // Binary: the hint points at Download, and Download saves the file's bytes.
    await page.goto(`${base()}/projects/shop/workbench/files?path=${encodeURIComponent(font)}`);
    await settle(page);
    await expect(page.getByText('Binary file — no preview.')).toBeVisible();
    await expect(page.getByText('Binary file (2 KB): use Download to open it.')).toBeVisible();
    const download = page.getByRole('link', { name: 'Download inter.woff2' });
    await expect(download).toBeVisible();
    const [saved] = await Promise.all([page.waitForEvent('download'), download.click()]);
    expect(saved.suggestedFilename()).toBe('inter.woff2');
    // Routes do not see download requests (no node here, so no bytes): the bytes are checked in
    // packages/master/test/files.e2e (a real master and node); here the click downloads the shown path's raw file.
    expect(new URL(saved.url()).pathname).toMatch(/\/files\/raw$/);
    expect(new URL(saved.url()).searchParams.get('path')).toBe(font);
    await check(page, w, info, `vm692-binary-${theme}`);

    // Too large to show: Download links to the raw file of the shown repo.
    await page.goto(`${base()}/projects/shop/workbench/files?path=${encodeURIComponent(video)}`);
    await settle(page);
    await expect(page.getByText('Too large to show here.')).toBeVisible();
    await expect(page.getByText(/use Download to get it\.$/)).toBeVisible();
    const link = page.getByRole('link', { name: 'Download big-video.bin' });
    expect(await link.getAttribute('href')).toMatch(/\/files\/raw\?repo=storefront&path=assets%2Fbig-video\.bin$/);
    await check(page, w, info, `vm692-too-large-${theme}`);

    // Above the download limit: no Download, and the hint does not promise one.
    await page.goto(`${base()}/projects/shop/workbench/files?path=${encodeURIComponent(huge)}`);
    await settle(page);
    await expect(page.getByText(/clone the repo to get it\.$/)).toBeVisible();
    await expect(page.getByRole('link', { name: /^Download/ })).toHaveCount(0);
    await check(page, w, info, `vm692-download-limit-${theme}`);
  }
});

test('workbench files diff: binary changes keep their A/M/D, images show before/after, other binaries say so (VM-693)', async ({
  page,
}, info) => {
  test.setTimeout(90_000);
  const w = watch(page);
  const baseSha = 'b'.repeat(40);
  // 160×90 PNGs: blue before, orange after.
  const blue =
    'iVBORw0KGgoAAAANSUhEUgAAAKAAAABaCAIAAACwpMoFAAAAoklEQVR42u3RAQ0AAAjDsMtBImIRgw9oMgVrqkeHiwWABViABViABViAAQuwAAuwAAuwAAMWYAEWYAEWYAEWYMACLMACLMACLMCABViABViABViAAQuwAAuwAAuwAAswYAEWYAEWYAEWYMACLMACLMACLMCAXQAswAIswAIswAIMWIAFWIAFWIAFGLAAC7AAC7AAC7AAAxZgARZgARZgAf7VAsvrg97yYJcxAAAAAElFTkSuQmCC';
  const orange =
    'iVBORw0KGgoAAAANSUhEUgAAAKAAAABaCAIAAACwpMoFAAAAoklEQVR42u3RAQ0AAAjDsCtBJ4rRgQ9oMgVrpkuHiwWABViABViABViAAQuwAAuwAAuwAAMWYAEWYAEWYAEWYMACLMACLMACLMCABViABViABViAAQuwAAuwAAuwAAswYAEWYAEWYAEWYMACLMACLMACLMCAXQAswAIswAIswAIMWIAFWIAFWIAFGLAAC7AAC7AAC7AAAxZgARZgARZgAf7VAk/Xg94BhniAAAAAAElFTkSuQmCC';
  // A ready node, a workspace repo and a diff with an added and a changed PNG and a changed font (file APIs mocked).
  await page.route('**/api/v1/nodes?*', async (r) => {
    const res = await r.fetch();
    const body = (await res.json()) as { items: { status: string }[] };
    await r.fulfill({ response: res, json: { ...body, items: body.items.map((n) => ({ ...n, status: 'ready' })) } });
  });
  await page.route('**/api/v1/projects/*/repos?*', async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    await r.fulfill({
      json: {
        items: [
          {
            id: '01JZZZZZZZZZZZZZZZZZZZZZZZ',
            version: 1,
            project_id: '01JZZZZZZZZZZZZZZZZZZZZZZY',
            name: 'storefront',
            role: 'workspace',
            remote: null,
            path: '.',
            default_branch: 'main',
            readonly: false,
            push_allow: [],
            push_deny: [],
            agent_branch_pattern: 'vibem/run-{run}',
            merge_to: 'main',
            credential: null,
            mirrors: [],
            provider_access: false,
          },
        ],
        next_cursor: null,
      },
    });
  });
  await page.route('**/api/v1/projects/*/files/tree*', (r) =>
    r.fulfill({ json: { commit: 'c'.repeat(40), truncated: false, entries: [] } }),
  );
  await page.route('**/api/v1/projects/*/files/diff*', (r) =>
    r.fulfill({
      json: {
        base: baseSha,
        head: 'c'.repeat(40),
        truncated: false,
        files: [
          { path: 'docs/screenshots/cart-new.png', status: 'A', additions: null, deletions: null },
          { path: 'docs/screenshots/cart-desktop.png', status: 'M', additions: null, deletions: null },
          { path: 'assets/fonts/inter.woff2', status: 'M', additions: null, deletions: null },
        ],
        patch: [
          'diff --git a/assets/fonts/inter.woff2 b/assets/fonts/inter.woff2',
          'index 1111111..2222222 100644',
          'Binary files a/assets/fonts/inter.woff2 and b/assets/fonts/inter.woff2 differ',
          'diff --git a/docs/screenshots/cart-desktop.png b/docs/screenshots/cart-desktop.png',
          'index 3333333..4444444 100644',
          'Binary files a/docs/screenshots/cart-desktop.png and b/docs/screenshots/cart-desktop.png differ',
          'diff --git a/docs/screenshots/cart-new.png b/docs/screenshots/cart-new.png',
          'new file mode 100644',
          'index 0000000..5555555',
          'Binary files /dev/null and b/docs/screenshots/cart-new.png differ',
          '',
        ].join('\n'),
      },
    }),
  );
  await page.route('**/api/v1/projects/*/files/read*', (r) => {
    const q = new URL(r.request().url()).searchParams;
    const path = q.get('path')!;
    const content = q.get('ref') === baseSha ? blue : orange;
    return r.fulfill({
      json: { path, size: 400, mime: 'image/png', encoding: 'base64', content, too_large: false, hint: null },
    });
  });
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.goto(`${base()}/projects/shop/workbench/files?diff=1`);
    await settle(page);
    await expect(page.getByText('No line changes recorded.')).toHaveCount(0);
    const block = (path: string) => page.locator('button[aria-expanded]', { hasText: path }).locator('xpath=..');
    // The added PNG: A in its block too, only the after image.
    const added = block('docs/screenshots/cart-new.png');
    await expect(added.locator('button[aria-expanded]')).toContainText('A');
    await expect(added.locator('button[aria-expanded]')).toContainText('binary');
    await expect(added.getByRole('img')).toHaveCount(1);
    // The changed PNG: before (the base commit) and after side by side.
    const changed = block('docs/screenshots/cart-desktop.png');
    await expect(changed.getByText(`before · ${baseSha.slice(0, 8)}`)).toBeVisible();
    await expect(changed.getByText('after', { exact: true })).toBeVisible();
    await expect(changed.getByRole('img')).toHaveCount(2);
    expect(await changed.getByRole('img').first().getAttribute('src')).toContain(blue.slice(0, 40));
    // Another binary: a plain line, no counts.
    await expect(block('assets/fonts/inter.woff2').getByText('Binary file changed.')).toBeVisible();
    await check(page, w, info, `vm693-diff-${theme}`);
  }
});

test('repos cosmetics: long name wraps beside its pills, remote breaks at slashes, Add repository uses the screen height (VM-711)', async ({
  page,
}, info) => {
  test.setTimeout(90_000);
  const w = watch(page);
  const longName = 'very-long-repository-name-for-the-storefront-upstream-documentation';
  const remote = `https://gitea.example.com/organisation-with-a-long-name/${longName}-upstream-docs.git`;
  const repo = (id: string, name: string, role: 'workspace' | 'code', path: string) => ({
    id,
    version: 1,
    project_id: '01JZZZZZZZZZZZZZZZZZZZZZZY',
    name,
    role,
    remote: role === 'workspace' ? 'https://gitea.example.com/agent/workspace.git' : remote,
    path,
    default_branch: 'main',
    readonly: role === 'code',
    push_allow: ['origin'],
    push_deny: [],
    agent_branch_pattern: 'vibem/run-{run}',
    merge_to: 'main',
    credential: null,
    mirrors: [],
  });
  await page.route(/\/api\/v1\/projects\/[^/]+\/repos(\?.*)?$/, async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const res = await r.fetch();
    const json = (await res.json()) as { items: unknown[] } | unknown[];
    const items = [
      repo('01JZZZZZZZZZZZZZZZZZZZZZZW', 'workspace', 'workspace', '.'),
      repo('01JZZZZZZZZZZZZZZZZZZZZZZX', longName, 'code', 'repos/docs'),
    ];
    await r.fulfill({ response: res, json: Array.isArray(json) ? items : { ...json, items } });
  });
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/projects/shop/repos`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.reload();
    await settle(page);
    // The whole name is shown (wrapped), with a title.
    const name = page.getByTitle(longName, { exact: true });
    await expect(name).toBeVisible();
    expect(await name.evaluate((e) => e.scrollWidth <= e.clientWidth + 1)).toBe(true);
    // The remote's lines end at a slash (or the whole host/name segment), never mid-word like '…docs.gi' / 't'.
    const url = page.getByTitle(remote, { exact: true });
    const lines = await url.evaluate((e) => {
      const range = document.createRange();
      const out: string[] = [];
      let top = -1;
      let cur = '';
      const walker = document.createTreeWalker(e, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const t = n.textContent ?? '';
        for (let i = 0; i < t.length; i++) {
          range.setStart(n, i);
          range.setEnd(n, i + 1);
          const y = Math.round(range.getBoundingClientRect().top);
          if (top !== -1 && y > top + 2) {
            out.push(cur);
            cur = '';
          }
          top = y;
          cur += t[i];
        }
      }
      out.push(cur);
      return out;
    });
    for (const l of lines.slice(0, -1)) {
      // A line may end mid-segment only when that segment alone is wider than the line.
      if (!l.endsWith('/')) expect(l.includes('/'), `line '${l}' of ${lines.join(' | ')}`).toBe(false);
    }
    await check(page, w, info, `vm711-repos-${theme}`);

    // Add repository: no inner 65vh cap; the dialog scrolls within the screen.
    await page
      .getByRole('button', { name: /Add repo/ })
      .first()
      .click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    const inner = await dialog.evaluate((d) =>
      [...d.querySelectorAll<HTMLElement>('*')].some(
        (e) => getComputedStyle(e).maxHeight.endsWith('px') && e.closest('form, div') && /65vh/.test(e.className),
      ),
    );
    expect(inner).toBe(false);
    const box = (await dialog.boundingBox())!;
    const vh = page.viewportSize()!.height;
    const body = dialog.locator('div.overflow-y-auto').first();
    const scrolls = await body.evaluate((e) => e.scrollHeight > e.clientHeight + 1);
    // Either it all fits, or the dialog already uses the screen height (16 px margins) before scrolling.
    if (scrolls) expect(box.height).toBeGreaterThanOrEqual(vh - 40);
    await check(page, w, info, `vm711-add-repo-${theme}`);
    await page.keyboard.press('Escape');
  }
});

test('containers tab (docker): an unreachable node means unknown containers, no node means Add node (VM-412)', async ({
  page,
}, info) => {
  const w = watch(page);
  let mode: 'unreachable' | 'docker' | 'none' = 'unreachable';
  const docker = {
    code: 'docker_unavailable',
    severity: 'error',
    title: 'Docker unavailable',
    message: 'The node cannot reach Docker.',
    since: null,
    fix: null,
  };
  await page.route(/\/api\/v1\/nodes(\?.*)?$/, async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const res = await r.fetch();
    const body = (await res.json()) as { items: Record<string, unknown>[] };
    const items =
      mode === 'none'
        ? []
        : body.items.map((n) => {
            const fresh = freshNode(n);
            const hb = fresh.last_heartbeat as Record<string, unknown> | null;
            return mode === 'docker'
              ? { ...fresh, problems: [docker] }
              : {
                  ...fresh,
                  status: 'unreachable',
                  last_heartbeat: hb ? { ...hb, at: new Date(Date.now() - 7 * 60_000).toISOString() } : hb,
                };
          });
    await r.fulfill({ response: res, json: { ...body, items } });
  });
  await page.route(/\/api\/v1\/projects\/[^/]+\/containers$/, (r) =>
    r.fulfill({ json: { containers: [], images: [], volumes: [] } }),
  );
  for (const theme of ['light', 'dark'] as const) {
    mode = 'unreachable';
    await page.goto(`${base()}/projects/shop/containers`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.reload();
    await settle(page);
    const main = page.locator('main');
    await expect(main.getByRole('heading', { name: 'Containers unknown' })).toBeVisible();
    await expect(main).toContainText(
      /pi5-master is unreachable \(last seen \d+ min ago\) — its containers are unknown\./,
    );
    await expect(main).not.toContainText('No containers, images or volumes');
    await expect(main).not.toContainText('0 running');
    await check(page, w, info, `containers-unknown-${theme}`);
  }
  mode = 'docker';
  await page.reload();
  await settle(page);
  await expect(page.locator('main')).toContainText('pi5-master cannot read Docker — its containers are unknown.');
  mode = 'none';
  await page.reload();
  await settle(page);
  await expect(page.locator('main').getByRole('heading', { name: 'No node yet' })).toBeVisible();
  await check(page, w, info, 'containers-no-node');
  await page.locator('main section').getByRole('button', { name: 'Add node' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.evaluate(() => localStorage.removeItem('vm-theme'));
});

test('project header names the first real blocker and disables Run now: no task, no node, no account (VM-416)', async ({
  page,
}, info) => {
  const w = watch(page);
  const empty = (pattern: RegExp) =>
    page.route(pattern, async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      const res = await r.fetch();
      const body = (await res.json()) as Record<string, unknown>;
      await r.fulfill({ response: res, json: { ...body, items: [], next_cursor: null } });
    });
  const TASKS = /\/api\/v1\/projects\/[^/]+\/tasks(\?.*)?$/;
  const NODES = /\/api\/v1\/nodes(\?.*)?$/;
  const ACCOUNTS = /\/api\/v1\/accounts(\?.*)?$/;
  const line = page.getByTestId('project-blocker-line').filter({ visible: true });
  const runNow = page.getByRole('button', { name: 'Run now' }).filter({ visible: true });
  for (const theme of ['light', 'dark'] as const) {
    await empty(TASKS);
    await page.goto(`${base()}/projects/shop/milestones`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.reload();
    await settle(page);
    await expect(line).toHaveAttribute('data-kind', 'no_task');
    await expect(line).toContainText('Waiting: no task yet — a run needs one to work on.');
    await expect(page.getByTestId('project-scheduler-line').filter({ visible: true })).toHaveCount(0);
    await expect(runNow).toBeDisabled();
    await expect(runNow).toHaveAttribute('title', /^Nothing can start: no task yet/);
    await check(page, w, info, `project-blocker-task-${theme}`);
    await page.unroute(TASKS);
  }
  await empty(NODES);
  await page.goto(`${base()}/projects/shop/milestones`);
  await settle(page);
  await expect(line).toHaveAttribute('data-kind', 'no_node');
  await expect(runNow).toBeDisabled();
  await line.getByRole('button', { name: 'Add node' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await check(page, w, info, 'project-blocker-node');
  await page.unroute(NODES);
  await empty(ACCOUNTS);
  await page.goto(`${base()}/projects/shop/milestones`);
  await settle(page);
  await expect(line).toHaveAttribute('data-kind', 'no_account');
  await expect(line.getByRole('button', { name: 'Add account' })).toBeVisible();
  await page.unroute(ACCOUNTS);
  // Seeded projects are unchanged: the scheduler line and an enabled Run now.
  await page.goto(`${base()}/projects/shop/milestones`);
  await settle(page);
  await expect(line).toHaveCount(0);
  await expect(page.getByTestId('project-scheduler-line').filter({ visible: true })).toBeVisible();
  await expect(runNow).toBeEnabled();
  await page.evaluate(() => localStorage.removeItem('vm-theme'));
});

test('project header: scheduler line says it once, icons follow a wrapped name, one state pill, full name on phones (VM-423)', async ({
  page,
}, info) => {
  const w = watch(page);
  const phone = info.project.name === 'phone';
  const LONG = 'Квартирна бухгалтерія — облік комунальних платежів і лічильників';
  const head = page.getByTestId('project-head');
  for (const theme of ['light', 'dark'] as const) {
    // Shop: the scheduler line names the run once ("Running: dev run"), never the banner's words again.
    await page.goto(`${base()}/projects/shop/board`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.reload();
    await settle(page);
    const line = page.getByTestId('project-scheduler-line').filter({ visible: true });
    for (const text of await line.allInnerTexts()) {
      expect(text, `${theme}: scheduler line repeats running`).not.toMatch(/running\b.*\brunning/i);
      expect(text, `${theme}: scheduler line repeats the banner`).not.toMatch(/scheduler is off/);
    }
    await expect(page.getByTestId('project-full-name')).toHaveCount(0);
    await check(page, w, info, `vm423-shop-${theme}`);

    // The long name: icons right after the text's last line (desktop); the full name under the cut one (phone).
    await page.goto(`${base()}/projects/kvartyrna-bukhhalteriia/board`);
    await settle(page);
    if (phone) {
      await expect(page.getByTestId('project-full-name')).toHaveText(LONG);
      await expect(page.getByTestId('project-full-name')).toBeVisible();
    } else {
      const h1 = head.getByRole('heading', { level: 1 });
      await expect(h1).toHaveText(LONG);
      const gap = await h1.evaluate((el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        const rects = [...range.getClientRects()];
        const last = rects[rects.length - 1]!;
        const btn = el.parentElement!.querySelector('button[aria-label="Rename project"]')!.getBoundingClientRect();
        return {
          dx: btn.left - last.right,
          lines: new Set(rects.map((r) => Math.round(r.top))).size,
          dy: Math.abs(btn.top + btn.height / 2 - (last.top + last.height / 2)),
        };
      });
      expect(gap.dx, `${theme}: rename icon distance from the name`).toBeLessThan(24);
      expect(gap.dx).toBeGreaterThanOrEqual(0);
      expect(gap.dy, `${theme}: rename icon not on the name's last line`).toBeLessThan(12);
    }
    await check(page, w, info, `vm423-long-name-${theme}`);

    // Workshop asleep: one state pill, "dormant", not "active" beside it.
    await page.goto(`${base()}/projects/tcl-tv-cleanup`);
    await settle(page);
    const pills = head.locator('span', { hasText: /^(active|dormant)$/ }).filter({ visible: true });
    await expect(pills).toHaveCount(1);
    await expect(pills).toHaveText('dormant');
    await check(page, w, info, `vm423-workshop-${theme}`);
  }
});

test('automations execution log: the whole failure reason is shown, wrapped, and in a title (VM-417)', async ({
  page,
}, info) => {
  const w = watch(page);
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/projects/shop/automations`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.reload();
    await settle(page);
    const log = page.getByRole('heading', { name: 'Execution log' }).locator('xpath=ancestor::section[1]');
    // The seed's failed execution of "Test after a dev session" (VM-991 replaced the deploy rule and its 502).
    const reason = log.getByText(/the project is paused: start it again/).first();
    await reason.scrollIntoViewIfNeeded();
    await expect(reason).toBeVisible();
    await expect(reason).toHaveAttribute('title', /the project is paused: start it again/);
    // Nothing cut: the text's line boxes stay inside its box.
    const cut = await reason.evaluate((el) => {
      const box = el.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(el);
      return [...range.getClientRects()].some((r) => r.right > box.right + 1 || r.bottom > box.bottom + 1);
    });
    expect(cut).toBe(false);
    await check(page, w, info, `automations-log-reason-${theme}`);
  }
  await page.evaluate(() => localStorage.removeItem('vm-theme'));
});

test('accounts: a provider window at 100 % shows limited until its reset, not the stored +1 h (VM-738)', async ({
  page,
}, info) => {
  const w = watch(page);
  const weekly = new Date(Date.now() + 2 * 86_400_000);
  weekly.setMinutes(0, 0, 0);
  const hour = new Date(Date.now() + 3_600_000).toISOString();
  // The owner's case: limited until +1 h stored, the weekly window used up until days later.
  await page.route(/\/api\/v1\/accounts(\?.*)?$/, async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const res = await r.fetch();
    const body = (await res.json()) as { items: Record<string, unknown>[] };
    for (const a of body.items) {
      if (a.name !== 'claude-max') continue;
      a.state = 'limited';
      a.limited_until = hour;
      a.provider_limits = {
        updated_at: new Date().toISOString(),
        windows: [
          { name: 'five_hour', utilization: 0, resets_at: hour, status: 'allowed', window_minutes: null },
          {
            name: 'seven_day',
            utilization: 1,
            resets_at: weekly.toISOString(),
            status: 'rejected',
            window_minutes: null,
          },
        ],
      };
    }
    return r.fulfill({ response: res, json: body });
  });
  await page.goto(`${base()}/accounts`);
  await settle(page);
  const time = weekly.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const day = weekly.toLocaleDateString('en-GB', { weekday: 'short' });
  await expect(page.getByText(`until ${day} ${time}`).filter({ visible: true }).first()).toBeVisible();
  await check(page, w, info, 'accounts-limited-provider-window');
});

test('accounts: switch an account off and on — dimmed row and a disabled chip (VM-739)', async ({ page }, info) => {
  const w = watch(page);
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/accounts`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.reload();
    await settle(page);
    const sw = page.getByRole('switch', { name: 'claude-max on' }).filter({ visible: true });
    await sw.click();
    const off = page.getByRole('switch', { name: 'claude-max off' }).filter({ visible: true });
    await expect(off).toHaveAttribute('aria-checked', 'false');
    await expect(page.getByText('disabled', { exact: true }).filter({ visible: true })).toHaveCount(1);
    await check(page, w, info, `accounts-disabled-${theme}`);
    // The master stored it: a reload keeps it off; switching on again restores the row.
    await page.reload();
    await settle(page);
    await page.getByRole('switch', { name: 'claude-max off' }).filter({ visible: true }).click();
    await expect(page.getByRole('switch', { name: 'claude-max on' }).filter({ visible: true })).toBeVisible();
    await expect(page.getByText('disabled', { exact: true }).filter({ visible: true })).toHaveCount(0);
  }
});

test('project header: lane and side-slot lines fold into one summary, expand on click, remembered (VM-737)', async ({
  page,
}, info) => {
  const w = watch(page);
  const design =
    'design run: no node can take the run: master: design runs not allowed (node setting runtime.allowed_modes); ' +
    'steamdeck: design runs not allowed (node setting runtime.allowed_modes)';
  // The owner's screenshot: one running lane, four idle or waiting ones and a waiting design slot.
  await page.route('**/api/v1/scheduler', async (r) => {
    const res = await r.fetch();
    const body = (await res.json()) as { projects: Record<string, unknown>[] };
    for (const p of body.projects) {
      if (p.slug !== 'sync-music') continue;
      p.state = 'running';
      p.reason = 'dev run running; test waits: dev run PWW3SA running (a test session runs alone)';
      p.streams = [
        { stream: 'A', lane_id: null, state: 'running', reason: 'dev run 4KQ9ZX running' },
        { stream: 'B', lane_id: null, state: 'idle', reason: 'no ready dev task in this lane (open: 1 waiting)' },
        {
          stream: 'H',
          lane_id: null,
          state: 'idle',
          reason: 'no actionable dev task in this lane: VM-425 has open subtasks VM-712 (ready)',
        },
        {
          stream: 'I',
          lane_id: null,
          state: 'waiting',
          reason: 'a test is due (15 tasks in review (threshold 15)): dev waits until it ran',
        },
        { stream: 'J', lane_id: null, state: 'idle', reason: 'no ready dev task in this lane (open: 5 review)' },
      ];
      p.side = [{ mode: 'design', state: 'waiting', reason: design, runs: 0 }];
    }
    await r.fulfill({ response: res, json: body });
  });
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/projects/sync-music/board`);
    await page.evaluate((t) => {
      localStorage.setItem('vm-theme', t);
      localStorage.removeItem('vm-scheduler-lines-open');
    }, theme);
    await page.reload();
    await settle(page);
    const toggle = page.getByTestId('project-scheduler-toggle').filter({ visible: true });
    await expect(toggle).toHaveText('1 lane waiting, 3 idle · design waiting');
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(page.getByTestId('project-stream-line')).toHaveCount(0);
    await check(page, w, info, `project-scheduler-collapsed-${theme}`);
    // Keyboard: Enter expands; the lines are one line each, the full text in the title.
    await toggle.focus();
    await page.keyboard.press('Enter');
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(page.getByTestId('project-stream-line')).toHaveCount(4);
    const designLine = page.locator('[data-testid="project-side-line"][data-mode="design"] button');
    await expect(designLine).toHaveAttribute('title', `Design · waiting: ${design}`);
    const box = await designLine.boundingBox();
    expect(box!.height).toBeLessThan(30);
    await check(page, w, info, `project-scheduler-expanded-${theme}`);
    // A tap wraps the long line to show all of it.
    await designLine.click();
    await expect(designLine).toHaveAttribute('aria-expanded', 'true');
    expect((await designLine.boundingBox())!.height).toBeGreaterThan(box!.height);
    // Remembered per browser: another project's page and a reload keep it open.
    await page.goto(`${base()}/projects/shop/board`);
    await page.goto(`${base()}/projects/sync-music/board`);
    await settle(page);
    await expect(page.getByTestId('project-stream-line')).toHaveCount(4);
    await page.getByTestId('project-scheduler-toggle').filter({ visible: true }).click();
    await expect(page.getByTestId('project-stream-line')).toHaveCount(0);
  }
});

test('usage per account: Accounts daily chart and the Usage chart split by account, with a legend (VM-740)', async ({
  page,
}, info) => {
  const w = watch(page);
  const accounts = (await api<{ items: { id: string; name: string }[] }>(page, '/accounts')).items;
  const codex = accounts.find((a) => a.name === 'codex-pi')!;
  // The seed books everything on claude-max: add a share of each point on codex-pi, on a deleted account and on
  // no account, so the charts show every kind of series.
  await page.route('**/api/v1/usage?*', async (r) => {
    const res = await r.fetch();
    const body = (await res.json()) as { series: { account_id?: string | null; input: number }[] };
    if (r.request().url().includes('group=account')) {
      const share = (id: string | null, f: number) =>
        body.series.map((p) => ({ ...p, input: Math.round(p.input * f), account_id: id }));
      const extra = [...share(codex.id, 0.6), ...share('01DELETEDACCOUNT0000000000', 0.3), ...share(null, 0.15)];
      body.series = [...body.series, ...extra];
    }
    await r.fulfill({ response: res, json: body });
  });
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/accounts`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.reload();
    await settle(page);
    const legend = page.getByTestId('account-legend').filter({ visible: true });
    await expect(legend).toContainText('claude-max');
    await expect(legend).toContainText('codex-pi');
    await expect(page.locator(`[data-account="${codex.id}"]`).first()).toBeAttached();
    await legend.scrollIntoViewIfNeeded();
    await check(page, w, info, `accounts-usage-by-account-${theme}`);

    await page.goto(`${base()}/usage?metric=tokens`);
    await settle(page);
    await expect(page.getByTestId('account-legend')).toHaveCount(0);
    await page.getByRole('button', { name: 'By account', exact: true }).click();
    await settle(page);
    await expect(page).toHaveURL(/split=account/);
    const split = page.getByTestId('account-legend').filter({ visible: true });
    await expect(split).toContainText('claude-max');
    await expect(split).toContainText('codex-pi');
    await expect(split).toContainText('deleted account');
    await expect(split).toContainText('no account');
    await expect(page.locator(`[data-account="${codex.id}"]`).first()).toBeAttached();
    await check(page, w, info, `usage-by-account-${theme}`);
  }
});

test('skill preview: nested lists render nested, wrapped lines join (VM-370)', async ({ page }, info) => {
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
});

test('command palette: action icons are neutral, dialog actions hinted "dialog" (VM-382)', async ({ page }, info) => {
  test.skip(info.project.name === 'phone', 'keyboard shortcut is desktop only');
  const w = watch(page);
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/projects/shop/board`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.reload();
    await settle(page);
    await page.keyboard.press('Control+k');
    const palette = page.getByRole('dialog', { name: 'Command palette' });
    const actions = palette.getByRole('group', { name: 'Actions' });
    await expect(actions.getByRole('option', { name: /Run now · Shop/ })).toBeVisible();
    // The theme's colours, read from probes: icons tx2, never the orange accent.
    const colours = await palette.evaluate((el) => {
      const probe = (cls: string) => {
        const s = document.createElement('span');
        s.className = cls;
        el.appendChild(s);
        const c = getComputedStyle(s).color;
        s.remove();
        return c;
      };
      return { ac: probe('text-ac'), tx2: probe('text-tx2') };
    });
    const icons = await actions
      .getByRole('option')
      .locator('svg')
      .evaluateAll((els) => els.map((e) => getComputedStyle(e).color));
    expect(icons.length).toBeGreaterThan(1);
    for (const c of icons) {
      expect(c, `${theme}: action icon not orange`).not.toBe(colours.ac);
      expect(c, `${theme}: action icon tx2`).toBe(colours.tx2);
    }
    await check(page, w, info, `vm382-palette-actions-${theme}`);
    await page.keyboard.type('new');
    for (const name of ['New project…', 'New workshop…']) {
      const row = actions.getByRole('option', { name: new RegExp(name) });
      await expect(row).toBeVisible();
      await expect(row).toContainText('dialog');
      await expect(row).not.toContainText('page');
    }
    await check(page, w, info, `vm382-palette-new-${theme}`);
    await page.keyboard.press('Escape');
  }
});

test('wide screens: one 1240 px page column on every page at 1920 (VM-386)', async ({ page }, info) => {
  test.skip(info.project.name === 'phone', 'a desktop-width check');
  const w = watch(page);
  await page.setViewportSize({ width: 1920, height: 1080 });
  const edges: Record<string, { x: number; width: number }> = {};
  for (const [name, path] of [
    ['activity', '/activity'],
    ['global-controller', '/controller'],
    ['dashboard', '/'],
    ['search', '/search?q=cart'],
    ['board', '/projects/shop/board'],
    ['project-controller', '/projects/shop/controller'],
  ] as const) {
    await page.goto(`${base()}${path}`);
    await settle(page);
    const column = page.locator('main [class*="max-w-[1240px]"]').filter({ visible: true }).first();
    await expect(column, `${name}: page column`).toBeVisible();
    const box = (await column.boundingBox())!;
    edges[name] = { x: Math.round(box.x), width: Math.round(box.width) };
    await check(page, w, info, `vm386-wide-${name}`);
  }
  for (const [name, e] of Object.entries(edges)) {
    expect(e.width, `${name}: column width`).toBe(1240);
    expect(e.x, `${name}: column left edge`).toBe(edges.dashboard!.x);
  }
});

test('workbench files in a project with only a code repo: the tree of the repo the select shows (VM-694)', async ({
  page,
}, info) => {
  const w = watch(page);
  // A ready node and one code repo, no workspace repo; the tree answers only when the request names that repo.
  await page.route('**/api/v1/nodes?*', async (r) => {
    const res = await r.fetch();
    const body = (await res.json()) as { items: { status: string }[] };
    await r.fulfill({ response: res, json: { ...body, items: body.items.map((n) => ({ ...n, status: 'ready' })) } });
  });
  await page.route('**/api/v1/projects/*/repos?*', async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    await r.fulfill({
      json: {
        items: [
          {
            id: '01JZZZZZZZZZZZZZZZZZZZZZZZ',
            version: 1,
            project_id: '01JZZZZZZZZZZZZZZZZZZZZZZY',
            name: 'storefront',
            role: 'code',
            remote: 'https://gitea.example.com/shop/storefront.git',
            path: 'storefront',
            default_branch: 'main',
            readonly: false,
            push_allow: [],
            push_deny: [],
            agent_branch_pattern: 'vibem/run-{run}',
            merge_to: 'main',
            credential: null,
            mirrors: [],
            provider_access: false,
          },
        ],
        next_cursor: null,
      },
    });
  });
  const asked: (string | null)[] = [];
  await page.route('**/api/v1/projects/*/files/tree*', (r) => {
    const repo = new URL(r.request().url()).searchParams.get('repo');
    asked.push(repo);
    return repo === 'storefront'
      ? r.fulfill({
          json: {
            commit: 'abcdef0123456789abcdef0123456789abcdef01',
            truncated: false,
            entries: [{ path: 'README.md', type: 'file', size: 10 }],
          },
        })
      : r.fulfill({ status: 404, json: { error: { code: 'not_found', message: 'the project has no repos' } } });
  });
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.goto(`${base()}/projects/shop/workbench/files`);
    await settle(page);
    await expect(page.getByLabel('Repository')).toContainText('storefront (code)');
    await expect(page.getByRole('tree').filter({ visible: true })).toContainText('README.md');
    await expect(page.locator('#main')).not.toContainText('The project has no repos');
    await check(page, w, info, `vm694-files-code-repo-${theme}`);
  }
  expect(asked.length).toBeGreaterThan(0);
  expect(asked.every((r) => r === 'storefront')).toBe(true);
});

// VM-775 (SPEC §17.13): the Repos tab's integration controls and review card, the task drawer's pull request and the
// run log's merge step. The seeded master's provider is the built-in server (no pull requests): the provider, repos,
// links, comments and the sync are mocked on a Gitea; tasks and the run are the seeded shop's.
test('repos: pull request integration, issue sync and the review card; task and run link the PR (VM-775)', async ({
  page,
}, info) => {
  const w = watch(page);
  const projects = await api<{ items: (Item & { slug?: string })[] }>(page, '/projects?limit=100');
  const shop = projects.items.find((p) => p.slug === 'shop')!;
  const tasks = (await api<{ items: (Item & { key: string })[] }>(page, `/projects/${shop.id}/tasks?limit=3`)).items;
  expect(tasks.length).toBeGreaterThan(1);
  const run = (await api<{ items: Item[] }>(page, `/runs?project=${shop.id}&limit=1`)).items[0]!;
  const prUrl = 'https://gitea.example.com/vibem/shop-checkout/pulls/12';
  await page.route('**/api/v1/git/provider', (r) =>
    r.fulfill({
      json: {
        kind: 'gitea',
        ok: true,
        url: 'https://gitea.example.com',
        owner: 'vibem',
        version: '1.24.0',
        error: null,
        capabilities: {
          repos: true,
          scoped_tokens: true,
          pull_requests: true,
          branch_protection: true,
          merge: true,
          push_events: true,
        },
        mode: 'admin',
        poll_minutes: 5,
      },
    }),
  );
  await page.route('**/api/v1/git/providers?*', (r) => r.fulfill({ json: { items: [], next_cursor: null } }));
  const repo = <T extends Record<string, unknown>>(over: T) => ({
    version: 1,
    project_id: shop.id,
    readonly: false,
    push_allow: [],
    push_deny: [],
    agent_branch_pattern: 'vibem/run-{run}',
    default_branch: 'main',
    merge_to: 'main',
    credential: null,
    mirrors: [],
    provider_access: true,
    integration: 'direct',
    issue_sync: false,
    ...over,
  });
  let code = repo({
    id: '01JZZZZZZZZZZZZZZZZZZZZZZ1',
    name: 'оформлення-замовлення-checkout-service',
    role: 'code',
    remote: 'https://gitea.example.com/vibem/shop-checkout.git',
    path: 'repos/checkout',
    merge_to: 'develop',
  });
  const repos = () => [
    repo({
      id: '01JZZZZZZZZZZZZZZZZZZZZZZ0',
      name: 'workspace',
      role: 'workspace',
      remote: 'https://gitea.example.com/vibem/shop-workspace.git',
      path: '.',
    }),
    code,
    repo({
      id: '01JZZZZZZZZZZZZZZZZZZZZZZ2',
      name: 'theme',
      role: 'reference',
      remote: 'https://github.com/me/theme.git',
      path: 'repos/theme',
      readonly: true,
    }),
  ];
  const patches: Record<string, unknown>[] = [];
  await page.route('**/api/v1/projects/*/repos?*', (r) =>
    r.request().method() === 'GET' ? r.fulfill({ json: { items: repos(), next_cursor: null } }) : r.fallback(),
  );
  await page.route('**/api/v1/projects/*/repos/*', async (r) => {
    if (r.request().method() !== 'PATCH') return r.fallback();
    const body = r.request().postDataJSON() as Record<string, unknown>;
    patches.push(body);
    code = { ...code, ...body, version: (code.version as number) + 1 };
    await r.fulfill({ json: code });
  });
  const link = <T extends Record<string, unknown>>(over: T) => ({
    version: 1,
    project_id: shop.id,
    repo_id: code.id,
    run_id: null,
    head: null,
    base: null,
    seen: { comment: 0, review: 0 },
    created_at: new Date(Date.now() - 3600_000).toISOString(),
    updated_at: new Date(Date.now() - 600_000).toISOString(),
    ...over,
  });
  const links = [
    link({
      id: '01JLINK0000000000000000001',
      kind: 'pull_request',
      number: 12,
      url: prUrl,
      title: `${tasks[0]!.key}: Оформлення замовлення — apply VAT per country with a very long title that has to wrap`,
      state: 'open',
      run_id: run.id,
      task_ids: [tasks[0]!.id, tasks[1]!.id],
      head: 'vibem/run-01M93CF3RGZ2M4W6X01JDGDBT5',
      base: 'develop',
    }),
    link({
      id: '01JLINK0000000000000000002',
      kind: 'issue',
      number: 31,
      url: 'https://gitea.example.com/vibem/shop-checkout/issues/31',
      title: 'Broken checkout on Safari',
      state: 'open',
      task_ids: [tasks[1]!.id],
    }),
    link({
      id: '01JLINK0000000000000000003',
      kind: 'pull_request',
      number: 9,
      url: 'https://gitea.example.com/vibem/shop-checkout/pulls/9',
      title: 'Older work',
      state: 'merged',
      task_ids: [],
    }),
  ];
  await page.route('**/api/v1/projects/*/git-links?*', (r) => {
    const want = new URL(r.request().url()).searchParams.get('filter[task_ids]');
    return r.fulfill({
      json: { items: want ? links.filter((l) => l.task_ids.includes(want)) : links, next_cursor: null },
    });
  });
  const comment = (id: string, minAgo: number, body: string, extra: Record<string, unknown> = {}) => ({
    id,
    seq: 1,
    ts: new Date(Date.now() - minAgo * 60_000).toISOString(),
    type: 'git.comment',
    project_id: shop.id,
    actor: 'system',
    summary: 'owner commented',
    data: {
      link_id: '01JLINK0000000000000000001',
      repo: 'checkout',
      kind: 'pull_request',
      number: 12,
      url: prUrl,
      author: 'owner',
      body,
      path: null,
      review_state: null,
      task_ids: [],
      ...extra,
    },
  });
  await page.route('**/api/v1/activity?*', (r) =>
    new URL(r.request().url()).searchParams.get('type') === 'git.comment'
      ? r.fulfill({
          json: {
            items: [
              comment('01JEV00000000000000000001', 5, 'Please split the VAT table per country.', {
                review_state: 'REQUEST_CHANGES',
              }),
              comment('01JEV00000000000000000002', 20, 'Rename this — коментар українською.', {
                path: 'src/checkout/vat-rates-per-country.ts',
              }),
            ],
            next_cursor: null,
          },
        })
      : r.fallback(),
  );
  let synced = 0;
  await page.route('**/api/v1/projects/*/git/sync', (r) => {
    synced++;
    return r.fulfill({
      json: {
        pull_requests: 2,
        issues: 1,
        comments: 1,
        merged: 0,
        closed: 0,
        tasks_created: 0,
        tasks_done: 0,
        tasks_reopened: 1,
        tasks_cancelled: 0,
        issues_closed: 0,
        errors: [],
      },
    });
  });

  await page.goto(`${base()}/projects/shop/repos`);
  const card = page.locator('[aria-label="Review"]');
  await expect(card.getByText('Open pull requests · 1')).toBeVisible();
  const pr = card.locator('[data-testid="git-link"]').first();
  await expect(pr.getByRole('link', { name: /#12/ })).toHaveAttribute('href', prUrl);
  await expect(pr).toContainText(tasks[0]!.key);
  await expect(pr).toContainText('vibem/run-01M93CF3RGZ2M4W6X01JDGDBT5 → develop');
  await expect(pr).toContainText('Please split the VAT table per country.');
  await expect(pr).toContainText('request changes');
  await expect(card.getByText('Synced issues · 1')).toBeVisible();
  await expect(card.getByText('Merged and closed pull requests · 1')).toBeVisible();
  // The reference repo has no integration; the code repo's is direct and switches to pull request.
  await expect(page.getByRole('radiogroup', { name: 'Integration of theme' })).toHaveCount(0);
  const integration = page.getByRole('radiogroup', { name: `Integration of ${code.name as string}` });
  await expect(integration.getByRole('radio', { name: 'direct' })).toHaveAttribute('aria-checked', 'true');
  await check(page, w, info, 'repos-review');

  await integration.getByRole('radio', { name: 'pull request' }).click();
  await expect(integration.getByRole('radio', { name: 'pull request' })).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByText('Runs open a pull request into develop')).toBeVisible();
  const repoCard = page.locator('[data-testid="repo-integration"]').filter({ has: integration });
  await repoCard.getByRole('checkbox', { name: /Sync issues/ }).click();
  await expect(repoCard.getByRole('checkbox', { name: /Sync issues/ })).toBeChecked();
  expect(patches).toEqual([{ integration: 'pull_request' }, { issue_sync: true }]);

  await page.getByRole('button', { name: 'Sync now' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Synced:' })).toContainText(
    'checked 2 pull requests and 1 issue, 1 new comment, 1 task back to ready',
  );
  expect(synced).toBe(1);
  await check(page, w, info, 'repos-review-synced');

  // The task drawer lists the task's pull request and issue.
  await page.goto(`${base()}/projects/shop/board?task=${tasks[1]!.key}`);
  const links2 = page.locator('[data-testid="task-git-links"]');
  await expect(links2.getByRole('link', { name: /#12/ })).toHaveAttribute('href', prUrl);
  await expect(links2.getByRole('link', { name: /#31/ })).toBeVisible();
  await check(page, w, info, 'task-git-links');

  // The run log's merge step links the pull request.
  await page.route(`**/api/v1/runs/${run.id}/log*`, (r) =>
    r.fulfill({
      json: {
        items: [
          {
            seq: 1,
            step: 'merge',
            state: 'ok',
            at: new Date().toISOString(),
            duration_ms: 900,
            source: 'master',
            detail: `vibem/run-01M93CF3RGZ2M4W6X01JDGDBT5 (checkout) pull request #12 opened into develop: ${prUrl}`,
            output: null,
            hint: null,
          },
        ],
        next_cursor: null,
      },
    }),
  );
  await page.goto(`${base()}/projects/shop/runs/${run.id}?tab=log`);
  const merge = page.locator('[data-step="merge"]');
  await expect(merge).toContainText('pull request #12 opened into develop');
  await expect(merge.getByRole('link', { name: prUrl })).toHaveAttribute('href', prUrl);
  await check(page, w, info, 'run-log-pr-opened');
});

// VM-772: the wake step of a workshop chat as a system tool row (what fetching the attached repos brought) and the
// attached repos' real fetch head and time in the workshop's right column. The `run.repos_fetched` events are mocked
// (the seeded workshop has no chat; a seeded one would change the VM-712 screens), the chat is the seeded Shop one.
test('workshop chat: the wake row and the attached repos show what the fetch brought (VM-772)', async ({
  page,
}, info) => {
  const w = watch(page);
  const shop = await api<Item>(page, '/projects/shop');
  const tv = await api<Item>(page, '/projects/tcl-tv-cleanup');
  const runs = (
    await api<{ items: (Item & { mode: string; started_at: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)
  ).items;
  const chat = runs.find((r) => r.mode === 'chat' && r.status === 'stopped')!;
  expect(chat, 'seeded stopped Shop chat').toBeTruthy();
  // The wake follows the owner's first message (the seeded chat's start time predates its input event).
  const input = (await api<{ items: { ts: string }[] }>(page, `/activity?type=run.input&run=${chat.id}&limit=1`))
    .items[0]!;
  const head = '4f1a2c9' + 'e'.repeat(33);
  const fetchedEvent = (projectId: string, runId: string, ts: string) => ({
    id: '01JEVWAKE0000000000000001',
    seq: 1,
    ts,
    type: 'run.repos_fetched',
    project_id: projectId,
    actor: 'node:01JNODE',
    summary: 'fetched uad (6 new commits)',
    run_id: runId,
    data: {
      workshop: true,
      repos: [
        { repo: 'uad', branch: 'main', before: 'a'.repeat(40), after: head, new_commits: 6 },
        { repo: 'scripts-довгий-репозиторій', branch: 'main', before: head, after: head, new_commits: 0 },
      ],
    },
  });
  await page.route('**/api/v1/activity?*', (r) => {
    const q = new URL(r.request().url()).searchParams;
    if (q.get('type') !== 'run.repos_fetched') return r.fallback();
    const item = q.get('run')
      ? fetchedEvent(shop.id, chat.id, new Date(Date.parse(input.ts) + 500).toISOString())
      : fetchedEvent(tv.id, '01JRUNTV00000000000000001', new Date(Date.now() - 25 * 60_000).toISOString());
    return r.fulfill({ json: { items: [item], next_cursor: null } });
  });

  await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
  await settle(page);
  const wake = page.getByRole('button', { name: /wake/ }).filter({ hasText: 'workspace restored' }).first();
  await expect(wake).toBeVisible();
  await expect(wake).toContainText('fetched uad (main → 4f1a2c9, 6 new commits)');
  await check(page, w, info, 'workshop-wake-row');
  await wake.click();
  await expect(page.getByText('aaaaaaa..4f1a2c9')).toBeVisible();

  await page.goto(`${base()}/projects/tcl-tv-cleanup`);
  await settle(page);
  const repo = page.getByLabel('Repo uad');
  await expect(repo.locator('[data-testid="repo-fetch"]')).toContainText(/main\s*→ 4f1a2c9/);
  await expect(repo).toContainText('fetched 25 min ago');
  await expect(repo).toContainText('6 new');
  await check(page, w, info, 'workshop-attached-fetched');
});

test('global schedule runs the live smoke tests; project schedules do not offer it (VM-822)', async ({
  page,
}, info) => {
  const w = watch(page);
  const tag = info.project.name.replace(/\W+/g, '-');
  const name = `Nightly live smoke ${tag}`;
  await page.goto(`${base()}/settings?section=automations`);
  await settle(page);
  const schedules = page.getByRole('region', { name: 'Schedules' });
  await schedules.getByRole('button', { name: 'Add schedule' }).click();
  const dialog = page.getByRole('dialog', { name: 'New schedule' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('textbox', { name: 'Name' }).fill(name);
  await dialog.getByRole('combobox', { name: 'Then' }).selectOption('integration_smoke');
  await expect(dialog).toContainText('test-account tokens stored as SMOKE_* secrets');
  await expect(dialog).not.toContainText('schedule.fired only');
  await check(page, w, info, 'schedule-live-smoke-dialog');
  await dialog.getByRole('button', { name: 'Add schedule' }).click();
  await expect(dialog).toBeHidden();
  const row = schedules.getByRole('listitem').filter({ hasText: name });
  await expect(row).toContainText('live smoke of every cloud provider');
  // Run now: the master checks every provider; the seeded master has no SMOKE_* tokens, so all are skipped and one
  // owner check lists them.
  await row.getByRole('button', { name: `Run ${name} now` }).click();
  await expect
    .poll(async () => {
      const items = await api<{ items: { dedup_key: string | null; title: string }[] }>(
        page,
        '/inbox?filter[status]=open&filter[type]=owner_task&limit=200',
      );
      return items.items.find((i) => i.dedup_key === 'live-smoke:tokens')?.title ?? null;
    })
    .toMatch(/^Live smoke: \d+ providers need test-account tokens$/);
  await check(page, w, info, 'schedule-live-smoke-row');
  // Clean up (other screens list global schedules).
  await row.getByRole('button', { name: `Delete ${name}` }).click();
  await page
    .getByRole('dialog')
    .getByRole('button', { name: /^Delete/ })
    .click();
  await expect(row).toHaveCount(0);
  // A project schedule cannot pick it: the tokens are global.
  await page.goto(`${base()}/projects/shop/automations`);
  await settle(page);
  await page.getByRole('region', { name: 'Schedules' }).getByRole('button', { name: 'Add schedule' }).click();
  const projectDialog = page.getByRole('dialog', { name: 'New schedule' });
  await expect(
    projectDialog.getByRole('combobox', { name: 'Then' }).locator('option[value="integration_smoke"]'),
  ).toHaveCount(0);
  await projectDialog.getByRole('button', { name: 'Cancel' }).click();
  expect(w.problems).toEqual([]);
});

test("settings what's new: master updates with their tasks by milestone, the baseline, empty, smoke check (VM-1024, VM-1132)", async ({
  page,
}, info) => {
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
});

test('usage period switcher: every section follows the period, deltas vs the previous one, CSV of each section (VM-1012)', async ({
  page,
}, info) => {
  test.setTimeout(90_000);
  const w = watch(page);
  // The period every section asked for, by endpoint.
  const asked = new Map<string, URLSearchParams>();
  page.on('request', (r) => {
    const u = new URL(r.url());
    const m =
      /\/api\/v1\/(usage\/accounts|usage\/nodes|usage\/breakdown|usage\/efficiency|usage|runs\/stats|runs)$/.exec(
        u.pathname,
      );
    if (m) asked.set(m[1]!, u.searchParams);
  });
  const day = (ms: number) => {
    const d = new Date(ms);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.goto(`${base()}/usage`);
    await settle(page);
    const line = page.getByTestId('usage-period');
    await expect(line).toHaveText('Last 7 days · changes compared with the previous 7 days');
    // Every KPI tile compares with the previous period (Average run only with timed runs in both).
    expect(await page.getByTestId('usage-kpis').locator('[data-delta]').count()).toBeGreaterThanOrEqual(3);

    // 30 days: the history sections take the preset, the others its start.
    asked.clear();
    await page.getByRole('button', { name: '30 days', exact: true }).click();
    await settle(page);
    await expect(line).toContainText('the previous 30 days');
    expect(asked.get('usage/accounts')?.get('range')).toBe('30d');
    expect(asked.get('usage/nodes')?.get('range')).toBe('30d');
    for (const k of ['usage/breakdown', 'usage/efficiency', 'runs/stats', 'runs'])
      expect(asked.get(k)?.get('since')).toBeTruthy();

    // Today: from local midnight, compared with the same hours yesterday.
    await page.getByRole('button', { name: 'Today', exact: true }).click();
    await settle(page);
    await expect(line).toHaveText('Today · changes compared with the same hours yesterday');
    expect(page.url()).toContain('range=today');

    // Custom: two days, every request closed by until.
    asked.clear();
    await page.getByRole('button', { name: 'Custom', exact: true }).click();
    const from = day(Date.now() - 3 * 86_400_000);
    const to = day(Date.now() - 86_400_000);
    await page.getByLabel('From', { exact: true }).fill(from);
    await page.getByLabel('To', { exact: true }).fill(to);
    await settle(page);
    expect(page.url()).toContain(`from=${from}`);
    expect(page.url()).toContain(`to=${to}`);
    await expect(line).toContainText('the previous 3 days');
    for (const k of ['usage/accounts', 'usage/nodes', 'usage/breakdown', 'usage/efficiency', 'runs/stats', 'runs']) {
      expect(asked.get(k)?.get('until'), k).toBeTruthy();
      expect(asked.get(k)?.get('since'), k).toBeTruthy();
    }
    await check(page, w, info, `vm1012-usage-custom-${theme}`);

    // CSV of each section: a .csv download with a header row.
    await page.getByRole('button', { name: '7 days', exact: true }).click();
    await settle(page);
    await check(page, w, info, `vm1012-usage-7d-${theme}`);
    if (theme === 'dark') continue;
    const buttons = page.locator('button[data-csv]');
    const names = await buttons.evaluateAll((bs) => bs.map((b) => b.getAttribute('data-csv')!));
    for (const what of [
      'cost per day',
      'the account history',
      'the node history',
      'the breakdown by project',
      'the most expensive runs',
      'the cost by project',
      'the most expensive tasks',
      'the top runs by cost',
      'the cost and tasks per day',
      'the wasted spend',
    ])
      expect(names, what).toContain(what);
    for (const what of names) {
      const button = page.locator(`button[data-csv="${what}"]`);
      await button.scrollIntoViewIfNeeded();
      const [download] = await Promise.all([page.waitForEvent('download'), button.click()]);
      expect(download.suggestedFilename(), what).toMatch(/^usage-[a-z0-9-]+\.csv$/);
      const text = readFileSync((await download.path())!, 'utf8');
      expect(text.split('\r\n')[0]!.split(',').length, what).toBeGreaterThan(2);
    }
  }
  expect(w.problems).toEqual([]);
});

test('wide screens: prose keeps its 72ch measure — workshop summary, controller intros, integrations and settings help (VM-1263)', async ({
  page,
}, info) => {
  test.skip(info.project.name === 'phone', 'the measure matters on wide screens');
  test.setTimeout(loadMs(240_000));
  const w = watch(page);
  // Each page with the paragraph the bug hunt measured at 1000–1200 px; every other prose block of the page counts too.
  const pages: [string, string, RegExp][] = [
    ['workshop', '/projects/tcl-tv-cleanup', /./],
    // The e2e seed's global controller already has a session, so its intro (shown before a first session) is not
    // there; the transcript's prose is measured instead. The project controller below still shows its intro.
    ['controller', '/controller', /./],
    ['project-controller', '/projects/sync-music/controller', /It plans milestones and tasks/],
    ['notifications', '/integrations/notifications', /Create a bot with @BotFather/],
    ['git', '/integrations/git', /Any other git remote works too/],
    ['permissions', '/settings/permissions', /Dangerous capabilities/],
    ['security', '/settings/security', /Turning a switch on asks for your password/],
    ['general', '/settings/general', /Requests from trusted networks sign in automatically/],
    ['templates', '/settings/templates', /A new project starts from a template/],
    ['updates', '/settings/updates', /A restore replaces the master/],
  ];
  // The longest rendered line of every text block in main (own text ≥ 60 characters), in ch of its own font.
  const overlong = () =>
    page.evaluate(() => {
      const out: string[] = [];
      for (const el of document.querySelectorAll<HTMLElement>('main p, main li, main div, main span')) {
        const own = [...el.childNodes]
          .filter((n) => n.nodeType === Node.TEXT_NODE)
          .map((n) => n.textContent)
          .join('')
          .trim();
        if (own.length < 60) continue;
        const probe = document.createElement('span');
        probe.textContent = '0'.repeat(20);
        probe.style.cssText = 'position:absolute;visibility:hidden;white-space:pre';
        el.appendChild(probe);
        const ch = probe.getBoundingClientRect().width / 20;
        probe.remove();
        // A rendered line spans several text nodes and inline elements (code, links, two JSX expressions): group the
        // text fragments of the block's inline flow by line and take each line's full extent (the first version
        // measured single fragments and missed Settings › General, attempt 1). Nested blocks are measured on their own.
        // A line: [top, bottom, left, right]; fragments of different fonts on one line overlap vertically.
        const lines: [number, number, number, number][] = [];
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        for (let t = walker.nextNode(); t; t = walker.nextNode()) {
          let inFlow = true;
          for (let p = t.parentElement; p && p !== el; p = p.parentElement) {
            if (!getComputedStyle(p).display.startsWith('inline')) inFlow = false;
          }
          if (!inFlow) continue;
          const range = document.createRange();
          range.selectNodeContents(t);
          for (const r of range.getClientRects()) {
            if (r.width === 0) continue;
            const mid = (r.top + r.bottom) / 2;
            const same = lines.find(([t, b]) => mid > t && mid < b);
            if (same) {
              same[2] = Math.min(same[2], r.left);
              same[3] = Math.max(same[3], r.right);
            } else lines.push([r.top, r.bottom, r.left, r.right]);
          }
        }
        const line = Math.max(0, ...lines.map(([, , l, r]) => r - l));
        // 72ch plus rounding and a trailing inline code or pill.
        if (line > ch * 74) out.push(`${Math.round(line / ch)}ch: ${el.textContent!.trim().slice(0, 60)}`);
      }
      return out;
    });
  for (const theme of ['light', 'dark'] as const) {
    for (const width of [1280, 1440, 1920]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${base()}/`);
      await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
      for (const [name, path, text] of pages) {
        await page.goto(`${base()}${path}`);
        await settle(page);
        if (name === 'workshop') await expect(page.getByRole('region', { name: 'Where we left off' })).toBeVisible();
        else if (name === 'controller') await expect(page.getByRole('radiogroup', { name: 'Show' })).toBeVisible();
        else await expect(page.locator('main').getByText(text).first()).toBeVisible();
        expect(await overlong(), `${name} at ${width} (${theme}): prose wider than 72ch`).toEqual([]);
        if (width === 1920) await check(page, w, info, `vm1263-${name}-${theme}`);
      }
    }
  }
});

test('wide screens: the top bar and the scheduler banner sit in the page column — edges match the content (VM-1264)', async ({
  page,
}, info) => {
  test.skip(info.project.name === 'phone', 'the column is centred only on wide screens');
  test.setTimeout(loadMs(180_000));
  const w = watch(page);
  // The seed's scheduler is off: the banner shows on the Dashboard and project pages.
  const pages: [string, string][] = [
    ['dashboard', '/'],
    ['board', '/projects/shop/board'],
    ['inbox', '/inbox'],
    ['settings', '/settings/general'],
  ];
  for (const theme of ['light', 'dark'] as const) {
    for (const width of [1280, 1440, 1920]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${base()}/`);
      await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
      for (const [name, path] of pages) {
        await page.goto(`${base()}${path}`);
        await settle(page);
        const tag = `${name} at ${width} (${theme})`;
        const col = (await page.locator('main > *').first().boundingBox())!;
        // The top bar is the page's banner; a project page's own head is a <header> in main with an h1 too.
        const title = (await page.getByRole('banner').locator('h1').boundingBox())!;
        const live = (await page
          .getByRole('banner')
          .getByText(/^(live|connecting|offline)$/)
          .boundingBox())!;
        expect(Math.abs(title.x - col.x), `${tag}: top-bar title starts at the column`).toBeLessThanOrEqual(1);
        expect(
          Math.abs(live.x + live.width - (col.x + col.width)),
          `${tag}: top bar ends at the column`,
        ).toBeLessThanOrEqual(1);
        const banner = page.getByRole('status').filter({ hasText: 'Scheduler is off' });
        if (name === 'dashboard' || name === 'board') {
          const icon = (await banner.locator('svg').first().boundingBox())!;
          const turnOn = (await banner.getByRole('button', { name: 'Turn on' }).boundingBox())!;
          expect(Math.abs(icon.x - col.x), `${tag}: banner starts at the column`).toBeLessThanOrEqual(1);
          expect(
            Math.abs(turnOn.x + turnOn.width - (col.x + col.width)),
            `${tag}: Turn on ends at the column`,
          ).toBeLessThanOrEqual(1);
          // The banner's background still spans the main area.
          expect((await banner.boundingBox())!.width, `${tag}: banner background`).toBeGreaterThan(col.width);
        }
        if (width === 1920) await check(page, w, info, `vm1264-${name}-${theme}`);
      }
    }
  }
});
