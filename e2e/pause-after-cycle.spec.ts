/**
 * Task VM-945: Pause after cycle in the Pause dropdown of the project header. The menu offers Pause now and Pause after
 * cycle; after cycle the header shows "draining" with what it waits for and Cancel drain, which returns to normal operation.
 * With nothing in flight the project pauses at once (Resume). At 1280 px and 390 px (projects desktop/phone).
 */
import { expect, loadMs, quiet, test, type Page, type TestInfo } from './fixtures.js';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { api, check, openProjectStatus, settle, watch, type Item } from './helpers.js';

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

/** A former test as one step of its flow; the routes it played back end with it (VM-1436). */
async function step(page: Page, title: string, body: () => Promise<void>): Promise<void> {
  await test.step(title, body);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
}

test('project: pause and resume', { tag: '@smoke' }, async ({ page }, info) => {
  test.setTimeout(180_000);
  await step(
    page,
    'pause after cycle: Pause dropdown, draining line with what it waits for and Cancel drain (VM-945, VM-3195)',
    async () => {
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
      // Expert mode asks what happens to fixes (VM-2846).
      const ask = page.getByRole('dialog', { name: 'Pause after cycle' });
      await ask.getByRole('radio', { name: /Fix it before the pause/ }).check();
      await ask.getByRole('button', { name: 'Pause after cycle' }).click();
      await expect(ask).toHaveCount(0);
      // In sight without opening the status details (VM-3195).
      const line = page.getByTestId('draining');
      await expect(line).toContainText('Draining');
      await expect(line).toContainText(`${task.key} in review, waits for a test run`);
      await expect(line).toContainText('fixes of this cycle’s tasks');
      await expect(head).toContainText('draining');
      await shot(page, info, 'vm945-draining');

      // Pause after cycle is not offered twice: the menu cancels the drain instead.
      await head.getByRole('button', { name: 'Pause' }).click();
      await expect(page.getByRole('menuitem', { name: /Pause after cycle/ })).toHaveCount(0);
      await expect(page.getByRole('menuitem', { name: /Cancel drain/ })).toBeVisible();
      await page.keyboard.press('Escape');

      // Cancel: normal operation again.
      await line.getByRole('button', { name: 'Cancel drain' }).click();
      await expect(line).toHaveCount(0);
      await expect(head).not.toContainText('draining');
      await expect(head.getByTestId('project-headline')).not.toHaveAttribute('data-kind', 'draining');

      // Nothing in flight: Pause after cycle pauses at once.
      await post(page, `/tasks/${task.key}/verify`);
      await head.getByRole('button', { name: 'Pause' }).click();
      await page.getByRole('menuitem', { name: /Pause after cycle/ }).click();
      await ask.getByRole('button', { name: 'Pause after cycle' }).click();
      await expect(head.getByRole('button', { name: 'Resume' })).toBeVisible();
      await expect(head).toContainText('paused');
      await shot(page, info, 'vm945-paused-at-once');
      expect(problems).toEqual([]);
    },
  );

  await step(
    page,
    'controller chat works on a paused project (VM-160); the line says what pause stops, Run now stays (VM-939)',
    async () => {
      const w = watch(page);
      expect((await page.request.post(`${base()}/api/v1/projects/sync-music/pause`)).ok()).toBe(true);
      try {
        await page.goto(`${base()}/projects/sync-music/controller`);
        await settle(page);
        const head = page.getByTestId('project-head');
        await expect(head).toContainText('paused');
        // Paused stops only automatic starts: the scheduler line says so, and a start by hand stays offered.
        await openProjectStatus(page);
        await expect(page.locator('#main')).toContainText(
          'automatic runs stopped; manual runs and active runs continue',
        );
        await expect(head.getByRole('button', { name: /^Run now/ }).first()).toBeEnabled();
        await page.screenshot({ path: join(SHOTS, info.project.name, 'vm939-paused-head.png') });
        await page.getByRole('textbox', { name: 'Message' }).fill('What is still open before the release?');
        await page.getByRole('button', { name: 'Send', exact: true }).click();
        // The pause no longer refuses the session; this throwaway master has no connected node, so placement answers.
        await expect(page.getByText(/No node can take the run/)).toBeVisible();
        await expect(page.locator('#main')).not.toContainText(/is paused; resume it/);
        await page.screenshot({ path: join(SHOTS, info.project.name, 'controller-paused.png') });
      } finally {
        await page.request.post(`${base()}/api/v1/projects/sync-music/resume`);
      }
      expect(w.problems).toEqual([]);
    },
  );

  await step(page, 'project header follows a pause/resume made elsewhere without a reload (task 502)', async () => {
    const w = watch(page);
    await page.goto(`${base()}/projects/shop/board`);
    await settle(page);
    const header = page.locator('#main');
    await expect(header.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
    try {
      expect((await page.request.post(`${base()}/api/v1/projects/shop/pause`)).ok(), 'pause').toBe(true);
      await expect(header.getByRole('button', { name: 'Resume', exact: true })).toBeVisible({ timeout: loadMs(5000) });
      expect((await page.request.post(`${base()}/api/v1/projects/shop/resume`)).ok(), 'resume').toBe(true);
      await expect(header.getByRole('button', { name: 'Pause', exact: true })).toBeVisible({ timeout: loadMs(5000) });
    } finally {
      await page.request.post(`${base()}/api/v1/projects/shop/resume`);
    }
    expect(w.problems).toEqual([]);
  });

  await step(page, 'project: runs cannot start banner', async () => {
    const w = watch(page);
    const shop = await api<Item>(page, '/projects/shop');
    const status = await api<{ projects: Record<string, unknown>[] }>(page, '/scheduler');
    await page.route('**/api/v1/scheduler', (r) =>
      r.fulfill({
        json: {
          ...status,
          projects: [
            {
              project_id: shop.id,
              slug: 'shop',
              state: 'waiting',
              reason: 'dev run cannot start: no node can take the run',
              cannot_start: {
                reason:
                  "no node can take the run: pi5-master: run limits above the node's per-run max (cpus 4 CPUs > 3 CPUs, memory 6656 MB > 6014 MB)",
                since: new Date().toISOString(),
              },
            },
          ],
        },
      }),
    );
    await page.goto(`${base()}/projects/shop/board`);
    const line = page.getByTestId('project-headline');
    await expect(line).toHaveAttribute('data-kind', 'blocked');
    await expect(line).toContainText('Runs cannot start: ');
    await openProjectStatus(page);
    const banner = page.getByTestId('project-cannot-start');
    await expect(banner).toBeVisible();
    await expect(banner).toContainText('memory 6656 MB > 6014 MB');
    await check(page, w, info, 'project-cannot-start');
  });

  await step(
    page,
    'project header names the first real blocker and disables Run now: no task, no node, no account (VM-416)',
    async () => {
      const w = watch(page);
      const emptied = (body: Record<string, unknown>) => ({
        ...body,
        items: [],
        ...('counts' in body ? { counts: { open: 0, done: 0, cancelled: 0 } } : { next_cursor: null }),
      });
      const empty = (pattern: RegExp) =>
        page.route(pattern, async (r) => {
          if (r.request().method() !== 'GET') return r.fallback();
          const res = await r.fetch();
          const body = (await res.json()) as Record<string, unknown>;
          await r.fulfill({ response: res, json: emptied(body) });
        });
      // The task list, and the board's own load (`/task-board`, VM-3078).
      const TASKS = /\/api\/v1\/projects\/[^/]+\/(tasks|task-board)(\?.*)?$/;
      const NODES = /\/api\/v1\/nodes(\?.*)?$/;
      const ACCOUNTS = /\/api\/v1\/accounts(\?.*)?$/;
      const line = page.getByTestId('project-blocker-line').filter({ visible: true });
      const runNow = page.getByRole('button', { name: 'Run now' }).filter({ visible: true });
      // One theme since VM-1436: the screen sweeps render both.
      {
        const theme = 'light';
        await empty(TASKS);
        await page.goto(`${base()}/projects/shop/milestones`);
        await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
        await page.reload();
        await settle(page);
        await expect(line).toHaveAttribute('data-kind', 'no_task');
        await expect(line).toContainText('Waiting: no task yet — a run needs one to work on.');
        await expect(page.getByTestId('project-headline')).toHaveCount(0);
        await expect(runNow).toBeDisabled();
        await expect(runNow).toHaveAttribute('title', /^Nothing can start: no task yet/);
        await check(page, w, info, `project-blocker-task-${theme}`);
        await page.unroute(TASKS);
      }
      await empty(NODES);
      await page.goto(`${base()}/projects/shop/milestones`);
      await settle(page);
      await expect(line).toHaveAttribute('data-kind', 'no_node');
      await expect(runNow).toBeDisabled();
      await line.getByRole('button', { name: 'Add node' }).click();
      await expect(page.getByRole('dialog')).toBeVisible();
      await check(page, w, info, 'project-blocker-node');
      await page.unroute(NODES);
      await empty(ACCOUNTS);
      await page.goto(`${base()}/projects/shop/milestones`);
      await settle(page);
      await expect(line).toHaveAttribute('data-kind', 'no_account');
      await expect(line.getByRole('button', { name: 'Add account' })).toBeVisible();
      await page.unroute(ACCOUNTS);
      // Seeded projects are unchanged: the status line and an enabled Run now.
      await page.goto(`${base()}/projects/shop/milestones`);
      await settle(page);
      await expect(line).toHaveCount(0);
      await expect(page.getByTestId('project-headline')).toBeVisible();
      await expect(runNow).toBeEnabled();
      await page.evaluate(() => localStorage.removeItem('vm-theme'));
    },
  );

  await step(
    page,
    'project header: one status line; lane and side-slot lines open on a click and close with the section (VM-737, VM-2756)',
    async () => {
      const w = watch(page);
      const design =
        'design run: no node can take the run: master: design runs not allowed (node setting runtime.allowed_modes); ' +
        'steamdeck: design runs not allowed (node setting runtime.allowed_modes)';
      // The owner's screenshot: one running lane, four idle or waiting ones and a waiting design slot.
      await page.route('**/api/v1/scheduler', async (r) => {
        const res = await r.fetch();
        const body = (await res.json()) as { projects: Record<string, unknown>[] };
        for (const p of body.projects) {
          if (p.slug !== 'sync-music') continue;
          p.state = 'running';
          p.reason = 'dev run running; test waits: dev run PWW3SA running (a test session runs alone)';
          p.streams = [
            { stream: 'A', lane_id: null, state: 'running', reason: 'dev run 4KQ9ZX running' },
            { stream: 'B', lane_id: null, state: 'idle', reason: 'no ready dev task in this lane (open: 1 waiting)' },
            {
              stream: 'H',
              lane_id: null,
              state: 'idle',
              reason: 'no actionable dev task in this lane: VM-425 has open subtasks VM-712 (ready)',
            },
            {
              stream: 'I',
              lane_id: null,
              state: 'waiting',
              reason: 'a test is due (15 tasks in review (threshold 15)): dev waits until it ran',
            },
            { stream: 'J', lane_id: null, state: 'idle', reason: 'no ready dev task in this lane (open: 5 review)' },
          ];
          p.side = [{ mode: 'design', state: 'waiting', reason: design, runs: 0 }];
        }
        await r.fulfill({ response: res, json: body });
      });
      // One theme since VM-1436: the screen sweeps render both.
      {
        const theme = 'light';
        await page.goto(`${base()}/projects/sync-music/board`);
        await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
        await page.reload();
        await settle(page);
        const line = page.getByTestId('project-headline');
        await expect(line).toHaveAttribute('aria-expanded', 'false');
        await expect(page.getByTestId('project-stream-line')).toHaveCount(0);
        await check(page, w, info, `project-scheduler-collapsed-${theme}`);
        // Keyboard: Enter expands; the lines are one line each, the full text in the title.
        await line.focus();
        await page.keyboard.press('Enter');
        await expect(line).toHaveAttribute('aria-expanded', 'true');
        await expect(page.getByTestId('project-stream-line')).toHaveCount(4);
        const designLine = page.locator('[data-testid="project-side-line"][data-mode="design"] button');
        await expect(designLine).toHaveAttribute('title', `Design · waiting: ${design}`);
        const box = await designLine.boundingBox();
        expect(box!.height).toBeLessThan(30);
        await check(page, w, info, `project-scheduler-expanded-${theme}`);
        // A tap wraps the long line to show all of it.
        await designLine.click();
        await expect(designLine).toHaveAttribute('aria-expanded', 'true');
        expect((await designLine.boundingBox())!.height).toBeGreaterThan(box!.height);
        // Another section starts closed, with its full height; a second click closes the details too.
        await page.getByRole('navigation', { name: 'Project sections' }).getByRole('link', { name: /^Runs/ }).click();
        await expect(line).toHaveAttribute('aria-expanded', 'false');
        await line.click();
        await expect(page.getByTestId('project-stream-line')).toHaveCount(4);
        await line.click();
        await expect(page.getByTestId('project-stream-line')).toHaveCount(0);
      }
    },
  );
});
