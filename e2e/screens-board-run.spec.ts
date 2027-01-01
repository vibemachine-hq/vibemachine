/**
 * The board-run area (split from screens.spec.ts, VM-1428): one test per user flow, its former checks as steps
 * (VM-1435). Desktop only: the screens at both widths are the screen sweep's (helpers STATIC list).
 */
import { expect, loadMs, quiet, test, type Locator, type Page } from './fixtures.js';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { NODE_RUN_MODES } from '../packages/shared/src/schemas/node-settings-meta.js';
import {
  accountAction,
  watch,
  openProjectStatus,
  settle,
  check,
  api,
  LIVE_SHOP_RUN,
  SHOTS,
  base,
  type Item,
  freshNode,
  boardAnswer,
  changeBoard,
} from './helpers.js';

/** Opens a folded row of the task drawer or page (VM-2755: fields, runs, attachments… are closed at every width). */
async function openFold(drawer: Locator, title: string): Promise<void> {
  const fold = drawer.locator(`details[data-fold="${title}"]`);
  if ((await fold.getAttribute('open')) === null) await fold.locator('summary').click();
}

/**
 * One step of a flow, isolated as a test of its own was: the routes it stubs end with it, and the next step starts
 * with this browser's storage cleared (theme, remembered widths and toggles) at the desktop viewport.
 */
async function step(page: Page, title: string, body: () => Promise<void>): Promise<void> {
  await test.step(title, body);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await page.evaluate(() => (localStorage.clear(), sessionStorage.clear())).catch(() => undefined);
  await page.setViewportSize({ width: 1280, height: 860 });
}

/**
 * A made-up task list for a project: the list API and the board's own load (`/task-board`, VM-3078) both answer it,
 * always in full.
 */
async function mockTasks(page: Page, projectId: string, tasks: Record<string, unknown>[]): Promise<void> {
  await page.route(`**/api/v1/projects/${projectId}/tasks?*`, (r) =>
    r.request().method() === 'GET' ? r.fulfill({ json: { items: tasks, next_cursor: null } }) : r.fallback(),
  );
  await page.route(`**/api/v1/projects/${projectId}/task-board*`, (r) => r.fulfill({ json: boardAnswer(tasks) }));
}

