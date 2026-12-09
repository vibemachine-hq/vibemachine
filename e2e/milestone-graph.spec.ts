/**
 * Task VM-1023: each open milestone row shows its pace and an expected finish date range ("Done by", VM-1443); the
 * "Dependency graph" button (`?graph=1`) draws tasks and their depends_on arrows, marks the blocked chain (a blocked
 * task and what waits on it) and the critical path (the longest chain of unfinished tasks), and a node opens the task
 * on the Board. At 1280 px and 390 px (the graph scrolls inside its own box, never the page).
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
  expect(text, `${name}: raw placeholder`).not.toMatch(/\bundefined\b|\bNaN\b|\bInfinity\b|\[object Object\]/);
  const dir = join(SHOTS, info.project.name);
  mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: join(dir, `${name}.png`), fullPage: false });
}

test(
  'milestones: forecast in the rows, dependency graph with blocked chain and critical path (VM-1023)',
  { tag: '@both' },
  async ({ page }, info) => {
    const problems: string[] = [];
    page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
    const tag = info.project.name;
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
    // One task done today: pace 1/14 per day (the milestone's own), 5 left → about 70 days, a range of dates.
    const row = page.getByRole('region', { name: 'Milestones' }).locator('article').first();
    await expect(row.getByTestId('milestone-status-line')).toContainText('pace 0.07/day');
    await expect(row.getByTestId('milestone-eta')).toHaveText(/^≈ \w{3} \d{1,2}/);
    await shot(page, info, 'milestones1023-forecast');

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
    expect(problems).toEqual([]);
  },
);
