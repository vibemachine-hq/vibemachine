/**
 * The shell area (VM-1433, phase 2 of docs/research/E2E-AUDIT.md): the screen sweeps of every static screen by area and
 * of the dialogs (no page errors, no 5xx, no raw placeholders, no sideways scrolling, a screenshot; segmented switchers
 * as wide as their options, VM-249), and the shell's flows — projects list, command palette and search, activity /
 * jobs / history, pins, self-update and sortable lists — one test per flow with the old per-task checks as steps.
 */
import { expect, loadMs, test, type Locator, type Page, type TestInfo } from './fixtures.js';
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
  type Watch,
  smallTargets,
  LONG,
  freshNode,
} from './helpers.js';

/** A step of a merged flow test: the routes it added end with it, so the next step sees the real master. */
async function step(page: Page, title: string, body: () => Promise<void>): Promise<void> {
  await test.step(title, async () => {
    try {
      await body();
    } finally {
      await page.unrouteAll({ behavior: 'ignoreErrors' });
    }
  });
}

const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 860 };

// ---------------------------------------------------------------------------------------------------------------------
// Screen sweeps
// ---------------------------------------------------------------------------------------------------------------------

type Area = 'shell' | 'project' | 'nodes' | 'settings';

/** The sweep a static screen belongs to; a screen added to STATIC without a rule here is swept with the shell. */
function area(name: string): Area {
  if (name.startsWith('settings-')) return 'settings';
  if (/^(nodes|node-detail|accounts|usage)\b/.test(name)) return 'nodes';
  if (name !== 'project-not-found' && /^(project-|workshop-|long-name-|lanes-)/.test(name)) return 'project';
  return 'shell';
}

/** Screens with segmented switchers (VM-249): radio groups expected on the seeded screen (0: checked when there). */
const SWITCHERS: Record<string, number> = {
  accounts: 2,
  'project-board': 1,
  'project-runs': 1,
  'workshop-runbooks': 1,
  'project-controller': 0,
  'project-workbench': 0,
  'settings-general': 1,
  'settings-limits': 1,
  'settings-prompts': 1,
  'settings-notifications': 0, // one event × channel table since VM-1734 (646b79cf): switches and checkboxes, no switcher
  'settings-preview-dns': 1,
  'settings-registry': 0,
  'settings-mcp': 0,
  'settings-all-keys': 1,
  'project-settings': 1,
  'project-settings-registry': 0,
};

/** Every static screen of the area: goto + check(), with the switcher assertion where the screen has switchers. */
async function sweep(page: Page, w: Watch, info: TestInfo, which: Area): Promise<void> {
  for (const [name, path] of STATIC.filter(([n]) => area(n) === which)) {
    await test.step(`screen ${name}`, async () => {
      await page.goto(`${base()}${path}`);
      // Phones pick the board's view in the View sheet of its one toolbar row (VM-1628): no switcher on screen.
      const min = info.project.name === 'phone' && name === 'project-board' ? undefined : SWITCHERS[name];
      await check(page, w, info, name, min === undefined ? {} : { switchers: { min } });
    });
  }
}

/** The Dashboard as it is after the install's first run: until then the checklist leads and the empty Nodes and
 *  accounts cards stay away (VM-2817). */
async function afterFirstRun(page: Page) {
  await page.route(/\/api\/v1\/auth\/me$/, async (r) => {
    const res = await r.fetch();
    const me = (await res.json()) as { first_run?: { run_at: string | null } };
    if (me.first_run) me.first_run.run_at = new Date().toISOString();
    await r.fulfill({ response: res, json: me });
  });
}

