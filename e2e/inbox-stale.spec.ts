/**
 * Task VM-934: stale inbox items. A question whose task is done is marked stale by the inbox sweep: a dashed card
 * with a "stale" pill and the reason, and the header shows "1 stale · Clear"; Clear resolves it with a note. The
 * project is set to `inbox.stale: mark` so nothing resolves itself during the test. At 1280 px and 390 px.
 */
import { expect, loadMs, quiet, test, type Page, type TestInfo } from './fixtures.js';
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

type Item = { id: string; status: string; stale_reason?: string | null };

async function post<T>(page: Page, path: string, data?: object): Promise<T> {
  const res = await page.request.post(`${base()}/api/v1${path}`, data ? { data } : {});
  expect(res.ok(), `POST ${path}: ${res.status()} ${await res.text()}`).toBe(true);
  return (await res.json()) as T;
}
const get = async (page: Page, id: string) =>
  (await (await page.request.get(`${base()}/api/v1/inbox/${id}`)).json()) as Item;

test('inbox: stale items are marked and cleared with one click (VM-934)', { tag: '@both' }, async ({ page }, info) => {
  // The sweep runs every minute.
  test.setTimeout(240_000);
  const problems: string[] = [];
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('response', (r) => {
    if (r.status() >= 400 && r.url().includes('/api/v1/inbox')) problems.push(`HTTP ${r.status()} ${r.url()}`);
  });
  const tag = info.project.name;
  const project = await post<{ id: string; slug: string }>(page, '/projects', { name: `Stale shop ${tag}` });
  const cfg = await page.request.patch(`${base()}/api/v1/projects/${project.slug}/config`, {
    data: { inbox: { stale: 'mark' } },
  });
  expect(cfg.ok()).toBe(true);
  const task = await post<{ key: string }>(page, `/projects/${project.slug}/tasks`, {
    title: `Checkout ${tag}`,
    allow_duplicate: true,
  });
  const q = await post<Item>(page, '/inbox', {
    project_id: project.id,
    type: 'question',
    title: `Card or invoice first? (${tag})`,
    options: [
      { key: 'a', label: 'Card' },
      { key: 'b', label: 'Invoice' },
    ],
    task_ids: [task.key],
  });
  const cancel = await page.request.post(`${base()}/api/v1/tasks/${task.key}/cancel`, { data: { note: 'dropped' } });
  expect(cancel.ok(), await cancel.text()).toBe(true);
  await expect
    .poll(async () => (await get(page, q.id)).stale_reason, { timeout: loadMs(150_000), intervals: [5_000] })
    .toBe(`${task.key} is cancelled`);

  await page.goto(`${base()}/inbox?project=${project.id}`);
  await expect(page.getByTestId('stale-pill')).toContainText('1 stale');
  const card = page.locator('article').filter({ hasText: `Card or invoice first? (${tag})` });
  await expect(card.getByTestId('stale-reason')).toHaveText(`Stale: ${task.key} is cancelled`);
  await shot(page, info, 'inbox-stale');
  await page.getByTestId('stale-pill').getByRole('button', { name: 'Clear' }).click();
  await expect.poll(async () => (await get(page, q.id)).status).toBe('resolved');
  await expect(page.getByTestId('stale-pill')).toHaveCount(0);
  await expect(card).toHaveCount(0);
  await shot(page, info, 'inbox-stale-cleared');
  expect(problems).toEqual([]);
});