test(
  'run: run page tabs, log, artifacts, background tasks and Take over',
  { tag: '@smoke' },
  async ({ page }, info) => {
    test.setTimeout(300_000);
    const w = watch(page);
    await step(
      page,
      'screen run log: failed run opens on it, running and finished timelines, runs list expander (VM-55)',
      async () => {
        type R = Item & { mode: string; status: string };
        const runsOf = async (slug: string) => {
          const p = await api<Item>(page, `/projects/${slug}`);
          return (await api<{ items: R[] }>(page, `/runs?project=${p.id}&limit=50`)).items;
        };
        const long = 'kvartyrna-bukhhalteriia';
        const failed = (await runsOf(long)).find((r) => r.mode === 'dev' && r.status === 'failed')!;
        // A failed run opens on the Log tab: the step it failed at, the git output (open) and the fix hint.
        await page.goto(`${base()}/projects/${long}/runs/${failed.id}`);
        await expect(page.getByRole('radio', { name: 'Log' })).toHaveAttribute('aria-checked', 'true');
        const ws = page.locator('[data-step="workspace"][data-state="failed"]');
        await expect(ws).toBeVisible();
        await expect(ws.getByText("fatal: transport 'file' not allowed")).toBeVisible();
        await expect(ws.getByText(/Check the repo remotes/)).toBeVisible();
        // Commands in the hint are mono code, never raw backticks (VM-369).
        await expect(ws.locator('code', { hasText: 'vibem repo ls' })).toBeVisible();
        expect(await ws.innerText()).not.toContain('`');
        await expect(page.locator('a', { hasText: /Імпорт показників лічильників/ })).toBeVisible();
        await check(page, w, info, 'run-log-failed');
        // Download as text.
        const [download] = await Promise.all([
          page.waitForEvent('download'),
          page.getByRole('button', { name: 'Download' }).click(),
        ]);
        expect(download.suggestedFilename()).toMatch(/^run-.+-log\.txt$/);

        const running = (await runsOf('shop')).find((r) => r.status === 'running')!;
        expect(running, LIVE_SHOP_RUN).toBeTruthy();
        await page.goto(`${base()}/projects/shop/runs/${running.id}?tab=log`);
        await expect(page.locator('[data-step="container"][data-state="ok"]')).toBeVisible();
        await expect(page.locator('[data-step="session"]')).toBeVisible();
        await check(page, w, info, 'run-log-running');

        let done: R | undefined;
        for (const r of (await runsOf('sync-music')).filter((x) => x.status === 'succeeded')) {
          if ((await api<{ items: unknown[] }>(page, `/runs/${r.id}/log`)).items.length > 0) done = r;
        }
        expect(done, 'seeded finished run with a system log').toBeTruthy();
        await page.goto(`${base()}/projects/sync-music/runs/${done!.id}?tab=log`);
        await expect(page.locator('[data-step="merge"][data-state="warn"]')).toBeVisible();
        await expect(page.locator('[data-step="push"][data-state="ok"]')).toContainText(/\d+(\.\d)? s/);
        await check(page, w, info, 'run-log-succeeded');

        // The runs list: failed runs expand to the failed step.
        await page.goto(`${base()}/projects/${long}/runs`);
        await page.getByRole('button', { name: 'Why the run failed' }).first().click();
        await expect(page.getByText('Workspace failed').first()).toBeVisible();
        await expect(page.getByRole('link', { name: 'Open the run log' }).first()).toBeVisible();
        const why = page.getByText('Workspace failed').first().locator('xpath=../..');
        await expect(why.locator('code', { hasText: 'vibem repo ls' })).toBeVisible();
        expect(await why.innerText()).not.toContain('`');
        await check(page, w, info, 'runs-failed-expander');
      },
    );
    await step(
      page,
      'runs tab: the Failures fold lists the open failures, done ones on request (VM-2828)',
      async () => {
        for (const width of [1280, 390]) {
          await page.setViewportSize({ width, height: width === 390 ? 844 : 860 });
          await page.goto(`${base()}/projects/shop/runs`);
          await page.getByTestId('failures').click();
          const rows = page.getByTestId('failure');
          await expect(rows).toHaveCount(2);
          const held = rows.filter({ hasText: 'agent exited with code 1' });
          await expect(held).toContainText('seen 3 times');
          await expect(held.locator('a[data-entity="run"]')).toHaveCount(1);
          await expect(held.locator('a[data-entity="task"]')).toHaveText('SHO-1');
          await expect(held.getByRole('button', { name: 'Send to the controller' })).toBeEnabled();
          await check(page, w, info, `runs-failures-${width}`);
          await page.getByRole('radiogroup', { name: 'Failures' }).getByRole('radio', { name: 'Done' }).click();
          await expect(rows).toHaveCount(1);
          await expect(rows).toContainText('Flaky under load; started again once and passed.');
        }
      },
    );
    await step(
      page,
      'runs tab in simple mode: what each run worked on, no analytics or accounting, at 1280 and 390 px; expert unchanged (VM-2200)',
      async () => {
        const setMode = async (ui_mode: 'simple' | 'expert') => {
          const r = await page.request.patch(`${base()}/api/v1/preferences`, { data: { ui_mode } });
          expect(r.ok(), `ui_mode ${ui_mode}: ${r.status()}`).toBe(true);
        };
        const expectShown = async (shown: boolean, loc: ReturnType<Page['locator']>, what: string) => {
          if (shown) await expect(loc.first(), what).toBeAttached();
          else await expect(loc, what).toHaveCount(0);
        };
        try {
          for (const mode of ['simple', 'expert'] as const) {
            await setMode(mode);
            const expert = mode === 'expert';
            for (const width of [1280, 390]) {
              await page.setViewportSize({ width, height: width === 390 ? 844 : 860 });
              const tag = `${mode}-${width}`;
              await page.goto(`${base()}/projects/shop/runs`);
              await settle(page);
              const main = page.locator('#main');
              // The live dev run names its task in both modes (key + title, a link to the task).
              const task = main.getByTestId('run-task').filter({ hasText: 'SHO-1' }).filter({ visible: true });
              await expect(task.first(), `task title ${tag}`).toContainText('Checkout: apply VAT per country');
              await expect(task.first().getByRole('link')).toHaveAttribute(
                'href',
                /\/projects\/shop\/board\?task=SHO-1/,
              );
              await expectShown(expert, main.getByTestId('cycle-metrics'), `Work cycle ${tag}`);
              await expectShown(expert, main.getByTestId('model-scorecard'), `Models ${tag}`);
              await expectShown(expert, main.getByTestId('flaky-tests'), `Flaky tests ${tag}`);
              await expectShown(expert, main.getByTestId('failures'), `Failures ${tag}`);
              if (width === 1280) {
                await expectShown(expert, main.getByRole('combobox', { name: 'Mode' }), `mode filter ${tag}`);
                for (const col of ['Node · account', 'Model', 'Tasks', 'Tokens', 'Cost']) {
                  await expectShown(
                    expert,
                    main.getByRole('columnheader', { name: col, exact: true }),
                    `${col} ${tag}`,
                  );
                }
                for (const col of ['Run', 'Status', 'Started', 'Duration']) {
                  await expect(main.getByRole('columnheader', { name: col, exact: true })).toBeVisible();
                }
              } else {
                // The phone card: no model · node · account line (the seeded live run is on pi5-master).
                const card = main
                  .locator('li')
                  .filter({ has: page.getByTestId('run-task').filter({ hasText: 'SHO-1' }) });
                await expectShown(expert, card.getByText(/claude-|pi5-master/), `model · node line ${tag}`);
                await page.getByRole('button', { name: 'Filters' }).click();
                const sheet = page.getByRole('dialog', { name: 'Run filters' });
                await expectShown(expert, sheet.getByRole('button', { name: 'All modes' }), `mode filter ${tag}`);
                await page.keyboard.press('Escape');
              }
              await expect(
                main
                  .getByText(expert ? 'dev' : 'Build', { exact: true })
                  .filter({ visible: true })
                  .first(),
              ).toBeVisible();
              await check(page, w, info, `runs2200-${tag}`);
            }
          }
        } finally {
          await setMode('expert');
          await page.setViewportSize({ width: 1280, height: 860 });
        }
      },
    );
    await step(
      page,
      'run page in simple mode: task heading, no Terminal / Take over / Log / Branches, facts behind More, lean transcript; expert unchanged (VM-2201)',
      async () => {
        type R = Item & { mode: string; status: string; session_ref?: string | null };
        const runsOf = async (slug: string) => {
          const p = await api<Item>(page, `/projects/${slug}`);
          return (await api<{ items: R[] }>(page, `/runs?project=${p.id}&limit=50`)).items;
        };
        const liveRun = (await runsOf('shop')).find(
          (r) => r.status === 'running' && r.mode === 'dev' && Boolean(r.session_ref),
        )!;
        expect(liveRun, LIVE_SHOP_RUN).toBeTruthy();
        const endedRun = (await runsOf('sync-music')).find((r) => r.status === 'succeeded' && r.mode === 'dev')!;
        expect(endedRun, 'seeded succeeded sync-music dev run').toBeTruthy();
        const setMode = async (ui_mode: 'simple' | 'expert') => {
          const r = await page.request.patch(`${base()}/api/v1/preferences`, { data: { ui_mode } });
          expect(r.ok(), `ui_mode ${ui_mode}: ${r.status()}`).toBe(true);
        };
        const expectShown = async (shown: boolean, loc: ReturnType<Page['locator']>, what: string) => {
          if (shown) await expect(loc.first(), what).toBeAttached();
          else await expect(loc, what).toHaveCount(0);
        };
        try {
          for (const mode of ['simple', 'expert'] as const) {
            await setMode(mode);
            const expert = mode === 'expert';
            for (const width of [1280, 390]) {
              await page.setViewportSize({ width, height: width === 390 ? 844 : 860 });
              for (const [kind, slug, run] of [
                ['live', 'shop', liveRun],
                ['ended', 'sync-music', endedRun],
              ] as const) {
                const tag = `${kind}-${mode}-${width}`;
                const isLive = kind === 'live';
                await page.goto(`${base()}/projects/${slug}/runs/${run.id}`);
                await settle(page);
                const main = page.locator('#main');
                // The page is there before any "absent" check.
                const tabs = main.getByRole('radiogroup', { name: 'Run view' });
                await expect(tabs.getByRole('radio', { name: 'Transcript' })).toBeVisible();
                // Header: both modes lead with the task (key + title, VM-2743); the plain mode word.
                await expect(main.getByTestId('run-task-heading'), `task heading ${tag}`).toBeVisible();
                await expect(main.getByText(expert ? 'dev' : 'Build', { exact: true }).first()).toBeAttached();
                if (isLive) {
                  await expectShown(expert, main.getByRole('link', { name: 'Terminal' }), `Terminal ${tag}`);
                  await expectShown(expert, main.getByRole('button', { name: 'Take over' }), `Take over ${tag}`);
                  await expect(main.getByRole('button', { name: 'Stop', exact: true }).first()).toBeAttached();
                  if (width === 1280) {
                    const banner = page.getByTestId('read-only-banner');
                    await expect(banner).toBeVisible();
                    if (expert) await expect(banner).toContainText('Take over');
                    else await expect(banner).not.toContainText('Take over');
                  }
                }
                // Tabs: Transcript, Artifacts, Details in simple; Live and Log in expert.
                await expect(tabs.getByRole('radio', { name: /^Details/ })).toBeAttached();
                await expectShown(expert, tabs.getByRole('radio', { name: 'Log', exact: true }), `Log tab ${tag}`);
                if (isLive) {
                  await expectShown(expert, tabs.getByRole('radio', { name: 'Live', exact: true }), `Live tab ${tag}`);
                }
                // Facts: node / account / model / cost behind More in simple; tokens (and image, gpu, peak memory: not
                // seeded) only in Details.
                await expectShown(!expert, main.getByTestId('run-facts-more'), `More fold ${tag}`);
                const facts = main.getByLabel('Run facts', { exact: true });
                await expectShown(expert, facts.locator('dt', { hasText: /^tokens$/ }), `tokens ${tag}`);
                if (isLive) {
                  // Transcript (the seeded ended run has none): no Tools chip or Expand all in simple mode.
                  await expectShown(
                    expert,
                    main.getByRole('button', { name: 'Expand all tool calls' }),
                    `Expand all ${tag}`,
                  );
                  await expectShown(expert, main.getByRole('button', { name: /^Tools( \d+)?$/ }), `Tools chip ${tag}`);
                }
                // The side column (from 1024 px): no Branches card in simple mode.
                if (width === 1280) {
                  await expectShown(expert, main.getByRole('heading', { name: 'Branches' }), `Branches ${tag}`);
                }
                await check(page, w, info, `run2201-${tag}`);
              }
            }
          }
        } finally {
          await setMode('expert');
          await page.setViewportSize({ width: 1280, height: 860 });
        }
      },
    );
    await step(page, 'screen run context: the meter ticks at warn and critical (VM-1681)', async () => {
      type R = Item & { mode: string; status: string; stamps?: Record<string, unknown> };
      const shop = await api<Item>(page, '/projects/shop');
      const running = (await api<{ items: R[] }>(page, `/runs?project=${shop.id}&limit=50`)).items.find(
        (r) => r.status === 'running' && r.mode !== 'controller' && r.mode !== 'chat',
      )!;
      expect(running, LIVE_SHOP_RUN).toBeTruthy();
      // A 200k session past its warning (80 % = 160k; critical 95 % = 190k): yellow, with what happens next.
      await page.route(`**/api/v1/runs/${running.id}`, async (route) => {
        if (route.request().method() !== 'GET') return route.fallback();
        const res = await route.fetch();
        const run = (await res.json()) as R;
        await route.fulfill({
          response: res,
          json: {
            ...run,
            context_tokens: 170_000,
            context_window: 200_000,
            stamps: {
              ...run.stamps,
              context_warn: { tokens: 165_000, threshold: 160_000, window: 200_000, at: new Date().toISOString() },
            },
          },
        });
      });
      await page.goto(`${base()}/projects/shop/runs/${running.id}`);
      await settle(page);
      const meter = page.getByTestId('run-context');
      await expect(meter).toContainText('context 170k / 200k');
      await expect(meter).toContainText('warn 160k · critical 190k');
      await expect(meter).toContainText('past the warning: hands over and ends');
      await expect(meter.locator('[data-tick="warn"]')).toHaveAttribute('style', /left: ?80%/);
      await expect(meter.locator('[data-tick="critical"]')).toHaveAttribute('style', /left: ?95%/);
      await check(page, w, info, 'vm1681-run-context');
    });
    await step(page, 'a run held at a limit offers both answers on its page (VM-2829)', async () => {
      type R = Item & { mode: string; status: string; stamps?: Record<string, unknown> };
      const shop = await api<Item>(page, '/projects/shop');
      const running = (await api<{ items: R[] }>(page, `/runs?project=${shop.id}&limit=50`)).items.find(
        (r) => r.status === 'running' && r.mode !== 'controller' && r.mode !== 'chat',
      )!;
      expect(running, LIVE_SHOP_RUN).toBeTruthy();
      const now = Date.now();
      const guard_hold = {
        guard: 'tasks_created',
        limit: 50,
        count: 50,
        max: 100,
        who: 'controller',
        at: new Date(now).toISOString(),
        until: new Date(now + 15 * 60_000).toISOString(),
      };
      await page.unroute(`**/api/v1/runs/${running.id}`);
      await page.route(`**/api/v1/runs/${running.id}`, async (route) => {
        if (route.request().method() !== 'GET') return route.fallback();
        const res = await route.fetch();
        const run = (await res.json()) as R;
        await route.fulfill({ response: res, json: { ...run, stamps: { ...run.stamps, guard_hold } } });
      });
      await page.goto(`${base()}/projects/shop/runs/${running.id}`);
      await settle(page);
      const banner = page.getByRole('region', { name: 'Paused at a limit' });
      await expect(banner).toContainText('Tasks created, 50 of 50');
      await expect(banner).toContainText('at most 500');
      await expect(banner.getByRole('button', { name: 'Let it go on (up to 100)' })).toBeEnabled();
      await expect(banner.getByRole('button', { name: 'End it cleanly' })).toBeEnabled();
      await check(page, w, info, 'vm2829-guard-hold');
      await page.unroute(`**/api/v1/runs/${running.id}`);
    });
    await step(
      page,
      'failed and lost runs explain themselves: reason without a log, red lost pill, Log tab and Diagnose (VM-390, VM-400)',
      async () => {
        type R = Item & { mode: string; status: string; reason: string | null };
        const runsOf = async (slug: string) => {
          const p = await api<Item>(page, `/projects/${slug}`);
          return (await api<{ items: R[] }>(page, `/runs?project=${p.id}&limit=100`)).items;
        };
        const short = (id: string) => id.slice(-8).toLowerCase();
        const red = () =>
          page.evaluate(() => {
            const probe = document.createElement('span');
            probe.style.color = 'var(--red)';
            document.body.append(probe);
            const c = getComputedStyle(probe).color;
            probe.remove();
            return c;
          });
        // The failed controller session without system log steps (seed: 'claude exited 1: API overloaded').
        const noLog = (await runsOf('shop')).find(
          (r) => r.status === 'failed' && r.reason?.includes('API overloaded'),
        )!;
        expect(noLog, 'seeded failed run without a log').toBeTruthy();
        expect((await api<{ items: unknown[] }>(page, `/runs/${noLog.id}/log`)).items).toEqual([]);
        // A lost run: the seeded failed dev run with a log, answered as lost (no seeded run is lost).
        const long = 'kvartyrna-bukhhalteriia';
        const lost = (await runsOf(long)).find((r) => r.mode === 'dev' && r.status === 'failed')!;
        const lostReason = 'node pi5-master unreachable for 10 min; the session is gone';
        const asLost = (r: R) => (r.id === lost.id ? { ...r, status: 'lost', reason: lostReason } : r);
        await page.route(`**/api/v1/runs/${lost.id}`, async (route) => {
          const res = await route.fetch();
          await route.fulfill({ response: res, json: asLost((await res.json()) as R) });
        });
        await page.route('**/api/v1/runs?*', async (route) => {
          const res = await route.fetch();
          const body = (await res.json()) as { items: R[] };
          await route.fulfill({ response: res, json: { ...body, items: body.items.map(asLost) } });
        });
        const expand = async (id: string) => {
          const row = page.locator('tr', { hasText: short(id) });
          await row.getByRole('button', { name: 'Why the run failed' }).click();
          return row.locator('xpath=following-sibling::tr[1]');
        };

        // VM-390: the list shows the reason as the cause and no link to an empty log.
        await page.goto(`${base()}/projects/shop/runs`);
        await page.reload();
        await settle(page);
        const why = await expand(noLog.id);
        await expect(why.getByText('claude exited 1: API overloaded')).toBeVisible();
        await expect(why.getByText('Cause', { exact: true })).toBeVisible();
        await expect(why.getByText(/No system log/)).toHaveCount(0);
        await expect(why.getByRole('link', { name: 'Open the run log' })).toHaveCount(0);
        await check(page, w, info, 'runs-failed-no-log');
        // Its run page opens on Transcript, not on an empty Log; Diagnose is offered.
        await page.goto(`${base()}/projects/shop/runs/${noLog.id}`);
        await settle(page);
        await expect(page.getByRole('radio', { name: 'Transcript' })).toHaveAttribute('aria-checked', 'true');
        await expect(page.getByRole('button', { name: 'Diagnose with controller' })).toBeVisible();
        await check(page, w, info, 'run-failed-no-log');

        // VM-400: a lost run has a red pill and the same expansion, opens on Log and offers Diagnose.
        await page.goto(`${base()}/projects/${long}/runs`);
        await settle(page);
        const pill = page.locator('tr', { hasText: short(lost.id) }).getByText('lost', { exact: true });
        await expect(pill).toHaveCSS('color', await red());
        const lostWhy = await expand(lost.id);
        await expect(lostWhy.getByText('Workspace failed')).toBeVisible();
        await expect(lostWhy.getByRole('link', { name: 'Open the run log' })).toBeVisible();
        await check(page, w, info, 'runs-lost');
        await page.goto(`${base()}/projects/${long}/runs/${lost.id}`);
        await settle(page);
        await expect(page.getByRole('radio', { name: 'Log' })).toHaveAttribute('aria-checked', 'true');
        await expect(page.getByRole('button', { name: 'Diagnose with controller' })).toBeVisible();
        await expect(page.getByText(lostReason).first()).toBeVisible();
        await check(page, w, info, 'run-lost');
      },
    );
    await step(
      page,
      'runs list and run page: node and account are links, the row still opens the run (VM-2157)',
      async () => {
        await page.goto(`${base()}/projects/shop/runs`);
        await settle(page);
        const node = page.locator('#main [data-entity="node"]:visible').first();
        await expect(node).toHaveAttribute('href', /^\/nodes\/[0-9A-Z]{26}$/);
        await expect(page.locator('#main [data-entity="account"]:visible').first()).toHaveAttribute(
          'href',
          /^\/integrations\/ai\?account=[0-9A-Z]{26}$/,
        );
        await check(page, w, info, 'runs-entity-links');
        await node.click();
        await expect(page).toHaveURL(/\/nodes\/[0-9A-Z]{26}$/);
        await page.goBack();
        await settle(page);
        // A click on the row's plain text (its start time, top right) opens the run, not the node.
        const row = page.locator('#main [data-row]:visible').first();
        const box = (await row.boundingBox())!;
        await page.mouse.click(box.x + box.width - 16, box.y + 10);
        await expect(page).toHaveURL(/\/projects\/shop\/runs\/[0-9A-Z]{26}$/);
        await settle(page);
        await expect(page.locator('#main [data-entity="node"]:visible').first()).toHaveAttribute('href', /^\/nodes\//);
      },
    );
    await step(page, 'screen run artifacts: test report, table, screenshot compare (task 377)', async () => {
      const music = await api<Item>(page, '/projects/sync-music');
      const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${music.id}&limit=50`))
        .items;
      const failed = runs.find((r) => r.mode === 'test' && r.status === 'failed')!;
      await page.goto(`${base()}/projects/sync-music/runs/${failed.id}?tab=artifacts`);
      await settle(page);
      await expect(page.getByRole('radio', { name: 'Artifacts 6' })).toBeVisible();
      await expect(page.getByText('junit.xml · 4 suites')).toBeVisible();
      await expect(page.getByText('✕ test_rockbox_db_rebuild_after_eject')).toBeVisible();
      await expect(page.getByRole('img', { name: '503 passed, 1 failed, 1 skipped' })).toBeVisible();
      // Screenshots load (real PNG content from the artifact store).
      const natural = await page
        .locator('figure img')
        .first()
        .evaluate(async (img: HTMLImageElement) => {
          await img.decode().catch(() => undefined);
          return img.naturalWidth;
        });
      expect(natural, 'screenshot decoded').toBeGreaterThan(0);
      await check(page, w, info, 'run-artifacts');
      await page.getByRole('button', { name: 'Show library-1280.png' }).click();
      await page.getByLabel('Compare with run').selectOption({ index: 1 });
      await expect(page.getByLabel('Image compare').locator('img')).toHaveCount(2);
      await check(page, w, info, 'run-artifacts-compare');
      // VM-1236: the design run's screenshots (playlist-export-*) share no name with an earlier run's, so there is
      // nothing to compare with: no select (it listed the test runs and showed only "No screenshot named …").
      const design = runs.find((r) => r.mode === 'design')!;
      await page.goto(`${base()}/projects/sync-music/runs/${design.id}?tab=artifacts`);
      await settle(page);
      await expect(page.getByRole('button', { name: 'Show playlist-export-1280.png' })).toBeVisible();
      await expect(page.getByLabel('Compare with run')).toHaveCount(0);
      await expect(page.getByText(/“Compare with run”/)).toHaveCount(0);
      await check(page, w, info, 'vm1236-design-artifacts');
    });
    await step(
      page,
      'run page: status texts, empty states, tabs, time bar and cosmetics (VM-393, VM-371, VM-374, VM-391, VM-392, VM-1234)',
      async () => {
        type R = Item & { mode: string; status: string; started_at: string | null; lane_id: string | null };
        const runsOf = async (slug: string) => {
          const p = await api<Item>(page, `/projects/${slug}`);
          return (await api<{ items: R[] }>(page, `/runs?project=${p.id}&limit=100`)).items;
        };
        const short = (id: string) => id.slice(-8).toLowerCase();
        const color = (v: string) =>
          page.evaluate((cv) => {
            const probe = document.createElement('span');
            probe.style.color = `var(${cv})`;
            document.body.append(probe);
            const c = getComputedStyle(probe).color;
            probe.remove();
            return c;
          }, v);
        const long = 'kvartyrna-bukhhalteriia';
        const longRuns = await runsOf(long);
        const beforeStart = longRuns.find((r) => r.mode === 'dev' && r.status === 'failed' && !r.started_at)!;
        const overLimit = longRuns.find((r) => r.mode === 'test' && r.status === 'running')!;
        const shopRuns = await runsOf('shop');
        const chat = shopRuns.find((r) => r.mode === 'chat' && r.status === 'idle')!;
        const controller = shopRuns.find(
          (r) => r.mode === 'controller' && r.status !== 'failed' && r.status !== 'stopped',
        )!;
        const shopLive = shopRuns.find((r) => r.mode === 'dev' && r.status === 'running')!;
        const musicRuns = await runsOf('sync-music');
        const laneRun = musicRuns.find((r) => r.lane_id && r.status === 'succeeded')!;
        const ended = musicRuns.find((r) => r.mode === 'dev' && r.status === 'succeeded' && !r.lane_id)!;
        const musicTest = musicRuns.find((r) => r.mode === 'test' && r.status === 'failed')!;
        const lostMerge = musicRuns.find((r) => r.mode === 'merge' && r.status === 'lost')!;
        for (const r of [beforeStart, overLimit, chat, controller, shopLive, laneRun, ended, musicTest, lostMerge])
          expect(r).toBeTruthy();
        const open = async (path: string) => {
          await page.goto(`${base()}${path}`);
          await settle(page);
        };

        await page.goto(`${base()}/`);

        // Details: Usage numbers in mono like the meta line.
        await open(`/projects/sync-music/runs/${ended.id}?tab=details`);
        for (const label of ['Input', 'Output', 'Cost', 'VibeMachine', 'Image']) {
          const value = page
            .locator('dt', { hasText: new RegExp(`^${label}$`) })
            .locator('xpath=following-sibling::dd[1]/span');
          await expect(value.first()).toHaveCSS('font-family', /Mono/i);
        }
        await check(page, w, info, 'run393-details');

        // ?tab=live of an ended run shows and highlights its default tab (VM-374).
        await open(`/projects/sync-music/runs/${ended.id}?tab=live`);
        await expect(page.getByRole('radio', { name: 'Transcript' })).toHaveAttribute('aria-checked', 'true');
        await expect(page.getByRole('radio', { name: 'Live' })).toHaveCount(0);

        // A run that failed before it started: no "queued", no zero tokens; its Transcript is only the empty state with
        // a link to the Log (VM-391, VM-393, VM-371).
        await open(`/projects/${long}/runs/${beforeStart.id}?tab=transcript`);
        const facts = page.getByLabel('Run facts');
        await expect(facts).not.toContainText('queued');
        await expect(facts).toContainText('created');
        await expect(facts).not.toContainText('tokens');
        await expect(page.getByRole('button', { name: 'Expand all tool calls' })).toHaveCount(0);
        await expect(page.getByText(/0 msg/)).toHaveCount(0);
        // The cause in place (VM-1234), then the link to its log, which has steps.
        await expect(
          page.getByText(
            'The run failed before the agent started: workspace: remote transport file is not allowed on this node. See the',
          ),
        ).toBeVisible();
        await check(page, w, info, 'run393-before-start-transcript');
        await page.getByRole('link', { name: 'Log', exact: true }).click();
        await expect(page.getByRole('radio', { name: 'Log' })).toHaveAttribute('aria-checked', 'true');
        // A lost run without log steps opens on its Transcript, which says it was lost and why — no link to the empty
        // Log (VM-1234: that was a dead end).
        await open(`/projects/sync-music/runs/${lostMerge.id}`);
        await expect(page.getByRole('radio', { name: 'Transcript' })).toHaveAttribute('aria-checked', 'true');
        const transcript = page.getByRole('region', { name: 'Transcript' });
        await expect(transcript).toContainText(
          'The run was lost before its agent wrote anything: the node restarted; the session is gone.',
        );
        await expect(transcript.getByRole('link', { name: 'Log', exact: true })).toHaveCount(0);
        await check(page, w, info, 'run1234-lost-no-log');
        await open(`/projects/${long}/runs`);
        const row = page.locator('tr', { hasText: short(beforeStart.id) });
        await expect(row).not.toContainText('queued');
        await expect(row).toContainText('created');
        await expect(row).not.toContainText('0 / 0');
        await expect(row).not.toContainText('0 in');
        await check(page, w, info, 'run393-list-before-start');

        // A running run past its limit says so; −30 is disabled (VM-392). Its empty Log and Artifacts speak of what will
        // appear (VM-371).
        await open(`/projects/${long}/runs/${overLimit.id}`);
        await expect(page.getByTestId('time-over')).toContainText(/over the limit by \d+ min \(limit 60 min, since/);
        await expect(page.getByTestId('time-over')).toHaveCSS('color', await color('--red'));
        await check(page, w, info, 'run393-over-limit');
        await open(`/projects/${long}/runs/${overLimit.id}?tab=live`);
        await expect(page.getByRole('button', { name: 'Time limit minus 30 minutes' })).toBeDisabled();
        await open(`/projects/${long}/runs/${overLimit.id}?tab=log`);
        await expect(page.getByText("Log lines appear as the run's steps start.")).toBeVisible();
        await expect(page.getByText(/before the log existed/)).toHaveCount(0);
        await check(page, w, info, 'run393-running-log');
        await open(`/projects/${long}/runs/${overLimit.id}?tab=artifacts`);
        await expect(page.getByText(/the run uploads appear here/)).toBeVisible();
        await check(page, w, info, 'run393-running-artifacts');

        // Chat and controller runs link to where the session continues; the Task card fits the mode.
        await open(`/projects/shop/runs/${chat.id}`);
        await expect(page.getByRole('link', { name: 'Open in Chats' })).toHaveAttribute(
          'href',
          `/projects/shop/chats/${chat.id}`,
        );
        await expect(page.getByText(/picked its work/)).toHaveCount(0);
        await check(page, w, info, 'run393-chat');
        await open(`/projects/shop/runs/${controller.id}`);
        await expect(page.getByRole('link', { name: 'Open controller' })).toHaveAttribute(
          'href',
          '/projects/shop/controller',
        );
        await expect(page.getByText(/picked its work/)).toHaveCount(0);

        // The Stop dialog has a Cancel.
        await open(`/projects/shop/runs/${shopLive.id}`);
        await page.getByRole('button', { name: 'Stop', exact: true }).click();
        const dialog = page.getByRole('dialog');
        await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeVisible();
        await check(page, w, info, 'run393-stop-dialog');
        await dialog.getByRole('button', { name: 'Cancel' }).click();
        await expect(page.getByRole('dialog')).toHaveCount(0);

        // Lane runs carry their LaneBadge in the list and the run header.
        await open('/projects/sync-music/runs');
        const laneRow = page.locator('tr', { hasText: short(laneRun.id) });
        await expect(laneRow.getByText(/^lane [A-Z]+$/)).toBeVisible();
        await check(page, w, info, 'run393-lane-list');
        await open(`/projects/sync-music/runs/${laneRun.id}`);
        await expect(page.locator('header').getByText(/^lane [A-Z]+$/)).toBeVisible();

        // Screenshot compare: the newer pane has the orange border; the tab count is a mono number without a dot.
        await open(`/projects/sync-music/runs/${musicTest.id}?tab=artifacts`);
        await expect(page.getByRole('radio', { name: 'Artifacts 6' })).toBeVisible();
        await page.getByRole('button', { name: 'Show library-1280.png' }).click();
        await page.getByLabel('Compare with run').selectOption({ index: 1 });
        const panes = page.getByLabel('Image compare').locator('figure > div');
        await expect(panes).toHaveCount(2);
        await expect(page.locator('[data-newer]')).toHaveCount(1);
        await expect(page.locator('[data-newer]')).toHaveCSS('border-top-color', await color('--ac'));
        await check(page, w, info, 'run393-compare');
      },
    );
    await step(
      page,
      'background tasks and wake-ups: waiting run page and runs list, status bar Background list, inline completion (VM-242)',
      async () => {
        const now = Date.now();
        const at = (min: number) => new Date(now + min * 60_000).toISOString();
        const bg = (over: Record<string, unknown>) => ({
          id: 'toolu_01Gate',
          task_id: 'bzr7ncchj',
          tool: 'Bash',
          description: 'Run the full quality gate',
          command: 'scripts/gate.sh > /tmp/gate.log 2>&1',
          status: 'running',
          started_at: at(-9),
          ended_at: null,
          exit_code: null,
          output_path: '/tmp/claude-1000/tasks/bzr7ncchj.output',
          summary: null,
          ...over,
        });
        const background = [
          bg({}),
          bg({
            id: 'toolu_02Lint',
            task_id: 'k2m9',
            description: 'Lint the changed files — проверка «длинного» описания задачи в фоне',
            command: 'pnpm exec eslint packages/web/src packages/master/src --max-warnings 0',
            status: 'failed',
            started_at: at(-14),
            ended_at: at(-12),
            exit_code: 1,
            summary: 'Background command "Lint the changed files" failed with exit code 1',
          }),
        ];
        const activity = (runId: string, status: string) => ({
          run_id: runId,
          status,
          last_tool: { name: 'ScheduleWakeup', at: at(-2) },
          subagent_calls: 0,
          last_event_at: at(-2),
          background,
          wake: { at: at(23), reason: 'check the gate result and fix what failed' },
          waiting: true,
          turn_ended: true,
        });
        await page.route('**/api/v1/runs/*/activity', async (r) => {
          const id = new URL(r.request().url()).pathname.split('/').at(-2)!;
          await r.fulfill({ json: activity(id, 'running') });
        });

        // Run page of a running run: the waiting line with its reason and the background list (open while one runs).
        const shop = await api<Item>(page, '/projects/shop');
        const runs = (await api<{ items: (Item & { status: string })[] }>(page, `/runs?project=${shop.id}&limit=50`))
          .items;
        const live = runs.find((r) => r.status === 'running')!;
        await page.goto(`${base()}/projects/shop/runs/${live.id}`);
        await settle(page);
        const block = page.getByTestId('run-activity');
        await expect(block.getByTestId('run-waiting')).toContainText(/Waiting · wakes at \d\d:\d\d \(in 2[23] min\)/);
        await expect(block).toContainText('check the gate result and fix what failed');
        await expect(block).toContainText('1 running · 1 finished');
        await expect(block.getByRole('list', { name: 'Background tasks' })).toContainText('failed · exit 1');
        await check(page, w, info, 'run-waiting');

        // Runs list: the waiting chip next to the status.
        await page.goto(`${base()}/projects/shop/runs`);
        await settle(page);
        const chip = page.locator('[data-testid="waiting-chip"]:visible').first();
        await expect(chip).toBeVisible();
        await expect(chip).toHaveAttribute('aria-label', /wakes at .* — check the gate/);
        // Every column fits the card at 1280 px with the sidebar open: no horizontal scroll, Cost visible (VM-330).
        const scroller = page.getByRole('columnheader', { name: 'Cost' }).locator('xpath=ancestor::div[1]');
        const { scroll, client } = await scroller.evaluate((el) => ({
          scroll: el.scrollWidth,
          client: el.clientWidth,
        }));
        expect(scroll, `runs table ${scroll}px in a ${client}px card`).toBeLessThanOrEqual(client);
        await expect(page.getByRole('columnheader', { name: 'Cost' })).toBeInViewport({ ratio: 1 });
        await check(page, w, info, 'runs-waiting');

        // Global controller: the status bar's chip and Background (1) list; the completion and wake-up in the transcript.
        const global = await api<Item>(page, '/controller');
        const t = (s: number) => new Date(now - 15 * 60_000 + s * 1000).toISOString();
        const entries = [
          { seq: 1, at: t(0), events: [{ kind: 'session', sessionId: 'ab830ce3-7e86-4471-be18-43d09b9670d5' }] },
          {
            seq: 2,
            at: t(1),
            events: [
              {
                kind: 'tool',
                name: 'Bash',
                input: {
                  command: 'pnpm exec eslint packages/web/src packages/master/src --max-warnings 0',
                  run_in_background: true,
                },
              },
              {
                kind: 'background_task',
                id: 'toolu_02Lint',
                status: 'started',
                tool: 'Bash',
                description: 'Lint the changed files — проверка «длинного» описания задачи в фоне',
                command: 'pnpm exec eslint packages/web/src packages/master/src --max-warnings 0',
              },
            ],
          },
          {
            seq: 3,
            at: t(2),
            events: [{ kind: 'text', text: 'Lint runs in the background; starting the gate as well.' }],
          },
          {
            seq: 4,
            at: t(120),
            events: [
              {
                kind: 'background_task',
                id: 'toolu_02Lint',
                status: 'failed',
                exitCode: 1,
                summary: 'Background command "Lint the changed files" failed with exit code 1',
              },
            ],
          },
          {
            seq: 5,
            at: t(121),
            events: [{ kind: 'text', text: 'Lint failed; the gate is still running. I check back later.' }],
          },
          {
            seq: 6,
            at: t(780),
            events: [
              { kind: 'wakeup_scheduled', delaySeconds: 1500, reason: 'check the gate result and fix what failed' },
            ],
          },
          { seq: 7, at: t(781), events: [{ kind: 'result', ok: true }] },
        ];
        await page.route(`**/api/v1/runs/${global.id}/transcript**`, async (r) => {
          const after = Number(new URL(r.request().url()).searchParams.get('after_seq') ?? 0);
          await r.fulfill({
            json: {
              run_id: global.id,
              format: 'normalized',
              items: entries.filter((e) => e.seq > after),
              last_seq: 7,
              next_after_seq: null,
            },
          });
        });
        await page.goto(`${base()}/controller`);
        await settle(page);
        const bar = page.getByTestId('chat-status-bar');
        const control = bar.getByTestId('session-activity');
        await expect(control).toContainText(/\d\d:\d\d/);
        // Fully in view on a phone too (the status bar's left group clips what does not fit).
        const [box, group] = await Promise.all([
          control.boundingBox(),
          control.evaluate((el) => el.closest('.overflow-hidden')!.getBoundingClientRect().toJSON() as DOMRect),
        ]);
        expect(box!.x + box!.width, 'activity control not clipped').toBeLessThanOrEqual(group.x + group.width + 1);
        const transcript = page.getByRole('region', { name: 'Transcript' }).last();
        await expect(transcript.getByTestId('background-done')).toContainText('background failed · exit 1');
        await expect(transcript.getByTestId('background-done')).toContainText('Lint the changed files');
        await expect(transcript).toContainText('Wake-up scheduled · in 25 min');
        expect(await bar.evaluate((b) => b.scrollWidth <= b.clientWidth + 1), 'bar fits its width').toBe(true);
        await bar.getByRole('button', { name: /^Background tasks: 1 running · waiting · wakes at/ }).click();
        const list = page.getByRole('dialog', { name: 'Background tasks' });
        await expect(list).toContainText('Run the full quality gate');
        await expect(list).toContainText('failed · exit 1');
        await check(page, w, info, 'chat-background');
        await page.keyboard.press('Escape');
        await expect(list).toBeHidden();
      },
    );
    await step(page, 'run page: the owner’s messages (run.input) show in the transcript (task 552)', async () => {
      await page.goto(`${base()}/projects/shop`);
      const runId = await page.evaluate(async () => {
        const r = (await (await fetch('/api/v1/activity?type=run.input&limit=50')).json()) as {
          items: { run_id: string; data: { text: string } }[];
        };
        return r.items.find((e) => e.data.text.startsWith('Rename the CLI flag'))!.run_id;
      });
      await page.goto(`${base()}/projects/shop/runs/${runId}`);
      await settle(page);
      const transcript = page.getByRole('region', { name: 'Transcript' }).or(page.locator('[aria-label="Transcript"]'));
      await expect(transcript.first()).toContainText('Rename the CLI flag --dry to --dry-run');
      // VM-368: owner chat messages are bubbles headed 'owner · HH:mm:ss', not the 'owner · message' steer box.
      await expect(transcript.first()).toContainText(/owner · \d{2}:\d{2}:\d{2}/);
      await expect(transcript.first()).not.toContainText('owner · message');
      await check(page, w, info, 'run-owner-messages');
    });
    await step(
      page,
      'opening a live run or a long chat keeps its header in view; the transcript follows in its box (VM-399)',
      async () => {
        const shop = await api<Item>(page, '/projects/shop');
        type R = Item & { mode: string; session_ref?: string | null };
        const runs = (await api<{ items: R[] }>(page, `/runs?project=${shop.id}&limit=100`)).items;
        const live = runs.find((r) => r.mode === 'dev' && r.status === 'running')!;
        const chat = runs.find((r) => r.mode === 'chat' && r.status === 'idle')!;
        await page.goto(`${base()}/`);
        await page.goto(`${base()}/projects/shop/runs/${live.id}`);
        await settle(page);
        await page.waitForTimeout(500);
        // VM-2743: the header leads with the run's task.
        await expect(page.getByTestId('run-task-heading')).toBeInViewport();
        await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeInViewport();
        // The transcript follows its end inside its own box, not by scrolling the page.
        const box = page.getByTestId('transcript-box');
        await expect(box).toBeVisible();
        const pinned = await box.evaluate((el) => el.scrollTop + el.clientHeight >= el.scrollHeight - 100);
        expect(pinned, 'live transcript box at its end').toBe(true);
        await check(page, w, info, 'run399-live');

        await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
        await settle(page);
        await page.waitForTimeout(500);
        await expect(page.getByTestId('chat-title')).toBeInViewport();
        await expect(page.getByRole('heading', { name: 'Chats', exact: true })).toBeInViewport();
        await check(page, w, info, 'chat399-long');
      },
    );
    await step(
      page,
      'run page Take over: banner names it only when offered, blue tint, kept in the header on Live (VM-372, VM-389)',
      async () => {
        const find = async (slug: string, withSession: boolean) => {
          const p = await api<Item>(page, `/projects/${slug}`);
          const runs = (
            await api<{ items: (Item & { mode: string; session_ref?: string | null })[] }>(
              page,
              `/runs?project=${p.id}&limit=50`,
            )
          ).items;
          return runs.find(
            (r) => r.status === 'running' && r.mode === 'dev' && Boolean(r.session_ref) === withSession,
          )!;
        };
        const withSession = await find('shop', true);
        const noSession = await find('sync-music', false);
        expect(withSession).toBeTruthy();
        expect(noSession).toBeTruthy();
        await page.goto(`${base()}/projects/shop/runs/${withSession.id}`);
        await page.reload();
        await settle(page);
        const header = page.locator('header').filter({ has: page.getByRole('link', { name: 'All runs' }) });
        const banner = page.getByTestId('read-only-banner');
        await expect(banner).toContainText('A note below reaches the agent at its next turn.');
        await expect(banner.getByRole('button', { name: 'Take over from the agent' })).toBeVisible();
        await expect(header.getByRole('button', { name: 'Take over' })).toBeVisible();
        // Blue tint (DESIGN §4): the banner's background, painted over the page, is bluish — not the grey s2 surface.
        const [r, g, b, a] = await banner.evaluate((el) => {
          const c = document.createElement('canvas').getContext('2d')!;
          c.fillStyle = getComputedStyle(document.body).backgroundColor;
          c.fillRect(0, 0, 1, 1);
          c.fillStyle = getComputedStyle(el).backgroundColor;
          c.fillRect(0, 0, 1, 1);
          return [...c.getImageData(0, 0, 1, 1).data];
        });
        expect(a).toBe(255);
        expect(b! - Math.max(r!, g!)).toBeGreaterThan(8);
        await check(page, w, info, 'run-readonly-banner-takeover');

        // Live tab: Terminal and Take over stay in the header; Stop moves into the control bar.
        await page.goto(`${base()}/projects/shop/runs/${withSession.id}?tab=live`);
        await settle(page);
        await expect(header.getByRole('link', { name: 'Terminal' })).toBeVisible();
        await expect(header.getByRole('button', { name: 'Take over' })).toBeVisible();
        await expect(header.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0);
        await expect(
          page.getByRole('toolbar', { name: 'Run control' }).getByRole('button', { name: 'Stop…' }),
        ).toBeVisible();
        await check(page, w, info, 'run-live-takeover');

        // No session yet: no Take over, in the header or in the banner.
        await page.goto(`${base()}/projects/sync-music/runs/${noSession.id}`);
        await settle(page);
        await expect(header.getByRole('button', { name: 'Take over' })).toHaveCount(0);
        await expect(banner).toBeVisible();
        await expect(banner).not.toContainText('Take over');
        await check(page, w, info, 'run-readonly-banner-no-session');
      },
    );
    await step(
      page,
      'run page Finish and stop: the Stop dialog offers it, the finishing note and list pill, Cancel lifts it (VM-1713)',
      async () => {
        const p = await api<Item>(page, '/projects/sync-music');
        const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${p.id}&limit=50`)).items;
        const run = runs.find((r) => r.status === 'running' && r.mode === 'dev')!;
        expect(run).toBeTruthy();
        const header = page.locator('header').filter({ has: page.getByRole('link', { name: 'All runs' }) });
        await page.goto(`${base()}/projects/sync-music/runs/${run.id}`);
        await settle(page);
        await header.getByRole('button', { name: 'Stop', exact: true }).click();
        const dialog = page.getByRole('dialog');
        await expect(dialog.getByRole('button', { name: 'Finish and stop' })).toBeVisible();
        await expect(dialog).toContainText('Finish and stop lets the agent finish the task it is working on');
        await check(page, w, info, 'run-stop-finish-dialog');
        await dialog.getByRole('button', { name: 'Finish and stop' }).click();
        const note = page.getByTestId('run-finishing');
        await expect(note).toContainText(/stops after this task \(requested by owner, just now\)/);
        await expect(note.getByRole('button', { name: 'Cancel Finish and stop' })).toBeVisible();
        await check(page, w, info, 'run-finishing');

        // Runs list: the finishing pill beside the status.
        await page.goto(`${base()}/projects/sync-music/runs`);
        await settle(page);
        await expect(page.locator('[data-testid="run-finishing-pill"]:visible').first()).toBeVisible();

        // Phone: the note wraps without overflow; Cancel lifts it and the Stop dialog offers Finish and stop again.
        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto(`${base()}/projects/sync-music/runs/${run.id}`);
        await settle(page);
        await expect(note).toBeVisible();
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        expect(overflow).toBeLessThanOrEqual(0);
        await check(page, w, info, 'run-finishing-390');
        await note.getByRole('button', { name: 'Cancel Finish and stop' }).click();
        await expect(note).toHaveCount(0);
        await header.getByRole('button', { name: 'Stop', exact: true }).click();
        await expect(page.getByRole('dialog').getByRole('button', { name: 'Finish and stop' })).toBeVisible();
        await check(page, w, info, 'run-stop-finish-dialog-390');
        await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
      },
    );
    await step(
      page,
      'run page layout: no overflow at 1280/1440/2000, transcript box ends above the pinned composer, fits at 1280×800 (VM-937, VM-1235)',
      async () => {
        const shop = await api<Item>(page, '/projects/shop');
        const runs = (
          await api<{ items: (Item & { mode: string; session_ref?: string | null })[] }>(
            page,
            `/runs?project=${shop.id}&limit=50`,
          )
        ).items;
        const live = runs.find((r) => r.status === 'running' && r.mode === 'dev' && r.session_ref)!;
        expect(live, LIVE_SHOP_RUN).toBeTruthy();
        // A long run: 90 messages, one with an unbreakable path, and a long image reference in the header.
        const at = (i: number) => new Date(Date.now() - (90 - i) * 20_000).toISOString();
        const entries = Array.from({ length: 90 }, (_, i) => ({
          seq: i + 1,
          at: at(i),
          events: [
            {
              kind: 'text',
              text:
                i === 40
                  ? `cd /var/lib/vibemachine/node/workspaces/vibe-machine/sessions/${'X'.repeat(80)}/ws && timeout 600 pnpm vitest`
                  : `Step ${i + 1}: must run vitest from the repo root (root config); then commit and go on with the next part.`,
            },
          ],
        }));
        await page.route(`**/api/v1/runs/${live.id}/transcript**`, async (r) => {
          const after = Number(new URL(r.request().url()).searchParams.get('after_seq') ?? 0);
          await r.fulfill({
            json: {
              run_id: live.id,
              format: 'normalized',
              items: entries.filter((e) => e.seq > after),
              last_seq: entries.length,
              next_after_seq: null,
            },
          });
        });
        await page.route(`**/api/v1/runs/${live.id}`, async (r) => {
          if (r.request().method() !== 'GET') return r.fallback();
          const res = await r.fetch();
          const run = (await res.json()) as { stamps: Record<string, unknown>; image_digest: string | null };
          run.stamps = {
            ...run.stamps,
            image: `vibemachine-run:prod-4250c6c459f1@10.0.1.140:3200/${'vibemachine/'.repeat(4)}run`,
          };
          run.image_digest = `sha256:${'4250c6c459f1'.repeat(5)}`;
          await r.fulfill({ response: res, json: run });
        });
        // 1280×800 is the desktop reference size (VM-1235): the compact project header and the read-only banner in the
        // side column leave the transcript room there too.
        const sizes: [number, number][] = [
          [1280, 800],
          [1440, 900],
          [2000, 900],
        ];
        mkdirSync(join(SHOTS, info.project.name), { recursive: true });
        for (const [width, height] of sizes) {
          await page.setViewportSize({ width, height });
          await page.goto(`${base()}/projects/shop/runs/${live.id}`);
          await settle(page);
          const main = page.locator('#main');
          const box = page.getByTestId('transcript-box');
          const composer = page.getByTestId('composer-box');
          await expect(page.getByText('Step 90: must run vitest')).toBeVisible();
          // 1. No horizontal overflow; the header's actions and the right column end inside the main area.
          const overflow = await page.evaluate(() => {
            const els = [document.documentElement, document.getElementById('main')!];
            return els.some((e) => e.scrollWidth > e.clientWidth + 1);
          });
          expect(overflow, `run page ${width}: horizontal scrolling`).toBe(false);
          const right = await main.evaluate((m) => m.getBoundingClientRect().left + m.clientWidth);
          const header = page.locator('header').filter({ has: page.getByRole('link', { name: 'All runs' }) });
          for (const name of ['Terminal', 'Take over', 'Stop']) {
            const b = await header
              .getByRole(name === 'Terminal' ? 'link' : 'button', { name, exact: true })
              .boundingBox();
            expect(b && b.x >= 0 && b.x + b.width <= right + 0.5, `${name} fully visible at ${width}`).toBe(true);
          }
          if (width >= 1024) {
            const side = await page.getByRole('complementary', { name: 'Run context' }).boundingBox();
            expect(side && side.x + side.width <= right + 0.5, `right column fully visible at ${width}`).toBe(true);
          }
          // 2. The box ends above the composer, the composer ends inside the main area, and the page does not scroll: no
          // transcript row can show below the composer.
          const [b, c, m] = await Promise.all([
            box.boundingBox(),
            composer.boundingBox(),
            main.evaluate((el) => {
              const r = el.getBoundingClientRect();
              return { bottom: r.top + el.clientHeight, scroll: el.scrollHeight - el.clientHeight };
            }),
          ]);
          expect(b!.y + b!.height, `box above the composer at ${width}`).toBeLessThanOrEqual(c!.y + 0.5);
          expect(c!.y + c!.height, `composer in view at ${width}`).toBeLessThanOrEqual(m.bottom + 0.5);
          if (width >= 1024) {
            expect(m.scroll, `the run page fits at ${width}×${height}`).toBeLessThan(2);
            // The seeded node turns unreachable a minute after the master starts, so this usually runs with the red node
            // line in the header (VM-1233): the image fact shares the first facts row and the steer hint keeps one line
            // (VM-1235, attempt 2: 162 px with both on rows of their own).
            expect(b!.height, `the box keeps more than its minimum at ${width}×${height}`).toBeGreaterThan(170);
            const hint = await page.getByTestId('composer-hint').boundingBox();
            expect(hint!.height, `the steer hint keeps one line at ${width}`).toBeLessThan(20);
            // The read-only banner sits in the side column, not above the transcript.
            await expect(
              page.getByRole('complementary', { name: 'Run context' }).getByTestId('read-only-banner'),
            ).toBeVisible();
          }
          // The newest message sits inside the box, above the composer.
          await expect
            .poll(async () => {
              const newest = await page.getByText('Step 90: must run vitest').boundingBox();
              const currentBox = await box.boundingBox();
              return newest && currentBox ? newest.y + newest.height - currentBox.y - currentBox.height : Infinity;
            })
            .toBeLessThanOrEqual(0.5);
          await page.screenshot({ path: join(SHOTS, info.project.name, `vm937-run-layout-${width}x${height}.png`) });
          // Scrolled into the middle: rows that pass the box's top fade out under a solid edge below the filter chips.
          await box.evaluate((el) => (el.scrollTop = el.scrollHeight / 2));
          const fade = await box.evaluate(
            (el) => getComputedStyle(el).maskImage || getComputedStyle(el).webkitMaskImage,
          );
          expect(fade).toContain('linear-gradient');
          const chips = await main.getByRole('button', { name: /^All/ }).first().boundingBox();
          expect(chips!.y + chips!.height, 'filter chips above the box').toBeLessThanOrEqual(b!.y);
          // The page scrolled to its end: the composer is still the last thing in view.
          await main.evaluate((el) => (el.scrollTop = el.scrollHeight));
          await expect(composer).toBeInViewport();
          await page.screenshot({
            path: join(SHOTS, info.project.name, `vm937-run-layout-${width}x${height}-scrolled.png`),
          });
        }
        // A two-line project name (Kvartyrna) at 1280×800 (VM-1235): its name stays on one line and the page fits.
        const kv = await api<Item>(page, '/projects/kvartyrna-bukhhalteriia');
        const kvRun = (
          await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${kv.id}&limit=50`)
        ).items.find((r) => r.status === 'running' && r.mode === 'test')!;
        expect(kvRun).toBeTruthy();
        await page.setViewportSize({ width: 1280, height: 800 });
        await page.goto(`${base()}/projects/kvartyrna-bukhhalteriia/runs/${kvRun.id}`);
        await settle(page);
        const name = page.getByRole('banner').getByRole('heading', { level: 1 });
        const lines = await name.evaluate((el) =>
          Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight)),
        );
        expect(lines, 'the project name is one line on the run page').toBe(1);
        const scroll = await page.locator('#main').evaluate((el) => el.scrollHeight - el.clientHeight);
        expect(scroll, 'the Kvartyrna run page fits at 1280×800').toBeLessThan(2);
        await page.screenshot({ path: join(SHOTS, info.project.name, 'vm1235-run-layout-kvartyrna-1280x800.png') });
        expect(w.problems, 'run page layout: errors').toEqual([]);
      },
    );
    await step(
      page,
      'account choice: the run details explain the account, the Accounts page names the rule (VM-968, VM-1728)',
      async () => {
        const shop = await api<Item>(page, '/projects/shop');
        const runs = (await api<{ items: Item[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
        const live = runs.find((r) => r.status === 'running');
        expect(live, LIVE_SHOP_RUN).toBeTruthy();
        await page.goto(`${base()}/projects/shop/runs/${live!.id}?tab=details`);
        await settle(page);
        const row = page.getByText(/^claude-max by balanced: claude-max 0\.34/);
        await row.scrollIntoViewIfNeeded();
        await expect(row).toBeVisible();
        await expect(page.getByText('Account choice', { exact: true })).toBeVisible();
        // The long reason wraps inside the card instead of widening the page.
        const viewport = page.viewportSize()!.width;
        expect((await row.boundingBox())!.x + (await row.boundingBox())!.width).toBeLessThanOrEqual(viewport);
        await check(page, w, info, 'vm968-run-account-choice');
        await page.goto(`${base()}/accounts`);
        await settle(page);
        await expect(
          page.getByText('by priority, then headroom', { exact: true }).locator('visible=true'),
        ).toBeVisible();
        // What a provider window holds (VM-969): the seeded claude-max has its usage aligned with the provider's windows.
        // In the bar's tooltip (VM-2781).
        await expect(
          page
            .getByTitle(/holds about \$\d+/)
            .locator('visible=true')
            .first(),
        ).toBeVisible();
        await check(page, w, info, 'vm968-accounts-strategy');
      },
    );
    expect(w.problems).toEqual([]);
  },
);

test('accounts: accounts page, edit, add wizard and Log in here', { tag: '@smoke' }, async ({ page }, info) => {
  test.setTimeout(300_000);
  const w = watch(page);
  await step(page, 'accounts: Today column, 14-day token bars and the + Account dialog (task 393)', async () => {
    await page.goto(`${base()}/accounts`);
    await settle(page);
    await expect(page.getByRole('img', { name: /^Daily tokens per account / })).toBeVisible();
    await expect(page.getByRole('columnheader', { name: 'Today' })).toBeVisible();
    await check(page, w, info, 'accounts-usage');
    await page.getByRole('button', { name: 'Add AI account' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    // The wizard (task 527): method first; a pasted token is required before Add.
    await dialog.getByRole('button').filter({ hasText: 'Paste a setup token' }).click();
    await dialog.getByLabel('Name').fill('claude-alt');
    await expect(dialog.getByRole('button', { name: 'Add account' })).toBeDisabled();
    await check(page, w, info, 'accounts-add-dialog');
    // ✕ asks before it drops the typed name (VM-2585).
    await dialog.getByRole('button', { name: 'Close' }).last().click();
    await page
      .getByRole('dialog', { name: 'Discard what you typed?' })
      .getByRole('button', { name: 'Discard', exact: true })
      .click();
    await expect(dialog).toHaveCount(0);
  });
  await step(page, 'account plan: shown in place of "subscription", set in the Edit dialog (VM-970)', async () => {
    await page.goto(`${base()}/accounts`);
    await settle(page);
    // The seeded claude-max reported Max 20x from its login; codex-pi has no plan yet.
    await expect(page.getByText('claude · Max 20x').locator('visible=true').first()).toBeVisible();
    await expect(page.getByText('codex · subscription').locator('visible=true').first()).toBeVisible();
    await check(page, w, info, 'vm970-accounts-plan');
    await accountAction(page, 'claude-max', 'Edit claude-max');
    const dialog = page.getByRole('dialog');
    const plan = dialog.getByLabel('Plan');
    await expect(plan).toHaveValue('');
    await expect(plan.locator('option').first()).toHaveText('From its login (Max 20x)');
    await check(page, w, info, 'vm970-edit-plan');
    await plan.selectOption('max_5x');
    await dialog.getByRole('button', { name: 'Save' }).click();
    await settle(page);
    await expect(page.getByText('claude · Max 5x').locator('visible=true').first()).toBeVisible();
    const a = await api<{ plan: string; plan_source: string }>(page, '/accounts/claude-max');
    expect(a).toMatchObject({ plan: 'max_5x', plan_source: 'owner' });
    // Back to the login's plan (the seeded master has no node to report it again, so it stays unknown).
    await accountAction(page, 'claude-max', 'Edit claude-max');
    await page.getByRole('dialog').getByLabel('Plan').selectOption('');
    await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
    await settle(page);
    await expect(page.getByText('claude · subscription').locator('visible=true').first()).toBeVisible();
  });
  await step(
    page,
    'accounts: each account has its colour beside its name on every screen; Edit picks another (VM-348)',
    async () => {
      const dir = join(SHOTS, info.project.name);
      mkdirSync(dir, { recursive: true });
      const accounts = await api<{ items: { id: string; name: string; color: number }[] }>(page, '/accounts');
      const claude = accounts.items.find((a) => a.name === 'claude-max')!;
      const codex = accounts.items.find((a) => a.name !== 'claude-max')!;
      expect(claude.color).not.toBe(codex.color);
      // claude-max first (VM-1728: by priority); the priorities are restored after.
      const before = await api<{ priority: number }>(page, '/accounts/claude-max');
      const setPriority = (v: number) =>
        page.request.patch(`${base()}/api/v1/accounts/claude-max`, { data: { priority: v } });
      expect((await setPriority(-1)).ok()).toBe(true);
      const dotOf = (scope: ReturnType<Page['locator']>, color: number) =>
        scope.locator(`[data-account-color="${color}"]`).filter({ visible: true });
      try {
        // Accounts: the dot before each name; the Edit dialog's swatches.
        await page.goto(`${base()}/accounts`);
        await settle(page);
        await expect(dotOf(page.locator('main'), claude.color).first()).toBeVisible();
        await expect(dotOf(page.locator('main'), codex.color).first()).toBeVisible();
        await accountAction(page, 'claude-max', 'Edit claude-max');
        const dialog = page.getByRole('dialog');
        const swatches = dialog.getByRole('radiogroup', { name: 'Colour' });
        // One square with Change; the swatches open in a popover (VM-2802).
        await expect(swatches).toHaveCount(0);
        await dialog.getByRole('button', { name: 'Change colour' }).click();
        await expect(swatches.getByRole('radio')).toHaveCount(64);
        await expect(swatches.getByRole('radio', { checked: true })).toHaveAccessibleName(`Colour ${claude.color}`);
        await expect(
          swatches.getByRole('radio', { name: `Colour ${codex.color}, used by ${codex.name}` }),
        ).toBeVisible();
        await swatches.getByRole('radio', { name: 'Colour 20', exact: true }).click();
        await expect(swatches).toHaveCount(0);
        await dialog.getByRole('button', { name: 'Change colour (now 20)' }).click();
        await page.keyboard.press('ArrowRight');
        await expect(swatches.getByRole('radio', { checked: true })).toHaveAccessibleName('Colour 21');
        await check(page, w, info, 'account-color-dialog');
        await page.keyboard.press('Escape');
        await expect(swatches).toHaveCount(0);
        await dialog.getByRole('button', { name: 'Save' }).click();
        await expect(dialog).toHaveCount(0);
        expect((await api<{ color: number }>(page, '/accounts/claude-max')).color).toBe(21);
        await expect(dotOf(page.locator('main'), 21).first()).toBeVisible();
        await page.screenshot({ path: join(dir, 'account-color-accounts.png') });
        await check(page, w, info, 'account-color-accounts');
        // Dashboard (accounts card and live run cards), runs list, run page, usage breakdown, the account priority card.
        for (const [name, path] of [
          ['dashboard', '/'],
          ['runs', '/projects/shop/runs'],
          ['usage', '/usage?by=account'],
          ['settings', '/settings?section=limits'],
        ] as const) {
          await page.goto(`${base()}${path}`);
          await settle(page);
          await expect(dotOf(page.locator('main'), 21).first(), name).toBeVisible();
          await page.screenshot({ path: join(dir, `account-color-${name}.png`) });
          await check(page, w, info, `account-color-${name}`);
        }
        const runs = await api<{ items: { id: string; account_id: string | null }[] }>(
          page,
          '/runs?project=shop&limit=50',
        );
        const run = runs.items.find((r) => r.account_id === claude.id)!;
        await page.goto(`${base()}/projects/shop/runs/${run.id}`);
        await settle(page);
        const facts = page.getByRole('definition').filter({ hasText: 'claude-max' });
        await expect(dotOf(facts, 21).first()).toBeVisible();
        await page.screenshot({ path: join(dir, 'account-color-run.png') });
        await check(page, w, info, 'account-color-run');
      } finally {
        await page.request.patch(`${base()}/api/v1/accounts/claude-max`, { data: { color: claude.color } });
        await setPriority(before.priority);
      }
    },
  );
  await step(page, 'accounts: switch an account off and on — dimmed row and a disabled chip (VM-739)', async () => {
    await page.goto(`${base()}/accounts`);
    await page.reload();
    await settle(page);
    const sw = page.getByRole('switch', { name: 'claude-max on' }).filter({ visible: true });
    await sw.click();
    const off = page.getByRole('switch', { name: 'claude-max off' }).filter({ visible: true });
    await expect(off).toHaveAttribute('aria-checked', 'false');
    await expect(page.getByText('disabled', { exact: true }).filter({ visible: true })).toHaveCount(1);
    await check(page, w, info, 'accounts-disabled');
    // The master stored it: a reload keeps it off; switching on again restores the row.
    await page.reload();
    await settle(page);
    await page.getByRole('switch', { name: 'claude-max off' }).filter({ visible: true }).click();
    await expect(page.getByRole('switch', { name: 'claude-max on' }).filter({ visible: true })).toBeVisible();
    await expect(page.getByText('disabled', { exact: true }).filter({ visible: true })).toHaveCount(0);
  });
  await step(page, 'screen accounts: Refresh limits asks once and shows the provider windows (task 541)', async () => {
    const accounts = (await api<{ items: (Item & { name: string })[] }>(page, '/accounts')).items;
    const acc = accounts[0]!;
    const real = await api<Record<string, unknown>>(page, `/accounts/${acc.id}`);
    const resetsAt = new Date(Date.now() + 2 * 3600_000).toISOString();
    const windows = [
      { name: 'five_hour', utilization: 0.42, resets_at: resetsAt, status: 'allowed', window_minutes: null },
      { name: 'seven_day', utilization: 0.24, resets_at: resetsAt, status: 'allowed', window_minutes: null },
    ];
    let calls = 0;
    // The node's probe is mocked: no provider is ever called from tests.
    await page.route(`**/api/v1/accounts/${acc.id}/refresh-limits`, (r) => {
      calls++;
      return r.fulfill({
        json: {
          status: 'ok',
          reason: null,
          node_id: '01NODE0000000000000000000N',
          node_name: 'pi5-master',
          windows,
          account: { ...real, provider_limits: { windows, updated_at: new Date().toISOString() } },
        },
      });
    });
    await page.goto(`${base()}/accounts`);
    await settle(page);
    await accountAction(page, acc.name, `Refresh limits of ${acc.name}`);
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText('one tiny call')).toBeVisible();
    await check(page, w, info, 'accounts-refresh-confirm');
    // Turned to the other layout (the table or the cards) and back, the dialog stays open (VM-2986).
    const size = page.viewportSize()!;
    await page.setViewportSize({ width: size.width < 768 ? 1280 : 390, height: size.height });
    await expect(dialog.getByText('one tiny call')).toBeVisible();
    await page.setViewportSize(size);
    await dialog.getByRole('button', { name: 'Refresh' }).click();
    await expect(page.getByText('Refreshed on pi5-master').filter({ visible: true })).toBeVisible();
    await expect(
      page.getByRole('meter', { name: `${acc.name} 5 h window: 42% used` }).filter({ visible: true }),
    ).toBeVisible();
    expect(calls).toBe(1);
    await check(page, w, info, 'accounts-refreshed');
    // The answer is there in the other layout too (VM-3032).
    await page.setViewportSize({ width: size.width < 768 ? 1280 : 390, height: size.height });
    await expect(page.getByText('Refreshed on pi5-master').filter({ visible: true })).toBeVisible();
    await page.setViewportSize(size);
  });
  await step(
    page,
    'accounts: a page left open across a limit reset turns limited into ok without a reload (VM-482)',
    async () => {
      // The first account's limit resets 6 s after the page loads; the master has not re-read it (the mocked list keeps
      // returning the stored `limited`), so only the page's own clock can turn the pill.
      let until: string | null = null;
      await page.route(/\/api\/v1\/accounts(\?.*)?$/, async (r) => {
        const res = await r.fetch();
        const body = (await res.json()) as { items: Record<string, unknown>[] };
        until ??= new Date(Date.now() + 6_000).toISOString();
        const items = body.items.map((a, i) =>
          i === 0
            ? { ...a, state: 'limited', limited_until: until, state_reason: null }
            : // The seed's other limited account would keep its pill: shown ok here, only one account counts.
              a.state === 'limited'
              ? { ...a, state: 'ok', limited_until: null, state_reason: null }
              : a,
        );
        await r.fulfill({ response: res, json: { ...body, items } });
      });
      for (const path of ['/accounts', '/']) {
        until = null;
        await page.goto(`${base()}${path}`);
        await settle(page);
        const limited = page.getByText('limited', { exact: true }).filter({ visible: true });
        await expect(limited).toHaveCount(1);
        await expect(limited).toHaveCount(0, { timeout: loadMs(12_000) });
        await check(page, w, info, `limit-reset-live${path === '/' ? '-dashboard' : ''}`);
      }
    },
  );
  await step(
    page,
    'screen accounts: account priority — arrows renumber it, Edit sets it, Settings › Limits shows it (VM-1728)',
    async () => {
      type Acc = Item & { name: string; priority: number };
      const list = async () => (await api<{ items: Acc[] }>(page, '/accounts')).items;
      const before = await list();
      try {
        await page.goto(`${base()}/accounts`);
        await settle(page);
        const second = before[1]!;
        await page
          .getByRole('button', { name: `Move ${second.name} up` })
          .filter({ visible: true })
          .first()
          .click();
        await settle(page);
        // The moved account is first now, every priority its position.
        await expect.poll(async () => (await list()).map((a) => a.name)[0]).toBe(second.name);
        expect((await list()).map((a) => a.priority)).toEqual(before.map((_, i) => i));
        await check(page, w, info, 'accounts-priority-moved');
        // Edit › Priority: equal priorities share the work.
        await accountAction(page, second.name, `Edit ${second.name}`);
        const dialog = page.getByRole('dialog');
        await expect(dialog.getByLabel('Priority')).toHaveValue('0');
        await dialog.getByLabel('Priority').fill('1');
        await check(page, w, info, 'accounts-priority-edit');
        await dialog.getByRole('button', { name: 'Save' }).click();
        await expect(dialog).toHaveCount(0);
        expect((await api<{ priority: number }>(page, `/accounts/${second.id}`)).priority).toBe(1);
        // Settings › Limits: the priority card, read-only, and no account order or per-mode lists any more.
        await page.goto(`${base()}/settings?section=limits`);
        await settle(page);
        const advanced = page.getByRole('radio', { name: 'Advanced' });
        if (await advanced.count()) await advanced.first().click();
        await expect(page.getByRole('list', { name: 'Account priority' }).filter({ visible: true })).toBeVisible();
        await expect(page.getByText('Accounts (merge runs)')).toHaveCount(0);
        await expect(page.getByText('Reserved accounts')).toHaveCount(0);
        await expect(page.locator('[data-setting^="limits.account"]')).toHaveCount(0);
        await check(page, w, info, 'settings-limits-account-priority');
      } finally {
        for (const a of before) {
          await page.request.patch(`${base()}/api/v1/accounts/${a.id}`, { data: { priority: a.priority } });
        }
      }
      expect(w.problems).toEqual([]);
    },
  );
  await step(page, 'screen accounts: Add account wizard — paste a setup token, test, done (task 527)', async () => {
    const name = `claude-wizard-${info.project.name}`;
    // The test call goes to a node's provider in reality: mocked here.
    await page.route('**/api/v1/accounts/*/refresh-limits', async (r) => {
      const id = r.request().url().split('/accounts/')[1]!.split('/')[0]!;
      const account = await (await page.request.get(`${base()}/api/v1/accounts/${id}`)).json();
      const windows = [
        { name: 'five_hour', utilization: 0.16, resets_at: null, status: 'allowed', window_minutes: null },
      ];
      return r.fulfill({
        json: { status: 'ok', reason: null, node_id: account.id, node_name: 'pi5-master', windows, account },
      });
    });
    await page.goto(`${base()}/accounts`);
    await settle(page);
    await page.getByRole('button', { name: 'Add AI account' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText('How does this account sign in?')).toBeVisible();
    await check(page, w, info, 'account-wizard-method');
    await dialog.getByRole('button').filter({ hasText: 'Paste a setup token' }).click();
    await expect(dialog.getByRole('textbox', { name: 'Command' })).toHaveValue('claude setup-token');
    await dialog.getByLabel('Setup token').fill('sk-ant-oat01-e2e-wizard-token'); // secret-scan: allow (fake)
    await dialog.getByLabel('Name').fill(name);
    await check(page, w, info, 'account-wizard-details');
    await dialog.getByRole('button', { name: 'Add account' }).click();
    await expect(page.getByRole('dialog', { name: `${name} added` })).toBeVisible();
    // The stored account's free check runs by itself (Test connection, VM-2186); the tiny call is optional.
    await expect(page.getByRole('dialog').getByTestId('connection-result')).toBeVisible();
    await page.getByRole('dialog').getByRole('button', { name: 'Test with a call', exact: true }).click();
    await expect(page.getByText('Works — pi5-master got an answer.')).toBeVisible();
    await check(page, w, info, 'account-wizard-tested');
    await page.getByRole('dialog').getByRole('button', { name: 'Done' }).click();
    // The credential went into an auto-named vault secret, never visible again.
    const acc = await api<{ secret: string }>(page, `/accounts/${name}`);
    expect(acc.secret).toBe(`VIBEM_ACCOUNT_${name.toUpperCase().replace(/-/g, '_')}`);
    await expect(page.getByText('sk-ant-oat01-e2e-wizard-token')).toHaveCount(0); // secret-scan: allow (fake)
    await page.request.delete(`${base()}/api/v1/accounts/${name}`);
  });
  await step(page, 'screen accounts: Add account wizard — Claude "Log in here" through a node (task 545)', async () => {
    const name = `claude-here-${info.project.name}`;
    const loginId = '01JZ5450000000000000000001';
    const url =
      'https://claude.com/cai/oauth/authorize?code=true&client_id=e2e&response_type=code&redirect_uri=https%3A%2F%2F' +
      'platform.claude.com%2Foauth%2Fcode%2Fcallback&scope=user%3Ainference&code_challenge=' +
      'x'.repeat(43) +
      '&state=' +
      'y'.repeat(43);
    // The node side (claude setup-token in a container) is mocked: the seeded master has no live node. Its node is
    // reported ready, so Start is offered (VM-401 disables it without a ready node).
    await page.route('**/api/v1/nodes?*', async (r) => {
      const res = await r.fetch();
      const body = (await res.json()) as { items: { status: string }[] };
      await r.fulfill({ response: res, json: { ...body, items: body.items.map((n) => ({ ...n, status: 'ready' })) } });
    });
    let finished: unknown;
    let cancelled = 0;
    await page.route('**/api/v1/accounts/setup-token', (r) =>
      r.fulfill({
        json: {
          login_id: loginId,
          node_id: '01JZ5450000000000000000NOD',
          node_name: 'pi5-master',
          url,
          expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
        },
      }),
    );
    await page.route(`**/api/v1/accounts/setup-token/${loginId}`, async (r) => {
      if (r.request().method() === 'DELETE') {
        cancelled++;
        return r.fulfill({ json: { ok: true } });
      }
      finished = r.request().postDataJSON();
      // Create the account for real (with a fake token) so the Test step has one.
      const created = await page.request.post(`${base()}/api/v1/accounts`, {
        data: { provider: 'claude', name, kind: 'subscription', credential: 'sk-ant-oat01-e2e-here' }, // secret-scan: allow (fake)
      });
      return r.fulfill({ json: await created.json() });
    });
    await page.goto(`${base()}/accounts`);
    await settle(page);
    await page.getByRole('button', { name: 'Add AI account' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button').filter({ hasText: 'Log in here' }).click();
    await dialog.getByLabel('Name').fill(name);
    await dialog.getByRole('button', { name: 'Start', exact: true }).click();
    const open = dialog.getByRole('link', { name: 'Open sign-in page' });
    await expect(open).toHaveAttribute('href', url);
    await expect(open).toHaveAttribute('target', '_blank');
    await expect(dialog).toContainText('Running on pi5-master');
    await expect(dialog.getByRole('button', { name: 'Finish' })).toBeDisabled();
    await dialog.getByLabel('Paste the code').fill('e2e-code#state');
    await check(page, w, info, 'account-wizard-login-here');
    await dialog.getByRole('button', { name: 'Finish' }).click();
    await expect(page.getByRole('dialog', { name: `${name} added` })).toBeVisible();
    expect(finished).toEqual({ code: 'e2e-code#state', create: expect.objectContaining({ name }) });
    expect(cancelled).toBe(0);
    await page.getByRole('dialog').getByRole('button', { name: 'Done' }).click();
    // Re-login of the Claude account defaults to "Log in here"; closing a started login cancels it on the node.
    await settle(page);
    await accountAction(page, name, `Replace the credential of ${name}`);
    const relogin = page.getByRole('dialog');
    await expect(relogin.getByRole('radio', { name: 'Log in here (recommended)' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await relogin.getByRole('button', { name: 'Start', exact: true }).click();
    await expect(relogin.getByRole('link', { name: 'Open sign-in page' })).toBeVisible();
    await check(page, w, info, 'account-relogin-login-here');
    await relogin.getByRole('button', { name: 'Cancel' }).click();
    await expect.poll(() => cancelled).toBe(1);
    await page.request.delete(`${base()}/api/v1/accounts/${name}`);
  });
  await step(
    page,
    'entity links: an account deep link marks it; node pills and node runs link on (VM-2159)',
    async () => {
      const accounts = (await api<{ items: (Item & { name: string })[] }>(page, '/accounts?limit=100')).items;
      const codex = accounts.find((a) => a.name === 'codex-pi')!;
      await page.goto(`${base()}/integrations/ai?account=${codex.id}`);
      await settle(page);
      const focused = page.locator(`[data-account-id="${codex.id}"]`).locator('visible=true');
      await expect(focused).toHaveAttribute('aria-current', 'true');
      await expect(focused).toBeInViewport();
      const pill = focused.locator('a[data-entity="node"]').first();
      await expect(pill).toHaveAttribute('href', /^\/nodes\/[0-9A-Z]{26}$/);
      await check(page, w, info, 'entity-links-account');
      await pill.click();
      await expect(page).toHaveURL(/\/nodes\/[0-9A-Z]{26}$/);
      await settle(page);
      // The node's runs: the project and task link to their pages, the run id opens the run.
      const project = page.locator('#main a[data-entity="project"]').locator('visible=true').first();
      await expect(project).toHaveAttribute('href', /^\/(projects\/[^/]+|controller)$/);
      await expect(page.locator('#main a[data-entity="task"]').locator('visible=true').first()).toHaveAttribute(
        'href',
        /^\/projects\/[^/]+\/board\?task=[A-Z]+-\d+$/,
      );
      await check(page, w, info, 'entity-links-node-runs');
    },
  );
  expect(w.problems).toEqual([]);
});

test('board: lanes, columns and the research side mode', async ({ page }, info) => {
  test.setTimeout(300_000);
  const w = watch(page);
  await step(page, 'board cards and list rows show the run working on a task (VM-397)', async () => {
    // The seeded node gets no heartbeats: after a minute it is unreachable and the live mark turns red (node down, VM-683)
    // instead of the accent (VM-741). The node list is kept fresh, as the other node tests do.
    await page.route(/\/api\/v1\/nodes(\?.*)?$/, async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      const res = await r.fetch();
      const body = (await res.json()) as { items: Record<string, unknown>[] };
      await r.fulfill({ response: res, json: { ...body, items: body.items.map(freshNode) } });
    });
    const music = await api<Item>(page, '/projects/sync-music');
    type R = Item & { mode: string; task_ids: string[]; lane_id: string | null };
    const runs = (await api<{ items: R[] }>(page, `/runs?project=${music.id}&limit=100`)).items;
    const live = runs.find((r) => r.status === 'running' && r.lane_id && r.task_ids.length)!;
    expect(live, 'seeded live lane run').toBeTruthy();
    const task = await api<{ key: string; title: string }>(page, `/tasks/${live.task_ids[0]}`);
    const short = live.id.slice(-8).toLowerCase();
    const accent = () =>
      page.evaluate(() => {
        const probe = document.createElement('span');
        probe.style.color = 'var(--ac)';
        document.body.append(probe);
        const c = getComputedStyle(probe).color;
        probe.remove();
        return c;
      });
    await page.goto(`${base()}/`);
    await page.goto(`${base()}/projects/sync-music/board`);
    await settle(page);
    // Phones show one column: open In progress, where the live task is.
    const card = page.locator('article[data-live]').filter({ visible: true }).filter({ hasText: task.key });
    await expect(card).toHaveCount(1);
    await expect(card).toHaveCSS('border-top-color', await accent());
    await expect(card.getByTestId('live-run')).toContainText(`dev run ${short} · pi5-master`);
    // Only tasks with an active run are marked.
    expect(await page.locator('article[data-live]').filter({ visible: true }).count()).toBe(1);
    await check(page, w, info, 'board397-kanban');
    await page.goto(`${base()}/projects/sync-music/board?view=list`);
    await settle(page);
    const row = page.locator('li', { hasText: task.title }).filter({ visible: true }).first();
    await expect(row.getByTestId('live-run')).toContainText(`run ${short}`);
    await check(page, w, info, 'board397-list');
    // VM-2158: the live run and its node are links; a click on the row's title still opens the task.
    const mark = row.getByTestId('live-run');
    await expect(mark.locator('a[data-entity="run"]')).toHaveAttribute('href', `/projects/sync-music/runs/${live.id}`);
    await expect(mark.locator('a[data-entity="node"]')).toHaveAttribute('href', /^\/nodes\/[0-9A-Z]{26}$/);
    await row.getByText(task.title).click();
    await expect(page).toHaveURL(new RegExp(`[?&]task=${task.key}(&|$)`));
  });
  await step(page, 'list: select two tasks and change their priority, 1280 and 390 px (VM-2825)', async () => {
    const music = await api<Item>(page, '/projects/sync-music');
    type T = { id: string; key: string; title: string; priority: number };
    const tasks = async () => (await api<{ items: T[] }>(page, `/projects/${music.id}/tasks?limit=200`)).items;
    const two = (await tasks()).filter((t) => t.priority === 2).slice(0, 2);
    expect(two, 'two seeded P2 tasks').toHaveLength(2);
    const now = async () => (await tasks()).filter((t) => two.some((x) => x.id === t.id)).map((t) => t.priority);
    const bar = page.getByTestId('task-bulk-bar');
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(`${base()}/projects/sync-music/board?view=list`);
      await settle(page);
      if (width === 390) {
        // A long press on the first row starts the selection; then a tap on a row ticks it.
        const row = page.locator('li [data-row]', { hasText: two[0]!.title });
        await expect(row.getByTestId('bulk-check')).toBeHidden();
        await row.dispatchEvent('pointerdown', { pointerType: 'touch', isPrimary: true });
        await expect(bar).toContainText('1 selected');
        await row.dispatchEvent('pointerup', { pointerType: 'touch', isPrimary: true });
        // The next touch: its click counts again.
        const second = page.locator('li [data-row]', { hasText: two[1]!.title });
        await second.click();
      } else {
        for (const t of two) await page.getByRole('checkbox', { name: `Select ${t.key}`, exact: true }).click();
      }
      await expect(bar).toContainText('2 selected');
      await bar.getByRole('button', { name: 'Priority' }).click();
      await page.getByRole(width === 390 ? 'button' : 'menuitem', { name: 'P0 urgent' }).click();
      await expect(bar).toContainText('Priority P0: 2 changed.');
      expect(await now()).toEqual([0, 0]);
      await check(page, w, info, `board-list-bulk-${width}`);
      await bar.getByRole('button', { name: 'Undo' }).click();
      await expect(bar).toContainText('Undo: Priority P0: 2 set back.');
      expect(await now()).toEqual([2, 2]);
    }
  });
  await step(page, 'task: cancel it as a duplicate, 1280 and 390 px (VM-2826)', async () => {
    const music = await api<Item>(page, '/projects/sync-music');
    type T = { id: string; key: string; status: string; duplicate_of?: string | null };
    const create = (title: string) =>
      page.request
        .post(`${base()}/api/v1/projects/${music.id}/tasks`, {
          data: { title, status: 'backlog', allow_duplicate: true },
        })
        .then(async (r) => (await r.json()) as T);
    for (const width of [1280, 390]) {
      const original = await create(`Loudness meter ${width}`);
      const double = await create(`Second wish for a meter at ${width}`);
      await page.setViewportSize({ width, height: 844 });
      await page.goto(`${base()}/projects/sync-music/board?task=${double.key}`);
      await settle(page);
      await page.getByRole('button', { name: 'More actions' }).click();
      await page.getByRole(width === 390 ? 'button' : 'menuitem', { name: 'Cancel task…' }).click();
      const dialog = page.getByRole('dialog', { name: `Cancel ${double.key}?` });
      await dialog.getByLabel('Duplicate of').fill(`meter ${width}`);
      await dialog.getByRole('button', { name: new RegExp(original.key) }).click();
      await check(page, w, info, `task-cancel-duplicate-${width}`);
      // The other layout (a phone turned on its side) keeps the open dialog and the picked task (VM-3091).
      await page.setViewportSize({ width: width === 390 ? 1280 : 390, height: 844 });
      await expect(page.getByTestId('task-action-bar')).toHaveCount(width === 390 ? 0 : 1);
      await expect(dialog.getByRole('button', { name: 'Cancel as duplicate' })).toBeVisible();
      await page.setViewportSize({ width, height: 844 });
      await expect(page.getByTestId('task-action-bar')).toHaveCount(width === 390 ? 1 : 0);
      await dialog.getByRole('button', { name: 'Cancel as duplicate' }).click();
      await expect(dialog).toHaveCount(0);
      expect(await api<T>(page, `/tasks/${double.key}`)).toMatchObject({
        status: 'cancelled',
        duplicate_of: original.id,
      });
      // The link there and the link back.
      const links = page.getByTestId('task-duplicates');
      await expect(links).toContainText('Duplicate of');
      await links.getByRole('button', { name: new RegExp(original.key) }).click();
      await expect(links).toContainText('Cancelled duplicate');
      await expect(links).toContainText(double.key);
    }
  });
  await step(page, 'task: later, when another one is merged, 1280 and 390 px (VM-2827)', async () => {
    const music = await api<Item>(page, '/projects/sync-music');
    type T = { id: string; key: string; title: string; status: string };
    for (const width of [1280, 390]) {
      const first = (await (
        await page.request.post(`${base()}/api/v1/projects/${music.id}/tasks`, {
          data: { title: `Rename the tempo field ${width}`, status: 'backlog', allow_duplicate: true },
        })
      ).json()) as T;
      await page.setViewportSize({ width, height: 844 });
      await page.goto(`${base()}/projects/sync-music/board`);
      await settle(page);
      await page.locator('#main button[title="New task"]').click();
      const dialog = page.getByRole('dialog', { name: 'New task' });
      await dialog.getByLabel('Title').fill(`Drop the old tempo column ${width}`);
      await dialog.getByRole('button', { name: /^More fields/ }).click();
      await dialog.getByRole('radio', { name: 'Later, when…' }).click();
      await dialog.getByLabel('Task', { exact: true }).fill(`tempo field ${width}`);
      await dialog.getByRole('button', { name: new RegExp(first.key) }).click();
      await check(page, w, info, `task-later-form-${width}`);
      await dialog.getByRole('button', { name: 'Create task' }).click();
      await expect(dialog).toHaveCount(0);
      // The drawer opens on it with the condition in words.
      await expect(
        page.getByRole('complementary', { name: 'Task details' }).getByTestId('task-followup'),
      ).toContainText(`Waits until ${first.key} is merged`);
      await check(page, w, info, `task-later-drawer-${width}`);
    }
  });
  await step(page, 'board: long columns never overlap cards; only the columns scroll', async () => {
    const projects = await api<{ items: (Item & { slug?: string })[] }>(page, '/projects?limit=100');
    const shop = projects.items.find((p) => p.slug === 'shop')!;
    const seeded = await api<{ items: Record<string, unknown>[] }>(page, `/projects/${shop.id}/tasks?limit=1`);
    const t0 = seeded.items[0]!;
    const words = 'split repo into public and internal clean the public tree move internal docs scripts'.split(' ');
    const tasks = Array.from({ length: 70 }, (_, i) => ({
      ...t0,
      id: `01JZZZZZZZZZZZZZZZZZZZ${String(i).padStart(4, '0')}`,
      key: `VM-${100 + i}`,
      title: `${i % 7 === 3 ? 'Імпорт показників лічильників — ' : ''}${words.slice(0, 3 + ((i * 5) % 14)).join(' ')} (${i})`,
      status: i < 55 ? 'ready' : i < 62 ? 'backlog' : i < 66 ? 'in_progress' : 'done',
      priority: i % 4,
      labels: i % 3 === 0 ? ['m5', 'owner', 'bug'] : [],
      depends_on: i % 5 === 0 ? [t0.id] : [],
      owner_review: i % 6 === 0,
      version: 1,
    }));
    await mockTasks(page, shop.id, tasks);
    // The node of the shop's live run is unreachable (VM-753): the project header gains a "node … unreachable" line
    // once the node list arrives, after the board measured its height; the board re-measures, the page still does not
    // scroll (it scrolled 17 px on a phone). Stubbed rather than waited for, so the case is always covered.
    await page.route(/\/api\/v1\/nodes(\?.*)?$/, async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      const res = await r.fetch();
      const body = (await res.json()) as { items: Record<string, unknown>[] };
      const stale = (n: Record<string, unknown>) => {
        const hb = n.last_heartbeat as Record<string, unknown> | null | undefined;
        const at = new Date(Date.now() - 600_000).toISOString();
        return { ...n, status: 'unreachable', last_heartbeat: hb ? { ...hb, at } : hb };
      };
      await r.fulfill({ response: res, json: { ...body, items: body.items.map(stale) } });
    });
    await page.goto(`${base()}/projects/shop/board`);
    const todo = page.locator('section[data-column="todo"]');
    await expect(todo.getByText('VM-100', { exact: true })).toBeVisible();
    await expect(page.getByTestId('project-headline')).toHaveAttribute('data-kind', 'node');
    await quiet(page);
    const overlaps = () =>
      todo.evaluate((col) => {
        const boxes = [...col.querySelectorAll('article')].map((a) => a.getBoundingClientRect());
        let bad = 0;
        for (let i = 0; i < boxes.length; i++)
          for (let j = i + 1; j < boxes.length; j++) {
            const a = boxes[i]!;
            const b = boxes[j]!;
            if (a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5 && a.left < b.right && b.left < a.right) bad++;
          }
        // Separator and zones also never overlap the cards above them.
        const sep = col.querySelector('[role="separator"]')!.getBoundingClientRect();
        const ready = col.querySelector('[data-drop-zone="todo"]')!.getBoundingClientRect();
        return { bad, cards: boxes.length, sepBelowReady: sep.top >= ready.bottom - 0.5 };
      });
    expect(await overlaps()).toEqual({ bad: 0, cards: 62, sepBelowReady: true });
    // The page does not scroll vertically; the column does.
    const scroll = () =>
      page.evaluate(() => {
        const main = document.getElementById('main')!;
        const list = document.querySelector('section[data-column="todo"] [data-testid="column-scroll"]')!;
        return {
          page: main.scrollHeight - main.clientHeight,
          doc: document.documentElement.scrollHeight - document.documentElement.clientHeight,
          column: list.scrollHeight - list.clientHeight,
        };
      });
    const s = await scroll();
    expect(s.page, 'main scrolls').toBeLessThanOrEqual(1);
    expect(s.doc, 'document scrolls').toBeLessThanOrEqual(1);
    expect(s.column).toBeGreaterThan(500);
    await check(page, w, info, 'board-long-column');
    // Scrolled half-way and to the end: still no overlap.
    for (const at of [0.5, 1]) {
      await todo.getByTestId('column-scroll').evaluate((el, f) => (el.scrollTop = el.scrollHeight * f), at);
      await page.waitForTimeout(100);
      expect((await overlaps()).bad).toBe(0);
    }
    await check(page, w, info, 'board-long-column-scrolled');
  });
  await step(
    page,
    'New task without a title: Title marked invalid, focused and scrolled into view (VM-418)',
    async () => {
      // Shorter than the form at 1280 too (the audit saw it at 800 px height), so Title leaves the screen on submit.
      await page.setViewportSize({ width: 1280, height: 700 });
      await page.goto(`${base()}/projects/shop/board?new=1`);
      await page.reload();
      await settle(page);
      const dialog = page.getByRole('dialog', { name: 'New task' });
      const title = dialog.getByRole('textbox', { name: 'Title' });
      await expect(title).toBeFocused();
      await expect(title).not.toHaveAttribute('aria-invalid');
      // The bottom row stays in view while the fields scroll above it (VM-2745).
      const create = dialog.getByRole('button', { name: 'Create task' });
      await expect(create).toBeInViewport({ ratio: 1 });
      await dialog.getByRole('button', { name: 'More fields' }).click();
      await dialog.getByText('Start in', { exact: true }).scrollIntoViewIfNeeded();
      await expect(title, 'Title still on screen before submit').not.toBeInViewport();
      await expect(create).toBeInViewport({ ratio: 1 });
      await create.click();
      await expect(title).toHaveAttribute('aria-invalid', 'true');
      await expect(title).toBeFocused();
      await expect(title).toBeInViewport();
      const error = dialog.getByRole('alert').filter({ hasText: 'The title is required.' });
      await expect(error).toBeVisible();
      await expect(error).toBeInViewport();
      await expect(title).toHaveAccessibleDescription('The title is required.');
      // Red border: the theme's --red, not the plain border colour.
      const colors = await title.evaluate((el) => {
        const probe = document.createElement('span');
        probe.style.color = 'var(--red)';
        document.body.append(probe);
        const red = getComputedStyle(probe).color;
        probe.remove();
        return { border: getComputedStyle(el).borderTopColor, red };
      });
      expect(colors.border, 'Title border').toBe(colors.red);
      await check(page, w, info, 'new-task-empty-title');
      // Typing clears the mark; nothing was created.
      await title.fill('x');
      await expect(title).not.toHaveAttribute('aria-invalid');
      await expect(error).toHaveCount(0);
      // Closing with typed text asks first; Escape on the question keeps the form (VM-2529).
      const ask = page.getByRole('dialog', { name: 'Discard new task?' });
      await page.keyboard.press('Escape');
      await expect(ask).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(ask).toHaveCount(0);
      await expect(title).toHaveValue('x');
      await page.mouse.click(20, 350);
      await ask.getByRole('button', { name: 'Discard' }).click();
      await expect(dialog).toHaveCount(0);
    },
  );
  await step(
    page,
    'no node runs design tasks: health item in the Inbox, warning on the ready card (VM-770)',
    async () => {
      const shop = await api<Item>(page, '/projects/shop');
      const at = new Date().toISOString();
      // The scheduler is off on test masters: the item and the status are stubbed with the master's own wording.
      const seeded = await api<{ items: Record<string, unknown>[] }>(page, '/inbox?status=open&type=health&limit=1');
      const reason =
        'design run: no node can take the run: pi5-master: design runs not allowed (node setting runtime.allowed_modes)';
      const item = {
        ...seeded.items[0],
        id: '01KVM770DESIGN000000000001',
        type: 'health',
        status: 'open',
        urgency: 'urgent',
        project_id: shop.id,
        run_id: null,
        node_id: null,
        account_id: null,
        options: [],
        default_option: null,
        answer: null,
        muted_until: null,
        dedup_key: `placement:${shop.id}:design`,
        title: 'Design runs cannot start in Shop',
        context: [
          `Since ${at.slice(0, 10)} ${at.slice(11, 16)} UTC no design run of Shop could start, though design tasks are ready:`,
          '',
          `> ${reason}`,
          '',
          'Waiting design tasks: SH-90.',
          'Parents held back by them: SH-3 (waits for SH-90).',
          '',
          "Fix: allow design runs on a node (node page → Placement → Allowed modes), or change the task's type.",
          '',
          'This item resolves itself when a design run of the project starts or no ready design task is left.',
        ].join('\n'),
        thread: [],
        created_at: at,
        updated_at: at,
      };
      await page.route('**/api/v1/inbox?**', async (r) => {
        if (r.request().method() !== 'GET') return r.fallback();
        const url = new URL(r.request().url());
        const res = await r.fetch();
        const body = (await res.json()) as { items: Record<string, unknown>[] };
        const type = url.searchParams.get('type');
        const status = url.searchParams.get('status');
        const add = (!type || type === 'health') && (!status || status === 'open');
        return r.fulfill({ response: res, json: { ...body, items: add ? [item, ...body.items] : body.items } });
      });
      await page.route(`**/api/v1/inbox/${item.id}`, (r) => r.fulfill({ json: item }));
      await page.goto(`${base()}/inbox?type=health&item=${item.id}`);
      await settle(page);
      await expect(page.getByText('Design runs cannot start in Shop').filter({ visible: true }).first()).toBeVisible();
      await expect(
        page
          .getByText(/allow design runs on a node/)
          .filter({ visible: true })
          .first(),
      ).toBeVisible();
      await expect(
        page
          .getByText(/Parents held back by them: SH-3/)
          .filter({ visible: true })
          .first(),
      ).toBeVisible();
      await check(page, w, info, 'inbox-health-design-nowhere');

      // The board: a ready design task gets the warning with a link to the nodes; the scheduler status says why.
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
                reason: 'ready design work cannot start: no node allows design runs',
                side: [
                  {
                    mode: 'design',
                    state: 'waiting',
                    reason,
                    runs: 0,
                    nowhere: { reason: 'no node allows design runs', types: ['design'] },
                  },
                ],
              },
            ],
          },
        }),
      );
      await changeBoard(page, shop.id, (tasks) => [
        {
          ...tasks[0]!,
          id: '01KVM770DESIGNTASK00000001',
          key: 'SH-90',
          title: 'Draw the checkout page',
          type: 'design',
          status: 'ready',
          mode: 'any',
          labels: [],
          depends_on: [],
          parent_id: null,
          milestone_id: null,
          waiting_on: null,
        },
        ...tasks,
      ]);
      await page.goto(`${base()}/projects/shop/board`);
      await settle(page);
      const card = page.getByRole('article', { name: 'SH-90 Draw the checkout page' });
      const warning = card.getByTestId('mode-nowhere');
      await expect(warning).toHaveText('no node runs design tasks');
      await expect(warning).toHaveAttribute('href', '/nodes');
      // Only that card: other ready tasks have other types.
      await expect(page.getByTestId('mode-nowhere')).toHaveCount(1);
      await card.scrollIntoViewIfNeeded();
      await check(page, w, info, 'board-design-nowhere');
      await warning.click();
      await expect(page).toHaveURL(/\/nodes$/);
      expect(w.problems, 'design-nowhere: errors').toEqual([]);
    },
  );
  await step(
    page,
    'research tasks: board type filter and the runs list mode (VM-224; dev runs take them since VM-1839)',
    async () => {
      const created = await page.request.post(`${base()}/api/v1/projects/shop/tasks`, {
        data: { title: 'Compare message queues for the order events', type: 'research', allow_duplicate: true },
      });
      expect(created.ok()).toBe(true);
      const task = (await created.json()) as { id: string; key: string };
      try {
        // VM-1839: research and design tasks go to the work slot's dev runs, so a ready research task opens no side
        // line (side lines show only recorded research/design runs and design variants).
        await page.goto(`${base()}/projects/shop/board?type=research`);
        await settle(page);
        await openProjectStatus(page);
        await expect(page.locator('[data-testid="project-side-line"]')).toHaveCount(0);
        // Board: only research tasks.
        // The type filter shows as a removable chip (VM-1441: the select lives in the Filters popover).
        await expect(page.getByRole('button', { name: 'Remove filter Type: research' })).toBeVisible();
        await expect(page.getByText('Compare message queues for the order events').first()).toBeVisible();
        await expect(page.getByText('SH-12', { exact: true })).toHaveCount(0);
        await check(page, w, info, 'research-board-filter');
        // Runs list (VM-1841): research tasks run in dev runs, so the Mode select no longer offers research; a saved
        // ?mode=research link still filters by it (old runs) and the select shows it while selected. The select is
        // hidden on a phone (the filter sheet has the modes), so its options are checked without interacting.
        await page.goto(`${base()}/projects/shop/runs`);
        await settle(page);
        const mode = page.locator('select[aria-label="Mode"]');
        await expect(mode.locator('option[value="dev"]')).toHaveCount(1);
        await expect(mode.locator('option[value="research"]')).toHaveCount(0);
        await page.goto(`${base()}/projects/shop/runs?mode=research`);
        await settle(page);
        await expect(mode).toHaveValue('research');
        await check(page, w, info, 'research-runs-filter');
      } finally {
        await page.request.patch(`${base()}/api/v1/tasks/${task.id}`, {
          data: { status: 'cancelled', reason: 'e2e cleanup of the research filter test' },
        });
      }
    },
  );
  await step(page, 'lanes: the project header names each stream that does not run and why (VM-184)', async () => {
    // The e2e master runs no scheduler (no node): the per-stream status is mocked on the real response.
    await page.route('**/api/v1/scheduler', async (r) => {
      const res = await r.fetch();
      const body = (await res.json()) as { projects: { slug: string; streams?: unknown[] }[] };
      for (const p of body.projects) {
        if (p.slug !== 'sync-music') continue;
        p.streams = [
          { stream: 'A', lane_id: null, state: 'running', reason: 'dev run 4KQ9ZX running' },
          { stream: 'B', lane_id: null, state: 'waiting', reason: 'paused: merge conflict: SM-12' },
          {
            stream: 'C',
            lane_id: null,
            state: 'waiting',
            reason:
              'cannot start: no node can take the run: steamdeck: at its run limit (capacity.max_runs 1); pi: too hot (81 °C ≥ 80 °C)',
          },
          {
            stream: 'main',
            lane_id: null,
            state: 'idle',
            reason: 'no actionable dev task in the main stream: SM-6 waits for SM-7 (waiting)',
          },
        ];
      }
      await r.fulfill({ response: res, json: body });
    });
    await page.goto(`${base()}/projects/sync-music/board`);
    await settle(page);
    // Behind the header's one status line (VM-2756).
    await openProjectStatus(page);
    const lines = page.getByTestId('project-stream-line');
    await expect(lines).toHaveCount(3);
    await expect(lines.nth(0)).toContainText('Lane B · waiting: paused: merge conflict: SM-12');
    await expect(lines.nth(1)).toContainText('capacity.max_runs 1');
    await expect(lines.nth(2)).toContainText('Main stream · idle:');
    await check(page, w, info, 'lanes-streams-status');
  });
  await step(
    page,
    'board: compact Lanes panel — 5 lanes fit in a strip, details on click, collapse remembered, phone collapsed (VM-481)',
    async () => {
      // Five open lanes: the three seeded ones plus two with many owned paths and a long justification (mocked).
      await page.route(/\/api\/v1\/projects\/[^/]+\/lanes\?/, async (r) => {
        if (r.request().method() !== 'GET') return r.fallback();
        const res = await r.fetch();
        const body = (await res.json()) as { items: Record<string, unknown>[] };
        const base0 = body.items[0]!;
        const extra = (key: string, name: string) => ({
          ...base0,
          id: `01JZZZZZZZZZZZZZZZZZZZLAN${key}`,
          key,
          name,
          tasks: [],
          paused: null,
          idle_reason: 'no actionable dev task in the lane',
          progress: { total: 7, done: 2, open: 5 },
          owned_paths: Array.from({ length: 10 }, (_, i) => `packages/master/src/${name.toLowerCase()}-${i}/**`),
          justification: `${name}: `.concat(
            'disjoint from the other lanes; its dependency chain stays inside the lane. '.repeat(5),
          ),
        });
        await r.fulfill({
          response: res,
          json: { ...body, items: [...body.items, extra('D', 'Registry'), extra('E', 'Deployments')] },
        });
      });
      await page.route(/\/api\/v1\/projects\/[^/]+\/config\?/, async (r) => {
        if (r.request().method() !== 'GET') return r.fallback();
        const res = await r.fetch();
        const json = (await res.json()) as { effective?: { workflow?: Record<string, unknown> } };
        if (json.effective?.workflow) json.effective.workflow.max_dev_runs = 5;
        await r.fulfill({ response: res, json });
      });
      await page.goto(`${base()}/projects/sync-music/board`);
      await page.evaluate(() => localStorage.removeItem('vm-lanes-panel'));
      await page.reload();
      await settle(page);
      const panel = page.getByRole('region', { name: 'Lanes' });
      const toggle = panel.getByRole('button', { name: /^Lanes 5 of 5/ });
      const viewport = page.viewportSize()!;
      // Collapsed to one "Lanes 5 of 5" chip by default at every width (VM-1441); the first card on the first screen.
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      await expect(panel.getByRole('list', { name: 'Open lanes' })).toHaveCount(0);
      const card = page.locator('article [data-task-key]').filter({ visible: true }).first();
      await expect(card).toBeVisible();
      expect((await card.boundingBox())!.y, 'first card on the first screen').toBeLessThan(viewport.height - 60);
      await check(page, w, info, 'vm481-lanes-collapsed-default');
      await toggle.click();
      // Open: one compact item per lane, the strip at most ~120 px with the header; the toolbar on the first screen.
      await expect(toggle).toHaveAttribute('aria-expanded', 'true');
      const items = panel.getByRole('list', { name: 'Open lanes' }).getByRole('listitem');
      await expect(items).toHaveCount(5);
      expect((await panel.boundingBox())!.height, 'panel height').toBeLessThanOrEqual(160);
      const kanban = page
        .getByRole('radio', { name: 'Kanban' })
        .or(page.getByRole('button', { name: 'Kanban' }))
        .first();
      expect((await kanban.boundingBox())!.y, 'toolbar on the first screen').toBeLessThan(viewport.height - 40);
      // The paused lane names its merge task as a link.
      const laneB = items.filter({ hasText: 'paused' }).first();
      await expect(laneB.getByRole('link', { name: /^SM-\d+$/ })).toHaveAttribute('href', /board\?task=SM-\d+$/);
      await check(page, w, info, 'vm481-lanes-strip');
      // Details of one lane on click: owned paths, why, its tasks link, Close lane…; a second click hides them.
      await items.filter({ hasText: 'Registry' }).getByRole('button').click();
      const details = panel.getByRole('article', { name: 'Lane D details' });
      await expect(details).toBeVisible();
      await expect(details).toContainText('packages/master/src/registry-9/**');
      await expect(details).toContainText('its dependency chain stays inside the lane');
      await expect(details.getByRole('button', { name: 'Close lane…' })).toBeVisible();
      await expect(details.getByRole('link', { name: 'Its 7 tasks in the Lanes view' })).toHaveAttribute(
        'href',
        '/projects/sync-music/board?view=lanes&lane=D',
      );
      await check(page, w, info, 'vm481-lanes-details');
      // VM-1709: the click once timed out after the full-page screenshot (desktop, passed on the retry). Retry it in
      // short attempts, re-opening the details should they have folded meanwhile, so one lost click is not a flake.
      const closeDialog = page.getByRole('dialog', { name: 'Close lane D?' });
      await expect(async () => {
        if (await closeDialog.isVisible()) return; // an earlier attempt's click opened it late
        if (!(await details.isVisible())) await items.filter({ hasText: 'Registry' }).getByRole('button').click();
        await details.getByRole('button', { name: 'Close lane…' }).click({ timeout: loadMs(2000) });
        await expect(closeDialog).toBeVisible({ timeout: loadMs(1000) });
      }).toPass({ timeout: loadMs(10_000) });
      await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
      await items.filter({ hasText: 'Registry' }).getByRole('button').click();
      await expect(details).toHaveCount(0);
      // Collapse: the header line only, remembered across a reload.
      await toggle.click();
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      await page.reload();
      await settle(page);
      await expect(
        page.getByRole('region', { name: 'Lanes' }).getByRole('button', { name: /^Lanes 5 of 5/ }),
      ).toHaveAttribute('aria-expanded', 'false');
      await expect(page.getByRole('list', { name: 'Open lanes' })).toHaveCount(0);
      await check(page, w, info, 'vm481-lanes-collapsed');
      // A lane's tasks: the Lanes view filtered to it, Show all lanes back.
      await page.evaluate(() => localStorage.removeItem('vm-lanes-panel'));
      await page.goto(`${base()}/projects/sync-music/board?view=lanes&lane=A`);
      await settle(page);
      // VM-1458: a region of swimlanes, one per lane plus the main stream; lane A is ordered, so its tasks are its
      // numbered list (whose "Add a task…" options name free tasks too: scope the checks to the swimlanes).
      const board = page.getByRole('region', { name: 'Lanes board' });
      const mainStream = board.getByRole('region', { name: 'Main stream' });
      await expect(
        board.getByRole('region', { name: /^Lane A: / }).getByText('Playlist sync: conflict dialog', { exact: true }),
      ).toBeVisible();
      await expect(mainStream).toHaveCount(0);
      await check(page, w, info, 'vm481-lanes-view-one-lane');
      await page.getByRole('link', { name: 'Show all lanes' }).click();
      // The main stream's ready column shows its first cards; unfold it when the P3 task is past them.
      const ready = mainStream.getByRole('group', { name: /^ready \d+$/ });
      const more = ready.getByRole('button', { name: /^\+ \d+ more$/ });
      if (await more.count()) await more.click();
      await expect(ready.getByText('Docs: supported players matrix')).toBeVisible();
    },
  );
  await step(
    page,
    'board: a lane paused on a merge task whose run was lost shows as stuck in the strip, details and Lanes view (VM-632)',
    async () => {
      // The API: seeded lane B waits for a merge task in review whose merge run was lost.
      const lane = await api<{ paused: { reason: string } | null; stuck?: string }>(
        page,
        '/projects/sync-music/lanes/B',
      );
      const key = /SM-\d+/.exec(lane.paused?.reason ?? '')?.[0];
      expect(key, JSON.stringify(lane)).toBeTruthy();
      expect(lane.stuck).toBe(`its run was lost (${key} in review)`);
      await page.goto(`${base()}/projects/sync-music/board`);
      await page.evaluate(() => localStorage.removeItem('vm-lanes-panel'));
      await page.reload();
      await settle(page);
      const panel = page.getByRole('region', { name: 'Lanes' });
      // Collapsed by default (VM-1441): the chip says a lane is stuck.
      await panel.getByRole('button', { name: /^Lanes \d.* · 1 stuck/ }).click();
      const item = panel.getByRole('list', { name: 'Open lanes' }).getByRole('listitem').filter({ hasText: 'paused' });
      await expect(item).toContainText('paused (stuck): merge conflict:');
      await expect(item.getByRole('link', { name: key! })).toHaveAttribute('href', new RegExp(`board\\?task=${key}$`));
      await check(page, w, info, 'vm632-lane-stuck-strip');
      await item.getByRole('button').first().click();
      const details = panel.getByRole('article', { name: 'Lane B details' });
      await expect(details.getByTestId('lane-stuck')).toHaveText(`· stuck: its run was lost (${key} in review)`);
      await check(page, w, info, 'vm632-lane-stuck-details');
      // The Lanes view: lane B's row header says paused · stuck.
      await page.goto(`${base()}/projects/sync-music/board?view=lanes`);
      await settle(page);
      await expect(
        page.getByRole('region', { name: 'Lanes board' }).getByText('paused · stuck', { exact: true }),
      ).toBeVisible();
      await check(page, w, info, 'vm632-lanes-view-stuck');
    },
  );
  await step(
    page,
    'board: an ordered lane lists its tasks in order, the next one marked; drag or Alt+↑ reorders, add and remove edit the list (VM-863)',
    async () => {
      type L = { version: number; ordered: boolean; tasks: { key: string; title: string }[] };
      const before = await api<L>(page, '/projects/sync-music/lanes/A');
      expect(before.ordered).toBe(true);
      const keys = before.tasks.map((t) => t.key);
      expect(keys).toHaveLength(3);
      const keysNow = async () => (await api<L>(page, '/projects/sync-music/lanes/A')).tasks.map((t) => t.key);
      await page.goto(`${base()}/projects/sync-music/board`);
      await page.evaluate(() => localStorage.setItem('vm-lanes-panel', 'open'));
      await page.reload();
      await settle(page);
      const panel = page.getByRole('region', { name: 'Lanes', exact: true });
      // Lane A by its name, not the strip's first item; its button says whether the details are open.
      const laneA = panel
        .getByRole('list', { name: 'Open lanes' })
        .getByRole('listitem', { name: /^Lane A: / })
        .getByRole('button')
        .first();
      const details = panel.getByRole('article', { name: 'Lane A details' });
      const order = details.getByRole('region', { name: 'Lane A task order' });
      const rows = order.locator('[data-drag-item]');
      // VM-1714: the rows are in the DOM before they are laid out, and a test run once found the third one without a
      // box for 30 s (scrollIntoViewIfNeeded timed out; earlier boundingBox() answered null). Wait until all three are
      // visible, opening the details again (never toggling them shut) should they have folded meanwhile.
      const showRows = () =>
        expect(async () => {
          if ((await laneA.getAttribute('aria-expanded')) !== 'true') await laneA.click({ timeout: loadMs(2000) });
          await expect(rows).toHaveCount(3, { timeout: loadMs(2000) });
          for (const i of [0, 1, 2]) await expect(rows.nth(i)).toBeVisible({ timeout: loadMs(2000) });
        }).toPass({ timeout: loadMs(20_000) });
      await showRows();
      await expect(order).toContainText('Runs take the first unfinished task of the list.');
      // Seeded: done, in progress, ready — the in-progress one is next.
      await expect(rows.nth(1)).toContainText('next');
      await check(page, w, info, 'vm863-lane-order');
      try {
        // Drag the last task to the top. Both rows are measured in one pass in the page (the last one scrolled into
        // view first), so a re-render between two measurements cannot mix boxes of two lists; no actionability wait.
        await showRows();
        type Box = { x: number; y: number; width: number; height: number };
        let boxes: Box[] = [];
        await expect
          .poll(async () => {
            boxes = await rows.evaluateAll((els) => {
              els[2]?.scrollIntoView({ block: 'center' });
              return els.map((e) => {
                const r = e.getBoundingClientRect();
                return { x: r.x, y: r.y, width: r.width, height: r.height };
              });
            });
            return boxes.length === 3 && boxes.every((b) => b.width > 0 && b.height > 0);
          })
          .toBe(true);
        const from = boxes[2]!;
        const to = boxes[0]!;
        await page.mouse.move(from.x + 40, from.y + from.height / 2);
        await page.mouse.down();
        await page.mouse.move(from.x + 40, from.y - 10, { steps: 5 });
        await page.mouse.move(to.x + 40, to.y + 2, { steps: 10 });
        await page.mouse.up();
        const moved = [keys[2], keys[0], keys[1]];
        await expect.poll(keysNow).toEqual(moved);
        await expect(rows.first()).toContainText(moved[0]!);
        await check(page, w, info, 'vm863-lane-order-moved');
        // Add a free task first, then remove it again.
        const add = order.getByRole('combobox', { name: 'Task to add to lane A' });
        // The first option is the placeholder; the free tasks follow once the board's tasks are loaded.
        const options = add.locator('option');
        await expect.poll(() => options.count()).toBeGreaterThan(1);
        const option = (await options.nth(1).getAttribute('value'))!;
        await add.selectOption(option);
        await order.getByRole('combobox', { name: 'Where to add it' }).selectOption('start');
        await order.getByRole('button', { name: 'Add', exact: true }).click();
        await expect.poll(keysNow).toEqual([option, ...moved]);
        await order.getByRole('button', { name: `Remove ${option} from the lane` }).click();
        await expect.poll(keysNow).toEqual(moved);
      } finally {
        // The seeded order back for the other tests of this worker's master.
        const now = await api<L>(page, '/projects/sync-music/lanes/A');
        const res = await page.request.patch(`${base()}/api/v1/projects/sync-music/lanes/A`, {
          data: { tasks: keys },
          headers: { 'if-match': `"${now.version}"` },
        });
        expect(res.ok()).toBe(true);
      }
    },
  );
  await step(
    page,
    'board lanes: an expanded lane collapses on an outside click; the panel links the Lanes view with every lane setting (VM-1014)',
    async () => {
      type L = {
        version: number;
        name: string;
        owned_paths: string[];
        model: string | null;
        node: string | null;
        ordered: boolean;
        order_policy: string;
        wait_for_merge: boolean;
        tasks: { key: string }[];
      };
      const before = await api<L>(page, '/projects/sync-music/lanes/A');
      await page.goto(`${base()}/projects/sync-music/board`);
      await page.evaluate(() => localStorage.setItem('vm-lanes-panel', 'open'));
      await page.reload();
      await settle(page);
      const panel = page.getByRole('region', { name: 'Lanes' });
      await panel
        .getByRole('list', { name: 'Open lanes' })
        .getByRole('listitem')
        .first()
        .getByRole('button')
        .first()
        .click();
      const details = panel.getByRole('article', { name: 'Lane A details' });
      await expect(details).toBeVisible();
      // A click inside the details keeps them; one outside the panel collapses them.
      await details.getByRole('region', { name: 'Lane A task order' }).click({ position: { x: 5, y: 5 } });
      await expect(details).toBeVisible();
      // The phone layout and back (a full-page capture on a slow machine does it too) keeps the lane open (VM-3166).
      await page.setViewportSize({ width: 390, height: 860 });
      await expect(panel).toHaveCount(0);
      await page.setViewportSize({ width: 1280, height: 860 });
      await expect(details).toBeVisible();
      // Outside: the page body (a pointer press on no control of the panel).
      await page.locator('body').dispatchEvent('pointerdown');
      await expect(details).toBeHidden();
      await check(page, w, info, 'vm1014-lane-collapsed');

      // The panel's link opens Board › Lanes, with every lane setting (VM-1440).
      await panel.getByRole('link', { name: 'Open the Lanes view' }).click();
      await expect(page).toHaveURL(/\/projects\/sync-music\/board\?view=lanes$/);
      const tab = page.getByRole('region', { name: 'Lane controls' });
      await expect(tab.getByTestId('lanes-limit')).toContainText('lanes in use');
      // VM-2077/VM-2110: the link opens the setting itself.
      await expect(tab.getByRole('link', { name: 'Change limit' })).toHaveAttribute(
        'href',
        '/projects/sync-music/settings?setting=workflow.max_dev_runs',
      );
      await settle(page);
      await check(page, w, info, 'vm1014-lanes-tab');
      // Each swimlane's Settings opens the LaneDrawer with every setting of that lane (VM-1442).
      await page.getByRole('link', { name: 'Settings of lane A' }).click();
      await expect(page).toHaveURL(/[?&]lane_settings=A$/);
      const drawer = page.getByRole('dialog', { name: 'Lane A' });
      const a = drawer.getByRole('article', { name: 'Lane A settings' });
      await expect(a).toBeVisible();
      await settle(page);
      await check(page, w, info, 'vm1442-lane-drawer');
      const now = async () => api<L>(page, '/projects/sync-music/lanes/A');
      try {
        // Name, owned paths, preferred model and node, saved together.
        await a.getByRole('textbox', { name: 'Lane A name' }).fill(`${before.name} renamed`);
        await a
          .getByRole('textbox', { name: 'Lane A owned paths' })
          .fill([...before.owned_paths, 'docs/lane-a.md'].join('\n'));
        await a.getByRole('combobox', { name: 'Lane A preferred node' }).fill('');
        await a.getByRole('textbox', { name: 'Lane A preferred model' }).fill('claude-haiku-5-5');
        await a.getByRole('button', { name: 'Save', exact: true }).click();
        await expect
          .poll(async () => {
            const l = await now();
            return [l.name, l.owned_paths.at(-1), l.model];
          })
          .toEqual([`${before.name} renamed`, 'docs/lane-a.md', 'claude-haiku-5-5']);
        await expect(a.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
        // Order settings: policy and wait-for-merge, then by priority and in order again.
        const order = a.getByRole('region', { name: 'Lane A task order' });
        const policy = before.order_policy === 'stop' ? 'skip' : 'stop';
        await order.getByRole('combobox', { name: 'When the first task is held' }).selectOption(policy);
        await expect.poll(async () => (await now()).order_policy).toBe(policy);
        await order.getByRole('checkbox', { name: 'wait for merge' }).click(); // controlled: flips once the master answers
        await expect.poll(async () => (await now()).wait_for_merge).toBe(!before.wait_for_merge);
        await order.getByRole('radio', { name: 'By priority' }).click();
        await expect.poll(async () => (await now()).ordered).toBe(false);
        await order.getByRole('radio', { name: 'In this order' }).click();
        await expect.poll(async () => (await now()).ordered).toBe(true);
        // Close lane… asks first; Cancel keeps it open.
        await a.getByRole('button', { name: 'Close lane…' }).click();
        const dialog = page.getByRole('dialog', { name: /Close lane A/ });
        await expect(dialog).toBeVisible();
        await dialog.getByRole('button', { name: 'Cancel' }).click();
        await expect(a).toBeVisible();
        // Escape closes the drawer and drops it from the URL.
        await page.keyboard.press('Escape');
        await expect(drawer).toHaveCount(0);
        await expect(page).toHaveURL(/\/projects\/sync-music\/board\?view=lanes$/);
      } finally {
        // The seeded lane back for the other tests of this worker's master.
        const l = await now();
        const res = await page.request.patch(`${base()}/api/v1/projects/sync-music/lanes/A`, {
          data: {
            name: before.name,
            owned_paths: before.owned_paths,
            model: before.model,
            node: before.node,
            ordered: before.ordered,
            order_policy: before.order_policy,
            wait_for_merge: before.wait_for_merge,
            tasks: before.tasks.map((t) => t.key),
          },
          headers: { 'if-match': `"${l.version}"` },
        });
        expect(res.ok()).toBe(true);
      }
    },
  );
  await step(
    page,
    'Lanes tab with lanes off (workflow.max_dev_runs 1): no + Lane the master would refuse, a link to the setting, no "0 of 1" (VM-1259)',
    async () => {
      await page.goto(`${base()}/`);
      await page.goto(`${base()}/projects/kvartyrna-bukhhalteriia/lanes`);
      await settle(page);
      const tab = page.getByRole('region', { name: 'Lane controls' });
      await expect(tab).toContainText('Lanes off');
      await expect(tab).not.toContainText('0 of 1');
      await expect(tab.getByRole('button', { name: /\+ Lane/ })).toHaveCount(0);
      await expect(tab.getByRole('link', { name: 'Allow lanes…' })).toHaveAttribute(
        'href',
        '/projects/kvartyrna-bukhhalteriia/settings?setting=workflow.max_dev_runs',
      );
      await check(page, w, info, 'vm1259-lanes-off');
      await page.getByRole('region', { name: 'Lane controls' }).getByRole('link', { name: 'Allow lanes…' }).click();
      await expect(page).toHaveURL(/\/projects\/kvartyrna-bukhhalteriia\/settings\?setting=workflow\.max_dev_runs$/);
      expect(w.problems).toEqual([]);
    },
  );
  expect(w.problems).toEqual([]);
});

test('board: task drawer, task page and pause points', { tag: '@smoke' }, async ({ page }, info) => {
  test.setTimeout(240_000);
  const w = watch(page);
  await step(page, 'interaction: board task drawer', async () => {
    await page.goto(`${base()}/projects/shop/board`);
    await settle(page);
    await page.getByText('Cart badge shows stale count after login').first().click();
    await expect(page.locator('[aria-label="Task details"]').first()).toBeVisible();
    await check(page, w, info, 'board-drawer');
  });
  await step(
    page,
    'simple mode: lean board cards, the SHO-1 drawer and New task at 1280 and 390 px; expert unchanged (VM-2199)',
    async () => {
      const shop = await api<Item>(page, '/projects/shop');
      const backlog = (
        await api<{ items: { status: string }[] }>(page, `/projects/${shop.id}/tasks?limit=500`)
      ).items.filter((t) => t.status === 'backlog').length;
      const setMode = async (ui_mode: 'simple' | 'expert') => {
        const r = await page.request.patch(`${base()}/api/v1/preferences`, { data: { ui_mode } });
        expect(r.ok(), `ui_mode ${ui_mode}: ${r.status()}`).toBe(true);
      };
      const drawer = page.getByRole('complementary', { name: 'Task details' });
      const card = page.locator('article[aria-label^="SHO-1 "]').first();
      // Present in expert mode, absent in simple mode (counts include folded, hidden rows).
      const expectShown = async (shown: boolean, loc: ReturnType<Page['locator']>, what: string) => {
        if (shown) await expect(loc.first(), what).toBeAttached();
        else await expect(loc, what).toHaveCount(0);
      };
      try {
        for (const mode of ['simple', 'expert'] as const) {
          await setMode(mode);
          const expert = mode === 'expert';
          for (const width of [1280, 390]) {
            await page.setViewportSize({ width, height: width === 390 ? 844 : 860 });
            const tag = `${mode}-${width}`;
            // Board: the view list, Board settings, the empty backlog group, the P2 pill (no source tag for the owner).
            await page.goto(`${base()}/projects/shop/board`);
            await settle(page);
            await expect(card).toBeVisible();
            if (width === 1280) {
              const views = page.getByRole('radiogroup', { name: 'View' });
              await expectShown(expert, views.getByRole('radio', { name: 'Milestones' }), `Milestones view ${tag}`);
              await expectShown(expert, page.locator('button[title="Board settings"]'), `Board settings ${tag}`);
              // The owner as source is never tagged (VM-2751).
              await expect(card.getByText('owner', { exact: true }), `no owner tag ${tag}`).toHaveCount(0);
              if (!backlog) await expectShown(expert, page.getByText('No backlog'), `empty backlog ${tag}`);
            } else {
              await page.getByRole('button', { name: /^View: / }).click();
              const sheet = page.getByRole('dialog', { name: 'View' });
              await expectShown(expert, sheet.getByRole('radio', { name: 'Milestones' }), `Milestones view ${tag}`);
              await expectShown(expert, sheet.getByRole('radiogroup', { name: 'Card density' }), `density ${tag}`);
              await page.keyboard.press('Escape');
            }
            await expectShown(expert, card.getByText('P2', { exact: true }), `P2 pill ${tag}`);
            await check(page, w, info, `board2199-${tag}`);

            // The SHO-1 drawer: the expert fields, Commits, the Handoff title and the status buttons.
            await page.goto(`${base()}/projects/shop/board?task=SHO-1`);
            await settle(page);
            await expect(drawer).toContainText('Checkout: apply VAT per country');
            for (const label of ['Run profile', 'Model override', 'Commits']) {
              await expectShown(expert, drawer.getByText(label, { exact: true }), `${label} ${tag}`);
            }
            await expectShown(expert, drawer.getByText('Handoff', { exact: true }), `Handoff ${tag}`);
            await expectShown(!expert, drawer.getByText("Agent's report", { exact: true }), `Agent's report ${tag}`);
            if (width === 1280) {
              const actions = drawer.getByRole('group', { name: 'Status actions' });
              await expect(actions.getByRole('button', { name: 'Mark done' })).toBeVisible();
              // The other moves behind ⋯ in both modes (VM-2755); Escape closes the menu, not the drawer (VM-2508).
              await actions.getByRole('button', { name: 'More actions' }).click();
              await expect(page.getByRole('menuitem', { name: 'To review' })).toBeVisible();
              await expect(page.getByRole('menuitem', { name: expert ? 'Block…' : 'Put on hold…' })).toBeVisible();
              await page.keyboard.press('Escape');
              await expect(page.getByRole('menu')).toHaveCount(0);
              await expect(drawer).toBeVisible();
            } else {
              // The phone bar: Open run, then Mark done (simple) or To review (expert).
              const bar = page.getByTestId('task-action-bar');
              await expect(bar.getByRole('button', { name: expert ? 'To review' : 'Mark done' })).toBeVisible();
              await expectShown(expert, bar.getByRole('button', { name: 'To review' }), `bar To review ${tag}`);
            }
            await check(page, w, info, `drawer2199-${tag}`);

            // New task › More fields: run tuning only in expert mode; priorities as words in simple mode.
            await page.goto(`${base()}/projects/shop/board`);
            await settle(page);
            await page.locator('#main button[title="New task"]').click();
            const dialog = page.getByRole('dialog', { name: 'New task' });
            await expect(dialog).toBeVisible();
            await dialog.getByRole('button', { name: 'More fields' }).click();
            for (const label of ['Type', 'Size', 'Milestone', 'Labels', 'Depends on', 'Parent', 'Start in']) {
              await expect(dialog.getByText(label, { exact: true }).first(), `${label} ${tag}`).toBeVisible();
            }
            await expect(dialog.getByText(expert ? 'Owner review before done' : 'Check before done')).toBeVisible();
            for (const label of ['Mode', 'Verification', 'Paths', 'Max attempts', 'Run profile']) {
              await expectShown(expert, dialog.getByText(label, { exact: true }), `${label} ${tag}`);
            }
            const prio = dialog.getByLabel('Priority');
            await expect(prio.locator('option')).toHaveText(
              expert ? ['P0 urgent', 'P1', 'P2', 'P3'] : ['Urgent', 'High', 'Normal', 'Low'],
            );
            await check(page, w, info, `newtask2199-${tag}`);
            await dialog.getByRole('button', { name: 'Cancel' }).click();
          }
        }
      } finally {
        await setMode('expert');
      }
    },
  );
  await step(
    page,
    'a refused Block keeps its dialog and the typed note, from the drawer and the board (VM-2721)',
    async () => {
      const note = 'Waiting for the supplier: ask for the API key.';
      for (const from of ['drawer', 'board'] as const) {
        const res = await page.request.post(`${base()}/api/v1/projects/shop/tasks`, {
          data: { title: `Refused block ${from} ${info.project.name}`, status: 'ready', allow_duplicate: true },
        });
        expect(res.ok(), `create task: ${res.status()}`).toBe(true);
        const task = (await res.json()) as { id: string; key: string };
        // The task changes between the click and the master's answer: the first Block is stale.
        await page.route(
          `**/api/v1/tasks/${task.id}/block`,
          async (route) => {
            await page.request.patch(`${base()}/api/v1/tasks/${task.id}`, { data: { priority: 1 } });
            await route.continue();
          },
          { times: 1 },
        );
        await page.goto(`${base()}/projects/shop/board${from === 'drawer' ? `?task=${task.key}` : ''}`);
        await settle(page);
        if (from === 'drawer') {
          await page
            .getByRole('group', { name: 'Status actions' })
            .getByRole('button', { name: 'More actions' })
            .click();
          await page.getByRole('menuitem', { name: 'Block…' }).click();
        } else {
          await page.getByRole('button', { name: `Move ${task.key} to…` }).click();
          await page.getByRole('menuitem', { name: 'Blocked' }).click();
        }
        const dialog = page.getByRole('dialog', { name: `Block ${task.key}` });
        const send = dialog.getByRole('button', { name: 'Block', exact: true });
        await dialog.getByRole('textbox').fill(note);
        await send.click();
        await expect(dialog.getByRole('alert')).toContainText('Stale version');
        await expect(dialog.getByRole('textbox')).toHaveValue(note);
        // The task was loaded again: the same note goes through now.
        await settle(page);
        await send.click();
        await expect(dialog).toHaveCount(0);
        expect((await api<{ status: string }>(page, `/tasks/${task.id}`)).status).toBe('blocked');
      }
    },
  );
  await step(
    page,
    'task drawer resizes and remembers its width; the task opens in its own page and window (VM-1017)',
    async () => {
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
      await page.goto(`${base()}/projects/shop/board?task=${task.key}`);
      const drawer = page.getByRole('complementary', { name: 'Task details' });
      await expect(drawer).toContainText(task.title);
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
      await check(page, w, info, 'task1017-drawer-wide');
      await page.reload();
      await expect(drawer).toContainText(task.title);
      expect(Math.round((await drawer.boundingBox())!.width)).toBe(wide);
      // The keyboard works too: Home goes back to the default width.
      await page.getByRole('separator', { name: 'Resize task panel' }).focus();
      await page.keyboard.press('Home');
      await expect.poll(async () => Math.round((await drawer.boundingBox())!.width)).toBe(380);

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
      await check(page, w, info, 'task1017-page');
      await article.getByRole('link', { name: 'Board' }).click();
      await expect(page).toHaveURL(new RegExp(`/projects/shop/board\\?task=${task.key}$`));
      await expect(drawer).toContainText(task.title);
      await page.goto(`${base()}/projects/shop/tasks/NOPE-404`);
      await expect(page.getByText('Task not found')).toBeVisible();
    },
  );
  await step(
    page,
    'run profile: set account, model and effort in the drawer; card badge; clear (VM-1913)',
    async () => {
      const res = await page.request.post(`${base()}/api/v1/projects/shop/tasks`, {
        data: { title: `Run profile task ${info.project.name}`, allow_duplicate: true },
      });
      expect(res.ok(), `create task: ${res.status()}`).toBe(true);
      const task = (await res.json()) as { id: string; key: string };
      await page.goto(`${base()}/projects/shop/board?task=${task.key}`);
      const drawer = page.getByRole('complementary', { name: 'Task details' });
      await openFold(drawer, 'All fields');
      await drawer.getByRole('button', { name: 'Edit the run profile' }).click();
      const dialog = page.getByRole('dialog', { name: `Run profile of ${task.key}` });
      await dialog.getByRole('combobox', { name: 'Account' }).selectOption({ label: 'Any Claude account' });
      // Claude's efforts only: Codex's `ultra` is not offered.
      await expect(
        dialog.getByRole('combobox', { name: 'Effort' }).locator('option', { hasText: 'ultra' }),
      ).toHaveCount(0);
      await dialog.getByRole('combobox', { name: 'Model' }).fill('claude-opus-5-6');
      await dialog.getByRole('combobox', { name: 'Effort' }).selectOption('high');
      await dialog.getByRole('checkbox', { name: /Fall back to another account/ }).check();
      await check(page, w, info, 'vm1913-run-profile-dialog');
      await dialog.getByRole('button', { name: 'Save' }).click();
      await expect(dialog).toBeHidden();
      await expect(drawer.getByTestId('run-profile-badge')).toContainText('Claude · opus · high');
      const saved = await api<{ run_profile: unknown }>(page, `/tasks/${task.id}`);
      expect(saved.run_profile).toEqual({
        account: 'provider:claude',
        model: 'claude-opus-5-6',
        effort: 'high',
        allow_fallback: true,
      });
      // The board card carries the badge, on phones too.
      await page.goto(`${base()}/projects/shop/board`);
      await settle(page);
      const card = page.getByRole('article', { name: new RegExp(`^${task.key} `) });
      await expect(card.getByTestId('run-profile-badge')).toContainText('Claude · opus · high');
      await check(page, w, info, 'vm1913-card-badge');
      await page.setViewportSize({ width: 390, height: 844 });
      await settle(page);
      await expect(card.getByTestId('run-profile-badge')).toBeVisible();
      await check(page, w, info, 'vm1913-card-badge-phone');
      // Clear removes it.
      await page.setViewportSize({ width: 1280, height: 860 });
      await page.goto(`${base()}/projects/shop/board?task=${task.key}`);
      await openFold(drawer, 'All fields');
      await drawer.getByRole('button', { name: 'Edit the run profile' }).click();
      await dialog.getByRole('button', { name: 'Clear' }).click();
      await dialog.getByRole('button', { name: 'Save' }).click();
      await expect(dialog).toBeHidden();
      await expect(drawer.getByTestId('run-profile-badge')).toHaveCount(0);
      expect((await api<{ run_profile: unknown }>(page, `/tasks/${task.id}`)).run_profile).toBeNull();
    },
  );
  await step(
    page,
    'pause points: Pause after this in the task and milestone drawers, pending list with Remove (VM-175)',
    async () => {
      // A milestone of its own (the seed has none); a leftover of an aborted earlier run is removed first.
      const old = await api<{ items: { id: string; key: string }[] }>(page, '/projects/shop/milestones?limit=500');
      for (const m of old.items.filter((x) => x.key === 'M9')) {
        await page.request.delete(`${base()}/api/v1/projects/shop/milestones/${m.id}`);
      }
      const ms = await page.request.post(`${base()}/api/v1/projects/shop/milestones`, {
        data: { key: 'M9', title: 'Checkout v1.4 — релиз и «длинное» название этапа' },
      });
      expect(ms.ok(), 'milestone').toBe(true);
      const milestone = (await ms.json()) as { id: string };
      const cleanup = async () => {
        const list = await api<{ items: { id: string }[] }>(page, '/projects/shop/pause-points?limit=500');
        for (const p of list.items) await page.request.delete(`${base()}/api/v1/projects/shop/pause-points/${p.id}`);
        await page.request.delete(`${base()}/api/v1/projects/shop/milestones/${milestone.id}`);
      };
      try {
        await page.goto(`${base()}/projects/shop/board`);
        await settle(page);
        await page.getByText('Cart badge shows stale count after login').first().click();
        const drawer = page.locator('[aria-label="Task details"]').first();
        await drawer.getByRole('button', { name: 'More actions' }).click();
        await page.getByRole('menuitem', { name: 'Pause after this…' }).click();
        const dialog = page.getByRole('dialog');
        await expect(dialog).toContainText('The project pauses when');
        await dialog.getByRole('radio', { name: 'review' }).click();
        await dialog.getByLabel(/Focus: until then runs get only this task/).check();
        await check(page, w, info, 'pause-point-task-dialog');
        await dialog.getByRole('button', { name: 'Add pause point' }).click();
        await expect(dialog).toBeHidden();
        await expect(drawer.getByTestId('pause-after')).toContainText(
          /The project pauses after SHO-\d+ reach review · focus/,
        );
        const strip = page.getByTestId('pause-points');
        // The project's pause points sit behind its status line (VM-2756), which the drawer covers.
        const openStatus = async () => {
          const line = page.getByTestId('project-headline');
          if ((await line.getAttribute('aria-expanded')) !== 'true') await line.click();
        };
        await page.keyboard.press('Escape');
        await openStatus();
        await expect(strip).toContainText(/after SHO-\d+ reach review/);
        await expect(strip).toContainText('focus');
        await check(page, w, info, 'pause-point-task-set');

        await page.goto(`${base()}/projects/shop/milestones?m=M9`);
        await settle(page);
        await page.getByRole('button', { name: 'Pause after this' }).click();
        await expect(page.getByRole('dialog').last()).toContainText('every task of M9 is done');
        await page.getByRole('dialog').last().getByLabel('Every time it happens, not just once').check();
        await page.getByRole('dialog').last().getByRole('button', { name: 'Add pause point' }).click();
        await openStatus();
        await expect(strip).toContainText('after milestone M9');
        await expect(strip).toContainText('every time');
        await check(page, w, info, 'pause-point-milestone-set');

        // Remove in the drawer: it offers Pause after this again and the header list drops the point.
        await page
          .getByTestId('pause-after')
          .getByRole('button', { name: /Remove pause point after milestone M9/ })
          .click();
        await expect(page.getByRole('button', { name: 'Pause after this' })).toBeVisible();
        await expect(strip).not.toContainText('after milestone M9');
        // Remove from the header list once the drawer is closed: nothing pending, the list goes away.
        await page.keyboard.press('Escape');
        await expect(strip).toBeVisible();
        await check(page, w, info, 'pause-point-header');
        await strip.getByRole('button', { name: /Remove pause point after SHO-\d+ reach review/ }).click();
        await expect(strip).toBeHidden();
      } finally {
        await cleanup();
      }
      await expect(page.getByTestId('pause-points')).toBeHidden({ timeout: loadMs(5000) });
      expect(w.problems).toEqual([]);
    },
  );
  await step(
    page,
    'task attachments: add a screenshot and a log in the drawer, view it full size, remove it (VM-148)',
    async () => {
      await page.goto(`${base()}/projects/shop/board`);
      await settle(page);
      await page.getByText('Cart badge shows stale count after login').first().click();
      const drawer = page.locator('[aria-label="Task details"]').first();
      await expect(drawer).toBeVisible();
      // Start clean (a failed earlier attempt may have left files on the task).
      const key = new URL(page.url()).searchParams.get('task')!;
      const all = await api<{ items: (Item & { run_id: string | null })[] }>(page, `/tasks/${key}/attachments`);
      const left = all.items.filter((a) => a.run_id === null);
      for (const a of left) await page.request.delete(`${base()}/api/v1/artifacts/${a.id}`);
      if (left.length) await page.reload();
      await openFold(drawer, 'Attachments');
      const box = drawer.getByRole('group', { name: 'Add files to the task' });
      const png = await page.evaluate(async () => {
        const c = document.createElement('canvas');
        c.width = 480;
        c.height = 300;
        const g = c.getContext('2d')!;
        g.fillStyle = '#2a6';
        g.fillRect(0, 0, 480, 300);
        g.fillStyle = '#fff';
        g.font = '36px sans-serif';
        g.fillText('Cart badge: 3 (stale)', 40, 160);
        const blob = await new Promise<Blob>((res) => c.toBlob((b) => res(b!), 'image/png'));
        return [...new Uint8Array(await blob.arrayBuffer())];
      });
      await box
        .getByTestId('attach-photos')
        .setInputFiles({ name: 'badge.png', mimeType: 'image/png', buffer: Buffer.from(png) });
      await box
        .getByTestId('attach-files')
        .setInputFiles({ name: 'cart.log', mimeType: 'text/plain', buffer: Buffer.from('badge=3 expected=0\n') });
      await box.getByRole('button', { name: 'Attach 2' }).click();
      const thumb = drawer.getByTestId('task-attachment-thumb');
      await expect(thumb).toHaveCount(1);
      await expect(drawer.getByRole('link', { name: /-cart\.log$/ })).toBeVisible();
      await drawer.getByRole('button', { name: /^View .*badge\.png$/ }).scrollIntoViewIfNeeded();
      await check(page, w, info, 'task-attachments-drawer');
      // Full size in the lightbox; Esc closes it.
      await drawer.getByRole('button', { name: /^View .*badge\.png$/ }).click();
      const viewer = page.getByRole('dialog', { name: /^Image .*badge\.png$/ });
      await expect(viewer).toBeVisible();
      expect(await viewer.locator('img').evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBe(480);
      mkdirSync(join(SHOTS, info.project.name), { recursive: true });
      await page.screenshot({ path: join(SHOTS, info.project.name, 'task-attachments-lightbox.png') });
      await page.keyboard.press('Escape');
      await expect(viewer).toBeHidden();
      // Remove both again (the seed stays as it was for the other tests).
      for (const name of [/^Remove .*badge\.png$/, /^Remove .*cart\.log$/]) {
        await drawer.getByRole('button', { name }).click();
        // The file goes for good, so the bin asks first (VM-2649).
        const confirm = page.getByRole('dialog', { name: 'Delete attachment?' });
        await confirm.getByRole('button', { name: 'Delete' }).click();
        await expect(confirm).toHaveCount(0);
      }
      await expect(thumb).toHaveCount(0);
      await expect(drawer.getByText('No files attached to this task yet.')).toBeVisible();
      expect(w.problems).toEqual([]);
    },
  );
  await step(
    page,
    'board: tasks waiting for the owner sit below a "Waiting for you" divider in In progress, tinted, with what to do (VM-339)',
    async () => {
      const projects = await api<{ items: (Item & { slug?: string })[] }>(page, '/projects?limit=100');
      const shop = projects.items.find((p) => p.slug === 'shop')!;
      const seeded = await api<{ items: Record<string, unknown>[] }>(page, `/projects/${shop.id}/tasks?limit=1`);
      const t0 = seeded.items[0]!;
      const id = (n: number) => `01JWAITOWNER000000000000${String(n).padStart(2, '0')}`;
      const item = (n: number) => `01JWAITITEM0000000000000${String(n).padStart(2, '0')}`;
      const task = (n: number, over: Record<string, unknown>) => ({
        ...t0,
        id: id(n),
        key: `VM-${900 + n}`,
        priority: 1,
        labels: [],
        depends_on: [],
        owner_review: false,
        attempts: 0,
        waiting_on: null,
        version: 1,
        ...over,
      });
      const tasks = [
        task(1, { status: 'in_progress', title: 'Board: drag cards between columns' }),
        task(2, { status: 'blocked', title: 'Deploy to the dev instance (needs a token)' }),
        task(3, {
          status: 'waiting',
          waiting_on: item(3),
          priority: 0,
          title: 'Host runtime: systemd units for runs',
        }),
        task(4, {
          status: 'waiting',
          waiting_on: item(4),
          title: 'Імпорт показників лічильників — перевірка на телефоні власника',
        }),
        // Waiting on another project's request: today's look, not "Waiting for you".
        task(5, {
          status: 'waiting',
          waiting_on: '01JWAITREQUEST00000000000001',
          title: 'Wait for the shared login task',
        }),
        task(6, { status: 'ready', title: 'Something to do next' }),
      ];
      const now = Date.now();
      const inboxItem = (n: number, hoursAgo: number, steps: string) => ({
        id: item(n),
        project_id: shop.id,
        type: 'owner_task',
        title: `Owner check needed: VM-${900 + n} …`,
        context: `## Steps for the owner\n${steps}\n\nAnswer **Done** when it works, or **Failed** with what you saw.`,
        status: 'open',
        urgency: 'normal',
        blocking: false,
        options: [
          { key: 'done', label: 'Done — it works' },
          { key: 'failed', label: 'Failed' },
        ],
        default_option: null,
        answer: null,
        task_ids: [id(n)],
        run_id: null,
        created_by: 'run:01JRUN',
        created_at: new Date(now - hoursAgo * 3_600_000).toISOString(),
        updated_at: new Date(now - hoursAgo * 3_600_000).toISOString(),
      });
      const items = [
        inboxItem(
          3,
          14,
          '1. Run scripts/host-it.sh on the host (needs sudo -n; units vibem-run-it-*, stopped and reset afterwards) and paste the summary line',
        ),
        inboxItem(4, 50, '- Відкрийте дошку на телефоні й перевірте, що картки не перекриваються'),
      ];
      await mockTasks(page, shop.id, tasks);
      await page.route('**/api/v1/inbox?*', (r) => {
        const url = new URL(r.request().url());
        if (r.request().method() !== 'GET' || url.searchParams.get('project') !== shop.id) return r.fallback();
        return r.fulfill({ json: { items, next_cursor: null } });
      });
      await page.goto(`${base()}/projects/shop/board`);
      const col = page.locator('section[data-column="in_progress"]');
      await expect(col.getByText('VM-901', { exact: true })).toBeVisible();
      const waiting = col.getByRole('list', { name: 'Waiting for you' });
      await expect(col.getByRole('separator').filter({ hasText: 'Waiting for you' })).toContainText('2');
      // Below the working cards, P0 first; the request-waiting and blocked cards stay above with today's look.
      await expect(waiting.locator('article')).toHaveCount(2);
      expect(await waiting.locator('article').evaluateAll((a) => a.map((x) => x.getAttribute('aria-label')))).toEqual([
        'VM-903 Host runtime: systemd units for runs',
        'VM-904 Імпорт показників лічильників — перевірка на телефоні власника',
      ]);
      const working = col.locator('[data-drop-zone="in_progress"] article');
      await expect(working).toHaveCount(3);
      await expect(working.and(page.locator('[data-owner-wait]'))).toHaveCount(0);
      const toBottom = async () => {
        await col.getByTestId('column-scroll').evaluate((el) => (el.scrollTop = el.scrollHeight));
        await page.waitForTimeout(100);
      };
      const note = waiting.getByTestId('owner-wait-note').first();
      await expect(note).toContainText('Owner check: Run scripts/host-it.sh on the host');
      await expect(note).toContainText('waiting 14 h');
      await expect(waiting.getByTestId('owner-wait-note').nth(1)).toContainText('waiting 2 d');
      // At most two lines of note text (plus the age line).
      const lines = await note
        .locator('span.line-clamp-2')
        .evaluate((el) => Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight)));
      expect(lines).toBeLessThanOrEqual(2);
      await toBottom();
      await waiting.screenshot({ path: join(SHOTS, info.project.name, 'board-waiting-for-you-cards.png') });
      await check(page, w, info, 'board-waiting-for-you');
      // The "Blocked / waiting" chip (`?stuck=1`) still narrows to blocked + waiting.
      await page.goto(`${base()}/projects/shop/board?stuck=1`);
      await expect(col.getByText('VM-902', { exact: true })).toBeVisible();
      await expect(col.getByText('VM-901', { exact: true })).toHaveCount(0);
      await expect(waiting.locator('article')).toHaveCount(2);
      await expect(page.getByRole('button', { name: /Blocked \/ waiting/ })).toBeVisible();
      // List view: the same note line.
      await page.goto(`${base()}/projects/shop/board?view=list`);
      await expect(page.getByTestId('owner-wait-note')).toHaveCount(2);
      await check(page, w, info, 'board-waiting-for-you-list');
      // Classic columns: the Waiting column's cards carry the note.
      await page.evaluate(() => localStorage.setItem('vm-board', JSON.stringify({ columns: 'classic' })));
      await page.goto(`${base()}/projects/shop/board`);
      await expect(page.locator('section[data-column="waiting"]').getByTestId('owner-wait-note')).toHaveCount(2);
      await check(page, w, info, 'board-waiting-for-you-classic');
      await page.evaluate(() => localStorage.removeItem('vm-board'));
      // The note opens the inbox item.
      await page.goto(`${base()}/projects/shop/board`);
      await waiting.getByTestId('owner-wait-note').first().click();
      await expect(page).toHaveURL(new RegExp(`/inbox\\?item=${item(3)}`));
    },
  );
  await step(
    page,
    'research tasks filed for an asking task: Filed for / Research links in the task drawer (VM-225)',
    async () => {
      const post = async (data: object) => {
        const res = await page.request.post(`${base()}/api/v1/projects/shop/tasks`, {
          data: { ...data, allow_duplicate: true },
        });
        expect(res.ok()).toBe(true);
        return (await res.json()) as { id: string; key: string };
      };
      const asking = await post({ title: 'Pick the queue for order events' });
      const research = await post({
        title: 'Compare queues for the order events',
        type: 'research',
        for_task_id: asking.key,
        allow_tasks: true,
      });
      try {
        await page.goto(`${base()}/projects/shop/board?task=${research.key}`);
        await settle(page);
        const drawer = page.locator('[aria-label="Task details"]').first();
        await expect(drawer).toBeVisible();
        await openFold(drawer, 'All fields');
        await expect(drawer).toContainText('Filed for');
        await expect(drawer).toContainText('Files tasks');
        await check(page, w, info, 'research-filed-for');
        await drawer.getByRole('button', { name: new RegExp(asking.key) }).click();
        await openFold(drawer, 'All fields');
        await expect(drawer.getByTestId('task-filed-for')).toContainText(research.key);
        await check(page, w, info, 'research-asking-task');
      } finally {
        for (const t of [research, asking]) {
          await page.request.patch(`${base()}/api/v1/tasks/${t.id}`, {
            data: { status: 'cancelled', reason: 'e2e cleanup of the research link test' },
          });
        }
      }
    },
  );
  await step(
    page,
    "board live mark, runs rows, project header and the run page say when a live run's node is unreachable (VM-683, VM-1233)",
    async () => {
      // pi5-master is unreachable, last seen 7 min ago; the seeded live lane run of sync-music is still on it.
      await page.route(/\/api\/v1\/nodes(\?.*)?$/, async (r) => {
        if (r.request().method() !== 'GET') return r.fallback();
        const res = await r.fetch();
        const body = (await res.json()) as { items: Record<string, unknown>[] };
        const items = body.items.map((n) => {
          const fresh = freshNode(n);
          const hb = fresh.last_heartbeat as Record<string, unknown> | null;
          return {
            ...fresh,
            status: 'unreachable',
            last_heartbeat: hb ? { ...hb, at: new Date(Date.now() - 7 * 60_000).toISOString() } : hb,
          };
        });
        await r.fulfill({ response: res, json: { ...body, items } });
      });
      const music = await api<Item>(page, '/projects/sync-music');
      type R = Item & { mode: string; task_ids: string[]; lane_id: string | null };
      const runs = (await api<{ items: R[] }>(page, `/runs?project=${music.id}&limit=100`)).items;
      const live = runs.find((r) => r.status === 'running' && r.lane_id && r.task_ids.length)!;
      expect(live, LIVE_SHOP_RUN).toBeTruthy();
      const task = await api<{ key: string; title: string }>(page, `/tasks/${live.task_ids[0]}`);
      const short = live.id.slice(-8).toLowerCase();
      const color = (v: string) =>
        page.evaluate((value) => {
          const probe = document.createElement('span');
          probe.style.color = value;
          document.body.append(probe);
          const c = getComputedStyle(probe).color;
          probe.remove();
          return c;
        }, v);
      await page.goto(`${base()}/`);
      await page.goto(`${base()}/projects/sync-music/board`);
      await settle(page);
      // Board: no accent border, the live mark red with "offline", the header line names the node.
      const card = page
        .locator('article[data-live="node-down"]')
        .filter({ visible: true })
        .filter({ hasText: task.key });
      await expect(card).toHaveCount(1);
      await expect(card).not.toHaveCSS('border-top-color', await color('var(--ac)'));
      const mark = card.getByTestId('live-run');
      await expect(mark).toContainText(`node offline · ${live.mode} run ${short}`);
      await expect(mark).toHaveCSS('color', await color('var(--red)'));
      const header = page.getByTestId('project-headline');
      await expect(header).toBeVisible();
      await expect(header).toContainText('node pi5-master unreachable · last seen 7 min ago');
      await expect(header).toHaveCSS('color', await color('var(--red)'));
      await check(page, w, info, 'board683-node-down');
      // Runs tab: the live run's row has a red "node offline" pill.
      await page.goto(`${base()}/projects/sync-music/runs`);
      await settle(page);
      const pill = page
        .locator('tr', { hasText: short })
        .filter({ visible: true })
        .first()
        .getByTestId('run-node-down');
      await expect(pill).toContainText('node offline');
      await expect(pill.locator('[title]').first()).toHaveAttribute(
        'title',
        /node pi5-master unreachable · last seen 7 min ago/,
      );
      await check(page, w, info, 'runs683-node-down');
      // The run page (VM-1233, VM-2743): red "node offline" beside the status and the node line under the facts, no
      // pulsing live dot, and under the note field that Send waits for the node.
      await page.goto(`${base()}/projects/sync-music/runs/${live.id}`);
      await settle(page);
      const runHeader = page.locator('header').filter({ has: page.getByRole('link', { name: 'All runs' }) });
      await expect(runHeader.getByTestId('run-node-down')).toContainText('node offline');
      const line = runHeader.getByTestId('run-node-down-text');
      await expect(line).toContainText('node pi5-master unreachable · last seen 7 min ago');
      await expect(line).toHaveCSS('color', await color('var(--red)'));
      await expect(page.getByRole('region', { name: 'Transcript' }).locator('.animate-pulse')).toHaveCount(0);
      await expect(page.getByText('Write the note now, Send works once the node reports again')).toBeVisible();
      await check(page, w, info, 'run1233-node-down');
      expect(w.problems).toEqual([]);
    },
  );
  expect(w.problems).toEqual([]);
});