test('sweep: shell screens', { tag: ['@smoke', '@both'] }, async ({ page, browser }, info) => {
  test.setTimeout(180_000);
  const w = watch(page);
  await sweep(page, w, info, 'shell');

  await test.step('signed out: the folded repair commands, light and dark (VM-2880)', async () => {
    const { viewport, isMobile, hasTouch } = info.project.use;
    for (const colorScheme of ['light', 'dark'] as const) {
      const ctx = await browser.newContext({
        storageState: { cookies: [], origins: [] },
        serviceWorkers: 'block',
        colorScheme,
        ...(viewport ? { viewport } : {}),
        ...(isMobile ? { isMobile } : {}),
        ...(hasTouch ? { hasTouch } : {}),
      });
      try {
        const out = await ctx.newPage();
        const seen = watch(out);
        await out.goto(`${base()}/`);
        await expect(out.getByRole('heading', { name: 'Sign in' })).toBeVisible();
        const reset = out.getByLabel('Reset password (Docker)', { exact: true });
        await expect(reset).toBeHidden();
        await out.getByText('Forgot the password?').click();
        await expect(reset).toHaveText('docker exec -it vibem-master-1 vibem-master reset-password');
        await expect(out.getByLabel('Reset password (standalone)', { exact: true })).toHaveText(
          'sudo -u vibemachine vibem-master reset-password',
        );
        await expect(out.getByLabel('Create token (Docker)', { exact: true })).toBeVisible();
        await expect(out.getByLabel('Create token (standalone)', { exact: true })).toBeVisible();
        await check(out, seen, info, `login-forgot-password-${colorScheme}`);
        // The master does not answer: the log and doctor commands.
        await out.route('**/api/v1/**', (r) => r.abort());
        await out.goto(`${base()}/`);
        await expect(out.getByRole('heading', { name: 'Cannot reach the master' })).toBeVisible({
          timeout: loadMs(20_000),
        });
        await out.getByText("Repair it on the master's machine").click();
        await expect(out.getByLabel('Master log (Docker)', { exact: true })).toBeVisible();
        await expect(out.getByLabel('Doctor (standalone)', { exact: true })).toBeVisible();
        await check(out, seen, info, `master-unreachable-${colorScheme}`);
      } finally {
        await ctx.close();
      }
    }
  });

  await step(
    page,
    'dashboard empty states: Add node / Add account, Live runs names the first blocker (VM-409)',
    async () => {
      // An empty master as the dashboard sees it: no node, no account, no run (the seeded scheduler is off).
      const empty = (re: RegExp) =>
        page.route(re, async (r) => {
          if (r.request().method() !== 'GET') return r.fallback();
          await r.fulfill({ json: { items: [], next_cursor: null } });
        });
      const NODES = /\/api\/v1\/nodes(\?.*)?$/;
      const ACCOUNTS = /\/api\/v1\/accounts(\?.*)?$/;
      await afterFirstRun(page);
      await empty(NODES);
      await empty(ACCOUNTS);
      await empty(/\/api\/v1\/runs\?filter(%5B|\[)status(%5D|\])=/);
      const card = (title: string) =>
        page
          .getByRole('heading', { name: title, exact: true })
          .filter({ visible: true })
          .locator('xpath=ancestor::section[1]');
      await page.goto(`${base()}/`);
      await settle(page);
      await expect(card('Live runs')).toContainText('Nothing running: no node has joined yet.');
      await expect(card('Live runs')).not.toContainText('The scheduler starts runs');
      await expect(card('Nodes')).toContainText('No node has joined yet.');
      await expect(card('Nodes').getByRole('button', { name: 'Add node' })).toBeVisible();
      await expect(card('Accounts · 5 h window').getByRole('button', { name: 'Add account' })).toBeVisible();
      await check(page, w, info, 'dashboard-empty');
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
      await page.unroute(/\/api\/v1\/auth\/me$/);
    },
  );

  await step(
    page,
    'expected states log no failed request: the registry page, unknown chat and project, global controller (VM-616)',
    async () => {
      // Stricter than watch(): every console error counts, "Failed to load resource" (a 4xx the UI handles) too.
      const strict: string[] = [];
      const onConsole = (m: { type(): string; text(): string }) => {
        if (m.type() === 'error') strict.push(`console: ${m.text()}`);
      };
      const onResponse = (r: { status(): number; url(): string; request(): { method(): string } }) => {
        if (r.status() >= 400 && r.url().includes('/api/'))
          strict.push(`HTTP ${r.status()} ${r.request().method()} ${r.url()}`);
      };
      page.on('console', onConsole);
      page.on('response', onResponse);
      try {
        const screens: [string, string, () => Promise<void>][] = [
          // The registry page of a master without VIBEM_RUN_IMAGE: no run image card any more (VM-1581: VibeMachine's
          // images come only from GHCR), the project registry card loads without a failed request.
          [
            '/settings/registry',
            'vm616-registry',
            () => expect(page.getByText('Container registry').first()).toBeVisible(),
          ],
          [
            '/projects/shop/chats/01JNOSUCHCHAT0000000000000',
            'vm616-unknown-chat',
            () => expect(page.getByRole('heading', { name: 'Chat not found' })).toBeVisible(),
          ],
          [
            '/projects/no-such-project/board',
            'vm616-unknown-project',
            () => expect(page.getByText('There is no project “no-such-project”.')).toBeVisible(),
          ],
          [
            '/controller',
            'vm616-global-controller',
            () => expect(page.getByText('Controller', { exact: true }).filter({ visible: true }).first()).toBeVisible(),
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
      } finally {
        page.off('console', onConsole);
        page.off('response', onResponse);
      }
    },
  );
  if (info.project.name === 'phone') {
    await step(
      page,
      'phones: Needs me and the Controller are the first bottom tabs, one tap away; Inbox and Nodes sit in More (VM-1720, VM-1752)',
      async () => {
        const tabs = page.getByRole('navigation', { name: 'Main' }).filter({ visible: true }).getByRole('link');
        try {
          for (const size of [PHONE, { width: 448, height: 998 }]) {
            await page.setViewportSize(size);
            await page.goto(`${base()}/inbox`);
            await settle(page);
            await expect(tabs).toHaveText([/Needs me$/, 'Controller', 'Dashboard', 'Projects', 'More']);
            await tabs.nth(1).click();
            await expect(page).toHaveURL(/\/controller$/);
            await expect(tabs.nth(1)).toHaveAttribute('aria-current', 'page');
            await check(page, w, info, `vm1720-controller-tab-${size.width}`);
          }
          await tabs.first().click();
          await expect(page).toHaveURL(/\/needs-me$/);
          await tabs.last().click();
          await expect(page.locator('#main').getByRole('link', { name: /^Inbox/ })).toBeVisible();
          await page.locator('#main').getByRole('link', { name: 'Nodes', exact: true }).click();
          await expect(page).toHaveURL(/\/nodes$/);
          await expect(tabs.last()).toHaveAttribute('aria-current', 'page');
        } finally {
          await page.setViewportSize(PHONE);
        }
      },
    );
  }
  expect(w.problems).toEqual([]);
});

test('glossary term hints open on hover and tap, then link to their entry', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await page.goto(`${base()}/settings?section=general`);
  const term = page.getByRole('button', { name: 'cycle', exact: true }).first();
  await term.hover();
  const hint = page.getByRole('tooltip');
  await expect(hint).toContainText('A cycle is one pass through development, merge and test work.');
  await expect(hint.getByRole('link', { name: 'Read in glossary' })).toHaveAttribute('href', '/glossary#cycle');

  await page.setViewportSize(PHONE);
  await page.goto(`${base()}/settings?section=general`);
  const phoneTerm = page.getByRole('button', { name: 'cycle', exact: true }).first();
  await phoneTerm.click();
  await expect(page.getByRole('tooltip')).toBeVisible();
  await page.getByRole('tooltip').getByRole('link', { name: 'Read in glossary' }).click();
  await expect(page).toHaveURL(/\/glossary#cycle$/);
});

test('sweep: project screens', { tag: '@both' }, async ({ page }, info) => {
  test.setTimeout(240_000);
  const w = watch(page);
  const phone = info.project.name === 'phone';
  await sweep(page, w, info, 'project');

  await step(page, 'run page tabs: switchers (VM-249)', async () => {
    const shop = await api<{ id: string }>(page, '/projects/shop');
    const runs = (await api<{ items: { id: string }[] }>(page, `/runs?project=${shop.id}&limit=5`)).items;
    await page.goto(`${base()}/projects/shop/runs/${runs[0]!.id}?tab=details`);
    await check(page, w, info, 'run-page', { switchers: { min: 1 } });
  });

  await step(
    page,
    'project tabs: the active tab is fully in view after the counts load; all fit at 1280 (VM-353, VM-1258); phones: one top bar and the Section sheet (VM-1625)',
    async () => {
      /** The active item lies inside its row (2 px tolerance for the underline). */
      const inView = async (row: ReturnType<Page['locator']>) => {
        // The current tab's link, or the More toggle while a tab behind it is current (VM-1258).
        const active = row.locator('[aria-current="page"], [data-current-tab]').first();
        const [r, a] = await Promise.all([row.boundingBox(), active.boundingBox()]);
        return !!r && !!a && a.x >= r.x - 2 && a.x + a.width <= r.x + r.width + 2;
      };
      const tabs = ['controller', 'board', 'runs', 'workbench', 'memory', 'automation', 'settings'] as const;
      if (phone) {
        // Design VM-1598: one 48 px bar (back · name + section ▾ · Needs you · ⋮), no tab row, no app bar above it.
        const bar = page.getByTestId('phone-bar');
        const title = bar.getByRole('button', { name: /Switch section or project$/ });
        for (const tab of tabs) {
          await page.goto(`${base()}/projects/shop/${tab}`);
          await settle(page);
          await expect(page.getByRole('navigation', { name: 'Project sections', exact: true })).toHaveCount(0);
          const r = await bar.evaluate((el) => {
            const b = el.getBoundingClientRect();
            const small = [...el.querySelectorAll('a, button')]
              .map((t) => t.getBoundingClientRect())
              .filter((t) => t.width > 0 && (t.width < 44 || t.height < 44)).length;
            return { top: b.top, height: b.height, small };
          });
          expect(r, `${tab}: one top bar at the top, ≤ 48 px, every target ≥ 44 px`).toEqual({
            top: 0,
            height: 48,
            small: 0,
          });
          await expect(title).toContainText('Shop');
          await expect(title).toContainText(tab[0]!.toUpperCase() + tab.slice(1));
        }
        // The Section sheet: the seven sections with counts, the current one marked; it switches sections…
        await page.goto(`${base()}/projects/shop/board`);
        await settle(page);
        await title.click();
        const sheet = page.getByRole('dialog', { name: 'Sections' });
        const sections = sheet.getByRole('navigation', { name: 'Project sections' });
        await expect(sections.getByRole('link')).toHaveCount(7);
        await expect(sections.getByRole('link', { name: /^Board/ })).toHaveAttribute('aria-current', 'page');
        await expect(sections.getByRole('link', { name: /^Runs/ })).toContainText('live');
        await check(page, w, info, 'vm1625-section-sheet');
        await sections.getByRole('link', { name: /^Runs/ }).click();
        await expect(page).toHaveURL(/\/projects\/shop\/runs$/);
        await expect(sheet).toHaveCount(0);
        await expect(title).toContainText('Runs');
        // …and projects: another project opens on the same section.
        await title.click();
        await sheet
          .getByRole('navigation', { name: 'Other projects' })
          .getByRole('link', { name: /^Sync Music/ })
          .click();
        await expect(page).toHaveURL(/\/projects\/sync-music\/runs$/);
        await expect(title).toContainText('Sync Music');
        // ⋮: Run now with its modes and Pause with its two ways, plus rename, pin, copy link and settings.
        await page.goto(`${base()}/projects/shop/board`);
        await settle(page);
        await bar.getByRole('button', { name: 'Project menu' }).click();
        const menu = page.getByRole('dialog', { name: 'Project menu' });
        for (const item of [
          'Search',
          'Rename…',
          /^(Pin to|Unpin from) the sidebar$/,
          'Copy link',
          'Project settings',
        ]) {
          await expect(menu.getByText(item, { exact: true })).toBeVisible();
        }
        await check(page, w, info, 'vm1625-project-menu');
        await menu.getByRole('button', { name: /^Run now/ }).click();
        for (const label of ['Auto', 'Dev', 'Test', 'Merge', 'Start a run…']) {
          await expect(menu.getByRole('menuitem', { name: new RegExp(`^${label}`) })).toBeVisible();
        }
        await menu.getByRole('button', { name: 'Run now' }).click();
        await menu.getByRole('button', { name: /^Pause/ }).click();
        await expect(menu.getByRole('menuitem', { name: /Pause now/ })).toBeVisible();
        await expect(menu.getByRole('menuitem', { name: /Pause after cycle/ })).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(menu).toHaveCount(0);
        // A workshop lists its own sections, Board and Runs included (no More row on phones).
        await page.goto(`${base()}/projects/tcl-tv-cleanup/board`);
        await settle(page);
        await title.click();
        await expect(
          page.getByRole('dialog', { name: 'Sections' }).getByRole('link', { name: /^Board/ }),
        ).toHaveAttribute('aria-current', 'page');
        await page.keyboard.press('Escape');
      } else {
        // Seven tabs, no More row (VM-1440): the old tabs redirect into them.
        for (const tab of tabs) {
          await page.goto(`${base()}/projects/shop/${tab}`);
          await settle(page);
          const row = page.getByRole('navigation', { name: 'Project sections', exact: true });
          // The counts ("2", "1 live") arrive after the first render and widen their tabs.
          await expect(row.getByRole('link', { name: /^Runs/ })).toContainText('live');
          await expect(page.getByRole('navigation', { name: 'More project sections' })).toHaveCount(0);
          await expect.poll(() => inView(row), `${tab}: active tab in view`).toBe(true);
          const fits = await row.evaluate((el) => el.scrollWidth <= el.clientWidth + 1);
          expect(fits, `${tab}: every tab label fits at 1280 px`).toBe(true);
          if (tab === 'automation' || tab === 'settings') await check(page, w, info, `project-tabs-${tab}`);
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

  if (phone) {
    await step(
      page,
      'phones: #main is the only scroll container; the chrome collapses on scroll (VM-1627)',
      async () => {
        const shop = await api<{ id: string }>(page, '/projects/shop');
        const run = (
          await api<{ items: { id: string; mode: string }[] }>(page, `/runs?project=${shop.id}&limit=50`)
        ).items.find((r) => r.mode !== 'controller')!;
        const screens = [
          '/',
          '/inbox',
          '/projects',
          '/nodes',
          '/settings',
          '/controller',
          '/projects/shop/controller',
          '/projects/shop/board',
          '/projects/shop/board?view=list',
          '/projects/shop/board?view=lanes',
          '/projects/shop/board?view=milestones',
          '/projects/shop/runs',
          `/projects/shop/runs/${run.id}`,
          '/projects/shop/memory',
          '/projects/shop/workbench',
          '/projects/shop/automation',
          '/projects/shop/settings',
        ];
        for (const path of screens) {
          await page.goto(`${base()}${path}`);
          await settle(page);
          // A vertical scroll box keeps its height when its content grows (a horizontal scroller grows with it);
          // overlays (sheets, drawers, dialogs) and text fields are their own.
          const boxes = await page.evaluate(() =>
            [...document.querySelectorAll('#main *')]
              .filter((el) => {
                if (!/(auto|scroll)/.test(getComputedStyle(el).overflowY)) return false;
                if (el.closest('[role="dialog"], textarea, pre, [role="listbox"]')) return false;
                for (let a: Element | null = el; a; a = a.parentElement) {
                  if (getComputedStyle(a).position === 'fixed') return false;
                }
                const h = el.clientHeight;
                if (!h || !(el as HTMLElement).checkVisibility()) return false;
                const probe = document.createElement('div');
                probe.style.cssText = `height: ${h + 3000}px; flex: none`;
                el.appendChild(probe);
                const kept = el.clientHeight < h + 2000;
                probe.remove();
                return kept;
              })
              .map((el) => `${el.tagName.toLowerCase()}.${String(el.className).slice(0, 60)}`),
          );
          expect(boxes, `${path}: inner scroll boxes`).toEqual([]);
        }
        // Scrolling down hides the top bar and the strip; scrolling up brings them back.
        await page.goto(`${base()}/inbox`);
        await settle(page);
        const chrome = page.getByTestId('phone-chrome');
        const main = page.locator('#main');
        await expect(chrome).not.toHaveAttribute('data-hidden');
        await page.mouse.move(195, 500);
        for (let i = 0; i < 5; i++) await page.mouse.wheel(0, 120);
        await expect(chrome).toHaveAttribute('data-hidden', '');
        await expect.poll(async () => (await main.boundingBox())!.y).toBe(0);
        await check(page, w, info, 'vm1627-scrolled');
        await page.mouse.wheel(0, -120);
        await expect(chrome).not.toHaveAttribute('data-hidden');
        await expect(page.getByRole('heading', { name: 'Inbox', level: 1 })).toBeInViewport();
      },
    );
    await step(page, 'phones: the board is one grouped column under one toolbar row (VM-1628)', async () => {
      // 25 finished tasks on top of the seed: Done folds, then shows its latest 20.
      const shop = await api<{ id: string }>(page, '/projects/shop');
      const url = `**/api/v1/projects/${shop.id}/tasks?*`;
      await page.route(url, async (r) => {
        if (r.request().method() !== 'GET') return r.fallback();
        const res = await r.fetch();
        const body = (await res.json()) as { items: Record<string, unknown>[] };
        const t0 = body.items[0]!;
        const done = Array.from({ length: 25 }, (_, i) => ({
          ...t0,
          id: `01SEEDDONE${String(i).padStart(16, '0')}`,
          key: `SHO-${900 + i}`,
          title: `Finished task ${i + 1}`,
          status: 'done',
          updated_at: new Date(Date.now() - i * 60_000).toISOString(),
          done_at: new Date(Date.now() - i * 60_000).toISOString(),
        }));
        await r.fulfill({ response: res, json: { ...body, items: [...body.items, ...done] } });
      });
      await page.goto(`${base()}/projects/shop/board`);
      await settle(page);
      // One 40 px toolbar row: View ▾ · search with the count · Filters · +.
      const tops = await Promise.all(
        [
          page.getByRole('button', { name: /^View:/ }),
          page.getByRole('searchbox', { name: 'Search tasks' }),
          page.getByRole('button', { name: /^Filters/ }),
          page.getByRole('button', { name: 'Task', exact: true }),
        ].map(async (l) => Math.round((await l.boundingBox())!.y)),
      );
      expect(new Set(tops).size, `toolbar on one row: ${tops}`).toBe(1);
      // Groups In progress → Review → To do → Done, one column; the first card starts high on the screen.
      const groups = page.locator('section[data-column]');
      await expect(groups.first()).toHaveAttribute('data-column', 'in_progress');
      await expect(groups.nth(1)).toHaveAttribute('data-column', 'review');
      const xs = await groups.evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().left)));
      expect(new Set(xs).size, 'groups stacked in one column').toBe(1);
      // A board card: the sidebar's project rows (hidden on phones) are drag items too (VM-1640).
      const first = await groups.locator('[data-drag-item]').first().boundingBox();
      expect(first!.y, 'first card from the top').toBeLessThanOrEqual(230);
      // Done is folded to its header; its chip jumps there and shows the latest cards (at most 20).
      const done = page.locator('section[data-column="done"]');
      await expect(done.locator('[data-drag-item]')).toHaveCount(0);
      const chips = page.getByRole('tablist', { name: 'Board columns' });
      await chips.getByRole('tab', { name: /^Done/ }).click();
      await expect(done.getByRole('button', { name: 'Hide' })).toHaveAttribute('aria-expanded', 'true');
      expect(await done.locator('[data-drag-item]').count()).toBeGreaterThan(0);
      expect(await done.locator('[data-drag-item]').count()).toBeLessThanOrEqual(20);
      await expect(chips.getByRole('tab', { name: /^Done/ })).toHaveAttribute('aria-selected', 'true');
      await expect(done.getByRole('heading', { name: 'Done' })).toBeInViewport();
      await expect(done.getByRole('button', { name: 'Show all 25' })).toBeVisible();
      await check(page, w, info, 'vm1628-board-done');
      await page.unroute(url);
    });
    await step(page, 'phones: compact task cards; ⋮ and a long press open the Move/Run sheet (VM-1629)', async () => {
      await page.goto(`${base()}/projects/shop/board`);
      await settle(page);
      // Priority + a 2-line title + one meta line: 60–78 px tall; the card ⋮ is a 44 px target.
      const heights = await page
        .locator('[data-phone-card]')
        .evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().height)));
      expect(heights.length).toBeGreaterThan(0);
      for (const h of heights) expect(h, `card heights ${heights}`).toBeGreaterThanOrEqual(60);
      for (const h of heights) expect(h, `card heights ${heights}`).toBeLessThanOrEqual(78);
      expect(await smallTargets(page)).toEqual([]);
      // ⋮ → the sheet moves SHO-2 to the backlog.
      const card = page.locator('[data-phone-card]').filter({ hasText: 'SHO-2' });
      await card.getByRole('button', { name: 'Move SHO-2 to…' }).click();
      const sheet = page.getByRole('dialog', { name: 'SHO-2 actions' });
      await expect(sheet.getByRole('button', { name: 'Open the task' })).toBeVisible();
      await check(page, w, info, 'vm1629-move-sheet');
      await sheet.getByRole('button', { name: /Backlog/ }).click();
      await expect(sheet).toHaveCount(0);
      await expect(page.locator('[data-drop-zone="todo:backlog"]').getByText('SHO-2')).toBeVisible();
      // A long press released on the spot opens the same sheet (no drag, no drawer): back to Ready.
      const box = (await card.boundingBox())!;
      const cdp = await page.context().newCDPSession(page);
      const at = { x: box.x + 40, y: box.y + box.height / 2 };
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [at] });
      await expect(card).toHaveClass(/opacity-40/); // the long press lifted the card
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await expect(sheet).toBeVisible();
      await sheet.getByRole('button', { name: /^Ready/ }).click();
      await expect(page.locator('[data-drop-zone="todo"]').getByText('SHO-2')).toBeVisible();
      await expect(page).not.toHaveURL(/task=/);
    });
    await step(page, 'phones: the task drawer is a full-screen sheet with an action bar (VM-1630)', async () => {
      await page.goto(`${base()}/projects/shop/board`);
      await settle(page);
      await page.locator('[data-phone-card]').filter({ hasText: 'SHO-2' }).click();
      const drawer = page.getByRole('complementary', { name: 'Task details' });
      // Reading order: the description starts high, the facts are one wrap of chips, the long tail folds into rows.
      const desc = drawer.getByRole('heading', { name: 'Description', level: 3 });
      expect((await desc.boundingBox())!.y).toBeLessThanOrEqual(260);
      await expect(drawer.getByTestId('task-facts')).toContainText('P');
      await expect(drawer.getByRole('group', { name: 'Status actions' })).toHaveCount(0);
      const fields = drawer.locator('details[data-fold="All fields"]');
      await expect(fields).not.toHaveAttribute('open');
      await fields.locator('summary').click();
      // Default values are left out (VM-2755).
      await expect(fields.getByText('Created')).toBeVisible();
      await expect(fields.getByText('Owner review')).toHaveCount(0);
      // The bar: the run button and the status's primary action, ⋯ for the rest (Cancel and Delete in red).
      const bar = drawer.getByRole('group', { name: 'Task actions' });
      await expect(bar.getByRole('button', { name: 'Start', exact: true })).toBeVisible();
      await bar.getByRole('button', { name: 'More actions' }).click();
      const more = page.getByRole('dialog', { name: 'More actions' });
      for (const name of ['Back to backlog', 'Block…', 'Model override…', 'Copy link', 'Cancel task', 'Delete task…']) {
        await expect(more.getByRole('button', { name })).toBeVisible();
      }
      await check(page, w, info, 'vm1630-drawer-more');
      // Escape closes the sheet only; the back arrow closes the drawer.
      await page.keyboard.press('Escape');
      await expect(more).toHaveCount(0);
      await expect(drawer).toBeVisible();
      await drawer.getByRole('button', { name: 'Close task' }).click();
      await expect(drawer).toHaveCount(0);
    });
    await step(page, 'phones: Runs, Memory and Lanes toolbars are one row with a sheet (VM-1633)', async () => {
      const oneRow = async (locators: Locator[]) => {
        const tops = await Promise.all(locators.map(async (l) => Math.round((await l.boundingBox())!.y)));
        expect(new Set(tops).size, `one toolbar row: ${tops}`).toBe(1);
      };
      // Runs: All · Live · Failed + Filters (status, mode); the first run high on the screen.
      await page.goto(`${base()}/projects/shop/runs`);
      await settle(page);
      const filters = page.getByRole('button', { name: /^Filters/ });
      await oneRow([page.getByRole('radio', { name: 'All' }), page.getByRole('radio', { name: 'Failed' }), filters]);
      expect((await page.locator('#main ul > li').first().boundingBox())!.y, 'first run').toBeLessThanOrEqual(160);
      await filters.click();
      const runSheet = page.getByRole('dialog', { name: 'Run filters' });
      await runSheet.getByRole('button', { name: 'chat', exact: true }).click();
      await expect(page).toHaveURL(/[?&]mode=chat/);
      await page.keyboard.press('Escape');
      await expect(runSheet).toHaveCount(0);
      await expect(filters).toContainText('1');
      await check(page, w, info, 'vm1633-runs');
      // Memory: search · kinds · ⋮ (New, Export, Superseded, Stale, sort).
      await page.goto(`${base()}/projects/shop/memory`);
      await settle(page);
      const kinds = page.getByRole('combobox', { name: 'Kinds' });
      const more = page.getByRole('button', { name: 'More memory actions' });
      await oneRow([page.getByLabel('Search memory'), kinds, more]);
      expect((await page.locator('#main ul > li').first().boundingBox())!.y, 'first entry').toBeLessThanOrEqual(160);
      await kinds.selectOption('all');
      await expect(page).toHaveURL(/[?&]kinds=state%2Cdecision%2Cfact%2Crun_summary%2Cnote/);
      await more.click();
      const memSheet = page.getByRole('dialog', { name: 'Memory actions' });
      await memSheet.getByRole('button', { name: 'Superseded entries' }).click();
      await expect(page).toHaveURL(/[?&]superseded=1/);
      await expect(memSheet.getByRole('button', { name: 'Superseded entries' })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      await page.keyboard.press('Escape');
      await check(page, w, info, 'vm1633-memory');
      // Lanes: the lane controls sit in the View sheet, a lane's settings in its ⋮; the first lane card starts high.
      await page.goto(`${base()}/projects/sync-music/board?view=lanes`);
      await settle(page);
      await expect(page.getByRole('region', { name: 'Lane controls' })).toHaveCount(0);
      expect((await page.locator('section[aria-label^="Lane "]').first().boundingBox())!.y).toBeLessThanOrEqual(160);
      await page.getByRole('button', { name: /^View:/ }).click();
      const view = page.getByRole('dialog', { name: 'View' });
      await expect(view.getByRole('region', { name: 'Lane controls' }).getByTestId('lanes-limit')).toBeVisible();
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: 'Lane A menu' }).click();
      await expect(page.getByRole('menuitem', { name: 'Lane settings' })).toHaveAttribute('href', /lane_settings=A/);
      await check(page, w, info, 'vm1633-lanes');
    });
    await step(page, 'phones in landscape: rail, one bar, the board columns side by side (VM-1634)', async () => {
      // Four tasks in each column on top of the seed.
      const shop = await api<{ id: string }>(page, '/projects/shop');
      const url = `**/api/v1/projects/${shop.id}/tasks?*`;
      await page.route(url, async (r) => {
        if (r.request().method() !== 'GET') return r.fallback();
        const res = await r.fetch();
        const body = (await res.json()) as { items: Record<string, unknown>[] };
        const t0 = body.items[0]!;
        const extra = ['ready', 'in_progress', 'review', 'done'].flatMap((status, c) =>
          Array.from({ length: 4 }, (_, i) => ({
            ...t0,
            id: `01SEEDLAND${String(c * 10 + i).padStart(16, '0')}`,
            key: `SHO-${950 + c * 10 + i}`,
            title: `Landscape ${status} task ${i + 1}`,
            status,
            updated_at: new Date(Date.now() - i * 60_000).toISOString(),
          })),
        );
        await r.fulfill({ response: res, json: { ...body, items: [...body.items, ...extra] } });
      });
      await page.setViewportSize({ width: 998, height: 448 });
      try {
        await page.goto(`${base()}/projects/shop/board`);
        await settle(page);
        // The phone frame: one top bar (the project and its section), no bottom tabs; the toolbar is one row.
        await expect(page.getByRole('button', { name: /Switch section or project$/ })).toBeVisible();
        await expect(page.getByRole('button', { name: /^View:/ })).toBeVisible();
        // Four columns side by side, each with at least three whole compact cards; no sideways page scroll.
        const columns = page.locator('section[data-column]');
        await expect(columns).toHaveCount(4);
        const whole = await columns.evaluateAll((cols) =>
          cols.map((c) => {
            const box = (c.querySelector(':scope > div') ?? c).getBoundingClientRect();
            return [...c.querySelectorAll('[data-drag-item]')].filter((e) => {
              const r = e.getBoundingClientRect();
              return r.top >= box.top - 0.5 && r.bottom <= Math.min(box.bottom, innerHeight) + 0.5;
            }).length;
          }),
        );
        for (const n of whole) expect(n, `whole cards per column: ${whole}`).toBeGreaterThanOrEqual(3);
        const tops = await columns.evaluateAll((cols) => cols.map((c) => Math.round(c.getBoundingClientRect().top)));
        expect(new Set(tops).size, 'columns side by side').toBe(1);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
        await check(page, w, info, 'vm1634-landscape-board');
      } finally {
        await page.setViewportSize(PHONE);
      }
    });
  }

  await step(page, 'not-found states: unknown node, task, run, settings section and setting key (VM-413)', async () => {
    // Unknown node: the shared not-found card with a link back, no red error text.
    await page.goto(`${base()}/nodes/nope`);
    await settle(page);
    await expect(page.getByRole('heading', { name: 'Node not found' })).toBeVisible();
    await expect(page.getByText('There is no node “nope”.')).toBeVisible();
    await check(page, w, info, 'vm413-node');
    await page.getByRole('link', { name: 'All nodes' }).click();
    await expect(page).toHaveURL(/\/nodes$/);

    // Unknown task in the board drawer: the card says what is missing and goes back to the board.
    await page.goto(`${base()}/projects/shop/board?task=SHO-999`);
    await settle(page);
    const drawer = page.getByRole('complementary', { name: 'Task details' });
    await expect(drawer.getByRole('heading', { name: 'Task not found' })).toBeVisible();
    await expect(drawer.getByText(/There is no task “SHO-999” in /)).toBeVisible();
    await check(page, w, info, 'vm413-task');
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
    await check(page, w, info, 'vm413-run');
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
    await check(page, w, info, 'vm413-settings-section');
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
    await check(page, w, info, 'vm413-setting-key');
    await note.getByRole('button', { name: 'Dismiss' }).click();
    await expect(note).toHaveCount(0);
    await expect(page).not.toHaveURL(/setting=/);
  });
  expect(w.problems).toEqual([]);
});

