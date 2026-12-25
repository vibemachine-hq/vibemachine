/**
 * Board › Milestones flow (VM-1443, design VM-1426 artboard 05; replaces the VM-1016 card list): 19 milestones as a
 * grouped table — Current (first row, expanded) → Open, work left → Nothing left, check acceptance → Done (collapsed)
 * — under 1,200 px at 1280; a finished milestone is checked from its row and moves to Done; the old Milestones URL
 * lands here. VM-1023: each open milestone row shows its pace and an expected finish ("Done by"); the "Dependency
 * graph" button (`?graph=1`) marks the blocked chain and the critical path, and a node opens the task on the Board
 * (folded in from milestone-graph.spec.ts, VM-1435). At 1280 px and 390 px.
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
  'board: milestones — grouped table, check acceptance, forecast and the dependency graph (VM-1443, VM-1023)',
  { tag: '@both' },
  async ({ page }, info) => {
    const problems: string[] = [];
    page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
    const tag = info.project.name;
    const phone = tag === 'phone';
    // Phones keep sort and the graph in the toolbar's ⋮ sheet (VM-1633).
    const sortAndGraph = async () => {
      if (!phone) return;
      await page.getByRole('button', { name: 'Sort and graph' }).click();
      await expect(page.getByRole('dialog', { name: 'Sort and graph' })).toBeVisible();
    };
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
      if (phone) {
        // Phones (VM-1633): one row per milestone, none expanded; View ▾ · search · ⋮ · + in one toolbar row, the
        // first row high on the screen, and the acceptance opens in place.
        await expect(rows.first().getByTestId('milestone-expanded')).toHaveCount(0);
        // The one-time "moved" toast of the old URL sits above the toolbar: dismissed, the page as it stays (VM-1652).
        const movedToast = page.getByRole('status').filter({ hasText: 'Milestones moved to Board' });
        await movedToast.getByRole('button', { name: 'Dismiss' }).click();
        await expect(movedToast).toHaveCount(0);
        const tops = await Promise.all(
          [
            page.getByRole('button', { name: 'View: Milestones' }),
            page.getByLabel('Search milestones'),
            page.getByRole('button', { name: 'Sort and graph' }),
            page.getByRole('button', { name: 'New milestone' }),
          ].map(async (l) => Math.round((await l.boundingBox())!.y)),
        );
        expect(new Set(tops).size, `toolbar on one row: ${tops}`).toBe(1);
        const first = (await rows.first().boundingBox())!;
        expect(first.y, 'first milestone from the top').toBeLessThanOrEqual(160);
        expect(first.height, 'one 64 px row').toBeLessThanOrEqual(66);
        await rows.first().getByRole('button', { name: 'Expand M4' }).click();
      }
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
      await sortAndGraph();
      await page.getByRole('radio', { name: 'Progress' }).click();
      await expect(page).toHaveURL(/[?&]msort=progress/);
      await expect(table).not.toContainText('drag to reorder');
      await sortAndGraph();
      await page.getByRole('radio', { name: 'Plan order' }).click();
      await expect(table).toContainText('drag to reorder');
    });

    await test.step('forecast in the rows, dependency graph with blocked chain and critical path (VM-1023)', async () => {
      const setStatus = async (t: T, status: string) => {
        const r = await page.request.patch(`${base()}/api/v1/tasks/${t.id}`, {
          data: { status, reason: 'set up by the VM-1023 e2e test' },
          headers: { 'if-match': `"${t.version}"` },
        });
        expect(r.ok(), `PATCH ${t.key}: ${r.status()} ${await r.text()}`).toBe(true);
      };
      const graphProject = await post<{ id: string; slug: string }>('/projects', { name: `Milestone graph ${tag}` });
      const flow = await post<{ id: string }>(`/projects/${graphProject.id}/milestones`, { title: 'Checkout flow' });
      const add = (title: string, depends_on: string[] = []) =>
        post<T>(`/projects/${graphProject.id}/tasks`, { title, status: 'ready', milestone_id: flow.id, depends_on });
      // a (done) → b → c → d: the critical path b → c → d; e (blocked) → f: the blocked chain.
      const a = await add('Payment provider sandbox');
      const b = await add('Cart API', [a.id]);
      const c = await add('Checkout page', [b.id]);
      const d = await add('Order emails', [c.id]);
      const e = await add('Tax rules from finance');
      const f = await add('Invoice PDF', [e.id]);
      await setStatus(a, 'done');
      await setStatus(e, 'blocked');

      await page.goto(`${base()}/projects/${graphProject.slug}/milestones`);
      // One task done today: pace 1/14 per day (the milestone's own), 5 left → about 70 days, a range of dates.
      const row = page.getByRole('region', { name: 'Milestones' }).locator('article').first();
      await expect(row.getByTestId('milestone-status-line')).toContainText('pace 0.07/day');
      // "≈ 3–20 Mar", "≈ 29 Jan 2027 – May 2027" or "≈ Jun 2027 – …" (VM-2538), depending on today.
      await expect(row.getByTestId('milestone-eta')).toHaveText(/^≈ (\d{1,2}(–\d{1,2})? )?[A-Z][a-z]{2}/);
      await shot(page, info, 'milestones1023-forecast');

      await sortAndGraph();
      await page.getByRole('button', { name: 'Dependency graph' }).click();
      await expect(page).toHaveURL(/[?&]graph=1/);
      const graph = page.getByRole('region', { name: 'Dependency graph' });
      const node = (t: T) => graph.getByRole('link', { name: new RegExp(`^${t.key} `) });
      // The done task is hidden until "Show done".
      await expect(node(b)).toBeVisible();
      await expect(node(a)).toHaveCount(0);
      for (const t of [b, c, d]) await expect(node(t)).toHaveAttribute('data-critical', 'true');
      for (const t of [e, f]) await expect(node(t)).toHaveAttribute('data-blocked', 'true');
      await expect(node(f)).toHaveAccessibleName(/blocked chain/);
      // Told apart by shape, not only colour (VM-1185): the blocked chain is dashed, the critical path solid.
      for (const t of [e, f]) await expect(node(t)).toHaveClass(/border-dashed/);
      for (const t of [b, c, d]) await expect(node(t)).not.toHaveClass(/border-dashed/);
      // A straight edge has a zero-height box, which Playwright calls hidden: count the dashed edges instead.
      await expect(graph.locator('path[data-edge][stroke-dasharray]')).toHaveCount(1);
      await expect(graph.getByTestId('graph-summary')).toHaveText(
        '5 tasks · critical path 3 tasks · 2 in blocked chains',
      );
      await expect(graph.locator('path[data-edge]')).toHaveCount(3);
      await shot(page, info, 'milestones1023-graph');

      await graph.getByRole('switch', { name: 'Show done tasks' }).click();
      await expect(node(a)).toBeVisible();
      await expect(graph.locator('path[data-edge]')).toHaveCount(4);

      await node(d).click();
      await expect(page).toHaveURL(new RegExp(`/board\\?task=${d.key}`));
      await expect(page.locator('[aria-label="Task details"]').first()).toContainText('Order emails');
    });
    expect(problems).toEqual([]);
  },
);
