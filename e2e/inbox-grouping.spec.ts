/**
 * Task VM-929: the inbox grouped by project, then task, with counts; items without a task in "Not tied to a task",
 * global items under "Platform". The All / Needs me / FYI view, the type chips and the project select filter the
 * list and live in the URL; a deep link (`?item=`) opens the card's groups with the card expanded, and a filter that
 * hides it is lifted with a note. At 1280 px and 390 px (projects desktop/phone).
 */
import { expect, quiet, test, type Page, type TestInfo } from './fixtures.js';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const SHOTS = process.env.VIBEM_E2E_SHOTS ?? '/var/tmp/VibeMachine-shots/e2e';
const base = () => process.env.VIBEM_E2E_BASE!;

async function shot(page: Page, info: TestInfo, name: string, fullPage = false): Promise<void> {
  await quiet(page);
  const overflow = await page.evaluate(() => {
    const els = [document.documentElement, document.getElementById('main')].filter(Boolean) as HTMLElement[];
    return els.some((e) => e.scrollWidth > e.clientWidth + 1);
  });
  expect(overflow, `${name}: horizontal scrolling`).toBe(false);
  const text = await page.locator('body').innerText();
  expect(text, `${name}: raw placeholder`).not.toMatch(/\bundefined\b|\bNaN\b|\[object Object\]/);
  const dir = join(SHOTS, info.project.name);
  mkdirSync(dir, { recursive: true });
  const was = await page.evaluate(() => document.documentElement.className);
  for (const theme of ['dark', 'light'] as const) {
    // The theme class alone (lib/theme.ts): no reload, the page state stays.
    await page.evaluate((t) => {
      document.documentElement.classList.remove('vm-dark', 'vm-light');
      document.documentElement.classList.add(`vm-${t}`);
    }, theme);
    await quiet(page);
    await page.screenshot({ path: join(dir, `${name}-${theme}.png`), fullPage });
  }
  await page.evaluate((c) => (document.documentElement.className = c), was);
}

type Item = { id: string; status: string };

async function post<T>(page: Page, path: string, data?: object): Promise<T> {
  const res = await page.request.post(`${base()}/api/v1${path}`, data ? { data } : {});
  expect(res.ok(), `POST ${path}: ${res.status()} ${await res.text()}`).toBe(true);
  return (await res.json()) as T;
}