test('sweep: settings screens', { tag: '@both' }, async ({ page }, info) => {
  test.setTimeout(180_000);
  const w = watch(page);
  await sweep(page, w, info, 'settings');

  if (info.project.name === 'phone') {
    await step(
      page,
      'phone touch targets are at least 44 px: settings, inbox, activity, dashboard (VM-367)',
      async () => {
        const found: string[] = [];
        for (const [path, shot] of TOUCH_SCREENS) {
          await page.goto(`${base()}${path}`);
          await settle(page);
          found.push(...(await smallTargets(page)).map((s) => `${path}: ${s}`));
          await check(page, w, info, shot);
        }
        expect(found).toEqual([]);
      },
    );
  }
  expect(w.problems).toEqual([]);
});

test('sweep: nodes, accounts and usage screens', { tag: '@both' }, async ({ page }, info) => {
  test.setTimeout(210_000);
  const w = watch(page);
  await sweep(page, w, info, 'nodes');

  if (info.project.name !== 'phone') {
    await step(
      page,
      'dashboard shows node problems: live runs on an unreachable node warn, a node row its main problem (VM-608)',
      async () => {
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
            return {
              ...fresh,
              status: 'ready',
              problems: [docker],
              last_heartbeat: hb ? { ...hb, docker_ok: false } : hb,
            };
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
        await page.goto(`${base()}/`);
        await settle(page);
        const live = page.locator('section', { has: page.getByRole('heading', { name: 'Live runs', exact: true }) });
        const mark = live.getByText('node offline', { exact: true }).first();
        await expect(mark).toBeVisible();
        await expect(mark).toHaveAttribute('title', 'node pi5-master unreachable · last seen 7 min ago');
        const bar = live.getByRole('progressbar').first();
        if (await bar.count()) await expect(bar.locator('span')).toHaveAttribute('style', /var\(--tx3\)/);
        const nodesCard = page.locator('section', { has: page.getByRole('heading', { name: 'Nodes', exact: true }) });
        await expect(nodesCard.getByText('Offline — no heartbeat')).toBeVisible();
        await check(page, w, info, 'dashboard-node-down');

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
        await expect(live.getByText('node offline', { exact: true })).toHaveCount(0);
        await check(page, w, info, 'dashboard-node-docker');
      },
    );
  }
  await step(page, 'dashboard and usage link their entity values (VM-2163)', async () => {
    await page.goto(`${base()}/`);
    await settle(page);
    const card = (name: string) =>
      page.locator('section', { has: page.getByRole('heading', { name, exact: true }) }).first();
    const live = card('Live runs');
    // A live run card opens its run; its project, task, node and account are links of their own.
    await expect(live.locator('a[data-row-link]').first()).toHaveAttribute('href', /\/runs\/|^\/controller$/);
    await expect(live.locator('a[data-entity="project"]').first()).toHaveAttribute(
      'href',
      /^\/(projects\/[^/?]+|controller)$/,
    );
    await expect(live.locator('a[data-entity="node"]').first()).toHaveAttribute('href', /^\/nodes\/[^/?]+$/);
    await expect(live.locator('a[data-entity="account"]').first()).toHaveAttribute(
      'href',
      /^\/integrations\/ai\?account=/,
    );
    await expect(card('Needs you').locator('a[data-entity="project"]').first()).toHaveAttribute(
      'href',
      /^\/projects\/[^/?]+$/,
    );
    const task = live.locator('a[data-entity="task"]').first();
    const key = new URL((await task.getAttribute('href'))!, base()).searchParams.get('task');
    expect(key).toBeTruthy();
    await task.click();
    await expect(page).toHaveURL((u) => u.pathname.endsWith('/board') && u.searchParams.get('task') === key);
    // Usage: the account and node blocks name their pages.
    await page.goto(`${base()}/usage`);
    await settle(page);
    await expect(page.getByTestId('usage-account').first().locator('a[data-entity="account"]')).toHaveAttribute(
      'href',
      /^\/integrations\/ai\?account=/,
    );
    const node = page.getByTestId('usage-node').first().locator('a[data-entity="node"]').first();
    await expect(node).toHaveAttribute('href', /^\/nodes\/[^/?]+$/);
    await node.click();
    await expect(page).toHaveURL(/\/nodes\/[^/?]+$/);
  });
  if (info.project.name !== 'phone') {
    await step(
      page,
      'simple mode shows limits and spend only on Usage and AI accounts; expert keeps every element (VM-2205) — 1280 and 390 px',
      async () => {
        // Research VM-2180 E §1–2: simple Usage keeps the period, project, Cost/Runs/Tasks done, the cost chart, the
        // account limits, Breakdown by project and Most expensive tasks, with Tokens, failed spend, cost per finished
        // task and Per day in one Details fold. AI accounts loses the pool line, the Logins per node switch, token
        // figures, Nodes/Projects/Today and raw keys; the actions sit in a per-account menu.
        const setMode = async (mode: 'simple' | 'expert') => {
          const res = await page.request.patch(`${base()}/api/v1/preferences`, { data: { ui_mode: mode } });
          expect(res.ok(), `PATCH /preferences ${mode}`).toBe(true);
        };
        const main = page.locator('#main');
        // Only what is on screen: a closed fold's content and CSS-hidden columns are not rendered text.
        const shown = () => main.innerText();
        const heading = (name: string) => main.getByRole('heading', { name, exact: true }).filter({ visible: true });
        // Card headings expert Usage has and simple Usage hides; the KPI tiles (Average run, Cache reads) are labels, not
        // headings, so they are checked by their text.
        const USAGE_EXPERT = ['Most expensive runs', 'Where the money goes', 'Run ends', 'Nodes'];
        const USAGE_TILES = ['Average run', 'Cache reads'];
        const accounts = await api<{ items: { nodes: string[]; node_states: Record<string, { state: string }> }[] }>(
          page,
          '/accounts?limit=100',
        );
        const invalidLogin = accounts.items.some((a) => a.nodes.some((n) => a.node_states[n]?.state === 'invalid'));
        const tabs = page.getByRole('navigation', { name: 'Integration kinds' });
        // A tab's name runs into its count ("Registry1"), so the label must not be followed by a letter (not \b).
        const tab = (t: string) => tabs.getByRole('link', { name: new RegExp(`^${t}(?![A-Za-z])`) });
        try {
          for (const size of [DESKTOP, PHONE]) {
            await page.setViewportSize(size);
            for (const mode of ['simple', 'expert'] as const) {
              const simple = mode === 'simple';
              await setMode(mode);

              // Usage.
              await page.goto(`${base()}/usage`);
              await settle(page);
              await expect(page.getByTestId('usage-kpis')).toBeVisible();
              // Simple mode's two short lists; expert has one spending table for them (VM-2777).
              for (const t of ['Breakdown', 'Most expensive tasks'])
                await expect(heading(t)).toHaveCount(simple ? 1 : 0);
              await expect(heading('Accounts')).toBeVisible();
              if (simple) {
                for (const t of USAGE_EXPERT) await expect(heading(t), `simple Usage: ${t}`).toHaveCount(0);
                const text = await shown();
                for (const t of [...USAGE_TILES, 'By account', 'limit windows as the provider reports'])
                  expect(text, `simple Usage shows "${t}"`).not.toContain(t);
                await expect(main.locator('[data-csv]')).toHaveCount(0);
                await expect(main.getByRole('button', { name: 'Models', exact: true })).toHaveCount(0);
                await expect(page.getByTestId('usage-kpis').getByText('Tasks done', { exact: true })).toBeVisible();
                // Details: closed, then its figures and Per day on a click.
                const details = main.locator('details[data-on-demand]').filter({ hasText: 'Spent on failed work' });
                await expect(details).toHaveCount(1);
                await expect(heading('Per day')).toHaveCount(0);
                expect(await shown(), 'simple Usage: Details starts closed').not.toContain('Spent on failed work');
                await details.locator('summary').first().click();
                await expect(details.getByText('Average cost of a finished task', { exact: true })).toBeVisible();
                await expect(details.getByText('Tokens', { exact: true }).first()).toBeVisible();
                await expect(heading('Per day')).toBeVisible();
                await expect(heading('Run ends')).toHaveCount(0);
              } else {
                for (const t of USAGE_EXPERT) await expect(heading(t), `expert Usage: ${t}`).toBeVisible();
                for (const t of USAGE_TILES)
                  await expect(
                    main.getByText(t, { exact: true }).filter({ visible: true }),
                    `expert Usage: ${t}`,
                  ).toHaveCount(1);
                await expect(main.locator('[data-csv]').first()).toBeVisible();
                await expect(main.getByRole('button', { name: 'Models', exact: true })).toBeVisible();
                await expect(main.getByRole('button', { name: 'By account', exact: true })).toBeVisible();
                await expect(main.locator('details[data-on-demand]')).toHaveCount(0);
              }
              await check(page, w, info, `vm2205-usage-${mode}-${size.width}`);

              // AI accounts.
              await page.goto(`${base()}/integrations/ai`);
              await settle(page);
              await expect(heading('Account pool')).toBeVisible();
              await expect(heading('When an account hits its limit')).toBeVisible();
              const text = await shown();
              const hidden = [
                'Logins per node',
                'pool: ',
                'by priority, then headroom',
                'tok via VibeMachine',
                'from provider',
                'limits.on_limit',
                'Global setting; projects may override it',
              ];
              const labels = main.getByText(/^(Nodes|Projects|Today)$/).filter({ visible: true });
              if (simple) {
                for (const t of hidden) expect(text, `simple AI accounts shows "${t}"`).not.toContain(t);
                await expect(labels).toHaveCount(0);
                await expect(heading('Tokens per day · 14 days')).toHaveCount(0);
                if (invalidLogin)
                  expect(text, 'simple AI accounts: invalid node login').toMatch(/login invalid on \d+ machines?/);
                for (const t of ['Registry', 'Trackers', 'Deploy', 'MCP']) await expect(tab(t)).toHaveCount(0);
              } else {
                for (const t of ['Logins per node', 'pool: ', 'by priority, then headroom', 'limits.on_limit'])
                  expect(text, `expert AI accounts lacks "${t}"`).toContain(t);
                if (size.width === DESKTOP.width) await expect(labels).toHaveCount(3);
                await expect(heading('Tokens per day · 14 days')).toBeVisible();
                await expect(main.locator('details[data-on-demand]')).toHaveCount(0);
                for (const t of ['Registry', 'Trackers', 'Deploy', 'MCP']) await expect(tab(t)).toHaveCount(1);
              }
              // Refresh limits, Test and the rest sit in the account's menu, in both modes (VM-2781).
              await expect(main.getByRole('button', { name: /^(Refresh limits of|Test) / })).toHaveCount(0);
              await main
                .getByRole('button', { name: /^Actions of / })
                .filter({ visible: true })
                .first()
                .click();
              await expect(page.getByRole('menuitem', { name: /^Refresh limits of / })).toBeVisible();
              await page.keyboard.press('Escape');
              await expect(page.getByRole('menu')).toHaveCount(0);
              await check(page, w, info, `vm2205-accounts-${mode}-${size.width}`);

              // A hidden tab still opens by its URL.
              if (simple) {
                await page.goto(`${base()}/integrations/registry`);
                await settle(page);
                await expect(main.getByText('Container registries that builds push images to.')).toBeVisible();
              }
            }
          }
        } finally {
          await setMode('expert');
          await page.setViewportSize(DESKTOP);
        }
      },
    );
  }
  expect(w.problems).toEqual([]);
});

