/**
 * Every M4 screen at both viewports (projects `desktop` 1280 px / `phone` 390 px): renders without page errors,
 * server errors, raw `undefined`/`NaN`/`[object Object]`, or horizontal scrolling; a screenshot of each is saved for
 * review. Plus the key interactions (command palette, task drawer, inbox detail, dialogs) and the empty, error and
 * long-non-ASCII-name states.
 */
import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const SHOTS = process.env.VIBEM_E2E_SHOTS ?? '/var/tmp/VibeMachine-shots/e2e';
const base = () => process.env.VIBEM_E2E_BASE!;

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

/** Waits until the screen settled: no "Loading…" placeholders left. */
async function settle(page: Page): Promise<void> {
  await page.waitForLoadState('domcontentloaded');
  await expect(page.locator('#main, main').first()).toBeVisible();
  await expect(page.getByText('Loading…', { exact: true })).toHaveCount(0);
  await page.waitForTimeout(250);
}

async function check(page: Page, w: Watch, info: TestInfo, name: string): Promise<void> {
  await settle(page);
  const overflow = await page.evaluate(() => {
    const els = [document.documentElement, document.getElementById('main')].filter(Boolean) as HTMLElement[];
    return els.some((e) => e.scrollWidth > e.clientWidth + 1);
  });
  expect(overflow, `${name}: horizontal scrolling`).toBe(false);
  const text = await page.locator('body').innerText();
  expect(text, `${name}: raw placeholder in the page`).not.toMatch(/\bundefined\b|\bNaN\b|\[object Object\]/);
  const dir = join(SHOTS, info.project.name);
  mkdirSync(dir, { recursive: true });
  // The shell scrolls inside #main; when the screen is taller than the viewport, let it grow so the full-page
  // screenshot shows all of it (short screens keep the real layout: the override would shorten the sidebar).
  const tall = await page.evaluate(() => {
    const m = document.getElementById('main');
    return !!m && m.scrollHeight > m.clientHeight + 1;
  });
  if (tall) {
    await page.addStyleTag({
      content: 'html,body,#root{height:auto!important;overflow:visible!important} #main{overflow:visible!important}',
    });
  }
  await page.screenshot({ path: join(dir, `${name}.png`), fullPage: true });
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
  ['project-board', '/projects/shop/board'],
  ['project-milestones', '/projects/shop/milestones'],
  ['project-runs', '/projects/shop/runs'],
  ['project-workbench', '/projects/shop/workbench'],
  ['project-containers-empty', '/projects/shop/containers'],
  ['project-memory', '/projects/shop/memory'],
  ['project-repos', '/projects/shop/repos'],
  ['project-settings', '/projects/shop/settings'],
  ['long-name-board', '/projects/kvartyrna-bukhhalteriia/board'],
  ['long-name-memory', '/projects/kvartyrna-bukhhalteriia/memory'],
  ['nodes', '/nodes'],
  ['accounts', '/accounts'],
  ['jobs', '/jobs'],
  ['settings-general', '/settings'],
  ['settings-secrets', '/settings?section=secrets'],
  ['settings-git', '/settings?section=git'],
  ['search-cyrillic', '/search?q=%D0%BB%D1%96%D1%87%D0%B8%D0%BB%D1%8C%D0%BD%D0%B8%D0%BA'],
  ['search-empty', '/search?q=zzzz-no-such-thing'],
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

test('screen node detail', async ({ page }, info) => {
  const w = watch(page);
  const nodes = await api<{ items: Item[] }>(page, '/nodes');
  await page.goto(`${base()}/nodes/${nodes.items[0]!.id}`);
  await check(page, w, info, 'node-detail');
});

test('interaction: board task drawer', async ({ page }, info) => {
  const w = watch(page);
  await page.goto(`${base()}/projects/shop/board`);
  await settle(page);
  await page.getByText('Cart badge shows stale count after login').first().click();
  await expect(page.locator('[aria-label="Task details"]').first()).toBeVisible();
  await check(page, w, info, 'board-drawer');
});

test('interaction: inbox item with a long Cyrillic question', async ({ page }, info) => {
  const w = watch(page);
  await page.goto(`${base()}/inbox`);
  await settle(page);
  await page.getByText('Як округлювати суми до сплати', { exact: false }).first().click();
  await check(page, w, info, 'inbox-detail');
});

test('interaction: new project dialog', async ({ page }, info) => {
  const w = watch(page);
  await page.goto(`${base()}/projects`);
  await settle(page);
  await page
    .getByRole('button', { name: /new project/i })
    .first()
    .click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await check(page, w, info, 'new-project-dialog');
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

test('interaction: more menu (phone)', async ({ page }, info) => {
  test.skip(info.project.name !== 'phone', 'the More tab is the phone navigation');
  const w = watch(page);
  await page.goto(`${base()}/more`);
  await check(page, w, info, 'more');
});
