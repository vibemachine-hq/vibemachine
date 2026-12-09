/** Split from screens.spec.ts (VM-1428): the shell area. */
import { expect, loadMs, test, type Page } from './fixtures.js';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  watch,
  settle,
  check,
  api,
  LIVE_SHOP_RUN,
  STATIC,
  SHOTS,
  base,
  type Item,
  smallTargets,
  LONG,
  freshNode,
} from './helpers.js';

for (const [name, path] of STATIC) {
  test(`screen ${name}`, { tag: '@both' }, async ({ page }, info) => {
    const w = watch(page);
    await page.goto(`${base()}${path}`);
    await check(page, w, info, name);
  });
}

test('project header and tabs stay on screen while a tab scrolls (VM-71)', { tag: '@both' }, async ({ page }, info) => {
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

test(
  'project tabs: the active tab is fully in view on every tab after the counts load; all fit at 1280 (VM-353, VM-1258)',
  { tag: '@both' },
  async ({ page }, info) => {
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
  },
);

test(
  'node actions say "no ready node" up front and stay disabled without one (VM-401)',
  { tag: '@both' },
  async ({ page }, info) => {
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
  },
);

test(
  'expected states log no failed request: no run image, unknown chat, unknown project, global controller (VM-616)',
  { tag: '@both' },
  async ({ page }, info) => {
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
  },
);

test(
  'not-found states: unknown node, task, run, settings section and setting key (VM-413)',
  { tag: '@both' },
  async ({ page }, info) => {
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
  },
);

test(
  'times are 24 h in an en-US browser: Accounts, Dashboard, Automations (VM-365)',
  { tag: '@both' },
  async ({ page }, info) => {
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
  },
);

test(
  'phone touch targets are at least 44 px: Settings, Notifications, Prompt builder, Inbox, Activity, Dashboard (VM-367)',
  { tag: '@both' },
  async ({ page }, info) => {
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
  },
);

test(
  'activity summaries: short mono ids, kind words, readable API failures, on /activity and the Dashboard (VM-1243)',
  { tag: '@both' },
  async ({ page }, info) => {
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
      ev(
        '01JVM1243EV000000000000003',
        'chat_request.cancelled',
        `chat request ${REQ} cancelled: dismissed by the owner`,
      ),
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
  },
);

test(
  'runs list: parallel test sessions read as a group with a filter link (VM-333)',
  { tag: '@both' },
  async ({ page }, info) => {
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
  },
);

test(
  'dashboard empty states: Add node / Add account in the empty cards, Live runs names the first blocker (VM-409)',
  { tag: '@both' },
  async ({ page }, info) => {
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
  },
);

test(
  'dashboard cosmetics: one-line meter labels, one % format, run meta wraps whole, inbox labels, no job ticks (VM-383)',
  { tag: '@both' },
  async ({ page }, info) => {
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
  },
);

test(
  'projects table: names are never cut by their pills, workshop/dormant pills visible, task not cramped (VM-384)',
  { tag: '@both' },
  async ({ page }, info) => {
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
  },
);

test(
  'interaction: clicking empty space in a Projects row opens the project (task 534)',
  { tag: '@both' },
  async ({ page }) => {
    await page.goto(`${base()}/projects`);
    await settle(page);
    const row = page.locator('li[data-row]', { has: page.locator('a[data-row-link][href="/projects/shop"]') });
    await expect(row).toHaveCount(1);
    const box = (await row.boundingBox())!;
    // The far right edge of the row, away from the name link.
    await row.click({ position: { x: box.width - 6, y: box.height / 2 } });
    await expect(page).toHaveURL(/\/projects\/shop(\/|$)/);
  },
);

test('interaction: new project dialog', { tag: '@both' }, async ({ page }, info) => {
  const w = watch(page);
  await page.goto(`${base()}/projects`);
  await settle(page);
  await page.getByRole('button', { name: /^new/i }).first().click();
  await page.getByRole('menuitem', { name: /product/i }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await check(page, w, info, 'new-project-dialog');
});

test('interaction: new workshop dialog derives the name (task 331)', { tag: '@both' }, async ({ page }, info) => {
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

test('interaction: command palette (desktop)', { tag: '@both' }, async ({ page }, info) => {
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

test(
  'command palette: actions of the open project; Create task opens the form (task 385)',
  { tag: '@both' },
  async ({ page }, info) => {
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
  },
);

test('command palette: actions are matched by their verb (task 400)', { tag: '@both' }, async ({ page }, info) => {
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

test(
  "command palette: 'history' jumps to History like 'activity' and 'jobs' (VM-1244)",
  { tag: '@both' },
  async ({ page }, info) => {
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
  },
);

test('activity: actor and time filters (task 385)', { tag: '@both' }, async ({ page }, info) => {
  const w = watch(page);
  await page.goto(`${base()}/activity`);
  await settle(page);
  await page.getByLabel('Actor').selectOption('owner');
  await page.getByLabel('Time range').selectOption('7d');
  await settle(page);
  await expect(page.getByRole('button', { name: 'Clear filters' })).toBeVisible();
  await check(page, w, info, 'activity-filtered');
});

test(
  'activity: config rows link to History with "undo"; job, node, milestone and project rows link too (VM-381)',
  { tag: '@both' },
  async ({ page }, info) => {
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
  },
);

test('interaction: more menu (phone)', { tag: '@both' }, async ({ page }, info) => {
  test.skip(info.project.name !== 'phone', 'the More tab is the phone navigation');
  const w = watch(page);
  await page.goto(`${base()}/more`);
  await check(page, w, info, 'more');
});

test(
  'navigation: Activity, Jobs and History are one entry at the bottom opening one page with three tabs; old links open the right tab (VM-1006)',
  { tag: '@both' },
  async ({ page }, info) => {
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
  },
);

test(
  'navigation: one name and one icon per destination — History, the hub icon in More, Dashboard on the tab bar (VM-1245)',
  { tag: '@both' },
  async ({ page }, info) => {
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
  },
);

test(
  'sidebar: same width and icon boxes on every page, both states, no layout shift (task 369)',
  { tag: '@both' },
  async ({ page }, info) => {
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
  },
);

test(
  'sidebar: All projects link visible at 1280x800 with many projects (task 397)',
  { tag: '@both' },
  async ({ page }, info) => {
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
  },
);

test(
  'pins: pin from the header and the list menu, drag + keyboard reorder synced, rail initials (task 539)',
  { tag: '@both' },
  async ({ page, browser }, info) => {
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
      await expect
        .poll(() => rail.evaluateAll((els) => els.map((e) => e.getAttribute('title'))))
        .toEqual(['Shop', LONG]);
      expect(page.url(), 'a drag never opens the project').toBe(railUrl);
      await page.evaluate(() => localStorage.setItem('vm-rail', '0'));
    } finally {
      await setPins(page, before.pinned_projects);
    }
    expect(w.problems).toEqual([]);
  },
);

test(
  'sidebar: clicking projects never reorders them; pin/unpin from the row button and a long press (VM-47)',
  { tag: '@both' },
  async ({ page, browser }, info) => {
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
  },
);

test(
  'pins: archiving a pinned project drops it from the sidebar (task 539)',
  { tag: '@both' },
  async ({ page }, info) => {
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
  },
);

test('pins: phone Projects list shows pinned projects first (task 539)', { tag: '@both' }, async ({ page }, info) => {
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

test(
  'history: revert a global config change and preview an undo (task 381)',
  { tag: '@both' },
  async ({ page }, info) => {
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
  },
);

test(
  'history: a revert that would turn a danger switch back on is refused with the reason inline (VM-603, VM-656)',
  { tag: '@both' },
  async ({ page }, info) => {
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
  },
);

test('interaction: job drawer with log (task 375)', { tag: '@both' }, async ({ page }, info) => {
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

test(
  'search: only query hits are marked, never Markdown bold of a memory body (VM-359)',
  { tag: '@both' },
  async ({ page }, info) => {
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
  },
);

test(
  'search cosmetics: full titles on phones, no orange inbox pill, plain snippets, every chip counted (VM-379)',
  { tag: '@both' },
  async ({ page }, info) => {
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
  },
);

test(
  'history cosmetics: words unbroken, real line breaks, title as typed, More active on phones (VM-380)',
  { tag: '@both' },
  async ({ page }, info) => {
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
  },
);

test(
  'jobs cosmetics: dark log with cursor, sentence-case headers, progress readable, phone card actions (VM-432)',
  { tag: '@both' },
  async ({ page }, info) => {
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
  },
);

test(
  'search transcripts: a run hit after the gc backfill opens the run (VM-9)',
  { tag: '@both' },
  async ({ page }, info) => {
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
  },
);

test(
  'self-update: an idle page reloads once on a new build, keeps route and scroll, no reload loop (VM-343)',
  { tag: '@both' },
  async ({ page }, info) => {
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
  },
);

test(
  'self-update: mid-edit (dialog, composer) the banner shows and the page reloads once the edit ends (VM-343)',
  { tag: '@both' },
  async ({ page }, info) => {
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
  },
);

test(
  'health: a node that stops heartbeating keeps one open offline item through the next self-test (VM-352)',
  { tag: '@both' },
  async ({ page }, info) => {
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
    const report = (await run.json()) as {
      report: { checks: { id: string; node_id: string | null; status: string }[] };
    };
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
  },
);

test(
  'tables sort by a click on a column header, the direction toggles and the sort stays in the URL; status puts live runs first (VM-1015)',
  { tag: '@both' },
  async ({ page }, info) => {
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
  },
);

test(
  'card lists sort too: jobs by status (live first) in the table and the phone cards, memory by title; the sort stays in the URL (VM-1129)',
  { tag: '@both' },
  async ({ page }, info) => {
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
  },
);

test(
  'dashboard shows node problems: live runs on an unreachable node warn, a node row shows its main problem (VM-608)',
  { tag: '@both' },
  async ({ page }, info) => {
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
    const runs = await api<{ items: { mode: string; status: string; node_id: string | null }[] }>(
      page,
      '/runs?limit=50',
    );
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
  },
);

test(
  'command palette: action icons are neutral, dialog actions hinted "dialog" (VM-382)',
  { tag: '@both' },
  async ({ page }, info) => {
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
  },
);

test(
  'wide screens: one 1240 px page column on every page at 1920 (VM-386)',
  { tag: '@both' },
  async ({ page }, info) => {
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
  },
);

test(
  'wide screens: prose keeps its 72ch measure — workshop summary, controller intros, integrations and settings help (VM-1263)',
  { tag: '@both' },
  async ({ page }, info) => {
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
  },
);

test(
  'wide screens: the top bar and the scheduler banner sit in the page column — edges match the content (VM-1264)',
  { tag: '@both' },
  async ({ page }, info) => {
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
  },
);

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

/** Pinned sidebar projects (task 539): the names in the sidebar's Pinned group, top to bottom. */
const pinnedNames = (page: Page) =>
  page
    .locator('nav[aria-label="Main"] ul[aria-label="Pinned projects"] > li')
    .evaluateAll((els) => els.map((e) => (e as HTMLElement).innerText.split('\n')[0]!.trim()));

async function setPins(page: Page, pinned: string[]): Promise<void> {
  const r = await page.request.patch(`${base()}/api/v1/preferences`, { data: { pinned_projects: pinned } });
  expect(r.ok(), 'PATCH /preferences').toBe(true);
}

/** Slugs of the sidebar's unpinned project rows, top to bottom. */
const recentSlugs = (page: Page) =>
  page
    .locator('nav[aria-label="Main"] [data-sidebar-project]:not([data-pinned] *)')
    .evaluateAll((els) => els.map((e) => e.getAttribute('data-sidebar-project')!));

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