test('sweep: dialogs at both widths', { tag: '@both' }, async ({ page }, info) => {
  test.setTimeout(180_000);
  const w = watch(page);
  const sw = (min: number) => ({ switchers: { min } });

  await step(page, 'board settings, new task and the task drawer pause point (VM-249)', async () => {
    await page.goto(`${base()}/projects/shop/board`);
    await settle(page);
    // Board settings sit on the toolbar row on desktops (VM-1441); phones have the View sheet (view + card density,
    // VM-1628) and the column set in the Filters sheet.
    if (info.project.name === 'phone') {
      await page.getByRole('button', { name: /^View:/ }).click();
      await check(page, w, info, 'dialog-board-view', sw(2));
    } else {
      await page.getByRole('button', { name: 'View', exact: true }).click();
      await check(page, w, info, 'dialog-board-settings', sw(2));
    }
    await page.keyboard.press('Escape');
    await page.goto(`${base()}/projects/shop/board?new=1`);
    // The Mode switcher sits under More fields (VM-2745).
    await page
      .getByRole('dialog')
      .getByRole('button', { name: /^More fields/ })
      .click();
    await check(page, w, info, 'dialog-new-task', sw(1));
    await page.goto(`${base()}/projects/shop/board`);
    await settle(page);
    await page.getByText('Cart badge shows stale count after login').first().click();
    const drawer = page.locator('[aria-label="Task details"]').first();
    if (info.project.name === 'phone') {
      // Phones (VM-1630): the drawer's rare actions sit in the ⋯ sheet of its action bar.
      await drawer.getByRole('button', { name: 'More actions' }).click();
      await page
        .getByRole('dialog', { name: 'More actions' })
        .getByRole('button', { name: 'Pause after this…' })
        .click();
    } else {
      await drawer.getByRole('button', { name: 'More actions' }).click();
      await page.getByRole('menuitem', { name: 'Pause after this…' }).click();
    }
    await expect(page.getByRole('dialog')).toContainText('The project pauses when');
    await check(page, w, info, 'dialog-pause-point', sw(1));
  });

  await step(page, 'new chat, add repo, MCP server, memory entry (VM-249)', async () => {
    for (const [path, button, name] of [
      ['/projects/shop/chats', 'New chat', 'dialog-new-chat'],
      ['/projects/shop/repos', 'Add repo', 'dialog-add-repo'],
      ['/settings?section=mcp', 'Add MCP server', 'dialog-mcp-add-server'],
      ['/projects/shop/memory', 'New', 'dialog-memory-new'],
    ] as const) {
      await page.goto(`${base()}${path}`);
      await settle(page);
      if (button === 'New chat' && info.project.name === 'phone') {
        // Phones (VM-1632): the chats and New chat live in the title's Section sheet.
        await page.getByRole('button', { name: /Switch section or project$/ }).click();
        await page
          .getByRole('dialog', { name: 'Sections' })
          .getByRole('navigation', { name: 'Conversations' })
          .getByRole('button', { name: 'New chat' })
          .click();
      } else if (button === 'New' && info.project.name === 'phone') {
        // Phones (VM-1633): New sits in the memory toolbar's ⋮ sheet.
        await page.getByRole('button', { name: 'More memory actions' }).click();
        await page.getByRole('dialog', { name: 'Memory actions' }).getByRole('button', { name: 'New entry' }).click();
      } else {
        await page
          .getByRole('button', { name: button, exact: button === 'New' })
          .first()
          .click();
      }
      // The first step of Add MCP server asks which kind it is (VM-2784).
      if (name === 'dialog-mcp-add-server') await page.getByRole('button', { name: /^Server in the run/ }).click();
      // New chat picks its provider in a select (VM-2770): no radio group there.
      await check(page, w, info, name, sw(name === 'dialog-new-chat' ? 0 : 1));
    }
  });

  await step(page, 'accounts: add account wizard (VM-249)', async () => {
    await page.goto(`${base()}/accounts`);
    await settle(page);
    await page.getByRole('button', { name: 'Add AI account' }).click();
    await page.getByRole('dialog').getByRole('button').filter({ hasText: 'Paste a setup token' }).click();
    await check(page, w, info, 'dialog-account-add', sw(0));
  });

  await step(page, 'nodes: add node, remove node, logs, settings, mounts, GPU (VM-249)', async () => {
    const id = (await api<{ items: { id: string }[] }>(page, '/nodes')).items[0]!.id;
    await page.goto(`${base()}/nodes`);
    await settle(page);
    await page.getByRole('button', { name: 'Add node' }).first().click();
    await check(page, w, info, 'dialog-add-node', sw(1));
    await page.keyboard.press('Escape');
    await page.goto(`${base()}/nodes/${id}`);
    await settle(page);
    await page.getByRole('button', { name: /^More for .*: rename, .*remove$/ }).click();
    await page.getByRole('menuitem', { name: 'Remove node…' }).click();
    await check(page, w, info, 'dialog-remove-node', sw(0));
    await page.keyboard.press('Escape');
    await page.goto(`${base()}/nodes/${id}/system`);
    await check(page, w, info, 'dialog-node-system', sw(0));
    await page.goto(`${base()}/nodes/${id}/settings`);
    await check(page, w, info, 'dialog-node-settings', sw(0));
    await page
      .getByTestId('node-settings')
      .getByRole('navigation', { name: 'Settings sections' })
      .getByRole('button', { name: 'Mounts & env' })
      .click();
    await page.getByTestId('node-mounts').getByRole('button', { name: 'Add mount' }).click();
    await check(page, w, info, 'dialog-node-add-mount', sw(1));
    await page.keyboard.press('Escape');
    await page.goto(`${base()}/nodes/${id}/devices`);
    await settle(page);
    const devices = page.locator('section', { hasText: 'Devices' }).filter({ hasText: 'backup stick' });
    await devices.getByRole('button', { name: 'Edit NVIDIA GeForce RTX 4060 Ti' }).click();
    await check(page, w, info, 'dialog-node-gpu-share', sw(1));
  });

  await step(
    page,
    'board settings fit the viewport above the tab bar and below the sticky head, also scrolled (VM-615)',
    async () => {
      const phone = info.project.name === 'phone';
      await page.goto(`${base()}/projects/shop/board`);
      await settle(page);
      // Phones (VM-1628): the View sheet is a modal bottom sheet over the tab bar, so only the screen bounds it.
      const name = phone ? 'View' : 'Board settings';
      await page.getByRole('button', phone ? { name: /^View:/ } : { name: 'View', exact: true }).click();
      const dialog = page.getByRole('dialog', { name });
      await expect(dialog).toBeVisible();
      const fits = async (shot: string, whole = true) => {
        const r = await page.evaluate((name) => {
          const box = (el: Element | null) => el?.getBoundingClientRect() ?? null;
          const d = box(document.querySelector(`[role="dialog"][aria-label="${name}"]`))!;
          const sheet = name === 'View';
          const head = sheet ? null : box(document.querySelector('[data-testid="project-head"]'));
          const nav = [...document.querySelectorAll('nav[aria-label="Main"]')].find(
            (n) => !sheet && getComputedStyle(n).position === 'fixed' && (n as HTMLElement).checkVisibility(),
          );
          return {
            top: d.top,
            bottom: d.bottom,
            right: d.right,
            left: d.left,
            headBottom: head?.bottom ?? 0,
            navTop: nav ? nav.getBoundingClientRect().top : window.innerHeight,
            vw: window.innerWidth,
          };
        }, name);
        expect(r.top, `${shot}: top below the sticky project head`).toBeGreaterThanOrEqual(r.headBottom);
        expect(r.bottom, `${shot}: bottom above the tab bar / screen bottom`).toBeLessThanOrEqual(r.navTop);
        expect(r.left).toBeGreaterThanOrEqual(0);
        expect(r.right).toBeLessThanOrEqual(r.vw);
        // The last line is not cut off: the whole sheet content is visible (no inner scroll needed at this size).
        if (whole) await expect(dialog.getByText('or with its ⋮ menu.')).toBeInViewport({ ratio: 1 });
        const dir = join(SHOTS, info.project.name);
        mkdirSync(dir, { recursive: true });
        await page.screenshot({ path: join(dir, `${shot}.png`) });
      };
      await fits('board-settings-fit');
      // Scroll the page as far as it goes: the settings stay where they are and never slide over the sticky head.
      await page.locator('#main').evaluate((m) => m.scrollTo(0, m.scrollHeight));
      await settle(page);
      await expect(dialog).toBeVisible();
      await fits('board-settings-fit-scrolled');
      if (!phone) return;
      // A short phone screen: the sheet is capped to the screen and scrolls inside.
      await page.locator('#main').evaluate((m) => m.scrollTo(0, 0));
      await page.setViewportSize({ width: 390, height: 520 });
      try {
        await settle(page);
        await fits('board-settings-fit-short', false);
      } finally {
        await page.setViewportSize(PHONE);
      }
    },
  );
  expect(w.problems).toEqual([]);
});

// ---------------------------------------------------------------------------------------------------------------------
// Shell flows
// ---------------------------------------------------------------------------------------------------------------------