test(
  'inbox: grouped by project and task, filters in the URL, deep links open the card (VM-929)',
  { tag: '@both' },
  async ({ page }, info) => {
    test.setTimeout(180_000);
    const problems: string[] = [];
    page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
    page.on('response', (r) => {
      if (r.status() >= 400 && r.url().includes('/api/v1/inbox')) problems.push(`HTTP ${r.status()} ${r.url()}`);
    });
    const tag = info.project.name;
    const shop = await post<{ id: string; slug: string; name: string }>(page, '/projects', {
      name: `Grouped shop ${tag}`,
    });
    const long = await post<{ id: string; slug: string; name: string }>(page, '/projects', {
      name: `Квартирна бухгалтерія та облік комунальних платежів ${tag}`,
    });
    const webhooks = await post<{ key: string }>(page, `/projects/${shop.slug}/tasks`, {
      title: 'Checkout: Stripe webhooks',
      allow_duplicate: true,
    });
    const release = await post<{ key: string }>(page, `/projects/${shop.slug}/tasks`, {
      title: 'Release 2.4 to prod',
      allow_duplicate: true,
    });
    const csv = await post<{ key: string }>(page, `/projects/${long.slug}/tasks`, {
      title: 'Імпорт виписок ПриватБанку (CSV) та автоматичне зіставлення платежів з рахунками постачальників',
      allow_duplicate: true,
    });
    const ask = (project: string, title: string, extra: object = {}) =>
      post<Item>(page, '/inbox', { project_id: project, type: 'question', title, ...extra });
    const urgent = await ask(shop.id, `Which webhook signing secret should checkout use? (${tag})`, {
      options: [
        { key: 'a', label: 'Vault secret per environment' },
        { key: 'b', label: 'One shared secret' },
      ],
      default: 'a',
      urgency: 'urgent',
      blocking: true,
      auto_resolve_after: 38,
      task_ids: [webhooks.key],
    });
    await ask(shop.id, `Retry failed deliveries with backoff or a fixed interval? (${tag})`, {
      options: [
        { key: 'a', label: 'Exponential backoff' },
        { key: 'b', label: 'Fixed retry' },
      ],
      default: 'a',
      task_ids: [webhooks.key],
    });
    // Agent decisions (`vibem assume`, run tokens only): the seeded shop's running run files three on a fresh task.
    const seeded = await (await page.request.get(`${base()}/api/v1/projects/shop`)).json();
    const runs = await (await page.request.get(`${base()}/api/v1/runs?project=shop&status=running`)).json();
    const runId = (runs as { items: { id: string }[] }).items[0]!.id;
    const bot = await post<{ secret: string }>(page, '/tokens', { scope: `run:${runId}`, name: `vm929 ${tag}` });
    const bundled = await post<{ key: string }>(page, '/projects/shop/tasks', {
      title: `Webhook replay store ${tag}`,
      allow_duplicate: true,
    });
    const decisions: Item[] = [];
    for (const t of ['Kept the raw payload for replay', 'Used idempotency keys', 'Logged signatures only as hashes']) {
      const res = await page.request.post(`${base()}/api/v1/tasks/${bundled.key}/assumptions`, {
        headers: { authorization: `Bearer ${bot.secret}` },
        data: { text: `${t} (${tag})` },
      });
      expect(res.ok(), await res.text()).toBe(true);
      const all = await (
        await page.request.get(`${base()}/api/v1/inbox?status=open&type=assumption&project=shop`)
      ).json();
      decisions.push((all as { items: (Item & { title: string })[] }).items.find((i) => i.title.includes(t))!);
    }
    const seededGroup = page.getByTestId('inbox-project').filter({ hasText: (seeded as { name: string }).name });
    await post<Item>(page, '/inbox', {
      project_id: shop.id,
      type: 'proposal',
      title: `Ship 2.4 behind a flag (${tag})`,
      task_ids: [release.key],
    });
    await ask(shop.id, `Cancel the duplicate checkout task? (${tag})`);
    await ask(long.id, `Який формат дати приймати для «Дата операції»? (${tag})`, {
      options: [
        { key: 'a', label: 'Визначати для кожного файлу' },
        { key: 'b', label: 'Лише ДД.ММ.РРРР' },
      ],
      default: 'a',
      task_ids: [csv.key],
    });

    // Grouped: project → task → cards, counts on the heads, the no-task group last.
    await page.goto(`${base()}/inbox`);
    const shopGroup = page.getByTestId('inbox-project').filter({ hasText: shop.name });
    await expect(shopGroup.getByTestId('group-counts')).toContainText('4 need you');
    await expect(shopGroup.getByTestId('group-counts')).not.toContainText('FYI');
    await expect(shopGroup.getByTestId('group-counts')).toContainText('1 urgent');
    await expect(shopGroup.getByTestId('group-counts')).toContainText('1 blocking');
    await expect(shopGroup.getByTestId('group-counts')).toContainText(/auto-answer in 3\d min/);
    const tasks = shopGroup.getByTestId('inbox-task');
    await expect(tasks).toHaveCount(3);
    await expect(tasks.nth(0)).toContainText(webhooks.key);
    await expect(tasks.nth(0).getByTestId('task-counts')).toContainText('2 items');
    await expect(tasks.nth(1)).toContainText(release.key);
    await expect(tasks.nth(2)).toContainText('Not tied to a task');
    await expect(tasks.nth(2)).toContainText(`Cancel the duplicate checkout task? (${tag})`);
    // The most urgent card first.
    await expect(tasks.nth(0).locator('article').first()).toContainText('Which webhook signing secret');
    // The seeded shop's agent decisions on the fresh task: one bundle row.
    const replay = seededGroup.getByTestId('inbox-task').filter({ hasText: bundled.key });
    await expect(replay.getByTestId('task-counts')).toContainText('3 items');
    const bundle = replay.getByTestId('fyi-bundle');
    await expect(bundle).toContainText(`3 agent decisions on ${bundled.key}`);
    await expect(replay.locator('article')).toHaveCount(0);
    await shot(page, info, 'vm929-inbox-grouped');
    await bundle.getByRole('button', { name: 'Show' }).click();
    await expect(replay.locator('article')).toHaveCount(3);
    await bundle.getByRole('button', { name: 'Hide' }).click();
    await expect(replay.locator('article')).toHaveCount(0);

    // A task group collapses and stays closed after a reload.
    await tasks.nth(1).getByRole('button', { expanded: true }).click();
    await expect(tasks.nth(1).locator('article')).toHaveCount(0);
    await page.reload();
    await expect(tasks.nth(1).locator('article')).toHaveCount(0);
    await tasks.nth(1).getByRole('button', { expanded: false }).click();
    await expect(tasks.nth(1).locator('article')).toHaveCount(1);

    // Filters: FYI, a type chip and the project are kept in the URL.
    await page.getByRole('radio', { name: /^FYI/ }).click();
    await expect(page).toHaveURL(/[?&]view=fyi/);
    await expect(shopGroup).toHaveCount(0);
    await expect(replay.locator('article')).toHaveCount(3);
    await page
      .getByRole('group', { name: 'Types' })
      .getByRole('button', { name: /^Agent decisions/ })
      .click();
    await expect(page).toHaveURL(/[?&]type=assumption/);
    await page.getByRole('combobox', { name: 'Project' }).selectOption('shop');
    await expect(page).toHaveURL(/[?&]project=shop(&|$)/);
    // The project joins the type filter, it does not replace it (VM-1410: built on the URL before the type chip).
    await expect(page).toHaveURL(/[?&]type=assumption(&|$)/);
    await expect(page.getByTestId('inbox-project')).toHaveCount(1);
    await expect(replay.locator('article')).toHaveCount(3);
    const line = page.getByRole('group', { name: 'Active filters' });
    await expect(line).toContainText('FYI');
    await expect(line).toContainText('Agent decisions');
    await shot(page, info, 'vm929-inbox-fyi-filtered');
    await page.reload();
    await expect(page.getByRole('radio', { name: /^FYI/ })).toHaveAttribute('aria-checked', 'true');
    await expect(
      page.getByRole('group', { name: 'Types' }).getByRole('button', { name: /^Agent decisions/ }),
    ).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('combobox', { name: 'Project' })).toHaveValue('shop');
    await expect(replay.locator('article')).toHaveCount(3);
    await page.getByRole('combobox', { name: 'Project' }).selectOption(shop.slug);
    await page.getByRole('radio', { name: /^Needs me/ }).click();
    await expect(page).toHaveURL(/[?&]view=needs/);
    await expect(page).not.toHaveURL(/type=assumption/);
    await expect(shopGroup.locator('article')).toHaveCount(4);

    // A deep link (notification, digest) to a card the filters hide: groups open, card expanded, filter lifted.
    await page.goto(`${base()}/inbox?view=needs&project=${shop.slug}&item=${decisions[0]!.id}`);
    await expect(page.getByTestId('filter-lifted')).toBeVisible();
    const expanded = page.getByTestId('inbox-expanded');
    await expect(expanded).toContainText(`Kept the raw payload for replay (${tag})`);
    await expect(expanded).toBeInViewport();
    await shot(page, info, 'vm929-inbox-deep-link-lifted');
    await page.getByRole('button', { name: 'Restore filter' }).click();
    await expect(page.getByTestId('inbox-expanded')).toHaveCount(0);
    await expect(page).toHaveURL(/view=needs/);

    // A deep link to the urgent card: its group opens even if collapsed, the card expanded.
    await page.goto(`${base()}/inbox`);
    await tasks.nth(0).getByRole('button', { expanded: true }).first().click();
    await expect(tasks.nth(0).locator('article')).toHaveCount(0);
    await page.goto(`${base()}/inbox?item=${urgent.id}`);
    await expect(page.getByTestId('inbox-expanded')).toContainText('Which webhook signing secret');
    await expect(page.getByTestId('filter-lifted')).toHaveCount(0);
    await shot(page, info, 'vm929-inbox-deep-link');
    await page.getByRole('button', { name: 'Collapse the card' }).click();
    await expect(page).not.toHaveURL(/item=/);

    // The long Cyrillic project and task.
    await page.goto(`${base()}/inbox?project=${long.slug}`);
    await expect(page.getByTestId('inbox-task')).toContainText(csv.key);
    await shot(page, info, 'vm929-inbox-cyrillic');
    expect(problems).toEqual([]);
  },
);
