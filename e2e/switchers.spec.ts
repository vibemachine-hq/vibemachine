/**
 * Segmented switchers and toggles (VM-249, DESIGN §4 `Segmented`): on every screen and dialog that shows one, each
 * visible radio group is as wide as its options — no flex/grid parent stretches it with empty space after the last
 * option — and it never makes the page scroll sideways. Screenshots of every state at 1280 and 390 px go to
 * `$VIBEM_E2E_SHOTS/switchers/<project>/`.
 */
import { expect, quiet, test, type Page, type TestInfo } from './fixtures.js';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const SHOTS = process.env.VIBEM_E2E_SHOTS ?? '/var/tmp/VibeMachine-shots/e2e';
const base = () => process.env.VIBEM_E2E_BASE!;

/** Empty space (px) inside a radio group that its options do not cover; > this = stretched. */
const SLACK = 4;
/** Groups in compact bars, sized to their row rather than to form controls: the chat status bar's "Show" (VM-76). */
const COMPACT = new Set(['Show']);

interface Group {
  label: string;
  empty: number;
  width: number;
  height: number;
  /** Options on one line, each label on one line (the height check applies). */
  oneLine: boolean;
}

/** Every visible radio group with the empty space between its content box and its options. */
async function groups(page: Page): Promise<Group[]> {
  return page.evaluate(() => {
    const out: { label: string; empty: number; width: number; height: number; oneLine: boolean }[] = [];
    for (const g of document.querySelectorAll<HTMLElement>('[role="radiogroup"]')) {
      if (!g.checkVisibility()) continue;
      const radios = [...g.querySelectorAll<HTMLElement>('[role="radio"]')].filter((r) => r.checkVisibility());
      if (!radios.length) continue;
      const box = g.getBoundingClientRect();
      const cs = getComputedStyle(g);
      const inner = {
        left: box.left + parseFloat(cs.borderLeftWidth) + parseFloat(cs.paddingLeft),
        right: box.right - parseFloat(cs.borderRightWidth) - parseFloat(cs.paddingRight),
      };
      const rects = radios.map((r) => r.getBoundingClientRect());
      // Options wrapped onto several lines: the widest line counts.
      const lines = new Map<number, { left: number; right: number }>();
      for (const r of rects) {
        const key = Math.round(r.top);
        const l = lines.get(key);
        lines.set(key, l ? { left: Math.min(l.left, r.left), right: Math.max(l.right, r.right) } : r);
      }
      const used = Math.max(...[...lines.values()].map((l) => l.right - l.left));
      out.push({
        label: g.getAttribute('aria-label') ?? g.id ?? '?',
        empty: Math.round(inner.right - inner.left - used),
        width: Math.round(box.width),
        height: Math.round(box.height),
        oneLine: lines.size === 1 && radios.every((r) => r.getBoundingClientRect().height <= 44.5),
      });
    }
    return out;
  });
}

async function settle(page: Page): Promise<void> {
  await page.waitForLoadState('domcontentloaded');
  await expect(page.locator('#main, main').first()).toBeVisible();
  await quiet(page);
  await expect(page.getByText('Loading…', { exact: true })).toHaveCount(0);
}

/** Checks the groups on screen (at least `min`) and saves a screenshot. */
async function check(page: Page, info: TestInfo, name: string, min = 1): Promise<void> {
  await settle(page);
  // Retried (VM-1126): a group in a section that renders after the page got quiet (a later query) counts too.
  let found: Group[] = [];
  await expect
    .poll(
      async () => {
        found = await groups(page);
        return found.length;
      },
      { message: `${name}: radio groups on screen` },
    )
    .toBeGreaterThanOrEqual(min);
  const dir = join(SHOTS, 'switchers', info.project.name);
  mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: join(dir, `${name}.png`), fullPage: true });
  const stretched = found.filter((g) => g.empty > SLACK).map((g) => `${g.label}: ${g.empty}px empty of ${g.width}px`);
  expect.soft(stretched, `${name}: stretched switchers`).toEqual([]);
  // Same height as the controls beside it (DESIGN §1 sizes): 32 px on desktop, 48 px (44 px targets) on phones.
  const want = info.project.name === 'phone' ? 48 : 32;
  const off = found
    .filter((g) => g.oneLine && !COMPACT.has(g.label) && Math.abs(g.height - want) > 1)
    .map((g) => `${g.label}: ${g.height}px`);
  expect.soft(off, `${name}: switcher height ≠ ${want}px`).toEqual([]);
  // Retried too: a row mid-layout (a chart sizing itself) is wider for a frame; a page that scrolls sideways stays so.
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const els = [document.documentElement, document.getElementById('main')].filter(Boolean) as HTMLElement[];
          return els.some((e) => e.scrollWidth > e.clientWidth + 1);
        }),
      { message: `${name}: horizontal scrolling` },
    )
    .toBe(false);
}