test('shell: projects list and create dialogs', async ({ page }, info) => {
  // The simple/expert step (VM-2204) loads the Dashboard and Projects at two widths in both modes.
  test.setTimeout(150_000);
  const w = watch(page);
  await step(page, 'clicking empty space in a Projects row opens the project (task 534)', async () => {
    await page.goto(`${base()}/projects`);
    await settle(page);
    const row = page.locator('li[data-row]', { has: page.locator('a[data-row-link][href="/projects/shop"]') });
    await expect(row).toHaveCount(1);
    const box = (await row.boundingBox())!;
    // The far right edge of the row, away from the name link.
    await row.click({ position: { x: box.width - 6, y: box.height / 2 } });
    await expect(page).toHaveURL(/\/projects\/shop(\/|$)/);
  });

  await step(page, 'new project dialog', async () => {
    await page.goto(`${base()}/projects`);
    await settle(page);
    await page.getByRole('button', { name: /^new/i }).first().click();
    await page.getByRole('menuitem', { name: /^project/i }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await check(page, w, info, 'new-project-dialog');
  });

  await step(page, 'new workshop dialog derives the name, takes attachments (task 331, task 551)', async () => {
    await page.goto(`${base()}/projects`);
    await settle(page);
    await page.getByRole('button', { name: /^new/i }).first().click();
    await page.getByRole('menuitem', { name: /^workshop/i }).click();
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
      .setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('launcher feed: off') });
    await expect(dialog).toContainText('notes.txt');
    await dialog.getByRole('button', { name: 'Add repo' }).click();
    await check(page, w, info, 'new-workshop-dialog');
  });

  await step(
    page,
    'simple mode slims the Dashboard, Projects and the New menu; expert keeps every element (VM-2204) — 1280 and 390 px',
    async () => {
      // Research VM-2180 A: simple mode hides the token figures, run ids, run meta, system events, event chips, the
      // Nodes link, the provider slug and tokens · cost on the Dashboard; key · prio, task keys, Today and an empty
      // Milestone column on Projects; the CLI hint in New. Zero-count chips, Sort and the archive import are on demand.
      const setMode = async (mode: 'simple' | 'expert') => {
        const res = await page.request.patch(`${base()}/api/v1/preferences`, { data: { ui_mode: mode } });
        expect(res.ok(), `PATCH /preferences ${mode}`).toBe(true);
      };
      const main = page.locator('#main');
      // Only what is on screen: a closed fold's content and CSS-hidden columns are not rendered text.
      const shown = (l: Locator = main) => l.innerText();
      const card = (title: string) =>
        page
          .getByRole('heading', { name: title, exact: true })
          .filter({ visible: true })
          .locator('xpath=ancestor::section[1]');
      const SYSTEM = ['probe', 'config', 'node', 'integration', 'doctor', 'auth', 'preferences'];
      await afterFirstRun(page);
      try {
        for (const size of [DESKTOP, PHONE]) {
          const wide = size.width === DESKTOP.width;
          await page.setViewportSize(size);
          for (const mode of ['simple', 'expert'] as const) {
            const simple = mode === 'simple';
            // Each switch adds a `preferences.changed` event: the newest Recent activity row in expert mode.
            await setMode(mode);

            // Dashboard.
            await page.goto(`${base()}/`);
            await settle(page);
            const live = card('Live runs');
            await expect(live.locator('li[data-row]').first()).toBeVisible();
            const activity = card('Recent activity');
            await expect(activity.locator('li[data-type]').first()).toBeVisible();
            const types = await activity
              .locator('li[data-type]')
              .evaluateAll((els) => els.map((e) => e.getAttribute('data-type') ?? ''));
            const dash = await shown();
            const glance = await shown(page.getByLabel('Today at a glance'));
            if (simple) {
              expect(dash, 'simple Dashboard: Tokens tile').not.toContain('Tokens today');
              if (!wide) expect(glance, 'simple phone glance: tokens').not.toMatch(/\btok\b/);
              await expect(page.getByTestId('live-run-meta')).toHaveCount(0);
              expect(await shown(live), 'simple Live runs: run id').not.toMatch(/\brun [0-9a-z]{8}\b/);
              for (const t of types) expect(SYSTEM, `simple Recent activity shows ${t}`).not.toContain(t.split('.')[0]);
              await expect(activity.locator('[title*="."]').filter({ hasText: /^\w+\.\w+$/ })).toHaveCount(0);
              // The Nodes card only with a problem (the seeded node goes unreachable), and never a link to /nodes.
              await expect(
                page.getByRole('heading', { name: 'Nodes', exact: true }).filter({ visible: true }),
              ).toHaveCount(0);
              await expect(main.locator('a[href="/nodes"]')).toHaveCount(0);
              const accounts = card('AI accounts · usage limit');
              await expect(accounts).toBeVisible();
              await expect(accounts.getByText('claude', { exact: true })).toHaveCount(0);
              expect(await shown(accounts), 'simple accounts: tokens · cost').not.toMatch(/\btok ·/);
              // The weekly pace is one click away when the account has one.
              const weekly = accounts.locator('details[data-on-demand]').filter({ hasText: 'Weekly limit' });
              if (await weekly.count()) {
                await expect(accounts.getByTestId('account-pace-more').first()).toBeHidden();
                await weekly.first().locator('summary').click();
                await expect(accounts.getByTestId('account-pace-more').first()).toBeVisible();
              }
            } else {
              if (wide) {
                expect(dash, 'expert Dashboard: Tokens tile').toContain('Tokens today');
                expect(await shown(live), 'expert Live runs: run id').toMatch(/\brun [0-9a-z]{8}\b/);
              } else expect(glance, 'expert phone glance: tokens').toMatch(/\btok\b/);
              await expect(page.getByTestId('live-run-meta').first()).toBeVisible();
              expect(types, 'expert Recent activity: the mode switch').toContain('preferences.changed');
              await expect(activity.getByTitle('preferences.changed', { exact: true }).first()).toBeVisible();
              await expect(card('Nodes').locator('a[href="/nodes"]')).toBeVisible();
              const accounts = card('Accounts · 5 h window');
              await expect(accounts.getByText('claude', { exact: true }).first()).toBeVisible();
              expect(await shown(accounts), 'expert accounts: tokens · cost').toMatch(/\btok ·/);
              await expect(accounts.locator('details[data-on-demand]')).toHaveCount(0);
            }
            await check(page, w, info, `vm2204-dashboard-${mode}-${size.width}`);

            // Projects.
            await page.goto(`${base()}/projects`);
            await settle(page);
            const rows = main.locator('li[data-row]');
            await expect(rows.first()).toBeVisible();
            const list = await shown();
            const taskCells = await rows.evaluateAll((els) =>
              els.map((e) => (e.children[1] as HTMLElement | undefined)?.innerText ?? ''),
            );
            const chips = main.locator('button[aria-pressed]');
            const sortSelect = main.getByRole('combobox');
            const headers = wide
              ? (await main.locator('[data-testid="projects-head"] > span').allInnerTexts()).map((t) => t.trim())
              : [];
            if (simple) {
              expect(list, 'simple Projects: key · prio').not.toMatch(/\b[A-Z0-9]{1,8} · P\d\b/);
              for (const t of taskCells) expect(t, 'simple Projects: task key').not.toMatch(/^[A-Z][A-Z0-9]*-\d+\s/);
              expect(list, 'simple Projects: tokens today').not.toMatch(/tok today/);
              if (wide) {
                expect(headers).not.toContain('TODAY');
                // Milestone only when a project has one; then no "no milestone" filler either way.
                expect(headers.filter((h) => h !== 'MILESTONE')).toEqual(['PROJECT', 'CURRENT TASK', 'LAST RUN', '']);
                if (!headers.includes('MILESTONE')) expect(list).not.toContain('no milestone');
              }
              // Sort is one click away.
              await expect(sortSelect).toHaveCount(0);
              await main.getByRole('button', { name: 'Sort', exact: true }).click();
              await expect(sortSelect).toBeVisible();
            } else {
              expect(list, 'expert Projects: key · prio').toMatch(/\b[A-Z0-9]{1,8} · P\d\b/);
              expect(
                taskCells.some((t) => /^[A-Z][A-Z0-9]*-\d+\s/.test(t)),
                'expert Projects: task key',
              ).toBe(true);
              if (wide) expect(headers).toEqual(['PROJECT', 'CURRENT TASK', 'MILESTONE', 'LAST RUN', 'TODAY', '']);
              else expect(list).toMatch(/tok today/);
              await expect(sortSelect).toBeVisible();
            }
            // Zero-count chips stay away in both modes (All and the chosen one excepted, VM-2753).
            for (const c of await chips.allInnerTexts()) {
              if (/^All/.test(c)) continue;
              expect(Number(/(\d+)\s*$/.exec(c)?.[1] ?? '0'), `${mode} chip "${c}"`).toBeGreaterThan(0);
            }
            if (wide) {
              // The header and the rows share one grid: as many tracks as header cells, the cells in their columns.
              const grid = (sel: string) =>
                main
                  .locator(sel)
                  .first()
                  .evaluate((e) => ({ tracks: getComputedStyle(e).gridTemplateColumns, cells: e.children.length }));
              const head = await grid('[data-testid="projects-head"]');
              const row = await grid('li[data-row]');
              expect(row).toEqual(head);
              expect(head.tracks.split(' ').length).toBe(head.cells);
              if (!simple) expect(head.cells).toBe(6);
            }
            await check(page, w, info, `vm2204-projects-${mode}-${size.width}`);

            // New menu.
            await main.getByRole('button', { name: /^new/i }).first().click();
            const menu = page.getByRole('menu');
            await expect(menu.getByRole('menuitem', { name: /^Workshop/ })).toBeVisible();
            await expect(menu.getByRole('menuitem', { name: /^Import a folder/ })).toBeVisible();
            await expect(menu).not.toContainText('vibem project import-folder');
            if (simple) {
              await expect(menu.getByRole('menuitem', { name: /Import an archive|Restore an exported/ })).toHaveCount(
                0,
              );
              await menu.getByRole('menuitem', { name: /More options/ }).click();
              await expect(menu.getByRole('menuitem', { name: /Restore an exported project/ })).toBeVisible();
            } else {
              await expect(menu.getByRole('menuitem', { name: /Import an archive/ })).toBeVisible();
              await expect(menu.getByRole('menuitem', { name: /More options/ })).toHaveCount(0);
            }
            await check(page, w, info, `vm2204-new-menu-${mode}-${size.width}`);
            await page.keyboard.press('Escape');
            await expect(menu).toHaveCount(0);
          }
        }
      } finally {
        await setMode('expert');
        await page.setViewportSize(DESKTOP);
        await page.unroute(/\/api\/v1\/auth\/me$/);
      }
    },
  );
  expect(w.problems).toEqual([]);
});

