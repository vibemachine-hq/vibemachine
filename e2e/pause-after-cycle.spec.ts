/**
 * Task VM-945: Pause after cycle in the Pause dropdown of the project header. The menu offers Pause now and Pause after
 * cycle; after cycle the header shows "draining" with what still runs and Cancel, which returns to normal operation.
 * With nothing in flight the project pauses at once (Resume). At 1280 px and 390 px (projects desktop/phone).
 */
import { expect, quiet, test, type Page, type TestInfo } from './fixtures.js';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const SHOTS = process.env.VIBEM_E2E_SHOTS ?? '/var/tmp/VibeMachine-shots/e2e';
const base = () => process.env.VIBEM_E2E_BASE!;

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

async function post<T>(page: Page, path: string, data: object = {}): Promise<T> {
  const res = await page.request.post(`${base()}/api/v1${path}`, { data });
  expect(res.ok(), `POST ${path}: ${res.status()} ${await res.text()}`).toBe(true);
  return (await res.json()) as T;
}

test(
  'pause after cycle: Pause dropdown, draining line with what still runs and Cancel (VM-945)',
  { tag: '@both' },
  async ({ page }, info) => {
    const problems: string[] = [];
    page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
    page.on('console', (m) => m.type() === 'error' && problems.push(`console: ${m.text()}`));
    const { slug } = await post<{ slug: string }>(page, '/projects', {
      name: `Drain ${info.project.name} ${Date.now() % 100000} — Цикл`,
    });
    // A task in review is the cycle's work: the drain waits for its test run.
    const task = await post<{ key: string }>(page, `/projects/${slug}/tasks`, {
      title: 'Ship the drain — длинное название задачи, чтобы проверить перенос строки',
      allow_duplicate: true,
    });
    await post(page, `/tasks/${task.key}/start`);
    await post(page, `/tasks/${task.key}/review`);

    await page.goto(`${base()}/projects/${slug}`);
    const head = page.getByTestId('project-head');
    await head.getByRole('button', { name: 'Pause' }).click();
    const menu = page.getByRole('menu');
    await expect(menu.getByRole('menuitem', { name: /Pause now/ })).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: /Pause after cycle/ })).toBeVisible();
    await shot(page, info, 'vm945-pause-menu');

    await menu.getByRole('menuitem', { name: /Pause after cycle/ }).click();
    const line = page.getByTestId('draining');
    await expect(line).toContainText('Draining');
    await expect(line).toContainText(`${task.key} in review, waits for a test run`);
    await expect(head).toContainText('draining');
    await shot(page, info, 'vm945-draining');

    // Pause after cycle is not offered twice.
    await head.getByRole('button', { name: 'Pause' }).click();
    await expect(page.getByRole('menuitem', { name: /Pause after cycle/ })).toBeDisabled();
    await page.keyboard.press('Escape');

    // Cancel: normal operation again.
    await line.getByRole('button', { name: 'Cancel' }).click();
    await expect(line).toHaveCount(0);
    await expect(head).not.toContainText('draining');
    await expect(head).toContainText('active');

    // Nothing in flight: Pause after cycle pauses at once.
    await post(page, `/tasks/${task.key}/verify`);
    await head.getByRole('button', { name: 'Pause' }).click();
    await page.getByRole('menuitem', { name: /Pause after cycle/ }).click();
    await expect(head.getByRole('button', { name: 'Resume' })).toBeVisible();
    await expect(head).toContainText('paused');
    await shot(page, info, 'vm945-paused-at-once');
    expect(problems).toEqual([]);
  },
);