test('board: start a run from a task and Run now', { tag: '@smoke' }, async ({ page }, info) => {
  test.setTimeout(240_000);
  const w = watch(page);
  await step(
    page,
    'board: Start run on a task — drawer button, confirm with the preview, errors in place, card and list ⋮ (VM-499)',
    async () => {
      const projects = await api<{ items: (Item & { slug?: string })[] }>(page, '/projects?limit=100');
      const shop = projects.items.find((p) => p.slug === 'shop')!;
      const seeded = await api<{ items: Record<string, unknown>[] }>(page, `/projects/${shop.id}/tasks?limit=1`);
      const t0 = seeded.items[0]!;
      const id = (n: number) => `01JSTARTTASK000000000000${String(n).padStart(2, '0')}`;
      const runId = (n: number) => `01JSTARTRVN000000000000${String(n).padStart(3, '0')}`;
      const task = (n: number, over: Record<string, unknown>) => ({
        ...t0,
        id: id(n),
        key: `VM-${910 + n}`,
        priority: 1,
        labels: [],
        depends_on: [],
        parent_id: null,
        milestone_id: null,
        owner_review: false,
        attempts: 0,
        waiting_on: null,
        handoff: null,
        assumptions: [],
        version: 1,
        ...over,
      });
      const tasks = [
        task(1, { status: 'ready', title: 'Імпорт показників лічильників: старт агента прямо з картки задачі' }),
        task(2, { status: 'review', title: 'Cart badge shows the stale count after login' }),
        task(3, { status: 'in_progress', title: 'Checkout: VAT per country (a run holds it)' }),
        task(4, { status: 'done', title: 'Product schema' }),
      ];
      const now = new Date().toISOString();
      const run = (n: number, taskN: number, mode = 'dev') => ({
        id: runId(n),
        project_id: shop.id,
        mode,
        status: 'running',
        provider: 'claude',
        model: 'claude-opus-5-5',
        effort: 'high',
        task_ids: [id(taskN)],
        commits: [],
        node_id: null,
        lane_id: null,
        created_at: now,
        started_at: now,
        ended_at: null,
      });
      const runs = [run(1, 3)];
      const starts: unknown[] = [];
      await mockTasks(page, shop.id, tasks);
      await page.route('**/api/v1/tasks/VM-91*', (r) => {
        const key = new URL(r.request().url()).pathname.split('/').pop();
        const t = tasks.find((x) => x.key === key);
        return r.request().method() === 'GET' && t ? r.fulfill({ json: t }) : r.fallback();
      });
      await page.route('**/api/v1/runs?*', (r) => {
        if (r.request().method() !== 'GET') return r.fallback();
        const q = decodeURIComponent(new URL(r.request().url()).search);
        const taskFilter = /filter\[task_ids\]=([0-9A-Z]+)/.exec(q)?.[1];
        if (!taskFilter && !q.includes(`project=${shop.id}`)) return r.fallback();
        const items = taskFilter ? runs.filter((x) => x.task_ids.includes(taskFilter)) : runs;
        return r.fulfill({ json: { items, next_cursor: null } });
      });
      // Ready nodes for the select: fixed (other tests cordon and change the seeded node).
      await page.route('**/api/v1/nodes?*', (r) =>
        r.request().method() === 'GET'
          ? r.fulfill({
              json: {
                items: [
                  { id: '01JN0DE0000000000000000001', name: 'pi5-master', status: 'ready' },
                  { id: '01JN0DE0000000000000000002', name: 'steamdeck', status: 'cordoned' },
                ],
                next_cursor: null,
              },
            })
          : r.fallback(),
      );
      // The preview: auto places on pi5-master in lane B; a chosen node is full (a forceable refusal).
      await page.route(`**/api/v1/projects/${shop.id}/runs/preview`, (r) => {
        const body = r.request().postDataJSON() as { task: string; node?: string };
        if (body.node) {
          // A refusal answers 200 with it (VM-1256), like the master.
          return r.fulfill({
            json: {
              refused: {
                code: 'conflict',
                message:
                  'no node can take the run: pi5-master: not enough allocatable resources (memory: 2048 MB requested by 2 runs + 4096 MB > 5120 MB)',
                details: {
                  reason: 'no_placement',
                  forceable: true,
                  force_node: 'pi5-master',
                  overcommit:
                    'not enough allocatable resources (memory: 2048 MB requested by 2 runs + 4096 MB > 5120 MB)',
                },
              },
            },
          });
        }
        const review = body.task === 'VM-912';
        return r.fulfill({
          json: {
            mode: review ? 'test' : 'dev',
            mode_reason: review ? 'task in review' : 'task',
            provider: 'claude',
            model: review ? 'claude-sonnet-5-5' : 'claude-opus-5-5',
            effort: review ? 'low' : 'high',
            model_reason: review ? 'mode profile' : 'lane B model',
            node: { id: '01JN0DE0000000000000000001', name: 'pi5-master' },
            lane: review ? null : { id: '01JLANE0000000000000000001', key: 'B', name: 'Nodes and resources' },
            runtime: 'docker',
            overcommit: null,
            placement: ['pi5-master: chosen'],
          },
        });
      });
      await page.route(`**/api/v1/projects/${shop.id}/runs`, (r) => {
        if (r.request().method() !== 'POST') return r.fallback();
        const body = r.request().postDataJSON() as { task: string };
        starts.push(body);
        const n = tasks.find((t) => t.key === body.task)!;
        const created = {
          ...run(
            10 + starts.length,
            Number(n.key.slice(3)) - 910,
            (n as { status?: unknown }).status === 'review' ? 'test' : 'dev',
          ),
          status: 'queued',
        };
        runs.unshift(created);
        return r.fulfill({ status: 201, json: created });
      });

      const drawer = page.locator('[aria-label="Task details"]');
      const dialog = page.getByRole('dialog', { name: /Start a run on/ });
      const openDialog = async () => {
        await page.goto(`${base()}/projects/shop/board?task=VM-911`);
        await expect(drawer.getByRole('button', { name: 'Start a run…' })).toBeVisible();
        await drawer.getByRole('button', { name: 'Start a run…' }).click();
        await expect(dialog.getByTestId('start-run-mode')).toContainText('task');
      };
      // Drawer of a ready task: Start a run… (VM-2758)
      await openDialog();
      await expect(dialog.getByTestId('start-run-mode')).toContainText('dev');
      await expect(dialog.getByTestId('start-run-model')).toContainText('claude · claude-opus-5-5 · high');
      await expect(dialog.getByTestId('start-run-model')).toContainText('lane B model');
      await expect(dialog.getByLabel('Node')).toHaveValue('');
      await expect(dialog.getByLabel('Node').locator('option').first()).toHaveText('Auto (pi5-master)');
      // Only ready nodes are offered.
      await expect(dialog.getByLabel('Node').locator('option')).toHaveText(['Auto (pi5-master)', 'pi5-master']);
      await expect(dialog.getByTestId('start-run-lane')).toContainText('Nodes and resources');
      await check(page, w, info, 'start-run-dialog');
      await openDialog();
      // No overcommit before room is short (VM-2758). A chosen node that is full: the refusal in place, the owner's tick, Start run disabled.
      await expect(dialog.getByLabel(/overcommit/)).toHaveCount(0);
      await dialog.getByLabel('Node').selectOption({ label: 'pi5-master' });
      await expect(dialog.getByRole('alert')).toContainText('not enough allocatable resources');
      await expect(dialog.getByLabel(/overcommit/)).toBeVisible();
      await expect(dialog.getByRole('button', { name: 'Start run', exact: true })).toBeDisabled();
      await check(page, w, info, 'start-run-dialog-refused');
      // Back to auto, Start run: POST {task}, the dialog closes, the note links the run, the drawer shows the run on it.
      await dialog.getByLabel('Node').selectOption('');
      await expect(dialog.getByTestId('start-run-lane')).toContainText('Nodes and resources');
      await dialog.getByRole('button', { name: 'Start run', exact: true }).click();
      await expect(dialog).toBeHidden();
      expect(starts).toEqual([{ task: 'VM-911' }]);
      const started = drawer.getByRole('status').filter({ hasText: 'Dev run started.' });
      await expect(started).toBeVisible();
      await expect(started.getByRole('link', { name: 'Open the run' })).toHaveAttribute(
        'href',
        `/projects/shop/runs/${runId(11)}`,
      );
      await expect(drawer.getByRole('link', { name: /Run on it/ })).toBeVisible();
      await expect(drawer.getByRole('button', { name: 'Start a run…' })).toHaveCount(0);
      await check(page, w, info, 'start-run-started');
      // A done task offers nothing.
      await page.goto(`${base()}/projects/shop/board?task=VM-914`);
      await expect(drawer.getByText('Product schema')).toBeVisible();
      await expect(drawer.getByTestId('task-start-run')).toHaveCount(0);

      // Kanban card ⋮: Start a run… on the review task (a test run), the run link on a held one, nothing on a done one.
      await page.goto(`${base()}/projects/shop/board`);
      await page.getByRole('button', { name: 'Move VM-912 to…' }).click();
      const menu = page.getByRole('menu', { name: 'VM-912 actions' });
      await expect(menu.getByRole('menuitem', { name: 'Start a run…' })).toBeVisible();
      await check(page, w, info, 'start-run-card-menu');
      await menu.getByRole('menuitem', { name: 'Start a run…' }).click();
      await expect(dialog.getByTestId('start-run-mode')).toContainText('task in review');
      await expect(dialog.getByTestId('start-run-lane')).toContainText('none (test run)');
      await check(page, w, info, 'start-run-card-dialog');
      await dialog.getByRole('button', { name: 'Start run', exact: true }).click();
      await expect(dialog).toBeHidden();
      expect(starts).toEqual([{ task: 'VM-911' }, { task: 'VM-912' }]);
      await expect(page.getByRole('status').filter({ hasText: 'Test run started.' })).toBeVisible();
      await page.getByRole('button', { name: 'Move VM-913 to…' }).click();
      await expect(
        page.getByRole('menu', { name: 'VM-913 actions' }).getByRole('menuitem', { name: 'Open the dev run' }),
      ).toHaveAttribute('href', `/projects/shop/runs/${runId(1)}`);
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: 'Move VM-914 to…' }).click();
      await expect(page.getByRole('menu', { name: 'VM-914 actions' }).getByText('Run', { exact: true })).toHaveCount(0);
      await page.keyboard.press('Escape');

      // List rows: a ⋮ where there is a run to start or to open, none on a done task.
      await page.goto(`${base()}/projects/shop/board?view=list`);
      await expect(page.getByRole('button', { name: 'Actions for VM-911' })).toBeVisible();
      await expect(page.getByRole('button', { name: /^Actions for VM-/ })).toHaveCount(3);
      await expect(page.getByRole('button', { name: 'Actions for VM-914' })).toHaveCount(0);
      await page.getByRole('button', { name: 'Actions for VM-911' }).click();
      await expect(
        page.getByRole('menu', { name: 'VM-911 actions' }).getByRole('menuitem', { name: 'Open the dev run' }),
      ).toBeVisible();
      await check(page, w, info, 'start-run-list-menu');
    },
  );
  await step(
    page,
    'start confirm with no node to take the run: the refusal shows, the preview answers 200 and the console stays clean (VM-1256)',
    async () => {
      // The seeded node never connects: every start is refused (no_placement). The refusal is an expected state of the
      // confirm, so the preview answers 200 with it (VM-616) — no "Failed to load resource" line in the console.
      const failed: string[] = [];
      page.on('response', (r) => {
        if (r.url().includes('/runs/preview') && r.status() >= 400) failed.push(`${r.status()} ${r.url()}`);
      });
      page.on('console', (m) => {
        if (m.type() === 'error') failed.push(`console: ${m.text()}`);
      });
      const drawer = page.locator('[aria-label="Task details"]');
      const dialog = page.getByRole('dialog', { name: /Start a run on/ });
      await page.goto(`${base()}/`);
      await page.goto(`${base()}/projects/shop/board?task=SHO-2`);
      await drawer.getByRole('button', { name: 'Start a run…' }).click();
      await expect(dialog.getByRole('alert')).toContainText(/no node can take the run/i);
      await expect(dialog.getByRole('button', { name: 'Start run' })).toBeDisabled();
      // Every field change asks again; still no failed request.
      await dialog.getByLabel('Mode').selectOption('test');
      await expect(dialog.getByRole('alert')).toBeVisible();
      await check(page, w, info, 'vm1256-start-refused');
      // The other layout (a phone turned on its side) keeps the open dialog and the picked mode (VM-3093).
      const size = page.viewportSize()!;
      const phone = size.width < 768;
      const bar = page.getByTestId('task-action-bar');
      await page.setViewportSize({ width: phone ? 1280 : 390, height: 844 });
      await expect(bar).toHaveCount(phone ? 0 : 1);
      await expect(dialog.getByLabel('Mode')).toHaveValue('test');
      await page.setViewportSize(size);
      await expect(bar).toHaveCount(phone ? 1 : 0);
      await expect(dialog.getByLabel('Mode')).toHaveValue('test');
      // Escape then closes the dialog only, not the drawer under it (VM-3097).
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      await expect(drawer).toBeVisible();
      await expect(page).toHaveURL(/task=SHO-2/);
      // The phone's ⋯ sheet comes back usable after the other layout, over the drawer (VM-3099).
      await page.setViewportSize({ width: 390, height: 844 });
      await bar.getByRole('button', { name: 'More actions' }).click();
      const sheet = page.getByRole('dialog', { name: 'More actions' });
      await expect(sheet).toBeVisible();
      await page.setViewportSize({ width: 1280, height: 844 });
      await expect(bar).toHaveCount(0);
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(sheet).toBeFocused();
      await page.mouse.click(195, 60);
      await expect(sheet).toHaveCount(0);
      await expect(drawer).toBeVisible();
      await page.setViewportSize(size);
      expect(failed).toEqual([]);
      expect(w.problems).toEqual([]);
    },
  );
  await step(
    page,
    'Run now: the work modes, the start dialog with task, node modes/memory and overcommit; Start a run… on a design task (VM-956, VM-1841)',
    async () => {
      const projects = await api<{ items: (Item & { slug?: string })[] }>(page, '/projects?limit=100');
      const shop = projects.items.find((p) => p.slug === 'shop')!;
      const seeded = await api<{ items: Record<string, unknown>[] }>(page, `/projects/${shop.id}/tasks?limit=1`);
      const t0 = seeded.items[0]!;
      const id = (n: number) => `01JRUNNOWTASK00000000000${String(n).padStart(2, '0')}`;
      const task = (n: number, over: { status: string; type: string; title: string }) => ({
        ...t0,
        id: id(n),
        key: `VM-${950 + n}`,
        priority: 1,
        labels: [],
        depends_on: [],
        parent_id: null,
        milestone_id: null,
        owner_review: false,
        attempts: 0,
        waiting_on: null,
        handoff: null,
        assumptions: [],
        version: 1,
        ...over,
      });
      const tasks = [
        task(1, { status: 'ready', type: 'feature', title: 'Checkout: VAT per country' }),
        task(2, {
          status: 'ready',
          type: 'design',
          title: 'Інбокс: макети картки питання з довгою назвою для телефону',
        }),
        task(3, { status: 'ready', type: 'research', title: 'Which payment provider has the lowest fees?' }),
        task(4, { status: 'review', type: 'bug', title: 'Cart badge shows the stale count after login' }),
        task(5, { status: 'ready', type: 'merge', title: 'Merge: run branch of VM-930 conflicts in checkout.ts' }),
      ];
      const now = new Date().toISOString();
      const starts: Record<string, unknown>[] = [];
      const previews: Record<string, unknown>[] = [];
      await mockTasks(page, shop.id, tasks);
      await page.route('**/api/v1/tasks/VM-95*', (r) => {
        const key = new URL(r.request().url()).pathname.split('/').pop();
        const t = tasks.find((x) => x.key === key);
        return r.request().method() === 'GET' && t ? r.fulfill({ json: t }) : r.fallback();
      });
      await page.route('**/api/v1/nodes?*', (r) =>
        r.request().method() === 'GET'
          ? r.fulfill({
              json: {
                items: [
                  {
                    id: '01JN0DE0000000000000000001',
                    name: 'pi5-master',
                    status: 'ready',
                    labels: {},
                    effective_settings: { 'runtime.allowed_modes': [...NODE_RUN_MODES] },
                    effective_resources: { allocatable: { memory_mb: 6144 } },
                    runs_resources: { requested: { memory_mb: 6144 } },
                    last_heartbeat: { ram: { total_mb: 8192, free_mb: 1024 } },
                  },
                  {
                    id: '01JN0DE0000000000000000002',
                    name: 'steamdeck',
                    status: 'ready',
                    labels: {},
                    effective_settings: { 'runtime.allowed_modes': ['dev', 'test', 'chat', 'terminal'] },
                    effective_resources: { allocatable: { memory_mb: 12288 } },
                    runs_resources: { requested: { memory_mb: 2048 } },
                    last_heartbeat: { ram: { total_mb: 16384, free_mb: 9216 } },
                  },
                ],
                next_cursor: null,
              },
            })
          : r.fallback(),
      );
      // The preview: a merge/test run fits pi5-master only when forced (its allocatable memory is taken).
      await page.route(`**/api/v1/projects/${shop.id}/runs/preview`, (r) => {
        const body = r.request().postDataJSON() as { mode?: string; task?: string; node?: string; force?: boolean };
        previews.push(body);
        const t = tasks.find((x) => x.key === body.task);
        const mode = body.mode ?? (t?.type === 'merge' ? 'merge' : t?.status === 'review' ? 'test' : 'dev');
        if ((mode === 'merge' || mode === 'test') && !body.force) {
          // A refusal answers 200 with it (VM-1256), like the master.
          return r.fulfill({
            json: {
              refused: {
                code: 'conflict',
                message: `no node can take the run: pi5-master: not enough allocatable resources (memory: 6144 MB requested by 3 runs + 2048 MB > 6144 MB); steamdeck: mode ${mode} not allowed`,
                details: {
                  reason: 'no_placement',
                  forceable: true,
                  force_node: 'pi5-master',
                  overcommit:
                    'not enough allocatable resources (memory: 6144 MB requested by 3 runs + 2048 MB > 6144 MB)',
                },
              },
            },
          });
        }
        return r.fulfill({
          json: {
            mode,
            mode_reason: body.mode ? `forced ${mode}` : t ? `${t.type} task` : 'default',
            provider: 'claude',
            model: 'claude-opus-5-5',
            effort: 'high',
            model_reason: 'mode profile',
            node: { id: '01JN0DE0000000000000000001', name: 'pi5-master' },
            lane: null,
            runtime: 'docker',
            overcommit: body.force ? 'memory: 6144 MB requested by 3 runs + 2048 MB > 6144 MB' : null,
            placement: ['pi5-master: chosen'],
          },
        });
      });
      await page.route(`**/api/v1/projects/${shop.id}/runs`, (r) => {
        if (r.request().method() !== 'POST') return r.fallback();
        const body = r.request().postDataJSON() as Record<string, unknown>;
        starts.push(body);
        return r.fulfill({
          status: 201,
          json: {
            id: `01JRUNNOWRUN00000000000${String(starts.length).padStart(3, '0')}`,
            project_id: shop.id,
            mode: (body.mode as string | undefined) ?? 'dev',
            status: 'queued',
            provider: 'claude',
            model: 'claude-opus-5-5',
            effort: 'high',
            task_ids: [],
            commits: [],
            node_id: null,
            lane_id: null,
            created_at: now,
            started_at: null,
            ended_at: null,
          },
        });
      });

      // Run now ▾ offers auto, the work modes and the dialog (VM-1841: research and design are task types of dev runs).
      await page.goto(`${base()}/projects/shop/board`);
      const head = page.getByTestId('project-head');
      await head
        .getByRole('button', { name: /^Run now/ })
        .first()
        .click();
      const menu = head.getByRole('menu');
      for (const label of ['Auto', 'Dev', 'Test', 'Merge', 'Start a run…']) {
        await expect(menu.getByRole('menuitem', { name: new RegExp(`^${label}`) })).toBeVisible();
      }
      await expect(menu.getByRole('menuitem', { name: /^(Research|Design)/ })).toHaveCount(0);
      await check(page, w, info, 'vm956-run-now-menu');
      await menu.getByRole('menuitem', { name: /^Start a run…/ }).click();
      const dialog = page.getByRole('dialog', { name: 'Start a run' });
      await expect(dialog).toBeVisible();
      const modeSelect = dialog.getByLabel('Mode');
      await expect(modeSelect.locator('option')).toHaveText(['Auto', 'Dev', 'Test', 'Merge']);
      // Dev: the task picker lists the ready tasks of every type but merge, research and design too.
      await modeSelect.selectOption('dev');
      await expect(dialog.getByLabel('Task').locator('option')).toHaveText([
        'Any (the agent picks the next one)',
        `VM-951 · ${tasks[0]!.title}`,
        `VM-952 · ${tasks[1]!.title}`,
        `VM-953 · ${tasks[2]!.title}`,
      ]);
      // Merge: the task picker lists only merge tasks; the node list says steamdeck does not take merge.
      await modeSelect.selectOption('merge');
      await expect(dialog.getByLabel('Task').locator('option')).toHaveText([
        'Any (the agent picks the next one)',
        `VM-955 · ${tasks[4]!.title}`,
      ]);
      await dialog.getByLabel('Task').selectOption('VM-955');
      const nodes = dialog.getByTestId('start-run-nodes');
      await expect(nodes.locator('[data-node="steamdeck"]')).toContainText('merge not allowed · modes: dev, test');
      await expect(nodes.locator('[data-node="steamdeck"]')).toContainText('10 GB free of 12 GB for runs');
      await expect(nodes.locator('[data-node="steamdeck"]')).toContainText('RAM 7.0 GB / 16 GB used');
      await expect(nodes.locator('[data-node="pi5-master"]')).toContainText('modes: dev, test, merge');
      await expect(nodes.locator('[data-node="pi5-master"]')).toContainText('0 MB free of 6.0 GB for runs');
      await expect(dialog.getByLabel('Node').locator('option')).toHaveText([
        'Auto',
        'pi5-master · 0 MB free of 6.0 GB',
        'steamdeck · 10 GB free of 12 GB · merge not allowed',
      ]);
      // Refused: allocatable memory taken. The owner's overcommit checkbox maps to force, with its warning.
      await expect(dialog.getByRole('alert')).toContainText('not enough allocatable resources');
      await expect(dialog.getByRole('button', { name: 'Start run', exact: true })).toBeDisabled();
      await check(page, w, info, 'vm956-dialog-refused');
      await dialog.getByLabel(/overcommit/).check();
      await expect(dialog.getByRole('note')).toContainText('Overcommits pi5-master');
      await expect(dialog.getByRole('note')).toContainText('OOM-killed');
      await expect(dialog.getByTestId('start-run-mode')).toContainText('forced merge');
      await expect(dialog.getByRole('button', { name: 'Start run', exact: true })).toBeEnabled();
      expect(previews.at(-1)).toEqual({ mode: 'merge', task: 'VM-955', force: true });
      await check(page, w, info, 'vm956-dialog-overcommit');
      await dialog.getByRole('button', { name: 'Start run', exact: true }).click();
      await expect(page).toHaveURL(/\/projects\/shop\/runs\/01JRUNNOWRUN00000000000001$/);
      expect(starts).toEqual([{ mode: 'merge', task: 'VM-955', force: true }]);

      // Test with a chosen task and node: the mode switch drops a task of another mode.
      await page.goto(`${base()}/projects/shop/board`);
      await head
        .getByRole('button', { name: /^Run now/ })
        .first()
        .click();
      await head
        .getByRole('menu')
        .getByRole('menuitem', { name: /^Start a run…/ })
        .click();
      await modeSelect.selectOption('merge');
      await dialog.getByLabel('Task').selectOption('VM-955');
      await modeSelect.selectOption('test');
      await expect(dialog.getByLabel('Task')).toHaveValue('');
      await dialog.getByLabel('Task').selectOption('VM-954');
      // The tick is for one choice: choose the node first (VM-2758).
      await dialog.getByLabel('Node').selectOption('01JN0DE0000000000000000001');
      await dialog.getByLabel(/overcommit/).check();
      await expect(dialog.getByTestId('start-run-mode')).toContainText('forced test');
      await dialog.getByRole('button', { name: 'Start run', exact: true }).click();
      await expect(page).toHaveURL(/\/runs\/01JRUNNOWRUN00000000000002$/);
      expect(starts.at(-1)).toEqual({
        mode: 'test',
        task: 'VM-954',
        node: '01JN0DE0000000000000000001',
        force: true,
      });

      // One click on a menu mode starts right away with that mode.
      await page.goto(`${base()}/projects/shop/board`);
      await head
        .getByRole('button', { name: /^Run now/ })
        .first()
        .click();
      await head
        .getByRole('menu')
        .getByRole('menuitem', { name: /^Merge/ })
        .click();
      await expect(page).toHaveURL(/\/runs\/01JRUNNOWRUN00000000000003$/);
      expect(starts.at(-1)).toEqual({ mode: 'merge' });

      // Task drawer: Start a run… on a design task: a design task is dev work (VM-1839), Dev preselected.
      await page.goto(`${base()}/projects/shop/board?task=VM-952`);
      const drawer = page.locator('[aria-label="Task details"]');
      await drawer.getByRole('button', { name: 'Start a run…' }).click();
      const onTask = page.getByRole('dialog', { name: 'Start a run on VM-952' });
      await expect(onTask.getByLabel('Mode')).toHaveValue('dev');
      await expect(onTask.getByLabel('Mode').locator('option:checked')).toHaveText('Dev (from the task)');
      await expect(onTask.getByLabel('Mode').locator('option')).toHaveText([
        'Auto',
        'Dev (from the task)',
        'Test',
        'Merge',
      ]);
      await expect(onTask.getByLabel('Task')).toHaveCount(0);
      await check(page, w, info, 'vm956-drawer-design');
      // The task's own mode is left to the master (no --mode); there is room, so no overcommit is offered.
      await expect(onTask.getByTestId('start-run-mode')).toContainText('design task');
      await expect(onTask.getByLabel(/overcommit/)).toHaveCount(0);
      expect(previews.at(-1)).toEqual({ task: 'VM-952' });
      await onTask.getByRole('button', { name: 'Start run', exact: true }).click();
      await expect(onTask).toBeHidden();
      expect(starts.at(-1)).toEqual({ task: 'VM-952' });
      // A ready feature task preselects dev; choosing test forces it.
      await page.goto(`${base()}/projects/shop/board?task=VM-951`);
      await drawer.getByRole('button', { name: 'Start a run…' }).click();
      const onFeature = page.getByRole('dialog', { name: 'Start a run on VM-951' });
      await expect(onFeature.getByLabel('Mode')).toHaveValue('dev');
      await onFeature.getByLabel('Mode').selectOption('test');
      await onFeature.getByLabel(/overcommit/).check();
      await expect(onFeature.getByTestId('start-run-mode')).toContainText('forced test');
      await onFeature.getByRole('button', { name: 'Start run', exact: true }).click();
      await expect(onFeature).toBeHidden();
      expect(starts.at(-1)).toEqual({ mode: 'test', task: 'VM-951', force: true });
    },
  );
  expect(w.problems).toEqual([]);
});