test('shell: command palette and search', { tag: '@smoke' }, async ({ page }, info) => {
  test.setTimeout(120_000);
  const w = watch(page);
  const palette = page.getByRole('dialog', { name: 'Command palette' });
  const actions = palette.getByRole('group', { name: 'Actions' });

  await step(page, 'Ctrl+K opens the palette and searches', async () => {
    await page.goto(`${base()}/`);
    await settle(page);
    await page.keyboard.press('Control+k');
    await expect(palette).toBeVisible();
    await page.keyboard.type('cart');
    await check(page, w, info, 'command-palette');
    await page.keyboard.press('Escape');
  });

  await step(page, "'history' jumps to History like 'activity' and 'jobs' (VM-1244)", async () => {
    await page.keyboard.press('Control+k');
    await page.keyboard.type('history');
    const jump = palette.getByRole('group', { name: 'Jump to' });
    await expect(jump.getByRole('option').first()).toContainText('History');
    await check(page, w, info, 'vm1244-palette-history');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/activity\/history$/);
  });

  await step(page, 'actions of the open project; Create task opens the form (task 385)', async () => {
    await page.goto(`${base()}/projects/shop/board`);
    await settle(page);
    await page.keyboard.press('Control+k');
    await expect(actions.getByRole('option', { name: /Run now · Shop/ })).toBeVisible();
    await expect(actions.getByRole('option', { name: /Create task in Shop/ })).toBeVisible();
    await check(page, w, info, 'command-palette-actions');
    await actions.getByRole('option', { name: /Create task in Shop/ }).click();
    await expect(page.getByRole('dialog', { name: 'New task' })).toBeVisible();
    await expect(page).not.toHaveURL(/new=1/);
  });

  await step(page, 'actions are matched by their verb: pause, resume, run now (task 400)', async () => {
    await page.goto(`${base()}/projects/shop/board`);
    await settle(page);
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
    await page.keyboard.press('Escape');
  });

  await step(page, 'search marks only query hits, never Markdown bold of a memory body (VM-359)', async () => {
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

  await step(page, 'search transcripts: a run hit after the gc backfill opens the run (VM-9)', async () => {
    const gc = await page.request.post(`${base()}/api/v1/system/gc`, { data: {} });
    expect(gc.ok()).toBe(true);
    const { job_id } = (await gc.json()) as { job_id: string };
    await expect
      .poll(async () => (await api<{ status: string }>(page, `/jobs/${job_id}`)).status, { timeout: loadMs(30_000) })
      .toBe('succeeded');
    await page.goto(`${base()}/search?q=redirect&types=run`);
    const hit = page.getByRole('list', { name: 'Search results' }).getByRole('link').first();
    await expect(hit).toContainText('chat run');
    await expect(hit).toContainText('redirect');
    await check(page, w, info, 'search-transcripts');
    await hit.click();
    await expect(page).toHaveURL(/\/runs\/[0-9A-Z]{26}/);
  });
  expect(w.problems).toEqual([]);
});

test('shell: activity, jobs, history and revert', { tag: '@smoke' }, async ({ page }, info) => {
  // The last step waits for the seeded node to go unreachable (about a minute after the master started).
  test.setTimeout(300_000);
  const w = watch(page);
  const nav = page.getByRole('navigation', { name: 'Main' });
  const hub = page.getByRole('navigation', { name: 'Activity, jobs and history' });

  await step(page, 'activity: actor and time filters (task 385)', async () => {
    await page.goto(`${base()}/activity`);
    await settle(page);
    await page.getByLabel('Actor').selectOption('owner');
    await page.getByLabel('Time range').selectOption('7d');
    await settle(page);
    await expect(page.getByRole('button', { name: 'Clear filters' })).toBeVisible();
    // The filters are in the address: a reload keeps them (VM-2545).
    await page.reload();
    await settle(page);
    await expect(page.getByLabel('Actor')).toHaveValue('owner');
    await expect(page.getByLabel('Time range')).toHaveValue('7d');
    await check(page, w, info, 'activity-filtered');
  });

  await step(
    page,
    'activity: config rows link to History with "undo"; job, node, milestone, project rows link too (VM-381)',
    async () => {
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
      // Earlier tests on this worker's master leave real rows with the same text: the injected rows lead the first page,
      // so the first match is the one under test (VM-736).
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
        '/projects/shop/board?view=milestones&m=MSVM381',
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
    },
  );

  await step(
    page,
    'entity links: activity rows link project, run, node, job, account and task; jobs their scope; history its entity (VM-2161)',
    async () => {
      await page.unroute('**/api/v1/activity?**');
      const shop = await api<Item>(page, '/projects/shop');
      const nodes = (await api<{ items: { id: string; name: string }[] }>(page, '/nodes')).items;
      // The node of the seeded image_build job of shop.
      const node = nodes.find((n) => n.name === 'pi5-master') ?? nodes[0]!;
      const run = (
        await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)
      ).items.find((r) => r.mode === 'dev' || r.mode === 'test')!;
      const JOB = '01JJ0B0VM216100000000J0B1A';
      const ACC = '01JACC0VM216100000000ACC2B';
      const TASK = '01JTA5KVM216100000000TA53C';
      const short = (id: string) => id.slice(-8).toLowerCase();
      await page.route('**/api/v1/activity?**', async (r) => {
        const url = new URL(r.request().url());
        const res = await r.fetch();
        if (url.searchParams.get('cursor') || url.searchParams.get('type') || url.searchParams.get('project')) {
          return r.fulfill({ response: res });
        }
        const body = (await res.json()) as { items: object[]; next_cursor: string | null };
        const added = {
          id: '01JDVM2161EV0000000000000A',
          seq: 2_000_000,
          ts: new Date().toISOString(),
          type: 'run.ended',
          actor: `run:${run.id}`,
          project_id: shop.id,
          summary: `run ${run.id} ended on ${node.id}: job ${JOB}, account ${ACC}, task ${TASK}`,
          data: { job_id: JOB, account_id: ACC, task_id: TASK },
          run_id: run.id,
          task_id: null,
          node_id: node.id,
          schema_version: 1,
          request_id: null,
          trace_id: null,
        };
        return r.fulfill({ json: { ...body, items: [added, ...body.items] } });
      });
      try {
        await page.goto(`${base()}/activity`);
        await settle(page);
        const row = page
          .getByRole('listitem')
          .filter({ hasText: `job ${short(JOB)}` })
          .first();
        const href = (name: string, exact = true) => row.getByRole('link', { name, exact });
        await expect(href('Shop')).toHaveAttribute('href', '/projects/shop');
        await expect(href(`run ${run.id.slice(0, 10)}`)).toHaveAttribute('href', `/projects/shop/runs/${run.id}`);
        await expect(href(short(run.id))).toHaveAttribute('href', `/projects/shop/runs/${run.id}`);
        await expect(href(short(node.id))).toHaveAttribute('href', `/nodes/${node.id}`);
        await expect(href(short(JOB))).toHaveAttribute('href', `/activity/jobs?job=${JOB}`);
        await expect(href(short(ACC))).toHaveAttribute('href', `/integrations/ai?account=${ACC}`);
        await expect(href(short(TASK))).toHaveAttribute('href', `/projects/shop/board?task=${TASK}`);
        await check(page, w, info, 'vm2161-activity-entity-links');
        // An entity link inside the clickable row opens its own page, not the row's.
        await href(short(node.id)).click();
        await expect(page).toHaveURL(new RegExp(`/nodes/${node.id}$`));
      } finally {
        await page.unroute('**/api/v1/activity?**');
      }

      await page.goto(`${base()}/activity/jobs`);
      await settle(page);
      const job = page.locator('[data-status]:visible').filter({ hasText: 'image_build' }).first();
      await expect(job.getByRole('link', { name: 'shop', exact: true })).toHaveAttribute('href', '/projects/shop');
      await expect(job.getByRole('link', { name: node.name, exact: true })).toHaveAttribute(
        'href',
        `/nodes/${node.id}`,
      );
      await check(page, w, info, 'vm2161-jobs-scope-links');
      await job.getByRole('link', { name: 'shop', exact: true }).click();
      await expect(page).toHaveURL(/\/projects\/shop$/);
      await expect(page.getByRole('complementary', { name: 'Job details' })).toHaveCount(0);

      await page.goto(`${base()}/activity/history?entity=project&project=shop`);
      await settle(page);
      await expect(page.getByRole('link', { name: /^project · / })).toHaveAttribute('href', '/projects/shop');
    },
  );

  await step(
    page,
    'navigation: Activity, Jobs and History are one sidebar entry opening one page with three tabs; old links open the right tab (VM-1006)',
    async () => {
      await page.goto(`${base()}/`);
      await settle(page);
      // No separate Activity or Jobs entries; one entry between Usage and Settings (VM-2740).
      await expect(nav.getByRole('link', { name: 'Jobs', exact: true })).toHaveCount(0);
      await expect(nav.getByRole('link', { name: 'Activity', exact: true })).toHaveCount(0);
      const entry = nav.getByRole('link', { name: 'Activity · Jobs · History' });
      const top = async (name: string) => (await nav.getByRole('link', { name, exact: true }).boundingBox())!.y;
      expect((await entry.boundingBox())!.y).toBeGreaterThan(await top('Usage'));
      expect((await entry.boundingBox())!.y).toBeLessThan(await top('Settings'));
      // What is rarely used sits in one menu at the bottom; Escape closes it and gives the focus back.
      const menuButton = nav.getByTestId('sidebar-menu-button');
      await menuButton.click();
      const menu = nav.getByRole('menu', { name: 'VibeMachine' });
      await expect(menu.getByRole('menuitem', { name: 'About' })).toBeFocused();
      await expect(menu.getByRole('menuitemcheckbox', { name: 'Expert mode' })).toBeVisible();
      await expect(menu.getByRole('menuitem', { name: 'Sign out' })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(menu).toHaveCount(0);
      await expect(menuButton).toBeFocused();
      await entry.click();
      await expect(page).toHaveURL(/\/activity$/);
      await expect(hub.getByRole('link', { name: 'Activity' })).toHaveAttribute('aria-current', 'page');
      await settle(page);
      await check(page, w, info, 'vm1006-activity');
      await hub.getByRole('link', { name: 'Jobs' }).click();
      await expect(page).toHaveURL(/\/activity\/jobs$/);
      await expect(hub.getByRole('link', { name: 'Jobs' })).toHaveAttribute('aria-current', 'page');
      await settle(page);
      await check(page, w, info, 'vm1006-jobs');
      await hub.getByRole('link', { name: 'History' }).click();
      await expect(page).toHaveURL(/\/activity\/history$/);
      await settle(page);
      await check(page, w, info, 'vm1006-history');
      // Old links keep their filters and item ids.
      const jobs = (await api<{ items: { id: string }[] }>(page, '/jobs?limit=5')).items;
      await page.goto(`${base()}/jobs?job=${jobs[0]!.id}`);
      await expect(page).toHaveURL(new RegExp(`/activity/jobs\\?job=${jobs[0]!.id}$`));
      await expect(hub.getByRole('link', { name: 'Jobs' })).toHaveAttribute('aria-current', 'page');
      await page.goto(`${base()}/history?entity=project&project=shop`);
      await expect(page).toHaveURL(/\/activity\/history\?entity=project&project=shop$/);
      await page.goto(`${base()}/activity?type=run.ended`);
      await expect(page).toHaveURL(/\/activity\?type=run\.ended$/);
    },
  );

  await step(page, 'job drawer with log (task 375)', async () => {
    await page.goto(`${base()}/jobs`);
    await settle(page);
    // The row of the table, not the kind filter chip of the same name.
    await page
      .locator('[data-row-link]:visible')
      .filter({ hasText: /^prune/ })
      .first()
      .click();
    await expect(page.locator('[aria-label="Job details"]')).toBeVisible();
    await expect(page.getByText('planning prune of 12 objects')).toBeVisible();
    await check(page, w, info, 'jobs-drawer');
  });

  // Two pipelines on the seeded project: one passes, one fails (404 is not an expected status).
  const short = 'smoke-health-d';
  const long = 'deploy-web-production-eu-west-with-a-long-name-d';
  const runs: Record<string, { id: string; status: string; job_id: string | null }> = {};
  const shortId = (id: string) => id.slice(-6).toLowerCase();
  const runPath = (name: string) => `/projects/shop/automation/pipelines/${name}/runs/${runs[name]!.id}`;

  await step(page, 'jobs: pipeline runs show the pipeline name, short id and a link to the run (VM-1240)', async () => {
    const post = async <T>(path: string, data: unknown): Promise<T> => {
      const res = await page.request.post(`${base()}/api/v1${path}`, { data });
      expect(res.ok(), `POST ${path}: ${res.status()} ${await res.text()}`).toBe(true);
      return (await res.json()) as T;
    };
    const ping = (url: string) => ({ name: 'ping', target: { http: { url, timeout_seconds: 5 } } });
    for (const [name, url] of [
      [short, `${base()}/api/v1/health`],
      [long, `${base()}/api/v1/no-such-endpoint`],
    ] as const) {
      const p = await post<{ id: string }>('/pipelines', { project: 'shop', name, steps: [ping(url)] });
      const runId = (await post<{ id: string }>(`/pipelines/${p.id}/run`, {})).id;
      await expect
        .poll(
          async () => {
            const run = await api<{ id: string; status: string; job_id: string | null }>(
              page,
              `/pipeline-runs/${runId}`,
            );
            runs[name] = run;
            return ['succeeded', 'failed'].includes(run.status) && run.job_id !== null;
          },
          { timeout: loadMs(30_000) },
        )
        .toBe(true);
    }
    expect(runs[short]!.status).toBe('succeeded');
    expect(runs[long]!.status).toBe('failed');

    await page.goto(`${base()}/activity/jobs?kind=pipeline_run`);
    await expect(page.getByLabel('Jobs summary')).toBeVisible();
    for (const name of [short, long]) {
      const row = page.locator('tbody tr[data-status]').filter({ hasText: name });
      await expect(row).toHaveCount(1);
      // The short id is in the name's hover title only (VM-2774).
      await expect(row.getByTitle(`${name} · ${shortId(runs[name]!.job_id!)}`)).toBeVisible();
      await expect(row.getByRole('link', { name: `Open pipeline run of ${name}` })).toHaveAttribute(
        'href',
        runPath(name),
      );
    }
    await check(page, w, info, 'vm1240-jobs-pipeline');
    // The drawer: the pipeline name in the header, a link to the run.
    await page.goto(`${base()}/activity/jobs?job=${runs[long]!.job_id}`);
    const drawer = page.getByRole('complementary', { name: 'Job details' });
    await expect(drawer.locator('header')).toContainText(long);
    await expect(drawer.locator('header')).toContainText('failed');
    await check(page, w, info, 'vm1240-jobs-drawer');
    await drawer.getByRole('link', { name: new RegExp(`^${long} · `) }).click();
    await expect(page).toHaveURL(new RegExp(`${runPath(long)}$`));
    await expect(page.getByRole('region', { name: /^Pipeline run / })).toBeVisible();
    // The table link opens the run page too.
    await page.goto(`${base()}/activity/jobs`);
    await page.getByRole('link', { name: `Open pipeline run of ${short}` }).click();
    await expect(page).toHaveURL(new RegExp(`${runPath(short)}$`));
  });

  await step(
    page,
    'at 390 px: the hub sits in More; pipeline-run job cards and a one-row Sort bar (VM-1006, VM-1240)',
    async () => {
      await page.setViewportSize(PHONE);
      try {
        await page.goto(`${base()}/more`);
        await settle(page);
        await page.getByRole('link', { name: 'Activity · Jobs · History' }).click();
        await expect(page).toHaveURL(/\/activity$/);
        await expect(hub.getByRole('link', { name: 'Activity' })).toHaveAttribute('aria-current', 'page');

        await page.goto(`${base()}/activity/jobs?kind=pipeline_run`);
        await expect(page.getByLabel('Jobs summary')).toBeVisible();
        for (const name of [short, long]) {
          const card = page.locator('li[data-status]').filter({ hasText: name });
          await expect(card).toHaveCount(1);
          await expect(card).toContainText('pipeline_run');
          // The short id is in the name's hover title only (VM-2774).
          await expect(card.getByTitle(`${name} · ${shortId(runs[name]!.job_id!)}`)).toBeVisible();
          await expect(card.getByRole('link', { name: 'Pipeline run' })).toHaveAttribute('href', runPath(name));
        }
        // One small Sort row: all fields on a single 44 px line.
        const bar = page.getByRole('group', { name: 'Sort by' });
        expect((await bar.boundingBox())!.height, 'sort bar is one row').toBeLessThan(56);
        const tops = await bar
          .getByRole('button')
          .evaluateAll((els) => [...new Set(els.map((e) => Math.round(e.getBoundingClientRect().top)))]);
        expect(tops).toHaveLength(1);
        await check(page, w, info, 'vm1240-jobs-pipeline-390');
      } finally {
        await page.setViewportSize(DESKTOP);
      }
    },
  );

  await step(page, 'history: revert a global config change and preview an undo (task 381)', async () => {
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
      // A previewed setting changes before the undo: nothing is undone and the new plan is shown (VM-2543).
      await patch('Asia/Seoul');
      await page.getByRole('button', { name: /^Undo \d+ changes?$/ }).click();
      await page.getByRole('dialog').getByRole('button', { name: 'Undo' }).click();
      await expect(page.getByText(/^The plan has changed since the preview/)).toBeVisible();
      await expect(page.getByRole('dialog')).toHaveCount(0);
      expect((await get()).data.schedule?.timezone ?? null).toBe('Asia/Seoul');
      await check(page, w, info, 'history-undo-changed');
    } finally {
      await patch(tz);
    }
  });

  await step(
    page,
    'history: a revert that would turn a danger switch back on is refused with the reason inline (VM-603, VM-656)',
    async () => {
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
        await expect(page.getByLabel('Changes')).toContainText('permissions_presets.allow_approvals');
        await page.getByRole('button', { name: /^Revert to v\d+$/ }).click();
        await page.getByRole('dialog').getByRole('button', { name: 'Revert' }).click();
        await expect(page.getByText(/danger switches are turned on only with the owner password/)).toBeVisible();
        await expect(page.getByText(/a revert may only turn them off/)).toBeVisible();
        // The dialog closes so the reason is readable, and the raw key keeps its case (VM-656).
        await expect(page.getByRole('dialog')).toHaveCount(0);
        await expect(page.getByText(/Permissions_presets\.allow_approvals/)).toHaveCount(0);
        const state = (await (await page.request.get(`${base()}/api/v1/config/danger`)).json()) as {
          active: { switch: string }[];
        };
        expect(state.active.map((a) => a.switch)).not.toContain('allow_approvals');
        await check(page, w, info, 'history-revert-danger-refused');
      } finally {
        await danger(false);
      }
    },
  );

  await step(
    page,
    'health: a node that stops heartbeating keeps one open offline item through the next self-test (VM-352)',
    async () => {
      const node = (await api<{ items: (Item & { name: string })[] }>(page, '/nodes')).items[0]!;
      // The seeded node never connects: the master marks it unreachable within about a minute of its start.
      await expect
        .poll(async () => (await api<{ status: string }>(page, `/nodes/${node.id}`)).status, {
          timeout: loadMs(120_000),
        })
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
        (
          await api<{ items: { id: string; summary?: string }[] }>(page, '/activity?type=inbox.resolved&limit=200')
        ).items
          .filter((e) => (e.summary ?? '').includes(`${node.name} is offline (recovered`))
          .map((e) => e.id);
      const earlier = await recovered();
      const run = await page.request.post(`${base()}/api/v1/doctor/run`, { data: {} });
      expect(run.ok()).toBe(true);
      const report = (await run.json()) as {
        report: { checks: { id: string; node_id: string | null; status: string }[] };
      };
      // Diagnostics says what the Nodes pages say.
      expect(report.report.checks.find((c) => c.id === 'node.connection' && c.node_id === node.id)?.status).toBe(
        'fail',
      );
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
  expect(w.problems).toEqual([]);
});

test('shell: pins and sidebar order', { tag: '@smoke' }, async ({ page, browser }, info) => {
  test.setTimeout(170_000);
  const w = watch(page);
  const before = await api<{ pinned_projects: string[] }>(page, '/preferences');
  const shots = join(SHOTS, info.project.name);
  mkdirSync(shots, { recursive: true });
  try {
    await step(
      page,
      'pin from the header and the list menu, drag + keyboard reorder synced, rail initials (task 539)',
      async () => {
        await setPins(page, ['sync-music']);
        await page.goto(`${base()}/projects/shop/board`);
        await settle(page);
        await expect.poll(() => pinnedNames(page)).toEqual(['Sync Music']);
        // The pin beside the name in the top bar (VM-2756).
        await page.getByRole('banner').getByRole('button', { name: 'Pin project' }).click();
        await expect.poll(() => pinnedNames(page)).toEqual(['Sync Music', 'Shop']);
        await expect(page.getByRole('banner').getByRole('button', { name: 'Unpin project' })).toHaveAttribute(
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
        await page.screenshot({ path: join(shots, 'pins-dragging.png') });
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

        // The item's menu from the keyboard (VM-2734): Escape, Tab and a choice give the focus back to the project.
        const shopLink = page.locator('nav[aria-label="Main"] [data-sidebar-project="shop"] > a');
        const menu = page.getByRole('menu', { name: 'Shop actions' });
        await page.keyboard.press('Shift+F10');
        await expect(menu.getByRole('menuitem').first()).toBeFocused();
        await page.keyboard.press('Escape');
        await expect(menu).toHaveCount(0);
        await expect(shopLink).toBeFocused();
        await page.keyboard.press('Shift+F10');
        await page.keyboard.press('Tab');
        await expect(menu).toHaveCount(0);
        await expect(shopLink).toBeFocused();
        for (const names of [
          [LONG, 'Sync Music'],
          [LONG, 'Sync Music', 'Shop'],
        ]) {
          await page.keyboard.press('Shift+F10');
          await page.keyboard.press('Enter');
          await expect.poll(() => pinnedNames(page)).toEqual(names);
          await expect(shopLink).toBeFocused();
        }
        await page.keyboard.press('Alt+ArrowUp');
        await expect.poll(() => pinnedNames(page)).toEqual([LONG, 'Shop', 'Sync Music']);

        // Context menu of a sidebar item: Unpin.
        await zone.getByRole('link', { name: /Sync Music/ }).click({ button: 'right' });
        await page.getByRole('menuitem', { name: 'Unpin project' }).click();
        await expect.poll(() => pinnedNames(page)).toEqual([LONG, 'Shop']);
        await check(page, w, info, 'pins-sidebar');

        // Collapsed rail: pinned projects as initials with tooltips.
        await page.evaluate(() => localStorage.setItem('vm-rail', '1'));
        try {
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
          await page.screenshot({ path: join(shots, 'pins-rail.png') });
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
          await page.screenshot({ path: join(shots, 'pins-rail-dragging.png') });
          await page.mouse.up();
          expect((await railSaved).ok()).toBe(true);
          await expect
            .poll(() => rail.evaluateAll((els) => els.map((e) => e.getAttribute('title'))))
            .toEqual(['Shop', LONG]);
          expect(page.url(), 'a drag never opens the project').toBe(railUrl);
        } finally {
          await page.evaluate(() => localStorage.setItem('vm-rail', '0'));
        }
      },
    );

    await step(
      page,
      'clicking projects never reorders them; pin/unpin from the row button and a long press (VM-47)',
      async () => {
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
        await expect(toggle).toHaveCSS('opacity', '0');
        await row.hover();
        await expect(toggle).toHaveCSS('opacity', '1');
        await page.screenshot({ path: join(shots, 'sidebar-pin-hover.png') });
        await toggle.click();
        await expect.poll(() => pinnedNames(page)).toHaveLength(1);
        expect(await recentSlugs(page)).not.toContain(order[1]);
        const pinnedRow = page.locator(`nav[aria-label="Main"] [data-pinned] [data-sidebar-project="${order[1]}"]`);
        await pinnedRow.hover();
        await expect(pinnedRow.getByRole('button', { name: /^Unpin / })).toHaveAttribute('aria-pressed', 'true');
        await page.screenshot({ path: join(shots, 'sidebar-unpin-hover.png') });
        await pinnedRow.getByRole('button', { name: /^Unpin / }).click();
        await expect.poll(() => pinnedNames(page)).toEqual([]);
        // A mouse click leaves no pin button on the clicked row; keyboard focus on the row's link shows it.
        await page.mouse.move(900, 700);
        await expect(toggle).toHaveCSS('opacity', '0');
        await page.keyboard.press('Shift');
        await row.locator('> a').focus();
        await expect(toggle).toHaveCSS('opacity', '1');
        await check(page, w, info, 'sidebar-pin-button');
        // Tab reaches it; Enter pins and unpins, and the focus follows the row (VM-3006).
        await page.keyboard.press('Tab');
        await expect(toggle).toBeFocused();
        await expect(toggle).toHaveCSS('opacity', '1');
        await page.keyboard.press('Enter');
        await expect(pinnedRow.locator('[data-pin-toggle]')).toBeFocused();
        await page.keyboard.press('Enter');
        await expect.poll(() => pinnedNames(page)).toEqual([]);
        await expect(toggle).toBeFocused();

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
          await t.screenshot({ path: join(shots, 'sidebar-tablet-longpress.png') });
          await t.getByRole('menuitem', { name: 'Pin project' }).click();
          await expect.poll(() => pinnedNames(t)).toHaveLength(1);
          // The collapsed rail (the default below 1100 px): a long press on a pinned initial opens Unpin.
          await t.evaluate(() => localStorage.removeItem('vm-rail'));
          await t.reload();
          await settle(t);
          const initial = t.locator('nav[aria-label="Main"] [data-pinned-rail]').first();
          // At 768 px high the rail's nav list scrolls (VM-1943: the pins may sit below
          // its fold): a touch at an off-screen initial's box lands on the footer, so bring it into view as a user would.
          await initial.scrollIntoViewIfNeeded();
          const ib = (await initial.boundingBox())!;
          const ip = [{ x: ib.x + ib.width / 2, y: ib.y + ib.height / 2 }];
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: ip });
          await t.waitForTimeout(700);
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
          await expect(t.getByRole('menuitem', { name: 'Unpin project' })).toBeVisible();
          await t.screenshot({ path: join(shots, 'sidebar-tablet-rail-longpress.png') });
          await t.getByRole('menuitem', { name: 'Unpin project' }).click();
          await expect(t.locator('nav[aria-label="Main"] [data-pinned-rail]')).toHaveCount(0);
          await t.evaluate(() => localStorage.setItem('vm-rail', '0'));
          expect(tw.problems).toEqual([]);
        } finally {
          await tablet.close();
        }
      },
    );

    await step(page, 'archiving a pinned project drops it from the sidebar (task 539)', async () => {
      const created = await page.request.post(`${base()}/api/v1/projects`, { data: { name: 'Pin archive probe' } });
      expect(created.ok(), `create project: ${created.status()} ${await created.text()}`).toBe(true);
      const project = (await created.json()) as { id: string; slug: string };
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
    });

    await step(
      page,
      'All projects expands to the 10 most recently active, More opens Projects, only that list scrolls (VM-2155)',
      async () => {
        const probes: { id: string; slug: string }[] = [];
        try {
          for (let i = 1; i <= 9; i++) {
            const r = await page.request.post(`${base()}/api/v1/projects`, { data: { name: `All list probe ${i}` } });
            expect(r.ok(), `create project: ${r.status()} ${await r.text()}`).toBe(true);
            probes.push((await r.json()) as { id: string; slug: string });
          }
          await setPins(page, ['sync-music']);
          // 1280 × 860: ten nav entries, a pinned project and the expanded list do not fit; only the projects scroll.
          await page.setViewportSize(DESKTOP);
          await page.goto(`${base()}/`);
          await settle(page);
          const nav = page.getByRole('navigation', { name: 'Main' });
          const toggle = nav.getByRole('button', { name: /^All projects \(\d+\)$/ });
          await expect(toggle).toHaveAttribute('aria-expanded', 'false');
          await toggle.click();
          await expect(toggle).toHaveAttribute('aria-expanded', 'true');
          const list = nav.locator('#sidebar-all-projects-list');
          const rows = list.locator('[data-all-project]');
          await expect(rows).toHaveCount(10);
          // The probes are the newest (created now, no runs): they lead; the Recent group is replaced by the list.
          const slugs = await rows.evaluateAll((els) => els.map((e) => e.getAttribute('data-all-project')));
          // (The seeded runs end in the future, so a few seeded projects can outrank the probes: most probes lead.)
          const lead = new Set(slugs.slice(0, 9));
          expect(probes.filter((p) => lead.has(p.slug)).length).toBeGreaterThanOrEqual(6);
          await expect(
            nav.locator('[data-sidebar-project]:not([data-pinned] *):not([data-all-project] *)'),
          ).toHaveCount(0);
          const total = Number(/\((\d+)\)/.exec((await toggle.textContent()) ?? '')![1]);
          const more = nav.getByTestId('sidebar-all-more');
          await expect(more).toHaveText(`More (${total - 10})`);

          // Only the projects scroll (pinned and the list, one area): the nav list around them fits, the entries,
          // the footer and More stay put.
          const scroller = nav.getByTestId('sidebar-projects-scroll');
          await expect(scroller.locator('[data-pinned="sync-music"]')).toBeInViewport();
          const sizes = await scroller.evaluate((el) => {
            const outer = el.closest('nav > div > ul')!;
            return { list: el.scrollHeight - el.clientHeight, outer: outer.scrollHeight - outer.clientHeight };
          });
          expect(sizes.list, 'the projects overflow and scroll').toBeGreaterThan(0);
          expect(sizes.outer, 'the rest of the sidebar does not scroll').toBeLessThanOrEqual(1);
          const dashboard = nav.getByRole('link', { name: 'Dashboard', exact: true });
          const y = (await dashboard.boundingBox())!.y;
          await scroller.evaluate((el) => el.scrollTo({ top: el.scrollHeight }));
          await expect(rows.last()).toBeInViewport();
          expect((await dashboard.boundingBox())!.y).toBe(y);
          await expect(toggle, 'the toggle sticks to the top of the scrolling part').toBeInViewport();
          await expect(nav.getByRole('button', { name: 'Collapse sidebar' })).toBeInViewport();
          await expect(more).toBeInViewport();
          await check(page, w, info, 'sidebar-all-projects-1280', { keepLayout: true });

          await more.click();
          await expect(page).toHaveURL(`${base()}/projects`);
          await settle(page);
          // At 390 px the shell has no sidebar: the Projects tab is the way to every project.
          await page.setViewportSize(PHONE);
          await expect(page.locator('#sidebar-all-projects-list')).toBeHidden();
          await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Projects' }).click();
          await expect(page).toHaveURL(`${base()}/projects`);
          await check(page, w, info, 'sidebar-all-projects-390');
        } finally {
          await page.setViewportSize(DESKTOP);
          for (const p of probes) await page.request.post(`${base()}/api/v1/projects/${p.id}/archive`);
          await setPins(page, before.pinned_projects);
        }
      },
    );

    await step(page, 'at 390 px: the Projects list shows pinned projects first (task 539)', async () => {
      await setPins(page, ['tcl-tv-cleanup', 'sync-music']);
      await page.setViewportSize(PHONE);
      try {
        await page.goto(`${base()}/projects`);
        await settle(page);
        const rows = await page
          .locator('#main [data-row] [data-row-link]')
          .evaluateAll((els) => els.slice(0, 2).map((e) => (e as HTMLElement).innerText.trim()));
        expect(rows).toEqual(['TCL TV cleanup', 'Sync Music']);
        await check(page, w, info, 'pins-projects-390');
      } finally {
        await page.setViewportSize(DESKTOP);
      }
    });

    await step(
      page,
      'simple and expert mode: the switch hides the expert concepts at 1280 and 390 px, links still work (VM-1779)',
      async () => {
        const main = () => page.getByRole('navigation', { name: 'Main' });
        await page.goto(`${base()}/`);
        await settle(page);
        await expect(main().getByRole('link', { name: 'Pipelines', exact: true })).toBeVisible();
        const saved = page.waitForResponse(
          (r) => r.url().endsWith('/api/v1/preferences') && r.request().method() === 'PATCH',
        );
        // VM-2740: the switch is in the menu at the bottom of the sidebar.
        const menuButton = main().getByTestId('sidebar-menu-button');
        const expertItem = main().getByRole('menuitemcheckbox', { name: 'Expert mode' });
        await menuButton.click();
        await expertItem.click();
        expect((await saved).ok()).toBe(true);
        if (!(await expertItem.isVisible())) await menuButton.click();
        await expect(expertItem).toHaveAttribute('aria-checked', 'false');
        await page.keyboard.press('Escape');
        for (const hidden of ['Pipelines', 'Nodes', 'Integrations', 'Inbox', 'Activity · Jobs · History']) {
          await expect(main().getByRole('link', { name: hidden, exact: true })).toHaveCount(0);
        }
        await expect(main().getByRole('link', { name: 'Usage', exact: true })).toBeVisible();
        await check(page, w, info, 'simple-dashboard-1280');

        // A project: Controller, Board, Runs, Settings; no Lanes view; Run now has no mode menu.
        await page.goto(`${base()}/projects/shop/board`);
        await settle(page);
        const tabs = page.getByRole('navigation', { name: 'Project sections' });
        await expect(tabs.getByRole('link', { name: /^Board/ })).toBeVisible();
        await expect(tabs.getByRole('link', { name: /^Workbench/ })).toHaveCount(0);
        await expect(tabs.getByRole('link', { name: /^Automation/ })).toHaveCount(0);
        await expect(page.getByRole('radiogroup', { name: 'View' }).getByRole('radio', { name: 'Lanes' })).toHaveCount(
          0,
        );
        await expect(page.locator('#main button[aria-haspopup="menu"]', { hasText: 'Run now' })).toHaveCount(0);
        await check(page, w, info, 'simple-board-1280');

        // Settings: the short section list and the Basic keys only.
        await page.goto(`${base()}/settings`);
        await settle(page);
        const sections = page.getByRole('navigation', { name: 'Settings sections' });
        await expect(sections.getByRole('button', { name: 'Security' })).toBeVisible();
        await expect(sections.getByRole('button', { name: 'Skills' })).toHaveCount(0);
        await expect(page.getByTestId('settings-simple-note')).toBeVisible();
        await expect(page.getByRole('radiogroup', { name: 'Settings shown' })).toHaveCount(0);

        // Direct links to hidden pages still work.
        await page.goto(`${base()}/pipelines`);
        await settle(page);
        await expect(page).toHaveTitle(/Pipelines/);
        await page.goto(`${base()}/projects/shop/memory`);
        await settle(page);
        await expect(tabs.getByRole('link', { name: /^Memory/ })).toHaveAttribute('aria-current', 'page');

        // Phones: More lists the simple entries and carries the switch; the mode is stored, so a reload keeps it.
        await page.setViewportSize(PHONE);
        try {
          await page.goto(`${base()}/more`);
          await settle(page);
          await expect(page.locator('#main').getByRole('link', { name: 'Usage' })).toBeVisible();
          await expect(page.locator('#main').getByRole('link', { name: 'Pipelines' })).toHaveCount(0);
          await check(page, w, info, 'simple-more-390');
          await page.locator('#main').getByRole('switch', { name: 'Expert mode' }).click();
          await expect(page.locator('#main').getByRole('link', { name: 'Pipelines' })).toBeVisible();
        } finally {
          await page.setViewportSize(DESKTOP);
        }
        await page.reload();
        await settle(page);
        await expect(main().getByRole('link', { name: 'Pipelines', exact: true })).toBeVisible();
        expect((await api<{ ui_mode: string }>(page, '/preferences')).ui_mode).toBe('expert');
      },
    );

    await step(
      page,
      'sidebar marks: working / idle / paused in simple mode, the run mode in expert (VM-2198)',
      async () => {
        const marks = page.getByTestId('sidebar-project-meta');
        await page.goto(`${base()}/`);
        await settle(page);
        await expect(marks.first()).toBeVisible();
        const expert = (await marks.allInnerTexts()).map((t) => t.trim());
        // The seeded projects with a live run show its mode.
        expect(expert.some((t) => /^(dev|test|merge|ctrl|chat)$/.test(t))).toBe(true);
        const r = await page.request.patch(`${base()}/api/v1/preferences`, { data: { ui_mode: 'simple' } });
        expect(r.ok()).toBe(true);
        await page.reload();
        await settle(page);
        await expect(marks.first()).toBeVisible();
        const simple = (await marks.allInnerTexts()).map((t) => t.trim());
        for (const t of simple) expect(t).toMatch(/^(working|idle|paused|done)$/);
        expect(simple).toContain('working');
        await check(page, w, info, 'vm2198-simple-sidebar-1280');
      },
    );
  } finally {
    await setPins(page, before.pinned_projects);
    await page.request.patch(`${base()}/api/v1/preferences`, { data: { ui_mode: 'expert' } });
  }
  expect(w.problems).toEqual([]);
});