async function api<T>(page: Page, path: string): Promise<T> {
  const res = await page.request.get(`${base()}/api/v1${path}`);
  expect(res.ok(), `GET ${path}`).toBe(true);
  return (await res.json()) as T;
}

const nodeId = async (page: Page) => (await api<{ items: { id: string }[] }>(page, '/nodes')).items[0]!.id;

/** Screens with switchers; `min` = radio groups expected on the seeded screen (0: checked when there). */
const PAGES: [name: string, path: string, min: number][] = [
  ['accounts', '/accounts', 2],
  ['board', '/projects/shop/board', 1],
  ['runs', '/projects/shop/runs', 1],
  ['runbooks', '/projects/tcl-tv-cleanup/runbooks', 1],
  ['project-controller', '/projects/shop/controller', 0],
  ['project-workbench', '/projects/shop/workbench', 0],
  ['settings-general', '/settings', 1],
  ['settings-limits', '/settings?section=limits', 1],
  ['settings-prompts', '/settings?section=prompts', 1],
  ['settings-notifications', '/settings?section=notifications', 1],
  ['settings-preview-dns', '/settings?section=preview', 1],
  ['settings-registry', '/settings?section=registry', 0],
  ['settings-mcp', '/settings?section=mcp', 0],
  ['settings-all-keys', '/settings?section=advanced', 1],
  ['project-settings', '/projects/shop/settings', 1],
  ['project-settings-registry', '/projects/shop/settings?section=registry', 0],
];

for (const [name, path, min] of PAGES) {
  test(`switchers: ${name} (VM-249)`, { tag: '@both' }, async ({ page }, info) => {
    await page.goto(`${base()}${path}`);
    await check(page, info, name, min);
  });
}

test(
  'switchers: board settings, new task and task drawer pause point (VM-249)',
  { tag: '@both' },
  async ({ page }, info) => {
    await page.goto(`${base()}/projects/shop/board`);
    await settle(page);
    // Phones fold the filter row (and the board settings in it) behind "Filters".
    if (info.project.name === 'phone') await page.getByRole('button', { name: /^Filters/ }).click();
    await page.getByRole('button', { name: 'Board', exact: true }).click();
    await check(page, info, 'board-settings', 2);
    await page.keyboard.press('Escape');
    await page.goto(`${base()}/projects/shop/board?new=1`);
    await check(page, info, 'new-task', 1);
    await page.goto(`${base()}/projects/shop/board`);
    await settle(page);
    await page.getByText('Cart badge shows stale count after login').first().click();
    await page.locator('[aria-label="Task details"]').first().getByRole('button', { name: 'Pause after this' }).click();
    await expect(page.getByRole('dialog')).toContainText('The project pauses when');
    await check(page, info, 'pause-point');
  },
);

