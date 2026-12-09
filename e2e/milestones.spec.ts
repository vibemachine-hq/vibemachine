/**
 * Board › Milestones flow (VM-1443, design VM-1426 artboard 05; replaces the VM-1016 card list): 19 milestones as a
 * grouped table — Current (first row, expanded) → Open, work left → Nothing left, check acceptance → Done (collapsed)
 * — under 1,200 px at 1280; a finished milestone is checked from its row and moves to Done; the old Milestones URL
 * lands here. At 1280 px and 390 px.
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

test(
  'milestones: grouped table with the current one first, check acceptance from the row (VM-1443)',
  { tag: '@both' },
  async ({ page }, info) => {
    const problems: string[] = [];
    page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
    const tag = info.project.name;
    const post = async <T>(path: string, data: unknown, headers: Record<string, string> = {}): Promise<T> => {
      const r = await page.request.post(`${base()}/api/v1${path}`, { data, headers });
      expect(r.ok(), `POST ${path}: ${r.status()} ${await r.text()}`).toBe(true);
      return (await r.json()) as T;
    };
    type T = { id: string; key: string; version: number };
    type M = { id: string; key: string; version: number };
    const project = await post<{ id: string; slug: string }>('/projects', { name: `Milestone table ${tag}` });
    const task = async (milestone: M, title: string, done: boolean) => {
      const t = await post<T>(`/projects/${project.id}/tasks`, {
        title,
        status: 'ready',
        milestone_id: milestone.id,
        allow_duplicate: true,
      });
      if (!done) return;
      const r = await page.request.patch(`${base()}/api/v1/tasks/${t.id}`, {
        data: { status: 'done', reason: 'set up by the VM-1443 e2e test' },
        headers: { 'if-match': `"${t.version}"` },
      });
      expect(r.ok(), `PATCH ${t.key}: ${r.status()}`).toBe(true);
    };
    // Plan order M1…M19: M1 done and checked, M2 and M3 nothing left (unchecked), M4 the current one (work left),
    // M5…M19 open without tasks yet.
    const ms: M[] = [];
    for (let n = 1; n <= 19; n++) {
      ms.push(
        await post<M>(`/projects/${project.id}/milestones`, {
          key: `M${n}`,
          title: n === 4 ? 'Checkout and payments' : `Step ${n}`,
          order: n,
          acceptance: [`Step ${n} works end to end`],
        }),
      );
    }
    await task(ms[0]!, 'Catalogue page', true);
    await task(ms[1]!, 'Search box', true);
    await task(ms[2]!, 'Filters panel', true);
    await task(ms[3]!, 'Card payments', true);
    await task(ms[3]!, 'Order emails', false);
    const m1 = (await (await page.request.get(`${base()}/api/v1/projects/${project.id}/milestones?limit=100`)).json())
      .items[0] as M;
    await post(
      `/projects/${project.id}/milestones/${m1.id}/check`,
      { passed: true },
      { 'if-match': `"${m1.version}"` },
    );

    await test.step('the old Milestones URL lands on Board › Milestones; the current milestone is the first row', async () => {
      await page.goto(`${base()}/projects/${project.slug}/milestones`);
      await expect(page).toHaveURL(/\/board\?view=milestones/);
      const table = page.getByRole('region', { name: 'Milestones' });
      const rows = table.locator('article');
      await expect(rows.first()).toHaveAttribute('data-milestone', 'M4');
      await expect(rows.first()).toHaveAttribute('data-current', 'true');
      await expect(rows.first().getByTestId('milestone-expanded')).toContainText('Step 4 works end to end');
      // Current 1 + open 15 + nothing left 2; Done (M1) is collapsed.
      await expect(rows).toHaveCount(18);
      await expect(table.locator('article[data-milestone="M1"]')).toHaveCount(0);
      if (page.viewportSize()!.width >= 1280) {
        const box = (await table.boundingBox())!;
        expect(box.height, '19 milestones fit in under 1,200 px at 1280').toBeLessThan(1200);
      }
      await shot(page, info, 'milestones1443-table');
    });

    await test.step('a milestone with nothing left is checked from its row and moves to Done', async () => {
      const table = page.getByRole('region', { name: 'Milestones' });
      const check = table.getByRole('group', { name: 'Nothing left — check acceptance' });
      const m2 = check.locator('article[data-milestone="M2"]');
      await expect(m2.getByTestId('milestone-status-line')).toHaveText('nothing left · acceptance not checked');
      // On a phone the row's status cell is hidden: Check acceptance… sits in the expanded row there.
      if (page.viewportSize()!.width >= 1280) await m2.getByRole('button', { name: 'Check…' }).click();
      else {
        await m2.getByRole('button', { name: 'Expand M2' }).click();
        await m2.getByRole('button', { name: 'Check acceptance…' }).click();
      }
      const dialog = page.getByRole('dialog', { name: 'Check M2 acceptance' });
      await expect(dialog).toContainText('Step 2 works end to end');
      await dialog.getByLabel('Note (optional)').fill('checked in the e2e test');
      await shot(page, info, 'milestones1443-check');
      await dialog.getByRole('button', { name: 'Record pass' }).click();
      await expect(dialog).toHaveCount(0);
      await expect(check.locator('article')).toHaveCount(1);
      const done = table.getByRole('group', { name: 'Done' });
      await done.getByRole('button', { name: /^Done/ }).click();
      await expect(done.locator('article[data-milestone="M2"]')).toBeVisible();
      await expect(done.locator('article[data-milestone="M2"]').getByTestId('milestone-status-line')).toContainText(
        'done · checked',
      );
    });

    await test.step('search narrows the table; sort by progress turns the drag off', async () => {
      const table = page.getByRole('region', { name: 'Milestones' });
      await page.getByLabel('Search milestones').fill('checkout');
      await expect(table.locator('article')).toHaveCount(1);
      await page.getByLabel('Search milestones').fill('');
      await page.getByRole('radio', { name: 'Progress' }).click();
      await expect(page).toHaveURL(/[?&]msort=progress/);
      await expect(table).not.toContainText('drag to reorder');
      await page.getByRole('radio', { name: 'Plan order' }).click();
      await expect(table).toContainText('drag to reorder');
    });
    expect(problems).toEqual([]);
  },
);
