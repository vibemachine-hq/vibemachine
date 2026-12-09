/**
 * Task VM-1016: the Milestones page lists open milestones by share of done tasks (highest first), finished ones always
 * last; "Plan order" (`?sort=order`) brings back the move arrows; "Hide finished" hides the finished ones and is
 * remembered in this browser across reloads. VM-1129: the sort row (key, status, …) with the sort in `?sort=`. At
 * 1280 px and 390 px.
 */
import { expect, quiet, test, type Page, type TestInfo } from './fixtures.js';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const SHOTS = process.env.VIBEM_E2E_SHOTS ?? '/var/tmp/VibeMachine-shots/e2e';
const base = () => process.env.VIBEM_E2E_BASE!;
const HIDE_KEY = 'vm-milestones-hide-finished';

async function shot(page: Page, info: TestInfo, name: string): Promise<void> {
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
  await page.screenshot({ path: join(dir, `${name}.png`), fullPage: false });
}

test(
  'milestones: by progress, finished last, plan order with arrows, Hide finished remembered (VM-1016)',
  { tag: '@both' },
  async ({ page }, info) => {
    const problems: string[] = [];
    page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
    const tag = info.project.name;
    const res = await page.request.post(`${base()}/api/v1/projects`, { data: { name: `Milestone order ${tag}` } });
    expect(res.ok(), `create project: ${res.status()}`).toBe(true);
    const project = (await res.json()) as { id: string; slug: string };
    // Four milestones in plan order M1…M4: M1 finished, M2 25 %, M3 75 %, M4 no tasks (served as the list).
    const ms = (n: number, total: number, done: number, status: 'open' | 'done' = 'open') => ({
      id: `01JVM1016MS${String(n).padStart(15, '0')}`,
      version: 1,
      project_id: project.id,
      key: `M${n}`,
      title: `Step ${n} ${status === 'done' ? 'shipped' : 'planned'}`,
      acceptance: [],
      order: n,
      status,
      checked: null,
      progress: { total, done, cancelled: 0, open: total - done },
    });
    await page.route(`**/api/v1/projects/${project.id}/milestones?*`, (route) =>
      route.request().method() === 'GET'
        ? route.fulfill({
            json: { items: [ms(1, 2, 2, 'done'), ms(2, 4, 1), ms(3, 4, 3), ms(4, 0, 0)], next_cursor: null },
          })
        : route.fallback(),
    );
    await page.goto(`${base()}/`);
    await page.evaluate((k) => localStorage.removeItem(k), HIDE_KEY);
    const url = `${base()}/projects/${project.slug}/milestones`;
    const order = () =>
      page
        .getByRole('list', { name: 'Milestones' })
        .locator('article')
        .evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')!.split(' ')[0]));

    await page.goto(url);
    await expect(page.getByRole('list', { name: 'Milestones' }).locator('article')).toHaveCount(4);
    expect(await order()).toEqual(['M3', 'M2', 'M4', 'M1']);
    await expect(page.locator('[data-sort="desc"]', { hasText: 'Progress' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Move M2 up' })).toHaveCount(0);
    await shot(page, info, 'milestones1016-progress');

    // Plan order: the arrows are back and stop at the finished one.
    await page.getByRole('button', { name: 'Plan order', exact: true }).click();
    await expect(page).toHaveURL(/[?&]sort=order/);
    await expect.poll(order).toEqual(['M2', 'M3', 'M4', 'M1']);
    await expect(page.getByRole('button', { name: 'Move M4 down' })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Move M3 up' })).toBeEnabled();
    // VM-1129: Key sorts by number, a second click reverses (finished ones stay last); Progress brings the default back.
    await page.getByRole('button', { name: 'Key', exact: true }).click();
    await expect(page).toHaveURL(/[?&]sort=key(&|$)/);
    await expect.poll(order).toEqual(['M2', 'M3', 'M4', 'M1']);
    await page.getByRole('button', { name: /^Key/ }).click();
    await expect(page).toHaveURL(/[?&]sort=-key(&|$)/);
    await expect.poll(order).toEqual(['M4', 'M3', 'M2', 'M1']);
    // Status (the VM-1015 order): open ones first, the finished one last.
    await page.getByRole('button', { name: 'Status', exact: true }).click();
    await expect(page).toHaveURL(/[?&]sort=status(&|$)/);
    expect((await order()).at(-1)).toBe('M1');
    await shot(page, info, 'milestones1129-status');
    await page.getByRole('button', { name: 'Progress', exact: true }).click();
    await expect(page).not.toHaveURL(/sort=/);
    await expect.poll(order).toEqual(['M3', 'M2', 'M4', 'M1']);

    // Hide finished: gone with a Show link, still hidden after a reload, Show brings it back.
    const hide = page.getByRole('switch', { name: 'Hide finished milestones' });
    await expect(page.getByText('Hide finished (1)')).toBeVisible();
    await hide.click();
    await expect(hide).toHaveAttribute('aria-checked', 'true');
    await expect.poll(order).toEqual(['M3', 'M2', 'M4']);
    await expect(page.getByTestId('milestones-hidden')).toContainText('1 finished milestone hidden');
    await page.reload();
    await expect(page.getByRole('list', { name: 'Milestones' }).locator('article')).toHaveCount(3);
    await expect(hide).toHaveAttribute('aria-checked', 'true');
    await shot(page, info, 'milestones1016-hidden');
    await page.getByTestId('milestones-hidden').getByRole('button', { name: 'Show' }).click();
    await expect.poll(order).toEqual(['M3', 'M2', 'M4', 'M1']);
    await expect(hide).toHaveAttribute('aria-checked', 'false');
    expect(await page.evaluate((k) => localStorage.getItem(k), HIDE_KEY)).toBe('0');
    expect(problems).toEqual([]);
  },
);