test('usage: usage page sections and the period', async ({ page }, info) => {
  test.setTimeout(180_000);
  const w = watch(page);
  await step(page, 'usage: the Tokens tile sub line adds up to its value, cache included (VM-366)', async () => {
    await page.goto(`${base()}/usage`);
    // The KPI card: label, value, sub line.
    const tile = page.locator('section:has(> div:text-is("Tokens"))');
    await expect(tile).toContainText(/ cache/);
    const num = (t: string) => {
      const m = /([\d.]+)([kM]?)/.exec(t)!;
      return Number(m[1]) * (m[2] === 'M' ? 1e6 : m[2] === 'k' ? 1e3 : 1);
    };
    const value = num((await tile.locator('.font-mono:not([data-delta])').innerText()).trim());
    const sub = (await tile.locator('.line-clamp-2').innerText()).replace(/\s+/g, ' ');
    const parts = sub.split(' · ');
    expect(parts.map((p) => p.replace(/^[\d.]+[kM]? /, ''))).toEqual(['in', 'out', 'cache']);
    const sum = parts.map(num).reduce((a, b) => a + b, 0);
    expect(Math.abs(sum - value) / value).toBeLessThan(0.05);
    await check(page, w, info, 'usage-tokens-subline');
  });
  await step(
    page,
    'usage: where the money goes - work vs sessions, groups with links, top runs (VM-1009)',
    async () => {
      const since = new Date(Math.floor(Date.now() / 60_000) * 60_000 - 30 * 86_400_000).toISOString();
      type B = {
        groups: { key: string | null; label: string; context?: { project_id: string | null } }[];
        work: { cost_usd: number };
        sessions: { cost_usd: number };
      };
      const q = (g: string, kind = 'all', limit = 12) =>
        api<B>(page, `/usage/breakdown?group_by=${g}&kind=${kind}&limit=${limit}&since=${encodeURIComponent(since)}`);
      const [projects, tasks, runs] = await Promise.all([q('project'), q('task'), q('run', 'all', 11)]);
      // The seed carries run usage in the range (VM-1007).
      expect(projects.groups.length).toBeGreaterThan(0);
      await page.goto(`${base()}/usage?range=30d`);
      await settle(page);
      const split = page.getByTestId('usage-split');
      await expect(split).toContainText('Worker runs');
      await expect(split).toContainText('Controllers and chats');
      const table = page.getByTestId('usage-spend');
      await expect(table.locator('tr[data-spend-group]')).toHaveCount(projects.groups.length);
      // Project names link to their project (the global controller to its page).
      expect(await table.locator('a').count()).toBeGreaterThan(0);
      const top = page.getByTestId('usage-top-runs');
      await expect(top.locator('li')).toHaveCount(Math.min(runs.groups.filter((g) => g.key !== null).length, 10));
      await expect(top.locator('a[href*="/runs/"], a[href="/controller"]').first()).toBeVisible();
      await check(page, w, info, 'usage-spend');
      // Tasks are a grouping of the same table (VM-2777).
      await page.getByRole('button', { name: 'Tasks', exact: true }).click();
      await expect(page).toHaveURL(/by=task/);
      await expect(table.locator('tr[data-spend-group]')).toHaveCount(tasks.groups.length);
      // Lanes, worker runs only: the URL keeps both; a lane links to the board's lanes view.
      await page.getByRole('button', { name: 'Lanes', exact: true }).click();
      await page.getByRole('button', { name: 'Worker runs', exact: true }).click();
      await expect(page).toHaveURL(/by=lane/);
      await expect(page).toHaveURL(/kind=work/);
      const lanes = await q('lane', 'work');
      await expect(table.locator('tr[data-spend-group]')).toHaveCount(lanes.groups.length);
      if (lanes.groups.some((g) => g.key !== null && g.context))
        await expect(table.locator('a[href*="view=lanes"]').first()).toBeVisible();
      await check(page, w, info, 'usage-spend-lanes');
    },
  );
  await step(
    page,
    'usage: efficiency - cache, wasted spend with its runs, cost per finished task and per-day trend (VM-1010)',
    async () => {
      const since = new Date(Math.floor(Date.now() / 60_000) * 60_000 - 30 * 86_400_000).toISOString();
      type E = {
        wasted: { runs: { run_id: string }[]; reasons: { reason: string; runs: number }[] };
        finished_tasks: { by_type: unknown[] };
        throughput: { done: number }[];
      };
      const e = await api<E>(page, `/usage/efficiency?since=${encodeURIComponent(since)}`);
      await page.goto(`${base()}/usage?range=30d`);
      await settle(page);
      const section = page.getByTestId('usage-efficiency');
      for (const label of ['Cache reads', 'Wasted spend', 'Cost per finished task', 'Tasks done'])
        await expect(section.locator(`section:has(> div:text-is("${label}"))`)).toBeVisible();
      await expect(section.getByTestId('usage-done-chart')).toBeVisible();
      if (e.wasted.runs.length) {
        const runs = section.getByTestId('usage-wasted-runs').locator('li');
        await expect(runs).toHaveCount(e.wasted.runs.length);
        // Each wasted run links to the run (or the controller page).
        await expect(runs.first().locator('a').first()).toHaveAttribute('href', /\/runs\/|\/controller/);
        await expect(section.getByTestId('usage-waste-reasons').locator('li')).toHaveCount(
          e.wasted.reasons.filter((r) => r.runs > 0).length,
        );
      } else await expect(section).toContainText('No wasted spend in this range.');
      if (e.throughput.some((d) => d.done > 0)) await expect(section.getByTestId('usage-cost-trend')).toBeVisible();
      await section.scrollIntoViewIfNeeded();
      await check(page, w, info, 'usage-efficiency');
    },
  );
  await step(
    page,
    'usage: nodes - CPU, memory used vs reserved, disk and run charts per node, runs of a hovered bucket (VM-1011)',
    async () => {
      type R = { nodes: { name: string; samples: unknown[] }[]; runs: unknown[] };
      for (const range of ['24h', '7d', '30d'] as const) {
        const r = await api<R>(page, `/usage/nodes?range=${range}`);
        await page.goto(`${base()}/usage?range=${range}`);
        await settle(page);
        const blocks = page.getByTestId('usage-node');
        await expect(blocks).toHaveCount(r.nodes.length);
        const withData = r.nodes.findIndex((n) => n.samples.length > 0);
        if (withData < 0) continue;
        const block = blocks.nth(withData);
        for (const label of ['CPU', 'Memory', 'Disk', 'Runs'])
          await expect(block.locator(`span:text-is("${label}")`)).toBeVisible();
        await expect(block.locator('svg[role="img"]')).toHaveCount(4);
        await expect(block.getByText('reserved by runs')).toBeVisible();
        if (range !== '7d') continue;
        // Hovering a chart's right end shows that bucket in every chart and the runs active in it.
        await block.scrollIntoViewIfNeeded();
        const chart = block.locator('svg[role="img"]').first();
        const box = (await chart.boundingBox())!;
        await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2);
        await expect(block.getByText(/^Runs active /)).toBeVisible();
        await expect(block.getByLabel('Active runs').or(block.getByText(/^No runs on /))).toBeVisible();
        // keepLayout: growing #main moves the chart from under the mouse, which closes the list.
        await check(page, w, info, 'usage-nodes', { keepLayout: true });
        // The mouse reaches the list: it stays open under it, and Hide closes it (VM-2669).
        const hide = block.getByRole('button', { name: 'Hide' });
        await hide.hover();
        await expect(block.getByText(/^Runs active /)).toBeVisible();
        await hide.click();
        await expect(block.getByText(/^Runs active /)).toHaveCount(0);
      }
    },
  );
  await step(
    page,
    'usage: Runs and Average run tiles agree with the runs list; sessions are no failures (VM-410)',
    async () => {
      const since = new Date(Math.floor(Date.now() / 60_000) * 60_000 - 7 * 86_400_000).toISOString();
      type R = { mode: string; status: string; started_at: string | null; ended_at: string | null };
      const runs = await api<R[] | { items: R[] }>(page, `/runs?since=${encodeURIComponent(since)}&limit=500`);
      const list = Array.isArray(runs) ? runs : runs.items;
      const ended = ['succeeded', 'failed', 'stopped', 'lost', 'yielded', 'limited'];
      const work = list.filter((r) => !['chat', 'controller'].includes(r.mode) && ended.includes(r.status));
      const ok = work.filter((r) => r.status === 'succeeded').length;
      const timed = list.filter(
        (r) => ended.includes(r.status) && r.started_at && r.ended_at && r.ended_at >= r.started_at,
      ).length;
      // The seed has stopped/failed chat and controller sessions: they must not drag the rate down.
      expect(list.some((r) => ['chat', 'controller'].includes(r.mode) && r.status !== 'running')).toBe(true);
      await page.goto(`${base()}/usage`);
      const tile = (label: string) => page.locator(`section:has(> div:text-is("${label}"))`);
      await expect(tile('Runs')).toContainText(`${Math.round((ok / work.length) * 100)}% of ${work.length} succeeded`);
      await expect(tile('Average run')).toContainText(`${timed} timed run`);
      await check(page, w, info, 'usage-kpis-sessions');
    },
  );
  await step(page, 'usage: the Runs tile shows tasks verified per test run (VM-511)', async () => {
    // The seed's two ended test runs of Sync Music verified or rejected 3 + 2 tasks; other tests may add test runs to
    // the shared master, so the tile is compared with the stats of the page's own range.
    const since = new Date(Math.floor(Date.now() / 60_000) * 60_000 - 7 * 86_400_000).toISOString();
    type S = { groups: { key: Record<string, string | null>; test_tasks?: { runs: number; tasks: number } }[] };
    const stats = await api<S>(page, `/runs/stats?group_by=project_id&since=${encodeURIComponent(since)}`);
    const sum = { runs: 0, tasks: 0 };
    for (const g of stats.groups) {
      sum.runs += g.test_tasks?.runs ?? 0;
      sum.tasks += g.test_tasks?.tasks ?? 0;
    }
    expect(sum.runs).toBeGreaterThanOrEqual(2);
    expect(sum.tasks).toBeGreaterThanOrEqual(5);
    const mean = sum.tasks / sum.runs;
    const n = mean.toFixed(mean >= 10 || Number.isInteger(mean) ? 0 : 1);
    await page.goto(`${base()}/usage`);
    const tile = page.locator('section:has(> div:text-is("Runs"))');
    await expect(tile).toContainText(`${n} task${n === '1' ? '' : 's'} per test run`);
    await check(page, w, info, 'usage-test-tasks');
  });
  await step(
    page,
    'usage per account: Accounts daily chart and the Usage chart split by account, with a legend (VM-740)',
    async () => {
      const accounts = (await api<{ items: { id: string; name: string }[] }>(page, '/accounts')).items;
      const codex = accounts.find((a) => a.name === 'codex-pi')!;
      // The seed books everything on claude-max: add a share of each point on codex-pi, on a deleted account and on
      // no account, so the charts show every kind of series.
      await page.route('**/api/v1/usage?*', async (r) => {
        const res = await r.fetch();
        const body = (await res.json()) as { series: { account_id?: string | null; input: number }[] };
        if (r.request().url().includes('group=account')) {
          const share = (id: string | null, f: number) =>
            body.series.map((p) => ({ ...p, input: Math.round(p.input * f), account_id: id }));
          const extra = [...share(codex.id, 0.6), ...share('01DELETEDACCOUNT0000000000', 0.3), ...share(null, 0.15)];
          body.series = [...body.series, ...extra];
        }
        await r.fulfill({ response: res, json: body });
      });
      await page.goto(`${base()}/accounts`);
      await page.reload();
      await settle(page);
      const legend = page.getByTestId('account-legend').filter({ visible: true });
      await expect(legend).toContainText('claude-max');
      await expect(legend).toContainText('codex-pi');
      await expect(page.locator(`[data-account="${codex.id}"]`).first()).toBeAttached();
      await legend.scrollIntoViewIfNeeded();
      await check(page, w, info, 'accounts-usage-by-account');

      await page.goto(`${base()}/usage?metric=tokens`);
      await settle(page);
      await expect(page.getByTestId('account-legend')).toHaveCount(0);
      await page.getByRole('button', { name: 'By account', exact: true }).click();
      await settle(page);
      await expect(page).toHaveURL(/split=account/);
      const split = page.getByTestId('account-legend').filter({ visible: true });
      await expect(split).toContainText('claude-max');
      await expect(split).toContainText('codex-pi');
      await expect(split).toContainText('deleted account');
      await expect(split).toContainText('no account');
      await expect(page.locator(`[data-account="${codex.id}"]`).first()).toBeAttached();
      await check(page, w, info, 'usage-by-account');
    },
  );
  await step(
    page,
    'usage period switcher: every section follows the period, deltas vs the previous one, CSV of each section (VM-1012)',
    async () => {
      // The period every section asked for, by endpoint.
      const asked = new Map<string, URLSearchParams>();
      page.on('request', (r) => {
        const u = new URL(r.url());
        const m =
          /\/api\/v1\/(usage\/accounts|usage\/nodes|usage\/breakdown|usage\/efficiency|usage|runs\/stats|runs)$/.exec(
            u.pathname,
          );
        if (m) asked.set(m[1]!, u.searchParams);
      });
      const day = (ms: number) => {
        const d = new Date(ms);
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      };
      await page.goto(`${base()}/`);
      await page.goto(`${base()}/usage`);
      await settle(page);
      const line = page.getByTestId('usage-period');
      // The KPI tiles compare with the previous period (Average run only with timed runs in both), or the line says once
      // that it has no data and nothing is compared (VM-2777).
      await expect(line).toHaveText(/^Last 7 days · (changes compared with|no data for) the previous 7 days$/);
      const deltas = await page.locator('#main [data-delta]').count();
      if ((await line.innerText()).includes('no data')) expect(deltas).toBe(0);
      else expect(await page.getByTestId('usage-kpis').locator('[data-delta]').count()).toBeGreaterThanOrEqual(3);

      // 30 days: the history sections take the preset, the others its start.
      asked.clear();
      await page.getByRole('button', { name: '30 days', exact: true }).click();
      await settle(page);
      await expect(line).toContainText('the previous 30 days');
      // Polled (VM-1411): a section's request may start after the page went quiet once.
      const param = (k: string, p: string) => asked.get(k)?.get(p) ?? null;
      await expect.poll(() => param('usage/accounts', 'range')).toBe('30d');
      await expect.poll(() => param('usage/nodes', 'range')).toBe('30d');
      for (const k of ['usage/breakdown', 'usage/efficiency', 'runs/stats'])
        await expect.poll(() => param(k, 'since'), k).toBeTruthy();

      // Today: from local midnight, compared with the same hours yesterday.
      await page.getByRole('button', { name: 'Today', exact: true }).click();
      await settle(page);
      await expect(line).toHaveText(/^Today · (changes compared with|no data for) the same hours yesterday$/);
      expect(page.url()).toContain('range=today');

      // Custom: two days, every request closed by until.
      asked.clear();
      await page.getByRole('button', { name: 'Custom', exact: true }).click();
      const from = day(Date.now() - 3 * 86_400_000);
      const to = day(Date.now() - 86_400_000);
      await page.getByLabel('From', { exact: true }).fill(from);
      await page.getByLabel('To', { exact: true }).fill(to);
      await settle(page);
      // The period follows a moment after the last change of a focused field (VM-2549).
      await expect.poll(() => page.url()).toContain(`from=${from}`);
      await expect.poll(() => page.url()).toContain(`to=${to}`);
      await expect(line).toContainText('the previous 3 days');
      for (const k of ['usage/accounts', 'usage/nodes', 'usage/breakdown', 'usage/efficiency', 'runs/stats']) {
        await expect.poll(() => param(k, 'until'), k).toBeTruthy();
        await expect.poll(() => param(k, 'since'), k).toBeTruthy();
      }
      await check(page, w, info, 'vm1012-usage-custom');

      // CSV of each section: a .csv download with a header row.
      await page.getByRole('button', { name: '7 days', exact: true }).click();
      await settle(page);
      await check(page, w, info, 'vm1012-usage-7d');
      const buttons = page.locator('button[data-csv]');
      const names = await buttons.evaluateAll((bs) => bs.map((b) => b.getAttribute('data-csv')!));
      for (const what of [
        'cost per day',
        'the account history',
        'the node history',
        'the cost by project',
        'the most expensive runs',
        'the cost and tasks per day',
        'the wasted spend',
      ])
        expect(names, what).toContain(what);
      for (const what of names) {
        const button = page.locator(`button[data-csv="${what}"]`);
        await button.scrollIntoViewIfNeeded();
        const [download] = await Promise.all([page.waitForEvent('download'), button.click()]);
        expect(download.suggestedFilename(), what).toMatch(/^usage-[a-z0-9-]+\.csv$/);
        const text = readFileSync((await download.path())!, 'utf8');
        expect(text.split('\r\n')[0]!.split(',').length, what).toBeGreaterThan(2);
      }
      expect(w.problems).toEqual([]);
    },
  );
  expect(w.problems).toEqual([]);
});