test('shell: self-update reload', async ({ page }, info) => {
  test.setTimeout(120_000);
  const w = watch(page);
  const banner = page.getByTestId('update-banner');

  await step(
    page,
    'an idle page reloads once on a new build, keeps route and scroll, no reload loop (VM-343)',
    async () => {
      const real = (await api<{ web_build: string | null }>(page, '/health')).web_build;
      expect(real, 'the built UI names its build id').toMatch(/^[A-Za-z0-9._-]+$/);
      // Every build ships its own service worker (the id is stamped into sw.js).
      const sw = await (await page.request.get(`${base()}/sw.js`)).text();
      expect(sw).toContain(`vibem-shell-\${BUILD}`);
      expect(sw).toContain(`const BUILD = '${real}'`);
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
      await expect(banner).toContainText('VibeMachine was updated');
      await expect(banner.getByRole('button', { name: 'Reload' })).toBeVisible();
      await askForUpdate(page);
      await page.waitForTimeout(1500);
      expect(loads.n).toBe(2);
      await check(page, w, info, 'update-banner-stuck');
    },
  );

  await step(
    page,
    'mid-edit (dialog, composer, a save in flight) the banner shows and the page reloads once the edit ends (VM-343)',
    async () => {
      const real = (await api<{ web_build: string | null }>(page, '/health')).web_build!;
      let served = real;
      await fakeBuild(page, () => served);
      const loads = countLoads(page);

      // 1. An unsaved dialog: ticked a checkbox in the node's Allowed modes dialog.
      const id = (await api<{ items: Item[] }>(page, '/nodes')).items[0]!.id;
      await page.goto(`${base()}/nodes/${id}/settings?section=runtime`);
      await settle(page);
      await page
        .getByTestId('node-settings')
        .locator('[data-key="runtime.allowed_modes"]')
        .getByRole('button', { name: 'Edit Allowed modes' })
        .click();
      const dialog = page.getByRole('dialog');
      await dialog.getByRole('checkbox', { name: 'chat', exact: true }).click(); // research left the node modes (VM-2471)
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
      await page.goto(`${base()}/nodes/${id}/settings?section=runtime`);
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
      await dialog.getByRole('checkbox', { name: 'chat', exact: true }).click(); // research left the node modes (VM-2471)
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
    },
  );
  await step(
    page,
    'unsaved text in an editor on a page and in a task note holds the reload, also without the focus (VM-2682)',
    async () => {
      const real = (await api<{ web_build: string | null }>(page, '/health')).web_build!;
      let served = real;
      await fakeBuild(page, () => served);
      const loads = countLoads(page);
      const task = (await api<{ items: { key: string }[] }>(page, '/projects/shop/tasks?limit=1')).items[0]!;
      const places = [
        { path: '/pipelines/_new', field: page.getByRole('textbox', { name: 'Name', exact: true }) },
        { path: `/projects/shop/tasks/${task.key}`, field: page.getByLabel('Add a note') },
      ];
      for (const [i, { path, field }] of places.entries()) {
        served = real;
        await page.goto(`${base()}${path}`);
        await settle(page);
        const before = loads.n;
        await field.fill('half-typed');
        await field.blur();
        served = `fake-build-page-${i}`;
        await askForUpdate(page);
        await expect(banner).toContainText('reloads by itself when you finish this edit');
        await page.waitForTimeout(2000);
        expect(loads.n).toBe(before);
        await expect(field).toHaveValue('half-typed');
        await Promise.all([page.waitForEvent('load'), field.fill('')]);
        await settle(page);
      }
    },
  );
  // The aborted save logs its failure: expected.
  expect(w.problems.filter((p) => !p.includes('/api/v1/nodes/'))).toEqual([]);
});

