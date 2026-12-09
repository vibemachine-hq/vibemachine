/**
 * The Milestones page (one flow, VM-1432/VM-1435). VM-1016: open milestones by share of done tasks (highest first),
 * finished ones always last; "Plan order" (`?sort=order`) brings back the move arrows; "Hide finished" is remembered
 * in this browser across reloads; VM-1129: the sort row with the sort in `?sort=`. VM-1023: each open milestone card
 * shows its pace, tasks left and an expected finish; the "Dependency graph" view (`?view=graph`) marks the blocked chain
 * and the critical path, and a node opens the task on the Board.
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
  expect(text, `${name}: raw placeholder`).not.toMatch(/\bundefined\b|\bNaN\b|\bInfinity\b|\[object Object\]/);
  const dir = join(SHOTS, info.project.name);
  mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: join(dir, `${name}.png`), fullPage: false });
}

test('board: milestones — order, Hide finished, forecast and the dependency graph', async ({ page }, info) => {
  const problems: string[] = [];
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  const tag = info.project.name;
  await test.step('milestones: by progress, finished last, plan order with arrows, Hide finished remembered (VM-1016)', async () => {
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
  });
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await test.step('milestones: forecast on the cards, dependency graph with blocked chain and critical path (VM-1023)', async () => {
    const post = async <T>(path: string, data: unknown): Promise<T> => {
      const r = await page.request.post(`${base()}/api/v1${path}`, { data });
      expect(r.ok(), `POST ${path}: ${r.status()} ${await r.text()}`).toBe(true);
      return (await r.json()) as T;
    };
    type T = { id: string; key: string; version: number };
    const setStatus = async (t: T, status: string) => {
      const r = await page.request.patch(`${base()}/api/v1/tasks/${t.id}`, {
        data: { status, reason: 'set up by the VM-1023 e2e test' },
        headers: { 'if-match': `"${t.version}"` },
      });
      expect(r.ok(), `PATCH ${t.key}: ${r.status()} ${await r.text()}`).toBe(true);
    };
    const project = await post<{ id: string; slug: string }>('/projects', { name: `Milestone graph ${tag}` });
    const m1 = await post<{ id: string }>(`/projects/${project.id}/milestones`, { title: 'Checkout flow' });
    const add = (title: string, depends_on: string[] = []) =>
      post<T>(`/projects/${project.id}/tasks`, { title, status: 'ready', milestone_id: m1.id, depends_on });
    // a (done) → b → c → d: the critical path b → c → d; e (blocked) → f: the blocked chain.
    const a = await add('Payment provider sandbox');
    const b = await add('Cart API', [a.id]);
    const c = await add('Checkout page', [b.id]);
    const d = await add('Order emails', [c.id]);
    const e = await add('Tax rules from finance');
    const f = await add('Invoice PDF', [e.id]);
    await setStatus(a, 'done');
    await setStatus(e, 'blocked');

    await page.goto(`${base()}/projects/${project.slug}/milestones`);
    const forecast = page.getByTestId('milestone-forecast');
    // One task done today: pace 1/14 per day (the milestone's own), 5 left → about 70 days.
    await expect(forecast).toHaveText(/^Pace 0\.07\/day \(14 d\) · 5 left · done ≈ \w{3} \d{1,2}/);
    await shot(page, info, 'milestones1023-forecast');

    await page.getByRole('radio', { name: 'Dependency graph' }).click();
    await expect(page).toHaveURL(/[?&]view=graph/);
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
});
