/**
 * Task VM-1017: the Board's task drawer resizes by dragging its left edge (desktop; the width is remembered across
 * reloads), and "Open in a separate window" opens the standalone task page `/projects/<slug>/tasks/<KEY>` with the
 * same content; deep links to it work and lead back to the board. At 1280 px and 390 px.
 */
import { expect, quiet, test, type Page, type TestInfo } from './fixtures.js';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const SHOTS = process.env.VIBEM_E2E_SHOTS ?? '/var/tmp/VibeMachine-shots/e2e';
const base = () => process.env.VIBEM_E2E_BASE!;
const WIDTH_KEY = 'vm-task-drawer-width';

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
  'task drawer resizes and remembers its width; the task opens in its own page and window (VM-1017)',
  { tag: '@both' },
  async ({ page }, info) => {
    const problems: string[] = [];
    page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
    const phone = info.project.name === 'phone';
    // A task of its own, so the content is known.
    const res = await page.request.post(`${base()}/api/v1/projects/shop/tasks`, {
      data: {
        title: `Standalone task page ${info.project.name}`,
        description: 'Shown in the drawer and on its own page.',
        acceptance: ['Opens in a separate window'],
        allow_duplicate: true,
      },
    });
    expect(res.ok(), `create task: ${res.status()}`).toBe(true);
    const task = (await res.json()) as { key: string; title: string };
    await page.goto(`${base()}/`);
    await page.evaluate((k) => localStorage.removeItem(k), WIDTH_KEY);

    await page.goto(`${base()}/projects/shop/board?task=${task.key}`);
    const drawer = page.getByRole('complementary', { name: 'Task details' });
    await expect(drawer).toContainText(task.title);
    if (!phone) {
      // Drag the left edge 200 px to the left: 380 → 580 px, kept after a reload.
      const before = (await drawer.boundingBox())!;
      expect(Math.round(before.width)).toBe(380);
      const edge = (await page.getByRole('separator', { name: 'Resize task panel' }).boundingBox())!;
      await page.mouse.move(edge.x + edge.width / 2, edge.y + edge.height / 2);
      await page.mouse.down();
      await page.mouse.move(edge.x + edge.width / 2 - 100, edge.y + edge.height / 2, { steps: 4 });
      await page.mouse.move(edge.x + edge.width / 2 - 200, edge.y + edge.height / 2, { steps: 4 });
      await page.mouse.up();
      await expect.poll(async () => Math.round((await drawer.boundingBox())!.width)).toBeGreaterThan(560);
      const wide = Math.round((await drawer.boundingBox())!.width);
      await shot(page, info, 'task1017-drawer-wide');
      await page.reload();
      await expect(drawer).toContainText(task.title);
      expect(Math.round((await drawer.boundingBox())!.width)).toBe(wide);
      // The keyboard works too: Home goes back to the default width.
      await page.getByRole('separator', { name: 'Resize task panel' }).focus();
      await page.keyboard.press('Home');
      await expect.poll(async () => Math.round((await drawer.boundingBox())!.width)).toBe(380);
    } else {
      await expect(page.getByRole('separator', { name: 'Resize task panel' })).toBeHidden();
    }

    // Open in a separate window: the standalone page with the same content.
    const [popup] = await Promise.all([
      page.context().waitForEvent('page'),
      drawer.getByRole('link', { name: 'Open in a separate window' }).click(),
    ]);
    await popup.waitForLoadState();
    expect(new URL(popup.url()).pathname).toBe(`/projects/shop/tasks/${task.key}`);
    const own = popup.getByRole('article', { name: 'Task page' });
    await expect(own).toContainText(task.title);
    await expect(own).toContainText('Shown in the drawer and on its own page.');
    await expect(own).toContainText('Opens in a separate window');
    await popup.close();

    // Deep link: the Board tab is current; Board ← goes back with the drawer open.
    await page.goto(`${base()}/projects/shop/tasks/${task.key}`);
    const article = page.getByRole('article', { name: 'Task page' });
    await expect(article).toContainText(task.title);
    await expect(
      page.getByRole('navigation', { name: 'Project sections', exact: true }).getByRole('link', { name: /^Board/ }),
    ).toHaveAttribute('aria-current', 'page');
    await expect(page).toHaveTitle(new RegExp(task.key));
    await shot(page, info, 'task1017-page');
    await article.getByRole('link', { name: 'Board' }).click();
    await expect(page).toHaveURL(new RegExp(`/projects/shop/board\\?task=${task.key}$`));
    await expect(drawer).toContainText(task.title);
    await page.goto(`${base()}/projects/shop/tasks/NOPE-404`);
    await expect(page.getByText('Task not found')).toBeVisible();
    await page.evaluate((k) => localStorage.removeItem(k), WIDTH_KEY);
    expect(problems).toEqual([]);
  },
);