test('shell: sortable tables and lists', async ({ page }, info) => {
  test.setTimeout(150_000);
  const w = watch(page);

  await step(
    page,
    'tables sort by a header click, the direction toggles and stays in the URL; status puts live runs first (VM-1015)',
    async () => {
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
      const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${music.id}&limit=50`))
        .items;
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

  const jobRank = (s: string) =>
    s === 'running' ? 0 : s === 'queued' ? 1 : ['failed', 'cancelled'].includes(s) ? 4 : s === 'succeeded' ? 5 : 3;
  const jobStatuses = async (selector: string) =>
    (
      await page
        .locator(selector)
        .evaluateAll((els) => els.filter((e) => e.getClientRects().length).map((e) => e.getAttribute('data-status')!))
    ).map(jobRank);

  await step(
    page,
    'card lists sort too: jobs by status (live first), memory by title; the sort stays in the URL (VM-1129)',
    async () => {
      // Jobs: newest start first by default; Status puts running before queued, failed/cancelled, succeeded last.
      await page.goto(`${base()}/activity/jobs`);
      await settle(page);
      const table = page.locator('table').first();
      await expect(table.getByRole('columnheader', { name: 'Started' })).toHaveAttribute('aria-sort', 'descending');
      await table.getByRole('columnheader', { name: 'Status' }).getByRole('button').click();
      await expect(table.getByRole('columnheader', { name: 'Status' })).toHaveAttribute('aria-sort', 'ascending');
      await expect(page).toHaveURL(/[?&]sort=status(&|$)/);
      const asc = await jobStatuses('tbody tr[data-status]');
      expect(asc.length).toBeGreaterThan(2);
      expect(asc).toEqual([...asc].sort((a, b) => a - b));
      await check(page, w, info, 'vm1129-jobs-by-status');
      await page.reload();
      await settle(page);
      expect(await jobStatuses('tbody tr[data-status]')).toEqual(asc);

      // Memory: a sort row in the More menu (VM-2764); Title sorts A→Z, a second click Z→A; Created brings the default back.
      await page.goto(`${base()}/projects/shop/memory`);
      await settle(page);
      const entries = page.getByRole('region', { name: 'Entries' });
      const bar = entries.getByRole('group', { name: 'Sort by' });
      const openSort = async () => {
        if (!(await bar.isVisible())) await entries.getByRole('button', { name: 'More memory actions' }).click();
      };
      await openSort();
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
      await openSort();
      await bar.getByRole('button', { name: /^Title/ }).click();
      await expect(page).toHaveURL(/[?&]sort=-title(&|$)/);
      await expect.poll(titles).toEqual([...az].reverse());
      await openSort();
      await bar.getByRole('button', { name: 'Created', exact: true }).click();
      await expect(page).not.toHaveURL(/sort=/);
    },
  );

  await step(page, 'at 390 px: the job cards sort by status from the Sort bar (VM-1129)', async () => {
    await page.setViewportSize(PHONE);
    try {
      await page.goto(`${base()}/activity/jobs`);
      await settle(page);
      const bar = page.getByRole('group', { name: 'Sort by' });
      await expect(bar.locator('[data-sort="desc"]', { hasText: 'Started' })).toBeVisible();
      await bar.getByRole('button', { name: 'Status', exact: true }).click();
      await expect(page).toHaveURL(/[?&]sort=status(&|$)/);
      // The URL changes before the cards re-render (live URL updates, VM-1461): poll the order (VM-1467).
      await expect
        .poll(async () => {
          const asc = await jobStatuses('li[data-status]');
          return asc.length > 2 && asc.join() === [...asc].sort((a, b) => a - b).join();
        })
        .toBe(true);
      await check(page, w, info, 'vm1129-jobs-by-status-390');
    } finally {
      await page.setViewportSize(DESKTOP);
    }
  });
  expect(w.problems).toEqual([]);
});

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

test(
  'runs: the flaky-test card — trend, tests with their task, the owner quarantine toggle (VM-1671)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const shop = await api<{ id: string }>(page, '/projects/shop');
    const day = (ago: number) => new Date(Date.now() - ago * 86_400_000).toISOString();
    const flaky = {
      id: '01SEEDFLAKY00000000000001',
      project_id: shop.id,
      file: 'e2e/screens-chat.spec.ts',
      name: 'chat: controller chat status bar and composer',
      occurrences: 4,
      first_seen_at: day(12),
      last_seen_at: day(0),
      runs: [],
      seen: [day(12), day(5), day(1), day(0)],
      last_error: 'Error: bar right below the header',
      task_id: null,
      task_key: null,
      quarantined: false,
      quarantined_by: null,
      quarantined_at: null,
      quarantine_reason: null,
    };
    const patches: unknown[] = [];
    // The seed has no flaky reports: the registry is mocked (GET and the owner's PATCH).
    await page.route(`**/api/v1/projects/${shop.id}/flaky-tests?*`, (r) =>
      r.fulfill({ json: { items: [flaky], next_cursor: null } }),
    );
    await page.route(`**/api/v1/projects/${shop.id}/flaky-tests/${flaky.id}`, async (r) => {
      patches.push(r.request().postDataJSON());
      await r.fulfill({ json: { ...flaky, quarantined: true, quarantined_by: 'owner' } });
    });
    await page.goto(`${base()}/projects/shop/runs`);
    await settle(page);
    const card = page.getByTestId('flaky-tests');
    await expect(card).toContainText('Flaky tests · last 30 days');
    await expect(card).toContainText('4 reports of 1 test');
    await card.click();
    await expect(page.getByTestId('flaky-bar')).toHaveCount(4);
    const row = page.getByTestId('flaky-test');
    await expect(row).toContainText('chat: controller chat status bar and composer');
    await expect(row).toContainText('4 in 30 days · 4 in all');
    await check(page, w, info, 'vm1671-flaky-card');
    await row.getByRole('button', { name: 'Quarantine chat: controller chat status bar and composer' }).click();
    await expect.poll(() => patches).toEqual([{ quarantined: true }]);
  },
);