test(
  'board settings fit the viewport above the tab bar and below the sticky head, also scrolled (VM-615)',
  { tag: '@both' },
  async ({ page }, info) => {
    await page.goto(`${base()}/projects/shop/board`);
    await settle(page);
    if (info.project.name === 'phone') await page.getByRole('button', { name: /^Filters/ }).click();
    await page.getByRole('button', { name: 'Board', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Board settings' });
    await expect(dialog).toBeVisible();
    const fits = async (shot: string, whole = true) => {
      const r = await page.evaluate(() => {
        const box = (el: Element | null) => el?.getBoundingClientRect() ?? null;
        const d = box(document.querySelector('[role="dialog"][aria-label="Board settings"]'))!;
        const head = box(document.querySelector('[data-testid="project-head"]'));
        const nav = [...document.querySelectorAll('nav[aria-label="Main"]')].find(
          (n) => getComputedStyle(n).position === 'fixed' && (n as HTMLElement).checkVisibility(),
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
      });
      expect(r.top, `${shot}: top below the sticky project head`).toBeGreaterThanOrEqual(r.headBottom);
      expect(r.bottom, `${shot}: bottom above the tab bar / screen bottom`).toBeLessThanOrEqual(r.navTop);
      expect(r.left).toBeGreaterThanOrEqual(0);
      expect(r.right).toBeLessThanOrEqual(r.vw);
      // The last line is not cut off: the whole sheet content is visible (no inner scroll needed at this size).
      if (whole) await expect(dialog.getByText('or with its ⋮ menu.')).toBeInViewport({ ratio: 1 });
      const dir = join(SHOTS, 'switchers', info.project.name);
      mkdirSync(dir, { recursive: true });
      await page.screenshot({ path: join(dir, `${shot}.png`) });
    };
    await fits('board-settings-fit');
    // Scroll the page as far as it goes: the settings stay where they are and never slide over the sticky head.
    await page.locator('#main').evaluate((m) => m.scrollTo(0, m.scrollHeight));
    await settle(page);
    await expect(dialog).toBeVisible();
    await fits('board-settings-fit-scrolled');
    if (info.project.name !== 'phone') return;
    // A short phone screen with the page at the top (the scheduler banner pushes the head down): the sheet is capped to
    // the room between the head and the tab bar and scrolls inside.
    await page.locator('#main').evaluate((m) => m.scrollTo(0, 0));
    await page.setViewportSize({ width: 390, height: 520 });
    await settle(page);
    await fits('board-settings-fit-short', false);
  },
);

test('switchers: new chat, add repo, MCP server, memory entry (VM-249)', { tag: '@both' }, async ({ page }, info) => {
  await page.goto(`${base()}/projects/shop/chats`);
  await settle(page);
  await page.getByRole('button', { name: 'New chat' }).first().click();
  await check(page, info, 'new-chat');
  await page.goto(`${base()}/projects/shop/repos`);
  await settle(page);
  await page.getByRole('button', { name: 'Add repo' }).first().click();
  await check(page, info, 'add-repo');
  await page.goto(`${base()}/settings?section=mcp`);
  await settle(page);
  await page.getByRole('button', { name: 'Add server' }).first().click();
  await check(page, info, 'mcp-add-server');
  await page.goto(`${base()}/projects/shop/memory`);
  await settle(page);
  await page.getByRole('button', { name: 'New', exact: true }).first().click();
  await check(page, info, 'memory-new');
});

test('switchers: run page tabs (VM-249)', { tag: '@both' }, async ({ page }, info) => {
  const shop = await api<{ id: string }>(page, '/projects/shop');
  const runs = (await api<{ items: { id: string }[] }>(page, `/runs?project=${shop.id}&limit=5`)).items;
  await page.goto(`${base()}/projects/shop/runs/${runs[0]!.id}?tab=details`);
  await check(page, info, 'run-page');
});

test('switchers: accounts — add account wizard (VM-249)', { tag: '@both' }, async ({ page }, info) => {
  await page.goto(`${base()}/accounts`);
  await settle(page);
  await page.getByRole('button', { name: 'Account', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button').filter({ hasText: 'Paste a setup token' }).click();
  await check(page, info, 'account-add', 0);
});

test(
  'switchers: nodes — add node, remove node, logs, settings, mounts, GPU (VM-249)',
  { tag: '@both' },
  async ({ page }, info) => {
    const id = await nodeId(page);
    await page.goto(`${base()}/nodes`);
    await settle(page);
    await page.getByRole('button', { name: 'Add node' }).first().click();
    await check(page, info, 'add-node');
    await page.keyboard.press('Escape');
    await page.goto(`${base()}/nodes/${id}`);
    await settle(page);
    await page.getByRole('button', { name: 'Remove node…' }).click();
    await check(page, info, 'remove-node', 0);
    await page.keyboard.press('Escape');
    await page.goto(`${base()}/nodes/${id}/system`);
    await check(page, info, 'node-system', 0);
    await page.goto(`${base()}/nodes/${id}/settings`);
    await check(page, info, 'node-settings', 0);
    const card = page.getByTestId('node-settings');
    await card
      .getByRole('navigation', { name: 'Settings sections' })
      .getByRole('button', { name: 'Mounts & env' })
      .click();
    const panel = page.getByTestId('node-mounts');
    await panel.getByRole('button', { name: 'Add mount' }).click();
    await check(page, info, 'node-add-mount');
    await page.keyboard.press('Escape');
    await page.goto(`${base()}/nodes/${id}/devices`);
    await settle(page);
    const devices = page.locator('section', { hasText: 'Devices' }).filter({ hasText: 'backup stick' });
    await devices.getByRole('button', { name: 'Edit NVIDIA GeForce RTX 4060 Ti' }).click();
    await check(page, info, 'node-gpu-share');
  },
);
