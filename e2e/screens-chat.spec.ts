/** The chat area (VM-1428 split, VM-1431 flows): controller chat, send and queue, composer, session actions and request windows. */
import { expect, loadMs, test, type Locator, type Page, type WebSocketRoute } from './fixtures.js';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { watch, settle, check, api, SHOTS, base, type Item } from './helpers.js';

/**
 * The chat area's flows (VM-1431, audit VM-1409): each test walks one flow, its parts are the former per-task tests as
 * steps. A part's routes, viewport and theme are reset when it ends, so the next part starts from the seeded master.
 */
async function part(page: Page, title: string, body: () => Promise<void>): Promise<void> {
  const size = page.viewportSize();
  await test.step(title, async () => {
    try {
      await body();
    } finally {
      await page.unrouteAll({ behavior: 'ignoreErrors' });
      if (size) await page.setViewportSize(size);
      await page.evaluate(() => localStorage.removeItem('vm-theme')).catch(() => undefined);
    }
  });
}

test('chat: controller chat', { tag: ['@smoke', '@both'] }, async ({ page }, info) => {
  test.setTimeout(3 * 30_000);
  await part(page, 'screen long chat opens at its newest message above the pinned composer (task 538)', async () => {
    const w = watch(page);
    const shop = await api<Item>(page, '/projects/shop');
    const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
    const chat = runs.find((r) => r.mode === 'chat' && r.status === 'idle')!;
    await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
    await settle(page);
    const composer = page.getByRole('textbox', { name: 'Message' });
    await expect(composer).toBeVisible();
    // At the end: the main area cannot scroll further, and the last transcript row ends above the composer.
    await expect
      .poll(() => page.locator('#main').evaluate((m) => m.scrollHeight - m.clientHeight - m.scrollTop), {
        timeout: loadMs(5000),
      })
      .toBeLessThan(2);
    const lastRow = await page.locator('[data-vkey]').last().boundingBox();
    const box = await page.getByTestId('composer-box').boundingBox();
    expect(lastRow && box && lastRow.y + lastRow.height <= box.y, 'newest row above the composer').toBe(true);
    mkdirSync(join(SHOTS, info.project.name), { recursive: true });
    await page.screenshot({ path: join(SHOTS, info.project.name, 'chat-long-open.png') });
    // Scrolled up: the composer stays in view.
    await page.locator('#main').evaluate((m) => (m.scrollTop = 0));
    await expect(composer).toBeInViewport();
    expect(w.problems, 'chat-long: errors').toEqual([]);
  });
  await part(page, 'task keys in the controller chat are links with a preview popover (VM-159)', async () => {
    const w = watch(page);
    const phone = info.project.name === 'phone';
    const lookups: string[] = [];
    page.on('request', (r) => {
      if (r.url().includes('/api/v1/tasks/lookup')) lookups.push(r.url());
    });
    await page.goto(`${base()}/projects/shop/controller`);
    await settle(page);
    const transcript = page.getByRole('region', { name: 'Transcript' }).last();
    // Known keys link in the owner's message and the reply (bold, inline code); unknown keys, fenced code and URLs not.
    const link = transcript.locator('[data-task-ref="SHO-1"]').last();
    await expect(link).toBeVisible();
    await expect(transcript.locator('[data-task-ref="SHO-2"]')).toHaveCount(2);
    await expect(transcript.locator('code [data-task-ref="SHO-2"]')).toHaveCount(1);
    await expect(transcript.getByText(/SHO-999 does not exist/)).toBeVisible();
    await expect(transcript.locator('[data-task-ref="SHO-999"]')).toHaveCount(0);
    await expect(transcript.locator('pre [data-task-ref], a[href^="https://"] [data-task-ref]')).toHaveCount(0);
    // One batch request for every key on the screen.
    expect(lookups).toHaveLength(1);

    const popover = page.locator('[data-task-popover="SHO-1"]');
    if (phone) await link.tap();
    else await link.hover();
    await expect(popover).toBeVisible();
    await expect(popover).toContainText('SHO-1');
    await expect(popover).toContainText('Checkout: apply VAT per country');
    await expect(popover).toContainText(/in progress/i);
    await expect(popover).toContainText('P2');
    await expect(popover).toContainText('feature');
    await expect(popover).toContainText('Rates come from the tax table');
    await expect(popover.getByRole('button', { name: 'Open' })).toBeVisible();
    await expect(popover.getByRole('button', { name: 'Copy key' })).toBeVisible();
    // Inside the screen, also at 390 px.
    const box = (await popover.boundingBox())!;
    const view = page.viewportSize()!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(view.width);
    expect(box.y + box.height).toBeLessThanOrEqual(view.height);
    await expect(page).toHaveURL(/\/projects\/shop\/controller/); // the first tap previews, it does not open
    const dir = join(SHOTS, info.project.name);
    mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: join(dir, 'task-ref-popover.png') });

    // Esc closes; keyboard focus opens it again; hovering again asks the server nothing.
    await page.keyboard.press('Escape');
    await expect(popover).toBeHidden();
    if (!phone) {
      await page.mouse.move(0, 0);
      await link.focus();
      await expect(popover).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(popover).toBeHidden();
      await expect(link).toBeFocused();
      await link.hover();
      await expect(popover).toBeVisible();
    } else {
      await link.tap();
      await expect(popover).toBeVisible();
    }
    expect(lookups).toHaveLength(1);

    // Open (button on desktop, second tap on the phone) shows the task drawer.
    if (phone) await link.tap();
    else await popover.getByRole('button', { name: 'Open' }).click();
    await expect(page).toHaveURL(/\/projects\/shop\/board\?task=SHO-1/);
    const drawer = page.locator('[aria-label="Task details"]').first();
    await expect(drawer).toBeVisible();
    await expect(drawer).toContainText('Checkout: apply VAT per country');
    expect(w.problems).toEqual([]);
  });
  await part(
    page,
    'controller before and after the first message: model chip, readable status line, HH:mm:ss turn time (VM-708)',
    async () => {
      const w = watch(page);
      // Before: no session yet on sync-music.
      await page.goto(`${base()}/projects/sync-music/controller`);
      await settle(page);
      const bar = page.getByTestId('chat-status-bar');
      const hint = bar.locator('span.text-tx3', { hasText: 'Your first message starts the session.' });
      await expect(hint).toBeVisible();
      expect(await hint.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), 'hint cut').toBe(true);
      // Phones show the model chip once the composer is in use (VM-1632: one line until then).
      if (info.project.name === 'phone') await page.getByRole('textbox', { name: 'Message' }).click();
      await expect(page.getByTestId('composer-box')).toContainText(/claude-|gpt-/);
      const code = page.locator('#main code').filter({ hasText: 'vibem controller say' });
      expect(await code.evaluate((el) => el.getClientRects().length), 'inline code breaks').toBe(1);
      await check(page, w, info, 'controller-first-message');
      // After: the global controller's finished turn shows HH:mm:ss like its messages.
      await page.goto(`${base()}/controller`);
      await settle(page);
      const finished = page.getByText('turn finished').first().locator('xpath=ancestor::p[1]');
      await expect(finished).toContainText(/\d\d:\d\d:\d\d/);
      await check(page, w, info, 'controller-after-first-message');
    },
  );
  await part(
    page,
    'two chats with the global controller side by side: list, switch, rename, new and close (VM-2117)',
    async () => {
      const w = watch(page);
      const phone = info.project.name === 'phone';
      const mainText = 'I want a small app that tracks my daily habits';
      const sideText = 'Why is node pi slow since this morning?';
      await page.goto(`${base()}/controller`);
      await settle(page);
      const transcript = page.getByRole('region', { name: 'Transcript' }).last();
      await expect(transcript).toContainText(mainText);
      // Desktop: the list beside the conversation; phones: a switcher above it.
      const list = page.getByRole('navigation', { name: 'Controller chats' });
      const switcher = page.getByRole('combobox', { name: 'Chat' });
      if (phone) {
        await expect(switcher.locator('option')).toHaveCount(2);
        await expect(switcher).toContainText('Node pi is slow');
      } else {
        await expect(list.locator('li')).toHaveCount(2);
        await expect(list.locator('li').first().getByRole('img', { name: 'Main chat' })).toBeVisible();
        await expect(list.locator('li').nth(1)).toContainText('Node pi is slow');
        await expect(list.locator('li').nth(1)).toContainText('sleeping');
      }
      await check(page, w, info, 'controller-chats');
      // Switch: the other chat shows its own history only; back again keeps the main chat's.
      if (phone) {
        const value = await switcher.locator('option', { hasText: 'Node pi is slow' }).getAttribute('value');
        await switcher.selectOption(value!);
      } else await list.getByRole('link', { name: /Node pi is slow/ }).click();
      await expect(page).toHaveURL(/\/controller\?chat=/);
      await settle(page);
      await expect(transcript).toContainText(sideText);
      await expect(transcript).not.toContainText(mainText);
      // The chat's name once (VM-2766): the title row, on phones the select. Its actions are in the ⋯ menu.
      const titleRow = page.getByTestId('chat-title');
      if (phone) await expect(titleRow).toBeHidden();
      const title = phone ? switcher.locator('option:checked') : titleRow;
      const actions = page.getByTestId('chat-status-bar').getByRole('button', { name: 'Session actions' });
      const action = (name: string) => page.getByRole('menuitem', { name, exact: true });
      await expect(title).toContainText('Node pi is slow');
      await actions.click();
      await expect(action('Close chat')).toBeVisible();
      // Rename it.
      await action('Rename chat').click();
      const rename = page.getByRole('dialog', { name: 'Rename chat' });
      await rename.getByRole('textbox', { name: 'Title' }).fill('Node pi — swap and load');
      await rename.getByRole('button', { name: 'Rename' }).click();
      await expect(rename).toBeHidden();
      await expect(title).toContainText('Node pi — swap and load');
      // A third chat opens empty, then closes; the main chat cannot be closed (no Close in its bar).
      await page.getByRole('button', { name: 'New chat' }).first().click();
      const create = page.getByRole('dialog', { name: 'New chat · Controller' });
      await create.getByRole('textbox', { name: /Title/ }).fill('Release notes');
      await create.getByRole('button', { name: 'Start chat' }).click();
      await expect(create).toBeHidden();
      await expect(title).toContainText('Release notes');
      await expect(page.getByText('Your first message starts the session.').first()).toBeVisible();
      await actions.click();
      await action('Close chat').click();
      const close = page.getByRole('dialog', { name: 'Close chat' });
      await close.getByRole('button', { name: 'Close chat' }).click();
      await expect(page).toHaveURL(/\/controller$/);
      await settle(page);
      await expect(transcript).toContainText(mainText);
      await actions.click();
      await expect(action('Rename chat')).toBeVisible();
      await expect(action('Close chat')).toHaveCount(0);
      await page.keyboard.press('Escape');
      // Leave the seed as it was for the other tests of this worker.
      const chats = await api<{ items: { id: string; title: string }[] }>(page, '/controller/chats');
      const side = chats.items.find((c) => c.title === 'Node pi — swap and load')!;
      const reset = await page.request.patch(`${base()}/api/v1/controller/chats/${side.id}`, {
        data: { title: 'Node pi is slow' },
      });
      expect(reset.ok()).toBe(true);
      expect(w.problems).toEqual([]);
    },
  );
});

// The controller chat flow's second half: a test of its own so the two run in parallel workers (VM-1467).
test('chat: controller chat status bar and composer', { tag: ['@both'] }, async ({ page, browserName }, info) => {
  test.setTimeout(6 * 30_000);
  await part(
    page,
    'chat status bar stays on screen in one compact line; filters, stats and Fresh context work (VM-76)',
    async () => {
      const w = watch(page);
      const phone = info.project.name === 'phone';
      const shop = await api<Item>(page, '/projects/shop');
      const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
      const chat = runs.find((r) => r.mode === 'chat' && r.status === 'idle')!;
      // The global controller (no project header) gets the long chat's transcript, like VM-41 above.
      const global = await api<Item>(page, '/controller');
      await page.route(`**/api/v1/runs/${global.id}/transcript**`, async (r) => {
        const response = await r.fetch({ url: r.request().url().replace(`/runs/${global.id}/`, `/runs/${chat.id}/`) });
        await r.fulfill({ response });
      });
      const main = page.locator('#main');
      const bar = page.getByTestId('chat-status-bar');
      for (const [name, path] of [
        ['chat', `/projects/shop/chats/${chat.id}`],
        ['controller-global', '/controller'],
      ] as const) {
        await page.goto(`${base()}${path}`);
        await settle(page);
        // The routed transcript renders after settle() under load: wait for it instead of measuring once (VM-1467).
        await expect
          .poll(() => main.evaluate((m) => m.scrollHeight > m.clientHeight * 1.5), {
            message: `${name}: long enough`,
            timeout: loadMs(10_000),
          })
          .toBe(true);
        for (const at of [0, 0.5, 1]) {
          await main.evaluate((m, f) => (m.scrollTop = (m.scrollHeight - m.clientHeight) * f), at);
          await expect(bar).toBeInViewport({ ratio: 1 });
        }
        // Stuck right below the project header (or the top of main), no gap; one row (≤ 46 px desktop; phones keep 44 px touch targets).
        // A chat's title rides in the same sticky block, right above the bar (VM-399).
        const titleRow = page.getByTestId('chat-title');
        // Phones (VM-1625): the project's bar is the shell's top bar, above #main; the bar sticks to #main's top.
        const head = page.getByTestId('project-head');
        // Polled: on phones the scroll above collapses the chrome with a transition (VM-1627), which moves #main's
        // top for a moment; one measurement during it was the Nightly flake (VM-1668).
        await expect
          .poll(
            async () => {
              const stuckTop = (await titleRow.isVisible())
                ? (await titleRow.boundingBox())!.y
                : (await bar.boundingBox())!.y;
              const top =
                !phone && (await head.count())
                  ? (await head.boundingBox())!.y + (await head.boundingBox())!.height
                  : (await main.boundingBox())!.y;
              return Math.abs(stuckTop - top);
            },
            { message: `${name}: bar right below the header`, timeout: loadMs(5_000) },
          )
          .toBeLessThan(3);
        const b = (await bar.boundingBox())!;
        expect(b.height, `${name}: one line`).toBeLessThanOrEqual(phone ? 58 : 46);
        // Exactly one scroller.
        expect(await page.evaluate(() => document.documentElement.scrollHeight <= window.innerHeight + 1)).toBe(true);
        expect(await bar.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), `${name}: bar fits its width`).toBe(
          true,
        );
        await page.screenshot({ path: join(SHOTS, info.project.name, `chat-status-bar-${name}.png`) });
      }
      // Filters from the bar (radio group on desktop, a select on phones) narrow the transcript.
      await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
      await settle(page);
      // The chat card is narrow (chat list beside it on desktop), so it shows the select; the wider controller tab the radios.
      await bar.getByRole('combobox', { name: 'Show' }).selectOption('tools');
      await expect(page.locator('[data-tool-group]').first()).toBeVisible();
      // Only tool groups (and day separators) are left in the list.
      const rows = page.getByRole('region', { name: 'Transcript' }).last().locator('[data-vkey]');
      await expect(rows.first()).toBeVisible();
      await expect(rows.and(page.locator(':not(:has([data-tool-group])):not(:has([role=separator]))'))).toHaveCount(0);
      if (!phone) {
        await bar.getByRole('button', { name: /^Session stats/ }).click();
        await expect(page.getByRole('dialog', { name: 'Session stats' })).toContainText(/\d+ msg · \d+ tools?/);
        await expect(page.getByRole('dialog', { name: 'Session stats' })).toContainText(/ in · .* out · .* cache/);
        await check(page, w, info, 'chat-status-bar-stats');
        await page.keyboard.press('Escape');
      }
      // Fresh context (in the ⋯ menu) still asks first.
      await page.goto(`${base()}/projects/shop/controller`);
      await settle(page);
      // The Controller tab lists the chats beside the controller (VM-1444), so its card is narrow too: the select, not
      // the radios (those need a card of @4xl; a click on the hidden radios waited for the whole test timeout, VM-1467).
      const show = bar.getByRole('combobox', { name: 'Show' });
      await show.selectOption('messages');
      await expect(show).toHaveValue('messages');
      await show.selectOption('all');
      await bar.getByRole('button', { name: 'Session actions' }).click();
      const fresh = page.getByRole('menuitem', { name: 'Fresh context' });
      if (await fresh.count()) {
        await fresh.click();
        await expect(page.getByRole('dialog', { name: 'Start with fresh context?' })).toBeVisible();
        await page.getByRole('button', { name: 'Keep session' }).click();
      } else await page.keyboard.press('Escape');
      await check(page, w, info, 'chat-status-bar-controller');
    },
  );
  await part(page, 'screen global controller: composer at the bottom with a short transcript (task 559)', async () => {
    const w = watch(page);
    await page.goto(`${base()}/controller`);
    await settle(page);
    const composer = page.getByRole('textbox', { name: 'Message' });
    await expect(composer).toBeInViewport();
    const view = page.viewportSize()!;
    // The chat fills the visible height: the composer ends near the viewport bottom (phone: above the bottom tabs).
    await expect
      .poll(async () => {
        const box = await page.getByTestId('composer-box').boundingBox();
        return box ? view.height - (box.y + box.height) : 9999;
      })
      .toBeLessThan(info.project.name === 'phone' ? 160 : 90);
    // The per-turn usage line: "·" between every number group, like the status bar's stats (VM-385).
    const usage = page.getByTestId('usage-line').first();
    await expect(usage).toHaveText(/usage\s*claude-haiku-5-5\s*\d+ in\s*\d+ out\s*[\d.]+k? cache\s*\$[\d.]+/);
    // Each part's "·" is its ::before (VM-719): visible between parts, clipped away at the start of every line.
    await expectUsageSeparators(usage);
    mkdirSync(join(SHOTS, info.project.name), { recursive: true });
    await page.screenshot({ path: join(SHOTS, info.project.name, 'controller-global.png') });
    expect(w.problems, 'controller-global: errors').toEqual([]);
  });
  await part(
    page,
    'screen global controller with a long transcript opens at the end above the pinned composer (VM-41)',
    async () => {
      const w = watch(page);
      // The seeded global session is short (the test above); serve it the long Shop chat's transcript instead.
      const global = await api<Item>(page, '/controller');
      const shop = await api<Item>(page, '/projects/shop');
      const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
      const chat = runs.find((r) => r.mode === 'chat' && r.status === 'idle')!;
      await page.route(`**/api/v1/runs/${global.id}/transcript**`, async (r) => {
        const response = await r.fetch({ url: r.request().url().replace(`/runs/${global.id}/`, `/runs/${chat.id}/`) });
        await r.fulfill({ response });
      });
      await page.goto(`${base()}/controller`);
      await settle(page);
      const composer = page.getByRole('textbox', { name: 'Message' });
      await expect(composer).toBeInViewport();
      // Long: the page scrolls, and it opens at the end with the newest row right above the composer.
      const main = page.locator('#main');
      await expect
        .poll(() => main.evaluate((m) => m.scrollHeight > m.clientHeight * 2), {
          message: 'transcript several screens long',
          timeout: loadMs(10_000),
        })
        .toBe(true);
      await expect
        .poll(() => main.evaluate((m) => m.scrollHeight - m.clientHeight - m.scrollTop), { timeout: loadMs(5000) })
        .toBeLessThan(2);
      const lastRow = await page.locator('[data-vkey]').last().boundingBox();
      const box = await page.getByTestId('composer-box').boundingBox();
      expect(lastRow && box && lastRow.y + lastRow.height <= box.y, 'newest row above the composer').toBe(true);
      const view = page.viewportSize()!;
      expect(box && view.height - (box.y + box.height), 'composer at the bottom').toBeLessThan(
        info.project.name === 'phone' ? 160 : 90,
      );
      mkdirSync(join(SHOTS, info.project.name), { recursive: true });
      await page.screenshot({ path: join(SHOTS, info.project.name, 'controller-global-long.png') });
      // Scrolled up: the composer stays pinned in view.
      await main.evaluate((m) => (m.scrollTop = 0));
      await expect(composer).toBeInViewport();
      expect(w.problems, 'controller-global-long: errors').toEqual([]);
    },
  );
  await part(
    page,
    'screen controller history: earlier sessions load above with why-it-ended dividers (VM-96)',
    async () => {
      const w = watch(page);
      await page.goto(`${base()}/projects/shop/controller`);
      await settle(page);
      const more = page.getByRole('button', { name: /^Show earlier session/ });
      await expect(more).toHaveText('Show earlier session (2 more)');
      await more.click();
      await expect(
        page.getByRole('separator', { name: 'Session ended: Error: claude exited 1: API overloaded' }),
      ).toBeVisible();
      await expect(more).toHaveText('Show earlier session (1 more)');
      await more.click();
      await expect(more).toHaveCount(0);
      const fresh = page.getByRole('separator', { name: 'Session ended: Fresh context (by owner)' });
      await expect(fresh).toBeVisible();
      await expect(fresh.getByRole('link', { name: 'Summary' })).toHaveAttribute(
        'href',
        /\/projects\/shop\/memory\?entry=/,
      );
      // Oldest first: the fresh-context divider comes before the error one, the current session last.
      const order = await page
        .getByRole('separator', { name: /^Session ended/ })
        .evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')));
      expect(order).toEqual([
        'Session ended: Fresh context (by owner)',
        'Session ended: Error: claude exited 1: API overloaded',
      ]);
      await fresh.scrollIntoViewIfNeeded();
      mkdirSync(join(SHOTS, info.project.name), { recursive: true });
      await page.screenshot({ path: join(SHOTS, info.project.name, 'controller-history.png') });
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
      expect(overflow, 'controller-history: horizontal scrolling').toBe(false);
      expect(w.problems, 'controller-history: errors').toEqual([]);
    },
  );
  await part(page, 'requests from runs are cards with their own thread, grouped and filtered (VM-3159)', async () => {
    const w = watch(page);
    await page.goto(`${base()}/projects/kvartyrna-bukhhalteriia/controller`);
    await settle(page);
    const group = page.getByTestId('worker-events');
    const handled = group.getByRole('button', { name: /6 requests handled/ });
    await expect(handled).toHaveAttribute('aria-expanded', 'false');
    await expect(page.getByText('1 284 rows')).toBeVisible(); // what the owner asked for stands in the conversation
    await expect(page.getByText('A network error; restarted.')).toHaveCount(0);
    await handled.click();
    const card = group.getByTestId('worker-event').filter({ hasText: 'npm registry timed out' });
    await card.getByRole('button').first().click();
    await expect(card.getByRole('list', { name: 'Thread' })).toContainText('A network error; restarted.');
    await expect(card.getByRole('textbox', { name: /^Write in the thread/ })).toBeVisible();
    await check(page, w, info, 'controller-worker-events');
    await page.getByRole('button', { name: 'Session actions' }).click();
    await page.getByRole('menuitem', { name: 'Show only my conversation' }).click();
    await expect(group).toHaveCount(0);
    await expect(page.getByText('1 284 rows')).toBeVisible();
    expect(w.problems, 'controller-worker-events: errors').toEqual([]);
  });
  await part(page, 'composer hint matches what Enter does on the device (VM-403)', async () => {
    const w = watch(page);
    const phone = info.project.name === 'phone';
    const touch = await page.evaluate(
      () => matchMedia('(pointer: coarse)').matches && !matchMedia('(any-pointer: fine)').matches,
    );
    expect(touch, 'the phone project emulates a touch-only device').toBe(phone);
    await page.goto(`${base()}/projects/sync-music/controller`);
    await settle(page);
    const box = page.locator('textarea').filter({ visible: true }).first();
    await expect(box).toBeVisible();
    const hint = page.getByText(phone ? /Enter adds a new line · tap Send to send/ : /Enter sends · Shift\+Enter/);
    // Phones show no hint line (VM-1632): the composer is one line until used.
    if (phone) await expect(hint.first()).toBeHidden();
    else await expect(hint.first()).toBeVisible();
    if (phone) {
      await expect(page.getByText(/Enter sends/)).toHaveCount(0);
      // And it is true: Enter inserts a new line, nothing is sent.
      await box.fill('hello');
      await box.press('Enter');
      await expect(box).toHaveValue('hello\n');
      await box.fill('');
    }
    await check(page, w, info, 'vm403-hint');
  });
  await part(
    page,
    'phones: a one-line composer, the conversations in the title sheet, a fitted run transcript (VM-1632)',
    async () => {
      if (info.project.name !== 'phone') return;
      const w = watch(page);
      await page.setViewportSize({ width: 448, height: 998 });
      await page.goto(`${base()}/projects/shop/controller`);
      await settle(page);
      // The conversation takes 70 % of the screen (measured 70–71 %): a one-line composer, no hint line.
      const composer = page.getByRole('textbox', { name: 'Message' });
      const form = page.locator('form').filter({ has: composer });
      await expect(form).toHaveAttribute('data-compact', '');
      const share = async (top: Locator) => {
        const [t, c] = await Promise.all([top.boundingBox(), composer.boundingBox()]);
        return (c!.y - Math.max(0, t!.y)) / 998;
      };
      expect(await share(page.getByRole('region', { name: 'Transcript' }).last())).toBeGreaterThan(0.68);
      // + opens the full composer: the pickers and the model chip.
      await page.getByRole('button', { name: 'Attach or more' }).tap();
      await expect(composer).toBeFocused();
      await expect(form).not.toHaveAttribute('data-compact', '');
      await expect(page.getByRole('button', { name: 'Attach files' })).toBeVisible();
      await expect(page.getByTestId('composer-box')).toContainText(/claude-|gpt-/);
      // Safari focuses no tapped button but takes the focus from the text; the pickers open all the same (VM-2712).
      await page.evaluate(() =>
        addEventListener('mousedown', (e) => {
          if (e.defaultPrevented || !(e.target as Element).closest('button')) return;
          e.preventDefault();
          (document.activeElement as HTMLElement | null)?.blur();
        }),
      );
      for (const name of ['Attach files', 'Attach a photo']) {
        const chooser = page.waitForEvent('filechooser');
        await page.getByRole('button', { name }).tap();
        await chooser;
        await expect(composer).toBeFocused();
      }
      // The chats live in the title's Section sheet; the top bar names the open one.
      const shop = await api<Item>(page, '/projects/shop');
      const idle = (
        await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)
      ).items.find((r) => r.mode === 'chat' && r.status === 'idle')!;
      await page.getByRole('button', { name: /Switch section or project$/ }).click();
      const sheet = page.getByRole('dialog', { name: 'Sections' });
      const chats = sheet.getByRole('navigation', { name: 'Conversations' });
      await expect(chats.getByRole('link', { name: 'Controller' })).toHaveAttribute('aria-current', 'page');
      await expect(chats.getByRole('button', { name: 'New chat' })).toBeVisible();
      await chats.locator(`a[href*="${idle.id}"]`).click();
      await expect(sheet).toHaveCount(0);
      await expect(page).toHaveURL(new RegExp(idle.id));
      await expect(page.getByTestId('project-head')).toContainText('Chat ·');
      // Attaching still works from the chat: a file in the tray keeps the full composer.
      await page.getByRole('textbox', { name: 'Message' }).click();
      await page.getByTestId('attach-files').setInputFiles({
        name: 'notes.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('attached'),
      });
      await expect(page.getByLabel('Attachments').getByText('notes.txt')).toBeVisible();
      await page.locator('#main').click({ position: { x: 5, y: 5 } });
      await expect(page.locator('form[data-compact]')).toHaveCount(0);
      await check(page, w, info, 'vm1632-chat');
      // A live run: the facts fold into one line and the transcript box reaches the composer (≥ 60 %).
      const kv = await api<Item>(page, '/projects/kvartyrna-bukhhalteriia');
      const run = (
        await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${kv.id}&limit=50`)
      ).items.find((r) => r.status === 'running' && r.mode === 'test')!;
      await page.goto(`${base()}/projects/kvartyrna-bukhhalteriia/runs/${run.id}`);
      await settle(page);
      const facts = page.getByTestId('run-facts');
      await expect(facts.locator('summary')).toHaveCSS('height', '36px');
      await expect(page.getByLabel('Run facts')).toBeHidden();
      const steer = page.getByRole('textbox', { name: 'Steer' });
      const [box, note] = await Promise.all([page.getByTestId('transcript-box').boundingBox(), steer.boundingBox()]);
      expect(note!.y - box!.y, 'the box reaches the composer').toBeGreaterThan(0.5 * 998);
      const transcript = page.getByRole('region', { name: 'Transcript' }).last();
      const t = await transcript.boundingBox();
      expect((note!.y - t!.y) / 998, 'transcript share').toBeGreaterThanOrEqual(0.59);
      await facts.locator('summary').click();
      await expect(page.getByLabel('Run facts')).toBeVisible();
      await check(page, w, info, 'vm1632-run');
    },
  );
  // VM-114: a slow upward swipe in a long chat stays where the owner left it, also while content keeps growing (rows
  // measured, text streamed); at the end new content follows again. Touch via CDP at 390 px (phone project).
  await part(page, 'chat: slow upward swipe is not snapped back to the end', async () => {
    // touch emulation on the phone project
    if (info.project.name !== 'phone' || browserName !== 'chromium') return;
    const w = watch(page);
    const shop = await api<Item>(page, '/projects/shop');
    const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
    const chat = runs.find((r) => r.mode === 'chat' && r.status === 'idle')!;
    await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
    await settle(page);
    const main = page.locator('#main');
    const fromEnd = () => main.evaluate((m) => m.scrollHeight - m.clientHeight - m.scrollTop);
    await expect.poll(fromEnd, { timeout: loadMs(5000) }).toBeLessThan(2);
    /** Content growth like streamed text: a block appended to the transcript list. */
    const grow = (px: number) =>
      page.evaluate((h) => {
        const list = document.querySelector('[data-vkey]')!.parentElement!;
        const d = document.createElement('div');
        d.style.height = `${h}px`;
        d.dataset.grow = '1';
        list.appendChild(d);
      }, px);
    const cdp = await page.context().newCDPSession(page);
    const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', y: number) =>
      cdp.send('Input.dispatchTouchEvent', {
        type,
        touchPoints: type === 'touchEnd' ? [] : [{ x: 195, y }],
      });
    let y = 300;
    await touch('touchStart', y);
    // 80 px in 4 px steps: inside the old 120 px "near the end" zone the whole time, growth every other frame.
    for (let i = 0; i < 20; i++) {
      y += 4; // slow: finger moving down = content up
      await touch('touchMove', y);
      // Headless touch emulation does not scroll the page by itself: scroll like the finger would.
      await main.evaluate((m) => (m.scrollTop -= 4));
      if (i % 2 === 0) await grow(40);
      await page.waitForTimeout(16);
    }
    await page.waitForTimeout(100);
    expect(await fromEnd(), 'still up while the finger is down').toBeGreaterThan(40);
    await touch('touchEnd', y);
    await grow(200);
    await page.waitForTimeout(400);
    const away = await fromEnd();
    expect(away, 'stayed up after a slow swipe with growth').toBeGreaterThan(40);
    await check(page, w, info, 'chat-slow-swipe-up');
    // Back at the very end, growth follows again.
    await main.evaluate((m) => m.scrollTo({ top: m.scrollHeight }));
    await page.waitForTimeout(100);
    await grow(300);
    await expect.poll(fromEnd, { timeout: loadMs(3000) }).toBeLessThan(2);
  });
  await part(
    page,
    'simple mode shows the conversation, not the session: hidden detail, ⋯ menu, n steps (VM-2203)',
    async () => {
      const w = watch(page);
      const phone = info.project.name === 'phone';
      const bar = page.getByTestId('chat-status-bar');
      const main = page.locator('#main');
      try {
        for (const mode of ['expert', 'simple'] as const) {
          await page.request.patch(`${base()}/api/v1/preferences`, { data: { ui_mode: mode } });
          for (const path of ['/projects/shop/controller', '/controller']) {
            await page.goto(`${base()}${path}`);
            await settle(page);
            await expect(bar).toBeVisible();
            const simple = mode === 'simple';
            // Session detail: the meter, usage lines, "turn finished" and Expand all exist only in expert mode.
            await expect(bar.locator('[title^="Current context"]')).toHaveCount(simple ? 0 : 1);
            if (simple) {
              await expect(main.getByTestId('usage-line')).toHaveCount(0);
              await expect(main.getByText('turn finished', { exact: true })).toHaveCount(0);
              await expect(main.getByText(/^session [0-9a-f]{8}/)).toHaveCount(0);
              await expect(main.getByText(/Shift\+Enter/)).toHaveCount(0);
              await expect(main.getByText(/^\d+ steps?$/).first()).toBeVisible();
            } else if (!phone) await expect(main.getByText(/Shift\+Enter/).first()).toBeVisible();
            // Actions, stats and the model sit in the ⋯ menu at every width, in both modes (VM-2766).
            await bar.getByRole('button', { name: 'Session actions' }).click();
            await expect(page.getByTestId('session-facts')).toBeVisible();
            await expect(page.getByRole('menuitem', { name: 'Expand all tool calls' })).toHaveCount(simple ? 0 : 1);
            await page.keyboard.press('Escape');
            if (path === '/controller' && !phone) {
              await expect(main.getByText(/^\d+ of \d+$/)).toHaveCount(simple ? 0 : 1);
            }
            await check(
              page,
              w,
              info,
              `vm2203-${path === '/controller' ? 'controller' : 'project-controller'}-${mode}`,
            );
          }
        }
      } finally {
        await page.request.patch(`${base()}/api/v1/preferences`, { data: { ui_mode: 'expert' } });
      }
    },
  );
});

test('chat: controller send and queue', { tag: ['@smoke', '@both'] }, async ({ page }, info) => {
  test.setTimeout(3 * 30_000);
  await part(
    page,
    'controller chat: messages sent mid-turn wait in the Queued block, editable and removable (task VM-173)',
    async () => {
      const w = watch(page);
      const global = await api<Item>(page, '/controller');
      // The session is mid-turn (running) and two messages wait on the master (fixture of GET /runs/:id/inputs).
      await page.route('**/api/v1/controller', async (r) => {
        if (r.request().method() !== 'GET') return r.fallback();
        const res = await r.fetch();
        await r.fulfill({ response: res, json: { ...((await res.json()) as object), status: 'running' } });
      });
      const at = new Date(Date.now() - 40_000).toISOString();
      const rec = (id: string, text: string, actor = 'owner') => ({
        id,
        run_id: global.id,
        text,
        actor,
        state: 'queued',
        created_at: at,
        delivered_at: null,
        dropped_at: null,
        drop_reason: null,
      });
      let items = [
        rec('01JQUEUED00000000000000001', 'Also check the README and the release notes.'),
        rec(
          '01JQUEUED00000000000000002',
          'І ще: перевір, будь ласка, довгі назви проєктів у списку — ' + 'дуже-довге-слово-без-пробілів-'.repeat(3),
          'controller:01KCTRL',
        ),
      ];
      const edits: string[] = [];
      await page.route(`**/api/v1/runs/${global.id}/inputs**`, async (r) => {
        const method = r.request().method();
        const id = r.request().url().split('/inputs/')[1];
        if (method === 'PATCH') {
          const text = (r.request().postDataJSON() as { text: string }).text;
          edits.push(text);
          items = items.map((i) => (i.id === id ? { ...i, text } : i));
          return r.fulfill({ json: items.find((i) => i.id === id) });
        }
        if (method === 'DELETE') {
          items = items.filter((i) => i.id !== id);
          return r.fulfill({ json: { ...rec(id!, 'x'), state: 'dropped', drop_reason: 'cancelled' } });
        }
        return r.fulfill({ json: { busy: true, items } });
      });
      await page.goto(`${base()}/controller`);
      await settle(page);
      const block = page.getByRole('region', { name: 'Queued messages' });
      await expect(block).toBeVisible();
      await expect(block.getByText('queued', { exact: true })).toHaveCount(2);
      // Phones show the composer's chips once it is in use (VM-1632: one line until then); the block lists them anyway.
      const useComposer = async () => {
        if (info.project.name === 'phone') await page.getByRole('textbox', { name: 'Message' }).click();
      };
      await useComposer();
      await expect(page.getByText('2 queued', { exact: true })).toBeVisible();
      await check(page, w, info, 'controller-queued');
      await block.screenshot({ path: join(SHOTS, info.project.name, 'controller-queued-block.png') });
      // Edit the first, remove the second.
      await block.getByRole('button', { name: 'Edit queued message' }).first().click();
      await block.getByRole('textbox', { name: 'Queued message' }).fill('Also check the README.');
      await block.getByRole('button', { name: 'Save' }).click();
      await expect(block.getByText('Also check the README.', { exact: true })).toBeVisible();
      expect(edits).toEqual(['Also check the README.']);
      await block.getByRole('button', { name: 'Remove queued message' }).nth(1).click();
      await expect(block.getByText('queued', { exact: true })).toHaveCount(1);
      await useComposer();
      await expect(page.getByText('1 queued', { exact: true })).toBeVisible();
      await block.screenshot({ path: join(SHOTS, info.project.name, 'controller-queued-edited.png') });
      expect(w.problems, 'controller-queued: errors').toEqual([]);
    },
  );
  await part(
    page,
    'controller chat: a message sent mid-turn shows once — queued, then delivered, after a reload; Enter + double click send once (VM-299)',
    async () => {
      const w = watch(page);
      const global = await api<Item>(page, '/controller');
      const TEXT = 'Open the second lane again — відкрий знову другу лінію';
      const INPUT = '01JDUPL1CATE00000000000001';
      const sentAt = new Date(Date.now() + 1_000).toISOString();
      const deliveredAt = new Date(Date.now() + 3_000).toISOString();
      let posts = 0;
      let delivered = false;
      // The session is mid-turn (running); the send is mocked and counted (a slow answer, as on a busy master).
      await page.route('**/api/v1/controller', async (r) => {
        const res = await page.request.get(`${base()}/api/v1/controller`);
        const run = { ...((await res.json()) as object), status: 'running' };
        if (r.request().method() === 'POST') {
          posts++;
          await new Promise((ok) => setTimeout(ok, 400));
        }
        await r.fulfill({ status: 200, json: run });
      });
      // The activity list as the master returns it for `type=run.input` (a type prefix): the message and its delivery.
      await page.route('**/api/v1/activity?**', async (r) => {
        const url = new URL(r.request().url());
        if (url.searchParams.get('type') !== 'run.input' || url.searchParams.get('run') !== global.id)
          return r.fallback();
        const ev = (id: string, type: string, ts: string, data: object, actor = 'owner') => ({
          id,
          seq: 1,
          ts,
          type,
          actor,
          project_id: null,
          summary: '',
          data,
          run_id: global.id,
          task_id: null,
          node_id: null,
          schema_version: 1,
          request_id: null,
          trace_id: null,
        });
        const items =
          posts === 0
            ? []
            : [
                ev('01JDUPLEV00000000000000002', 'run.input.delivered', deliveredAt, { input_id: INPUT }, 'system'),
                ev('01JDUPLEV00000000000000001', 'run.input', sentAt, { input_id: INPUT, text: TEXT }),
              ];
        return r.fulfill({ json: { items, next_cursor: null } });
      });
      await page.route(`**/api/v1/runs/${global.id}/inputs`, async (r) => {
        const item = {
          id: INPUT,
          run_id: global.id,
          text: TEXT,
          actor: 'owner',
          state: delivered ? 'delivered' : 'queued',
          created_at: sentAt,
          delivered_at: delivered ? deliveredAt : null,
          dropped_at: null,
          drop_reason: null,
        };
        return r.fulfill({ json: { busy: !delivered, items: posts ? [item] : [] } });
      });
      await page.goto(`${base()}/controller`);
      await settle(page);
      const composer = page.getByRole('textbox', { name: 'Message' });
      await composer.fill(TEXT);
      // Enter, then two clicks on Send while the first POST is still on its way: one input.
      await composer.press('Enter');
      await page.getByRole('button', { name: 'Send', exact: true }).dblclick({ force: true });
      await expect(composer).toHaveValue('');
      await page.waitForTimeout(800);
      expect(posts, 'one POST for Enter + double click').toBe(1);
      // Queued: only in the Queued block.
      const block = page.getByRole('region', { name: 'Queued messages' });
      await expect(block.getByText(TEXT)).toHaveCount(1);
      await expect(page.getByText(TEXT)).toHaveCount(1);
      await check(page, w, info, 'controller-dup-queued');
      // Delivered: once, in the transcript (the delivery event in the activity list is not another message).
      delivered = true;
      await expect(block).toHaveCount(0, { timeout: loadMs(10_000) });
      await expect(page.getByText(TEXT)).toHaveCount(1);
      await check(page, w, info, 'controller-dup-delivered');
      // A reload shows the same list.
      await page.reload();
      await settle(page);
      await expect(page.getByText(TEXT)).toHaveCount(1);
      await check(page, w, info, 'controller-dup-reloaded');
    },
  );
  await part(
    page,
    'replies show live with the service worker on — global, second chat, project — and after a dropped socket (VM-2177)',
    async () => {
      const w = watch(page);
      const shop = await api<Item>(page, '/projects/shop');
      const main = await api<Item>(page, '/controller');
      const chats = await api<{ items: { id: string; title: string }[] }>(page, '/controller/chats');
      const side = chats.items.find((c) => c.title === 'Node pi is slow')!;
      const second = await api<Item>(page, `/controller?chat=${side.id}`);
      const project = await api<Item>(page, '/projects/shop/controller');
      // The events socket passes through; the test adds events, drops it and refuses reconnects while `down`.
      const sockets: WebSocketRoute[] = [];
      let down = false;
      await page.routeWebSocket(/\/api\/v1\/events/, (ws) => {
        if (down) return void ws.close({ code: 1011, reason: 'down' });
        ws.connectToServer();
        sockets.push(ws);
      });
      // Replies stored while the socket was down: served after the stored transcript (normalized format).
      const missed = new Map<string, { seq: number; at: string; events: unknown[] }[]>();
      await page.route('**/api/v1/runs/*/transcript**', async (r) => {
        const url = new URL(r.request().url());
        const extra = missed.get(url.pathname.split('/')[4] ?? '') ?? [];
        if (url.searchParams.get('format') === 'raw' || !extra.length) return r.fallback();
        const res = await r.fetch();
        const body = (await res.json()) as {
          items: { seq: number }[];
          last_seq: number;
          next_after_seq: number | null;
        };
        const after = Number(url.searchParams.get('after_seq') ?? 0);
        const items = [...body.items, ...extra.filter((e) => e.seq > after)];
        await r.fulfill({ response: res, json: { ...body, items, last_seq: extra.at(-1)!.seq, next_after_seq: null } });
      });
      const lastSeq = async (runId: string) =>
        (await api<{ last_seq: number }>(page, `/runs/${runId}/transcript?format=normalized&limit=1`)).last_seq;
      const reply = (seq: number, text: string) => ({
        seq,
        at: new Date().toISOString(),
        events: [{ kind: 'text', text }],
      });
      const targets = [
        { name: 'global', path: '/controller', run: main, projectId: main.project_id },
        { name: 'second chat', path: `/controller?chat=${side.id}`, run: second, projectId: main.project_id },
        { name: 'project', path: '/projects/shop/controller', run: project, projectId: shop.id },
      ];
      for (const t of targets) {
        await page.goto(`${base()}${t.path}`);
        await settle(page);
        // The shipped service worker controls the page (127.0.0.1 is a secure context).
        await page.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: loadMs(15_000) });
        await expect.poll(() => sockets.length, { message: `${t.name}: events socket` }).toBeGreaterThan(0);
        const transcript = page.getByRole('region', { name: 'Transcript' }).last();
        const seq = (await lastSeq(t.run.id)) + 1;
        const text = `Live reply in the ${t.name} chat.`;
        sockets.at(-1)!.send(
          JSON.stringify({
            type: 'run.event',
            project_id: t.projectId,
            actor: 'system',
            run_id: t.run.id,
            data: { run_id: t.run.id, entries: [reply(seq, text)] },
          }),
        );
        await expect(transcript.getByText(text), `${t.name}: reply without navigation`).toBeVisible({
          timeout: loadMs(5000),
        });
      }
      // Fetched through the controlling worker, the controller endpoints and an app path get the network's answer.
      const fetched = await page.evaluate(async () =>
        Promise.all(
          ['/api/v1/controller', '/api/v1/projects/shop/controller', '/controller'].map(async (u) => {
            const res = await fetch(u, { credentials: 'same-origin' });
            return [res.status, (res.headers.get('content-type') ?? '').split(';')[0]];
          }),
        ),
      );
      expect(fetched).toEqual([
        [200, 'application/json'],
        [200, 'application/json'],
        [200, 'text/html'],
      ]);
      // The socket drops (its reconnects refused): the chat says it is not live, and the reply stored meanwhile shows
      // once the socket is back, without leaving the chat.
      await page.goto(`${base()}/controller`);
      await settle(page);
      const transcript = page.getByRole('region', { name: 'Transcript' }).last();
      await expect.poll(() => sockets.length).toBeGreaterThan(0);
      down = true;
      await sockets.at(-1)!.close({ code: 1011, reason: 'dropped' });
      await expect(page.getByTestId('transcript-reconnecting').first()).toBeAttached({ timeout: loadMs(5000) });
      const text = 'Stored while the socket was down.';
      missed.set(main.id, [reply((await lastSeq(main.id)) + 1, text)]);
      await expect(transcript.getByText(text)).toHaveCount(0);
      down = false;
      // Back online: the page reconnects at once instead of after its back-off.
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      // A reconnect attempt already under way waits for its back-off (at most 8 s); a refused socket polls every 15 s.
      await expect(transcript.getByText(text), 'missed reply after the reconnect').toBeVisible({
        timeout: loadMs(20_000),
      });
      await expect(page.getByTestId('transcript-reconnecting')).toHaveCount(0);
      // The refused reconnects log WebSocket errors in the console: wanted here.
      w.problems = w.problems.filter((p) => !p.includes('WebSocket'));
      await check(page, w, info, 'controller-live-sw');
    },
  );
});

test(
  'chat: composer drafts, slash commands, compact and attachments',
  { tag: ['@smoke', '@both'] },
  async ({ page }, info) => {
    test.setTimeout(8 * 30_000);
    await part(
      page,
      'context meter shows the window with the refresh tick; past the threshold it explains and offers Fresh context (VM-78)',
      async () => {
        const w = watch(page);
        const bar = page.getByTestId('chat-status-bar');
        // The project controller session reports 170k of a 200k window: past the default threshold (0.8 × 200k = 160k).
        await page.route('**/api/v1/projects/*/controller', async (r) => {
          if (r.request().method() !== 'GET') return r.fallback();
          const response = await r.fetch();
          const run = (await response.json()) as Record<string, unknown>;
          await r.fulfill({ response, json: { ...run, context_tokens: 170_000, context_window: 200_000 } });
        });
        await page.goto(`${base()}/projects/shop/controller`);
        await settle(page);
        // Phones show the size only (the window is in the tooltip).
        await expect(bar).toContainText(info.project.name === 'phone' ? '170k' : '170k / 200k');
        await expect(bar.locator('[title*="refresh at 160k"]')).toHaveCount(1);
        const note = page.getByRole('note').filter({ hasText: 'Context past the refresh threshold (160k)' });
        if (info.project.name === 'phone') {
          // Phones (VM-1626): no line of its own; the status strip says "Context 170k" (one 28 px line, no buttons)
          // and its Status sheet holds the full text and Fresh context now.
          await expect(note).toHaveCount(0);
          const strip = page.getByTestId('status-strip');
          await expect(strip).toContainText('Context 170k');
          expect((await strip.boundingBox())!.height).toBeLessThanOrEqual(28);
          await expect(strip.getByRole('button')).toHaveCount(0);
          await strip.click();
          const sheet = page.getByRole('dialog', { name: 'Status' });
          const item = sheet.locator('[data-status="chat-context"]');
          await expect(item).toContainText('Context past the refresh threshold (160k)');
          await expect(item).toContainText(/next message/);
          await check(page, w, info, 'vm1626-status-sheet');
          await item.getByRole('button', { name: 'Fresh context now' }).click();
          await expect(sheet).toHaveCount(0);
        } else {
          await expect(note).toBeVisible();
          await expect(note).toContainText(/next message/);
          await note.getByRole('button', { name: 'Fresh context now' }).click();
        }
        await expect(page.getByRole('dialog', { name: 'Start with fresh context?' })).toBeVisible();
        // The dialog's scrim covers the whole page, not just the chat card (the bar's query container must not contain it).
        const scrim = await page.locator('div.fixed.inset-0.z-50').boundingBox();
        const view = page.viewportSize()!;
        expect(scrim && scrim.x <= 0 && scrim.y <= 0 && scrim.width >= view.width && scrim.height >= view.height).toBe(
          true,
        );
        await page.screenshot({ path: join(SHOTS, info.project.name, 'chat-fresh-dialog.png') });
        await page.getByRole('button', { name: 'Keep session' }).click();
        await check(page, w, info, 'chat-context-meter');
      },
    );
    await part(
      page,
      'Compact in the status bar and /compact in the composer compact in place; Codex sessions get the reason (VM-79)',
      async () => {
        const w = watch(page);
        const bar = page.getByTestId('chat-status-bar');
        const session = await api<Item>(page, '/projects/shop/controller');
        const bodies: unknown[] = [];
        await page.route('**/api/v1/projects/*/controller/compact', async (r) => {
          bodies.push(r.request().postDataJSON());
          await r.fulfill({ json: session });
        });
        await page.goto(`${base()}/projects/shop/controller`);
        await settle(page);
        // Compact is in the session menu (VM-1372, VM-2766).
        const menu = page.getByRole('menu', { name: 'Session actions' });
        await bar.getByRole('button', { name: 'Session actions' }).click();
        await menu.getByRole('menuitem', { name: 'Compact' }).click();
        const pop = page.getByRole('dialog', { name: 'Compact context' });
        await expect(pop).toBeVisible();
        await pop.getByLabel('What to keep (optional)').fill('the open checkout tasks');
        await check(page, w, info, 'chat-compact-popover');
        await pop.getByRole('button', { name: 'Compact' }).click();
        await expect(pop).toBeHidden();
        expect(bodies).toEqual([{ instructions: 'the open checkout tasks' }]);
        // Typing /compact sends the same action, not a message.
        const composer = page.getByRole('textbox', { name: 'Message' });
        await composer.fill('/compact keep the decisions');
        await page.getByRole('button', { name: 'Send', exact: true }).click();
        await expect.poll(() => bodies.length).toBe(2);
        expect(bodies[1]).toEqual({ instructions: 'keep the decisions' });
        await expect(composer).toHaveValue('');

        // A Codex session cannot compact in place: the button is disabled and says why.
        await page.route('**/api/v1/projects/*/controller', async (r) => {
          if (r.request().method() !== 'GET') return r.fallback();
          const response = await r.fetch();
          const run = (await response.json()) as Record<string, unknown>;
          await r.fulfill({ response, json: { ...run, provider: 'codex', model: 'gpt-5.5-codex' } });
        });
        await page.reload();
        await settle(page);
        await bar.getByRole('button', { name: 'Session actions' }).click();
        const disabled = menu.getByRole('menuitem', { name: 'Compact' });
        await expect(disabled).toBeDisabled();
        await expect(disabled).toHaveAttribute('title', /codex sessions cannot compact in place — use Fresh context/);
        expect(w.problems).toEqual([]);
      },
    );
    await part(
      page,
      'slash commands: / opens the list, keyboard and mouse pick, results are system lines, unknown /x goes to the agent (VM-80)',
      async () => {
        const w = watch(page);
        const dir = join(SHOTS, info.project.name);
        mkdirSync(dir, { recursive: true });
        const said: unknown[] = [];
        const session = await api<Item>(page, '/projects/shop/controller');
        await page.route('**/api/v1/projects/*/controller', async (r) => {
          if (r.request().method() !== 'POST') return r.fallback();
          said.push(r.request().postDataJSON());
          await r.fulfill({ json: session });
        });
        await page.goto(`${base()}/projects/shop/controller`);
        await settle(page);
        const composer = page.getByRole('textbox', { name: 'Message' });
        const menu = page.getByTestId('slash-menu');
        const lines = page.getByTestId('system-line');

        // '/' lists the base set; typing filters it.
        await composer.fill('/');
        await expect(menu).toBeVisible();
        for (const name of ['help', 'status', 'fresh', 'compact', 'stop', 'model', 'effort', 'attach']) {
          await expect(menu.getByRole('option', { name: new RegExp(`^/${name}\\b`) })).toHaveCount(1);
        }
        const box = await menu.boundingBox();
        const view = page.viewportSize()!;
        expect(box && box.x >= 0 && box.x + box.width <= view.width && box.y >= 0, 'menu inside the viewport').toBe(
          true,
        );
        await page.screenshot({ path: join(dir, 'chat-slash-menu.png') });
        await composer.press('Escape');
        await expect(menu).toBeHidden();

        // Keyboard: filter, arrows, Enter runs a built-in without arguments; the result is a system line.
        await composer.fill('/st');
        await expect(menu.getByRole('option')).toHaveCount(2); // status, stop
        await composer.press('ArrowDown');
        await expect(menu.getByRole('option', { name: /^\/stop/ })).toHaveAttribute('aria-selected', 'true');
        await composer.press('ArrowUp');
        await composer.press('Enter');
        await expect(composer).toHaveValue('');
        await expect(lines.last()).toContainText('/status · only you see this');
        await expect(lines.last()).toContainText('State:');
        await expect(lines.last()).toContainText('Model:');

        // Mouse: a click picks.
        await composer.fill('/he');
        await menu.getByRole('option', { name: /^\/help/ }).click();
        await expect(lines.last()).toContainText('/model [model]');
        // A command with arguments completes the name; sending it runs it.
        await composer.fill('/eff');
        await composer.press('Tab');
        await expect(composer).toHaveValue('/effort ');
        // The list is closed now: send it (on a touch screen Enter is a new line).
        await page.getByRole('button', { name: 'Send', exact: true }).click();
        await expect(lines.last()).toContainText('Choices:');
        await page.screenshot({ path: join(dir, 'chat-slash-lines.png') });

        // /attach opens the file picker.
        const chooser = page.waitForEvent('filechooser');
        await composer.fill('/attach');
        await composer.press('Enter');
        await chooser;

        // Unknown commands go to the agent unchanged; built-ins never do.
        expect(said).toEqual([]);
        await composer.fill('/foo bar');
        await expect(menu).toBeHidden();
        await page.getByRole('button', { name: 'Send', exact: true }).click();
        await expect.poll(() => said).toEqual([{ text: '/foo bar' }]);
        await check(page, w, info, 'chat-slash-done');
      },
    );
    await part(
      page,
      'slash commands in a manual chat: /model says the chat keeps its model, /stop asks to end the chat (VM-80)',
      async () => {
        const w = watch(page);
        const shop = await api<Item>(page, '/projects/shop');
        const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`))
          .items;
        const chat = runs.find((r) => r.mode === 'chat' && r.status === 'idle')!;
        await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
        await settle(page);
        const composer = page.getByRole('textbox', { name: 'Message' });
        await composer.fill('/model sonnet');
        await page.getByRole('button', { name: 'Send', exact: true }).click();
        await expect(page.getByTestId('system-line').last()).toContainText('A chat keeps the model it started with');
        await composer.fill('/fresh');
        await composer.press('Enter');
        await expect(page.getByTestId('system-line').last()).toContainText('a chat has no Fresh context');
        await composer.fill('/stop');
        await composer.press('Enter');
        const dialog = page.getByRole('dialog', { name: 'End this chat?' });
        await expect(dialog).toBeVisible();
        await dialog.getByRole('button', { name: 'Keep chatting' }).click();
        await check(page, w, info, 'chat-slash-manual');
      },
    );
    await part(
      page,
      'chat attachments: paste a PNG and drop a log into the controller composer, send, see them in the transcript (task 537)',
      async () => {
        // paste and drag & drop are desktop gestures; the phone picker has its own test
        if (info.project.name === 'phone') return;
        const w = watch(page);
        const ctl = await interceptController(page);
        await page.goto(`${base()}/projects/shop/controller`);
        await settle(page);
        const box = page.locator('textarea[aria-label="Message"]');
        await box.click();
        await pastePng(page, 640, 400);
        await expect(page.getByTestId('attachment-thumb')).toHaveCount(1);
        // Drag a log file onto the composer.
        await page.evaluate(() => {
          const dt = new DataTransfer();
          dt.items.add(
            new File(['npm ERR! code 1\nnpm ERR! missing script: build\n'], 'build.log', { type: 'text/plain' }),
          );
          const form = document.querySelector('textarea[aria-label="Message"]')!.closest('form')!;
          for (const type of ['dragenter', 'dragover', 'drop']) {
            form.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }));
          }
        });
        const tray = page.getByLabel('Attachments');
        await expect(tray.getByText('build.log')).toBeVisible();
        await expect(tray.getByText(/^pasted-\d{4}-\d{2}-\d{2}-\d{6}\.png$/)).toBeVisible();
        await box.fill('Why does the checkout build fail?');
        await check(page, w, info, 'chat-attachments-composer');
        // Remove works before sending: drop the log, add it again.
        await tray.getByRole('button', { name: 'Remove build.log' }).click();
        await expect(tray.getByText('build.log')).toHaveCount(0);
        await page.evaluate(() => {
          const dt = new DataTransfer();
          dt.items.add(
            new File(['npm ERR! code 1\nnpm ERR! missing script: build\n'], 'build.log', { type: 'text/plain' }),
          );
          const form = document.querySelector('textarea[aria-label="Message"]')!.closest('form')!;
          form.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
        });
        await expect(tray.getByText('build.log')).toBeVisible();
        await page.getByRole('button', { name: 'Send', exact: true }).click();
        await expect.poll(() => ctl.sent()).not.toBeNull();
        const sent = ctl.sent()!;
        expect(sent.text).toBe('Why does the checkout build fail?');
        expect(sent.attachments!.map((a) => [a.mime, a.name.replace(/\d/g, '0')])).toEqual([
          ['image/png', 'pasted-0000-00-00-000000.png'],
          ['text/plain', 'build.log'],
        ]);
        expect(Buffer.from(sent.attachments![0]!.data, 'base64').subarray(1, 4).toString()).toBe('PNG');
        expect(Buffer.from(sent.attachments![1]!.data, 'base64').toString()).toContain('missing script: build');
        // Sent: the composer is empty again, the transcript shows the image inline and the log as a chip.
        await expect(page.getByTestId('attachment-thumb')).toHaveCount(0);
        const image = page.getByTestId('owner-image').first();
        await expect(image).toBeVisible();
        // A lazy image fetched from the master: visible before its bytes arrive, so poll until it decoded (VM-1468).
        await image.scrollIntoViewIfNeeded();
        await expect.poll(() => image.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBe(640);
        await expect(page.getByRole('link', { name: /153012-build\.log/ })).toBeVisible();
        await check(page, w, info, 'chat-attachments-sent');
      },
    );
    await part(
      page,
      'chat pictures: several of one message are a carousel; the viewer opens at the clicked one, zooms and steps (VM-3121)',
      async () => {
        const w = watch(page);
        await page.goto(`${base()}/projects/shop/controller`);
        await settle(page);
        const session = await api<{ id: string }>(page, '/projects/shop/controller');
        const attachments = await page.evaluate(() =>
          (
            [
              ['menu.png', 640, 480],
              ['home.png', 1280, 800],
              ['phone.png', 390, 844],
            ] as const
          ).map(([name, width, height], i) => {
            const c = document.createElement('canvas');
            c.width = width;
            c.height = height;
            const g = c.getContext('2d')!;
            g.fillStyle = `hsl(${i * 90} 50% 45%)`;
            g.fillRect(0, 0, width, height);
            return { name, mime: 'image/png', data: c.toDataURL('image/png').split(',')[1]! };
          }),
        );
        const sent = await page.request.post(`${base()}/api/v1/runs/${session.id}/chat-files`, {
          data: { title: 'Screens of the new menu', attachments },
          headers: { origin: base() },
        });
        expect(sent.ok(), await sent.text()).toBe(true);
        await page.reload();
        await settle(page);
        const carousel = page.getByRole('group', { name: '3 pictures' }).last();
        await carousel.getByRole('button', { name: 'Next picture' }).click();
        await expect(carousel.getByText('2 / 3')).toBeVisible();
        await check(page, w, info, 'chat-pictures-carousel');
        const opener = carousel.getByRole('button', { name: 'View home.png' });
        await opener.click();
        const viewer = page.getByRole('dialog', { name: 'Image home.png' });
        await expect(viewer.getByTestId('picture-facts')).toContainText('1280 × 800');
        const zoom = viewer.getByTestId('picture-zoom');
        await viewer.getByRole('button', { name: '100%' }).click();
        await expect(zoom).toHaveText('100%');
        await viewer.getByRole('button', { name: 'Zoom in' }).click();
        await expect(zoom).toHaveText('150%');
        await check(page, w, info, 'chat-pictures-viewer');
        await page.keyboard.press('ArrowRight');
        const last = page.getByRole('dialog', { name: 'Image phone.png' });
        await expect(last).toBeVisible();
        const lastSrc = (await last.getByRole('img', { name: 'phone.png' }).getAttribute('src'))!;
        await page.keyboard.press('Escape');
        await expect(page.getByRole('dialog')).toHaveCount(0);
        await expect(opener).toBeFocused();
        if (info.project.name !== 'phone') return;
        // A picture that fails to load is swiped away like any other, also from its message (VM-3137).
        const gone = (url: URL) => url.href === new URL(lastSrc, base()).href;
        await page.route(gone, (r) => r.fulfill({ status: 404 }));
        await page.reload();
        await settle(page);
        await carousel.getByRole('button', { name: 'View home.png' }).click();
        await page.keyboard.press('ArrowRight');
        const box = (await last.getByRole('alert').getByRole('link', { name: 'Download file' }).boundingBox())!;
        const at = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
        const cdp = await page.context().newCDPSession(page);
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [at] });
        for (const dx of [40, 80, 120])
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: at.x - dx, y: at.y }] });
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await expect(page.getByRole('dialog', { name: 'Image menu.png' })).toBeVisible();
        await page.unroute(gone);
      },
    );
    await part(
      page,
      'chat attachments: annotate a pasted screenshot (rectangle, arrow, text, blur) and send it; the blur is burned in (VM-1004)',
      async () => {
        // paste is a desktop gesture; the editor itself is the same on phones
        if (info.project.name === 'phone') return;
        const w = watch(page);
        const ctl = await interceptController(page);
        await page.goto(`${base()}/projects/shop/controller`);
        await settle(page);
        await page.locator('textarea[aria-label="Message"]').click();
        await pastePng(page, 640, 400);
        const tray = page.getByLabel('Attachments');
        await expect(page.getByTestId('attachment-thumb')).toHaveCount(1);
        await tray.getByTestId('attachment-annotate').click();
        const dialog = page.getByRole('dialog', { name: /^Annotate pasted-/ });
        const canvas = dialog.getByTestId('annotate-canvas');
        await expect(canvas).toBeVisible();
        const save = dialog.getByRole('button', { name: 'Save', exact: true });
        await expect(save).toBeDisabled();
        const drag = async (fx1: number, fy1: number, fx2: number, fy2: number) => {
          const b = (await canvas.boundingBox())!;
          await page.mouse.move(b.x + b.width * fx1, b.y + b.height * fy1);
          await page.mouse.down();
          await page.mouse.move(b.x + b.width * fx2, b.y + b.height * fy2, { steps: 4 });
          await page.mouse.up();
        };
        // Rectangle is the default tool.
        await drag(0.1, 0.05, 0.45, 0.3);
        await dialog.getByRole('radio', { name: 'Arrow' }).click();
        await drag(0.9, 0.95, 0.7, 0.7);
        await dialog.getByRole('radio', { name: 'Text' }).click();
        await dialog.getByLabel('Text', { exact: true }).fill('500 here');
        const box = (await canvas.boundingBox())!;
        await page.mouse.click(box.x + box.width * 0.55, box.y + box.height * 0.08);
        // Blur over the "Checkout error 500" line (drawn at half height).
        await dialog.getByRole('radio', { name: 'Blur' }).click();
        await drag(0.05, 0.38, 0.6, 0.58);
        await expect(canvas).toHaveAttribute('aria-label', /with 4 marks$/);
        await check(page, w, info, 'chat-annotate');
        // Escape asks before it drops the marks, and Keep editing keeps them (VM-2684).
        await page.keyboard.press('Escape');
        const question = page.getByRole('dialog', { name: 'Discard the marks?' });
        await question.getByRole('button', { name: 'Keep editing' }).click();
        await expect(question).toHaveCount(0);
        await expect(canvas).toHaveAttribute('aria-label', /with 4 marks$/);
        await save.click();
        await expect(dialog).toHaveCount(0);
        await expect(tray.getByText(/-annotated\.png$/)).toBeVisible();
        await expect(tray.locator('li').first()).toContainText('annotated');
        await page.locator('textarea[aria-label="Message"]').fill('The error is marked');
        await page.getByRole('button', { name: 'Send', exact: true }).click();
        await expect.poll(() => ctl.sent()).not.toBeNull();
        const a = ctl.sent()!.attachments![0]!;
        expect(a.mime).toBe('image/png');
        expect(a.name).toMatch(/^pasted-\d{4}-\d{2}-\d{2}-\d{6}-annotated\.png$/);
        // The pixels that were sent: inside the blurred band every run of one colour is whole 8 px blocks (no text edges).
        const rows = await page.evaluate(async (data) => {
          const img = new Image();
          img.src = `data:image/png;base64,${data}`;
          await img.decode();
          const c = document.createElement('canvas');
          c.width = img.naturalWidth;
          c.height = img.naturalHeight;
          const g = c.getContext('2d')!;
          g.drawImage(img, 0, 0);
          const out: number[][] = [];
          for (let y = 176; y < 220; y += 3) {
            const d = g.getImageData(64, y, 256, 1).data;
            const runs: number[] = [];
            let len = 1;
            for (let x = 1; x < 256; x++) {
              const same = d[x * 4] === d[x * 4 - 4] && d[x * 4 + 1] === d[x * 4 - 3] && d[x * 4 + 2] === d[x * 4 - 2];
              if (same) len++;
              else {
                runs.push(len);
                len = 1;
              }
            }
            runs.push(len);
            out.push(runs);
          }
          return out;
        }, a.data);
        expect(rows.some((r) => r.length >= 3)).toBe(true);
        for (const r of rows) for (const len of r.slice(1, -1)) expect(len % 8).toBe(0);
      },
    );
    await part(
      page,
      'chat attachments: an oversized image is downscaled in the browser before sending (task 537)',
      async () => {
        // one downscale check is enough
        if (info.project.name === 'phone') return;
        const w = watch(page);
        const ctl = await interceptController(page);
        await page.goto(`${base()}/projects/shop/controller`);
        await settle(page);
        await page.locator('textarea[aria-label="Message"]').click();
        await pastePng(page, 3200, 1800);
        const thumb = page.getByLabel('Attachments').locator('li').first();
        await expect(thumb).toContainText('downscaled from 3200×1800');
        await page.getByRole('button', { name: 'Send', exact: true }).click();
        await expect.poll(() => ctl.sent()).not.toBeNull();
        const [img] = ctl.sent()!.attachments!;
        const size = await page.evaluate(async (data) => {
          const bmp = await createImageBitmap(await (await fetch(`data:image/png;base64,${data}`)).blob());
          return [bmp.width, bmp.height];
        }, img!.data);
        expect(size).toEqual([2000, 1125]);
        expect(Buffer.from(img!.data, 'base64').length).toBeLessThanOrEqual(5 * 1024 * 1024);
        expect(w.problems).toEqual([]);
      },
    );
    await part(
      page,
      'composer drafts survive tab switches and reloads; a failed send keeps them, a sent one clears (VM-83)',
      async () => {
        const w = watch(page);
        const shop = await api<Item>(page, '/projects/shop');
        const draftKey = `vm-draft:controller:${shop.id}`;
        await page.goto(`${base()}/projects/shop/controller`);
        await settle(page);
        const composer = page.getByRole('textbox', { name: 'Message' });
        await composer.fill('A draft that must not be lost — чернетка');
        await page.getByTestId('attach-files').setInputFiles({
          name: 'notes.txt',
          mimeType: 'text/plain',
          buffer: Buffer.from('pending attachment'),
        });
        await expect(page.getByLabel('Attachments').getByText('notes.txt')).toBeVisible();
        // Another tab of the project, then back: the text and the "draft" dot on the Controller tab. Phones list
        // the sections in the Section sheet of the top bar (VM-1625).
        const sections = async () => {
          if (info.project.name === 'phone') {
            await page.getByRole('button', { name: /Switch section or project$/ }).click();
            return page.getByRole('dialog', { name: 'Sections' }).getByRole('navigation', { name: 'Project sections' });
          }
          return page.getByRole('navigation', { name: 'Project sections' });
        };
        await (await sections()).getByRole('link', { name: /^Board/ }).click();
        await settle(page);
        const controllerTab = (await sections()).getByRole('link', { name: /^Controller/ });
        await expect(controllerTab.getByLabel('(unsent draft)')).toBeVisible();
        await controllerTab.click();
        await expect(composer).toHaveValue('A draft that must not be lost — чернетка');
        // A full reload: the text and the pending attachment are back.
        await page.reload();
        await settle(page);
        await expect(composer).toHaveValue('A draft that must not be lost — чернетка');
        await expect(page.getByLabel('Attachments').getByText('notes.txt')).toBeVisible();
        await check(page, w, info, 'composer-draft-restored');

        // A failed send keeps the draft; a sent message clears it (the send is mocked: the seeded session stays as it is).
        let fail = true;
        await page.route(`**/api/v1/projects/${shop.id}/controller`, async (r) => {
          if (r.request().method() !== 'POST') return r.continue();
          if (fail)
            return r.fulfill({ status: 409, json: { error: { code: 'conflict', message: 'no node is free' } } });
          const current = await page.request.get(`${base()}/api/v1/projects/${shop.id}/controller`);
          return r.fulfill({ status: 200, json: await current.json() });
        });
        await page.getByRole('button', { name: 'Send', exact: true }).click();
        await expect(page.getByText('no node is free')).toBeVisible();
        await page.reload();
        await settle(page);
        await expect(composer).toHaveValue('A draft that must not be lost — чернетка');
        fail = false;
        await page.getByRole('button', { name: 'Send', exact: true }).click();
        await expect(composer).toHaveValue('');
        await expect.poll(() => page.evaluate((k) => localStorage.getItem(k), draftKey)).toBeNull();
        await page.reload();
        await settle(page);
        await expect(composer).toHaveValue('');
        await expect(page.getByLabel('Attachments').getByText('notes.txt')).toHaveCount(0);

        // Signing out removes every draft (last: the app is signed out afterwards) (the logout is mocked so the shared e2e session stays valid).
        await composer.fill('left on a shared machine');
        await page.goto(`${base()}/more`);
        await settle(page);
        expect(await page.evaluate((k) => localStorage.getItem(k), draftKey)).not.toBeNull();
        await page.route('**/api/v1/auth/logout', (r) => r.fulfill({ status: 200, json: { ok: true } }));
        await page.getByRole('button', { name: 'Sign out' }).first().click();
        await expect
          .poll(() => page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('vm-draft:'))))
          .toEqual([]);
      },
    );
  },
);

test('chat: session actions and request windows', { tag: ['@smoke', '@both'] }, async ({ page }, info) => {
  test.setTimeout(11 * 30_000);
  await part(
    page,
    'chat Sleep (VM-957, VM-967): a running chat offers Sleep (phones: in the session menu), the request asks the node to sleep, an idle one reads sleeping',
    async () => {
      const w = watch(page);
      const shop = await api<Item>(page, '/projects/shop');
      const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
      const chat = runs.find((r) => r.mode === 'chat' && r.status === 'idle')!;
      let status = 'running';
      const bodies: unknown[] = [];
      // The seeded chat is idle and its node never connects: the run shows as running until the (mocked) sleep.
      await page.route(`**/api/v1/runs/${chat.id}`, async (r) => {
        if (r.request().method() !== 'GET') return r.fallback();
        const res = await r.fetch();
        await r.fulfill({ response: res, json: { ...(await res.json()), status } });
      });
      await page.route(`**/api/v1/runs/${chat.id}/control`, async (r) => {
        bodies.push(r.request().postDataJSON());
        status = 'idle';
        const res = await page.request.get(`${base()}/api/v1/runs/${chat.id}`);
        await r.fulfill({ json: { ...(await res.json()), status: 'running' } });
      });
      await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
      await settle(page);
      mkdirSync(join(SHOTS, info.project.name), { recursive: true });
      const menu = page.getByRole('button', { name: 'Session actions' });
      // The session actions are one menu so the state stays readable; Sleep is its first item (VM-967, VM-2766).
      const sleep = page.getByRole('menuitem', { name: 'Sleep', exact: true });
      await expect(page.getByText('running', { exact: true }).filter({ visible: true }).first()).toBeVisible();
      await menu.click();
      await expect(sleep).toBeVisible();
      await page.screenshot({ path: join(SHOTS, info.project.name, 'vm957-chat-sleep-running.png') });
      await sleep.click();
      await expect.poll(() => bodies).toEqual([{ action: 'sleep' }]);
      await expect(page.getByText('sleeping', { exact: true }).filter({ visible: true }).first()).toBeVisible();
      await expect(page.getByRole('menu', { name: 'Session actions' })).toHaveCount(0);
      await menu.click();
      await expect(sleep).toHaveCount(0);
      await page.screenshot({ path: join(SHOTS, info.project.name, 'vm957-chat-sleeping.png') });
      expect(w.problems, 'chat sleep: errors').toEqual([]);
    },
  );
  await part(
    page,
    'chat request (VM-994): a pending request is a window in the chat; a quick answer sends it and leaves one line',
    async () => {
      const w = watch(page);
      const shop = await api<Item>(page, '/projects/shop');
      const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
      const chat = runs.find((r) => r.mode === 'chat' && r.status === 'idle')!;
      // Mocked: the seeded chat's node never connects, so a real answer could not be delivered; no state is left behind.
      const request = {
        id: '01M96Z00000000000000000E2E',
        project_id: shop.id,
        run_id: chat.id,
        kind: 'text',
        spec: {
          title: 'Which region should the deploy use? Яка область для розгортання?',
          text: 'The **staging** cluster runs in both; pick one or write another.',
          options: ['eu-west-1', 'us-east-1', 'a much longer option that has to wrap or truncate on a phone screen'],
        },
        state: 'pending',
        answer: null as unknown,
        summary: null as string | null,
        resolved_by: null as string | null,
        delivered_to: null as string | null,
        created_by: `run:${chat.id}`,
        // After the seeded chat's newest turn (seed-ui.mjs dates it an hour ahead): a pending request is the newest item;
        // mid-transcript the windowed list would not mount it.
        created_at: new Date(Date.now() + 2 * 3600_000).toISOString(),
        resolved_at: null as string | null,
        expires_at: new Date(Date.now() + 7 * 86400_000).toISOString(),
      };
      const answers: unknown[] = [];
      await page.route(`**/api/v1/runs/${chat.id}/chat-requests*`, (r) => r.fulfill({ json: { items: [request] } }));
      await page.route(`**/api/v1/chat-requests/${request.id}/answer`, async (r) => {
        answers.push(r.request().postDataJSON());
        Object.assign(request, {
          state: 'answered',
          answer: { text: 'eu-west-1' },
          summary: 'eu-west-1',
          resolved_by: 'owner',
          delivered_to: chat.id,
          resolved_at: new Date().toISOString(),
        });
        await r.fulfill({ json: request });
      });
      await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
      await settle(page);
      const card = page.getByTestId('chat-request');
      await expect(card).toHaveAttribute('data-state', 'pending');
      await expect(card.getByRole('heading', { name: /Which region should the deploy use\?/ })).toBeVisible();
      await expect(card.getByRole('textbox', { name: /^Answer:/ })).toBeVisible();
      await card.scrollIntoViewIfNeeded();
      await check(page, w, info, 'vm994-chat-request-pending', { keepLayout: true });
      await card.getByRole('group', { name: 'Quick answers' }).getByRole('button', { name: 'eu-west-1' }).click();
      await expect.poll(() => answers).toEqual([{ answer: { text: 'eu-west-1' } }]);
      await expect(card).toHaveAttribute('data-state', 'answered');
      await expect(card).toContainText('answered: eu-west-1');
      await check(page, w, info, 'vm994-chat-request-answered', { keepLayout: true });
    },
  );
  await part(
    page,
    'secret window (VM-995): paste or generate an SSH key pair in the chat; the answered window shows the public key',
    async () => {
      const w = watch(page);
      const shop = await api<Item>(page, '/projects/shop');
      const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
      const chat = runs.find((r) => r.mode === 'chat' && r.status === 'idle')!;
      // Mocked like VM-994's window: the seeded chat's node never connects, so a real answer could not be delivered.
      const request = {
        id: '01M96Z00000000000000000E2S',
        project_id: shop.id,
        run_id: chat.id,
        kind: 'secret',
        spec: {
          name: 'WEB1_DEPLOY_SSH_KEY',
          scope: 'project',
          project: 'shop',
          type: 'ssh_private_key',
          description: 'SSH key for deploys to **web-1** (ключ для розгортання).',
          public_key_hint: '~/.ssh/authorized_keys of deploy@web-1',
        },
        state: 'pending',
        answer: null as unknown,
        summary: null as string | null,
        resolved_by: null as string | null,
        delivered_to: null as string | null,
        created_by: `run:${chat.id}`,
        // After the seeded chat's newest turn, as in the VM-994 test above.
        created_at: new Date(Date.now() + 2 * 3600_000).toISOString(),
        resolved_at: null as string | null,
        expires_at: new Date(Date.now() + 7 * 86400_000).toISOString(),
      };
      const publicKey = `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${'x'.repeat(43)} vibemachine-web1_deploy_ssh_key`;
      const answers: unknown[] = [];
      await page.route(`**/api/v1/runs/${chat.id}/chat-requests*`, (r) => r.fulfill({ json: { items: [request] } }));
      await page.route(`**/api/v1/chat-requests/${request.id}/answer`, async (r) => {
        answers.push(r.request().postDataJSON());
        Object.assign(request, {
          state: 'answered',
          answer: {
            name: 'WEB1_DEPLOY_SSH_KEY',
            scope: 'project',
            type: 'ssh_private_key',
            project: 'shop',
            public_key: publicKey,
          },
          summary: 'WEB1_DEPLOY_SSH_KEY (project shop, SSH private key, key pair generated)',
          resolved_by: 'owner',
          delivered_to: chat.id,
          resolved_at: new Date().toISOString(),
        });
        await r.fulfill({ json: request });
      });
      await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
      await settle(page);
      const card = page.getByTestId('chat-request');
      await expect(card).toHaveAttribute('data-state', 'pending');
      await expect(card).toHaveAttribute('data-kind', 'secret');
      await expect(card.getByRole('heading', { name: 'Secret WEB1_DEPLOY_SSH_KEY' })).toBeVisible();
      await expect(card.getByRole('textbox', { name: 'Name' })).toHaveValue('WEB1_DEPLOY_SSH_KEY');
      await expect(card.getByRole('radio', { name: 'Project shop' })).toHaveAttribute('aria-checked', 'true');
      // Paste: a multi-line key, masked; the submit is enabled once there is a value.
      const store = card.getByRole('button', { name: 'Store secret' });
      await expect(store).toBeDisabled();
      await card
        .getByRole('textbox', { name: 'SSH private key value' })
        .fill('-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n');
      await expect(store).toBeEnabled();
      await card.scrollIntoViewIfNeeded();
      await check(page, w, info, 'vm995-secret-pending', { keepLayout: true });
      // Generate instead: switching drops the pasted value; the master generates the pair.
      await card.getByRole('radio', { name: 'Generate key pair' }).click();
      await expect(card.getByTestId('secret-generate')).toContainText('authorized_keys of deploy@web-1');
      await card.getByRole('button', { name: 'Generate key pair' }).click();
      await expect
        .poll(() => answers)
        .toEqual([{ answer: { source: 'generate', name: 'WEB1_DEPLOY_SSH_KEY', scope: 'project' } }]);
      await expect(card).toHaveAttribute('data-state', 'answered');
      await expect(card).toContainText('answered: WEB1_DEPLOY_SSH_KEY (project shop');
      await expect(card.getByRole('textbox', { name: 'Public key' })).toHaveValue(publicKey);
      await expect(card.getByRole('button', { name: 'Copy public key' })).toBeVisible();
      await check(page, w, info, 'vm995-secret-answered', { keepLayout: true });
    },
  );
  await part(
    page,
    'questions window (VM-996): several questions with options, a recommended one and Other, submitted at once',
    async () => {
      const w = watch(page);
      const { chat, request, answers } = await mockedRequest(page, '01M96Z00000000000000000E2Q', 'questions', {
        title: 'Deploy setup · Налаштування розгортання',
        text: 'Three decisions before the **first** deploy.',
        questions: [
          {
            id: 'strategy',
            question: 'How should the deploy roll out?',
            options: ['blue-green', { value: 'rolling', description: 'one host at a time, no second stack needed' }],
            recommended: 'rolling',
            multi: false,
            other: true,
            required: false,
          },
          {
            id: 'checks',
            question: 'Which checks gate it?',
            options: [
              'smoke',
              'load',
              'a very long option text that has to wrap on a phone without pushing the page sideways',
            ],
            multi: true,
            other: true,
            required: true,
          },
          {
            id: 'notes',
            question: 'Anything else? 他に何か？',
            options: [],
            multi: false,
            other: true,
            required: false,
          },
        ],
      });
      await page.route(`**/api/v1/chat-requests/${request.id}/answer`, async (r) => {
        const body = r.request().postDataJSON() as { answer: unknown };
        answers.push(body);
        Object.assign(request, {
          state: 'answered',
          answer: body.answer,
          summary: 'strategy: blue-green · checks: smoke, Other: a11y · 1 unanswered',
          resolved_by: 'owner',
          delivered_to: chat.id,
          resolved_at: new Date().toISOString(),
        });
        await r.fulfill({ json: request });
      });
      await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
      await settle(page);
      const card = page.getByTestId('chat-request');
      await expect(card).toHaveAttribute('data-kind', 'questions');
      await expect(card.getByRole('radio', { name: /^rolling/ })).toBeChecked();
      const submit = card.getByRole('button', { name: 'Submit answers' });
      await expect(submit).toBeDisabled(); // 'checks' is required
      await card.scrollIntoViewIfNeeded();
      await check(page, w, info, 'vm996-questions-pending', { keepLayout: true });
      await card.getByRole('radio', { name: /^blue-green/ }).check();
      await card.getByRole('checkbox', { name: /^smoke/ }).check();
      await card.getByRole('textbox', { name: 'Other answer: Which checks gate it?' }).fill('a11y');
      await expect(submit).toBeEnabled();
      await submit.click();
      await expect
        .poll(() => answers)
        .toEqual([
          {
            answer: {
              answers: { strategy: { selected: ['blue-green'] }, checks: { selected: ['smoke'], other: 'a11y' } },
            },
          },
        ]);
      await expect(card).toHaveAttribute('data-state', 'answered');
      await expect(card.getByRole('list', { name: 'Answers' })).toContainText('smoke, Other: a11y');
      await check(page, w, info, 'vm996-questions-answered', { keepLayout: true });
    },
  );
  await part(
    page,
    'form window (VM-996): typed fields, a node picker and a file upload, submitted at once',
    async () => {
      const w = watch(page);
      const { chat, request, answers } = await mockedRequest(page, '01M96Z00000000000000000E2F', 'form', {
        title: 'Deploy target',
        text: 'Where the controller should deploy **shop**.',
        fields: [
          { id: 'host', label: 'Host', type: 'text', required: true, placeholder: 'web-1.example.com' },
          {
            id: 'port',
            label: 'SSH port',
            type: 'number',
            integer: true,
            min: 1,
            max: 65535,
            default: 22,
            required: false,
          },
          { id: 'env', label: 'Environment', type: 'select', options: ['staging', 'production'], required: false },
          { id: 'dry', label: 'Dry run first', type: 'toggle', default: true, required: false },
          { id: 'node', label: 'Build on node', type: 'node', required: false },
          {
            id: 'config',
            label: 'Server config or screenshot',
            type: 'file',
            required: true,
            help: 'nginx.conf or a screenshot of the panel',
          },
        ],
        submit_label: 'Save target',
      });
      await page.route(`**/api/v1/chat-requests/${request.id}/answer`, async (r) => {
        answers.push(r.request().postDataJSON());
        Object.assign(request, {
          state: 'answered',
          answer: {
            values: {
              host: 'web-1.example.com',
              port: 2222,
              dry: true,
              node: 'pi5-master',
              config: { name: 'nginx.conf', mime: 'text/plain', size: 13, attachment: 'config-nginx.conf' },
            },
          },
          summary: 'Host: web-1.example.com · SSH port: 2222',
          resolved_by: 'owner',
          delivered_to: chat.id,
          resolved_at: new Date().toISOString(),
        });
        await r.fulfill({ json: request });
      });
      await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
      await settle(page);
      const card = page.getByTestId('chat-request');
      await expect(card).toHaveAttribute('data-kind', 'form');
      const save = card.getByRole('button', { name: 'Save target' });
      await expect(save).toBeDisabled();
      await card.getByRole('textbox', { name: /^Host/ }).fill('web-1.example.com');
      await card.getByRole('spinbutton', { name: /^SSH port/ }).fill('2222');
      // The node picker lists the seeded nodes by name.
      const node = card.getByRole('combobox', { name: /^Build on node/ });
      await expect(node.locator('option', { hasText: 'pi5-master' })).toHaveCount(1);
      await node.selectOption('pi5-master');
      await card.locator('input[type="file"]').setInputFiles({
        name: 'nginx.conf',
        mimeType: 'text/plain',
        buffer: Buffer.from('listen 8080;\n'),
      });
      await expect(card.getByRole('button', { name: 'Remove nginx.conf' })).toBeVisible();
      await expect(save).toBeEnabled();
      await card.scrollIntoViewIfNeeded();
      await check(page, w, info, 'vm996-form-pending', { keepLayout: true });
      await save.click();
      await expect
        .poll(() => answers)
        .toEqual([
          {
            answer: {
              values: { host: 'web-1.example.com', port: 2222, dry: true, node: 'pi5-master' },
              files: {
                config: {
                  name: 'nginx.conf',
                  mime: 'text/plain',
                  data: Buffer.from('listen 8080;\n').toString('base64'),
                },
              },
            },
          },
        ]);
      await expect(card).toHaveAttribute('data-state', 'answered');
      await expect(card.getByRole('list', { name: 'Values' })).toContainText('nginx.conf');
      await check(page, w, info, 'vm996-form-answered', { keepLayout: true });
    },
  );
  await part(
    page,
    'apply as owner (VM-998): what, why, risk and a diff preview; Reject needs a reason, Apply sends the call',
    async () => {
      const w = watch(page);
      const { chat, request, answers } = await mockedRequest(page, '01M96Z00000000000000000E2O', 'owner_action', {
        title: 'Remove push_public from the gates of shop',
        method: 'PATCH',
        path: '/projects/shop/config',
        body: { gates: { push_public: null } },
        what: 'Deletes the **push_public** gate of shop: pushes to the public mirror no longer wait for approval.',
        why: 'The mirror is private now (зеркало закрыто).',
        risk: 'high',
        diff: ' gates:\n-  push_public: owner\n+  (no gate)',
      });
      await page.route(`**/api/v1/chat-requests/${request.id}/answer`, async (r) => {
        const body = r.request().postDataJSON() as { answer: { decision: string; reason?: string } };
        answers.push(body);
        const rejected = body.answer.decision === 'reject';
        Object.assign(request, {
          state: 'answered',
          answer: rejected
            ? { decision: 'rejected', reason: body.answer.reason }
            : { decision: 'applied', status: 200 },
          summary: rejected ? `rejected: ${body.answer.reason}` : 'applied: PATCH /projects/shop/config → 200',
          resolved_by: 'owner',
          delivered_to: chat.id,
          resolved_at: new Date().toISOString(),
        });
        await r.fulfill({ json: request });
      });
      await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
      await settle(page);
      const card = page.getByTestId('chat-request');
      await expect(card).toHaveAttribute('data-kind', 'owner_action');
      await expect(card).toContainText('high risk');
      await expect(card).toContainText('The mirror is private now');
      await expect(card.getByText('PATCH /api/v1/projects/shop/config')).toBeVisible();
      await card.scrollIntoViewIfNeeded();
      await check(page, w, info, 'vm998-owner-action-pending', { keepLayout: true });
      // Reject asks for a reason first; Back returns to Apply.
      await card.getByRole('button', { name: 'Reject…' }).click();
      const reject = card.getByRole('button', { name: 'Reject', exact: true });
      await expect(reject).toBeDisabled();
      await card.getByRole('button', { name: 'Back' }).click();
      await card.getByRole('button', { name: 'Apply' }).click();
      await expect.poll(() => answers).toEqual([{ answer: { decision: 'apply' } }]);
      await expect(card).toHaveAttribute('data-state', 'answered');
      await expect(card).toContainText('applied: PATCH /projects/shop/config');
      await check(page, w, info, 'vm998-owner-action-applied', { keepLayout: true });
    },
  );
  await part(
    page,
    'plan window (VM-999): untick and edit items, Apply selected; the per-item results show afterwards',
    async () => {
      const w = watch(page);
      const task = (id: string, title: string, priority: number) => ({
        id,
        kind: 'task',
        title,
        checked: true,
        fields: [
          { key: 'type', value: 'feature', options: ['feature', 'bug', 'chore'] },
          { key: 'priority', value: priority },
          { key: 'acceptance', value: 'Pages of 50 with a cursor; the last page says so', multiline: true },
        ],
      });
      const { chat, request, answers } = await mockedRequest(page, '01M96Z00000000000000000E2P', 'plan', {
        title: 'Paging for the runs list',
        text: 'Three tasks and a decision; untick what you do not want.',
        items: [
          task('api', 'Cursor paging for GET /runs', 1),
          task('ui', 'Load more button on the runs page (довга назва, щоб перевірити перенос рядка на телефоні)', 2),
          task('cli', 'vibem run ls --cursor', 3),
          { id: 'mem', kind: 'memory', title: 'Decision: cursor paging everywhere', checked: false, fields: [] },
        ],
      });
      await page.route(`**/api/v1/chat-requests/${request.id}/answer`, async (r) => {
        answers.push(r.request().postDataJSON());
        Object.assign(request, {
          state: 'answered',
          answer: {
            approved: [
              {
                id: 'api',
                kind: 'task',
                title: 'Cursor paging for GET /runs and /tasks',
                fields: {},
                edited: ['title', 'priority'],
              },
              { id: 'cli', kind: 'task', title: 'vibem run ls --cursor', fields: {}, edited: [] },
            ],
            declined: ['ui', 'mem'],
            results: [
              { item: 'api', status: 'applied', ref: 'SHOP-90' },
              { item: 'cli', status: 'failed', note: 'duplicate of SHOP-12' },
            ],
          },
          summary: '2 of 4 approved (1 edited) · 1 applied, 1 failed',
          resolved_by: 'owner',
          delivered_to: chat.id,
          resolved_at: new Date().toISOString(),
        });
        await r.fulfill({ json: request });
      });
      await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
      await settle(page);
      const card = page.getByTestId('chat-request');
      await expect(card).toHaveAttribute('data-kind', 'plan');
      await expect(card).toContainText('3 of 4 selected');
      await card.getByRole('checkbox', { name: /^Include: Load more button/ }).uncheck();
      await card.getByRole('button', { name: 'Edit Cursor paging for GET /runs' }).click();
      await card
        .getByRole('textbox', { name: 'Title of Cursor paging for GET /runs' })
        .fill('Cursor paging for GET /runs and /tasks');
      await card.locator('[data-item="api"]').getByRole('spinbutton', { name: 'priority' }).fill('0');
      await card.scrollIntoViewIfNeeded();
      await check(page, w, info, 'vm999-plan-pending', { keepLayout: true });
      await card.getByRole('button', { name: 'Apply selected (2)' }).click();
      await expect
        .poll(() => answers)
        .toEqual([
          {
            answer: {
              items: [
                { id: 'api', approved: true, title: 'Cursor paging for GET /runs and /tasks', fields: { priority: 0 } },
                { id: 'ui', approved: false },
                { id: 'cli', approved: true },
                { id: 'mem', approved: false },
              ],
            },
          },
        ]);
      await expect(card).toHaveAttribute('data-state', 'answered');
      const items = card.getByRole('list', { name: 'Plan items' });
      await expect(items).toContainText('created SHOP-90');
      await expect(items).toContainText('failed: duplicate of SHOP-12');
      await check(page, w, info, 'vm999-plan-answered', { keepLayout: true });
    },
  );
  await part(
    page,
    'diff window (VM-1000): config, prompt, lane and pipeline changes as a diff, unified or side by side; Apply and Reject',
    async () => {
      const w = watch(page);
      const changes = [
        {
          id: '01M96Z00000000000000000ED1',
          spec: {
            title: 'Remove push_public from the gates of shop',
            target: 'config',
            subject: 'gates of project shop',
            format: 'yaml',
            before: 'gates:\n  deploy: owner\n  push_public: owner\n',
            after: 'gates:\n  deploy: owner\n',
            what: 'Pushes to the mirror no longer wait for approval.',
            risk: 'medium',
            apply: { method: 'PATCH', path: '/projects/shop/config', body: { gates: { push_public: null } } },
          },
        },
        {
          id: '01M96Z00000000000000000ED2',
          spec: {
            title: 'Dev prompt: one test command at a time',
            target: 'prompt',
            subject: 'prompt dev (project shop)',
            format: 'markdown',
            before: '## Tests\n- Run the tests of the files you touched.\n',
            after:
              '## Tests\n- Run the tests of the files you touched, one command at a time.\n- Never in the background.\n',
            risk: 'low',
          },
        },
        {
          id: '01M96Z00000000000000000ED3',
          spec: {
            title: 'Lane R order',
            target: 'lane',
            subject: 'lane R',
            before: 'SHOP-1\nSHOP-2\nSHOP-3\n',
            after: 'SHOP-2\nSHOP-1\nSHOP-3\n',
            risk: 'low',
          },
        },
        {
          id: '01M96Z00000000000000000ED4',
          spec: {
            title: 'Pipeline deploy-web: add a smoke step',
            target: 'pipeline',
            subject: 'pipeline deploy-web',
            format: 'yaml',
            before: 'steps:\n  - name: build\n    run: pnpm build\n  - name: deploy\n    run: ./deploy.sh\n',
            after:
              'steps:\n  - name: build\n    run: pnpm build\n  - name: deploy\n    run: ./deploy.sh\n  - name: smoke\n    run: curl -fsS https://shop.example.com/health\n',
            risk: 'low',
          },
        },
      ];
      const shop = await api<Item>(page, '/projects/shop');
      const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
      const chat = runs.find((r) => r.mode === 'chat' && r.status === 'idle')!;
      const requests = changes.map((c, i) => ({
        id: c.id,
        project_id: shop.id,
        run_id: chat.id,
        kind: 'diff',
        spec: c.spec,
        state: 'pending',
        answer: null as unknown,
        summary: null as string | null,
        resolved_by: null as string | null,
        delivered_to: null as string | null,
        created_by: `run:${chat.id}`,
        // After the seeded chat's newest turn, in order (as in the VM-994 test above).
        created_at: new Date(Date.now() + 2 * 3600_000 + i * 1000).toISOString(),
        resolved_at: null as string | null,
        expires_at: new Date(Date.now() + 7 * 86400_000).toISOString(),
      }));
      const answers: { id: string; body: unknown }[] = [];
      await page.route(`**/api/v1/runs/${chat.id}/chat-requests*`, (r) => r.fulfill({ json: { items: requests } }));
      await page.route('**/api/v1/chat-requests/*/answer', async (r) => {
        const id = r.request().url().split('/chat-requests/')[1]!.split('/')[0]!;
        const body = r.request().postDataJSON() as { answer: { decision: string; reason?: string } };
        answers.push({ id, body });
        const req = requests.find((x) => x.id === id)!;
        const rejected = body.answer.decision === 'reject';
        const owner = !!(req.spec as { apply?: unknown }).apply;
        Object.assign(req, {
          state: 'answered',
          answer: rejected
            ? { decision: 'rejected', reason: body.answer.reason }
            : owner
              ? { decision: 'applied', status: 200 }
              : { decision: 'approved' },
          summary: rejected
            ? `rejected: ${body.answer.reason}`
            : owner
              ? 'applied: PATCH /projects/shop/config → 200'
              : 'approved',
          resolved_by: 'owner',
          delivered_to: chat.id,
          resolved_at: new Date().toISOString(),
        });
        await r.fulfill({ json: req });
      });
      // The transcript is virtualised (VirtualList: rows within 900 px of the viewport are mounted). On an 844 px phone
      // the four tall diff cards at the end did not always fit that window, so the first one was sometimes not mounted
      // (VM-1231): a taller phone viewport keeps all four mounted; the width stays 390 px.
      if (info.project.name === 'phone') await page.setViewportSize({ width: 390, height: 2400 });
      await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
      await settle(page);
      const cards = page.locator('[data-testid="chat-request"][data-kind="diff"]');
      await expect(cards).toHaveCount(4);
      // By title: once answered a card becomes the compact done line, which has no data-kind.
      const config = page
        .locator('[data-testid="chat-request"]')
        .filter({ hasText: 'Remove push_public from the gates' });
      await expect(config).toContainText('Apply makes PATCH /api/v1/projects/shop/config with your rights');
      await expect(config).toContainText('push_public: owner');
      await config.getByRole('radio', { name: 'side by side' }).click();
      await expect(config.getByRole('region', { name: 'Before' })).toContainText('push_public: owner');
      await expect(config.getByRole('region', { name: 'After' })).not.toContainText('push_public');
      await config.scrollIntoViewIfNeeded();
      await check(page, w, info, 'vm1000-diff-config-side-by-side', { keepLayout: true });
      await config.getByRole('button', { name: 'Apply' }).click();
      await expect(config).toHaveAttribute('data-state', 'answered');
      await expect(config).toContainText('applied: PATCH /projects/shop/config');
      // The prompt, lane and pipeline diffs: Apply approves (the session makes the change), one is rejected with a reason.
      const prompt = page.locator('[data-testid="chat-request"]').filter({ hasText: 'Dev prompt: one test command' });
      await expect(prompt).toContainText('Never in the background.');
      await expect(prompt).toContainText('the session makes the change and reports the result here');
      await prompt.getByRole('button', { name: 'Apply' }).click();
      await expect(prompt).toContainText('answered: approved');
      const lane = page.locator('[data-testid="chat-request"]').filter({ hasText: 'Lane R order' });
      await lane.getByRole('button', { name: 'Reject…' }).click();
      await lane.getByRole('textbox', { name: 'Why reject' }).fill('SHOP-1 must stay first');
      await lane.getByRole('button', { name: 'Reject', exact: true }).click();
      await expect(lane).toContainText('rejected: SHOP-1 must stay first');
      const pipeline = page.locator('[data-testid="chat-request"]').filter({ hasText: 'Pipeline deploy-web' });
      await expect(pipeline).toContainText('curl -fsS https://shop.example.com/health');
      await pipeline.scrollIntoViewIfNeeded();
      await check(page, w, info, 'vm1000-diff-pipeline', { keepLayout: true });
      expect(answers.map((a) => [a.id.slice(-3), a.body])).toEqual([
        ['ED1', { answer: { decision: 'apply' } }],
        ['ED2', { answer: { decision: 'apply' } }],
        ['ED3', { answer: { decision: 'reject', reason: 'SHOP-1 must stay first' } }],
      ]);
    },
  );
  await part(
    page,
    'progress card (VM-1001): a job and a run live in the chat with status, log tail, Stop, Retry and Open',
    async () => {
      const w = watch(page);
      const shop = await api<Item>(page, '/projects/shop');
      const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
      const chat = runs.find((r) => r.mode === 'chat' && r.status === 'idle')!;
      const JOB = '01M96Z00000000000000000J0B';
      const RUN = '01M96Z0000000000000000RVN1';
      const NEXT = '01M96Z0000000000000000RVN2';
      const started = new Date(Date.now() - 95_000).toISOString();
      const progress: Record<string, Record<string, unknown>> = {
        PG1: {
          ref: { type: 'job', id: JOB },
          label: 'package_sync',
          status: 'running',
          ended: false,
          ok: false,
          percent: 40,
          message: 'nix profile for shop',
          error: null,
          created_at: started,
          started_at: started,
          ended_at: null,
          log: [
            'resolving jq 1.7.1, ripgrep 14.1.0',
            'fetching 12 store paths (38.2 MiB)',
            'building profile generation 7 — 日本語のログ行も折り返す',
          ],
          can_stop: true,
          can_retry: false,
          open_path: `/jobs?job=${JOB}`,
          project: null,
        },
        PG2: {
          ref: { type: 'run', id: RUN },
          label: 'dev',
          status: 'failed',
          ended: true,
          ok: false,
          percent: null,
          message: null,
          error: 'exit 1: pnpm test failed (3 files)',
          created_at: started,
          started_at: started,
          ended_at: new Date(Date.now() - 20_000).toISOString(),
          log: ['placement node-a', 'container started', 'agent exited with code 1'],
          can_stop: false,
          can_retry: true,
          open_path: `/projects/shop/runs/${RUN}`,
          project: 'shop',
        },
      };
      const request = (id: string, i: number, spec: Record<string, unknown>, answered?: Record<string, unknown>) => ({
        id: `01M96Z00000000000000000${id}`,
        project_id: shop.id,
        run_id: chat.id,
        kind: 'progress',
        spec,
        state: answered ? 'answered' : 'pending',
        answer: answered ?? null,
        summary: answered ? 'failed after 1m 15s: exit 1: pnpm test failed (3 files)' : null,
        resolved_by: answered ? 'system' : null,
        delivered_to: answered ? chat.id : null,
        created_by: `run:${chat.id}`,
        created_at: new Date(Date.now() + 2 * 3600_000 + i * 1000).toISOString(),
        resolved_at: answered ? new Date().toISOString() : null,
        expires_at: new Date(Date.now() + 7 * 86400_000).toISOString(),
      });
      const requests = [
        request('PG1', 0, {
          ref: { type: 'job', id: JOB },
          title: 'Job package_sync',
          what: 'Installing **jq** and **ripgrep** for the deploy scripts',
        }),
        request(
          'PG2',
          1,
          { ref: { type: 'run', id: RUN }, title: 'Run dev' },
          { ref: { type: 'run', id: RUN }, status: 'failed', ok: false, error: 'exit 1', retries: 0 },
        ),
      ];
      const calls: string[] = [];
      await page.route(`**/api/v1/runs/${chat.id}/chat-requests*`, (r) => r.fulfill({ json: { items: requests } }));
      await page.route('**/api/v1/chat-requests/*/progress', (r) => {
        const id = r.request().url().split('/chat-requests/')[1]!.split('/')[0]!;
        return r.fulfill({ json: progress[id.slice(-3)] });
      });
      await page.route(`**/api/v1/jobs/${JOB}/cancel`, async (r) => {
        calls.push('cancel job');
        Object.assign(progress.PG1!, {
          status: 'cancelled',
          ended: true,
          ended_at: new Date().toISOString(),
          can_stop: false,
          can_retry: true,
        });
        Object.assign(requests[0]!, {
          state: 'answered',
          answer: { ref: { type: 'job', id: JOB }, status: 'cancelled', ok: false, error: null, retries: 0 },
          summary: 'cancelled after 1m 40s',
          resolved_by: 'system',
        });
        await r.fulfill({ json: {} });
      });
      await page.route('**/api/v1/chat-requests/*/retry', async (r) => {
        calls.push(`retry ${r.request().url().split('/chat-requests/')[1]!.split('/')[0]!.slice(-3)}`);
        Object.assign(progress.PG2!, {
          ref: { type: 'run', id: NEXT },
          status: 'queued',
          ended: false,
          error: null,
          ended_at: null,
          started_at: null,
          created_at: new Date().toISOString(),
          log: [],
          can_stop: true,
          can_retry: false,
          open_path: `/projects/shop/runs/${NEXT}`,
        });
        Object.assign(requests[1]!, {
          state: 'pending',
          answer: null,
          summary: null,
          spec: { ref: { type: 'run', id: NEXT }, title: 'Run dev', retries: 1 },
        });
        await r.fulfill({ json: requests[1] });
      });
      await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
      await settle(page);
      const cards = page.locator('[data-testid="chat-request"][data-kind="progress"]');
      await expect(cards).toHaveCount(2);
      const job = cards.nth(0);
      await expect(job).toContainText('Job package_sync');
      await expect(job).toContainText('running');
      await expect(job).toContainText('40% · nix profile for shop');
      await expect(job.getByRole('progressbar', { name: 'Progress' })).toHaveAttribute('aria-valuenow', '40');
      await expect(job.getByLabel('Last log lines')).toContainText('building profile generation 7');
      await expect(job.getByRole('link', { name: 'Open' })).toHaveAttribute('href', `/jobs?job=${JOB}`);
      await expect(job.getByRole('button', { name: 'Retry' })).toHaveCount(0);
      await expect(job.getByRole('button', { name: 'Send answer' })).toHaveCount(0);
      const run = cards.nth(1);
      await expect(run).toHaveAttribute('data-state', 'answered');
      await expect(run).toContainText('exit 1: pnpm test failed (3 files)');
      await expect(run).toContainText('The session was told: failed after 1m 15s');
      await expect(run.getByRole('link', { name: 'Open' })).toHaveAttribute('href', `/projects/shop/runs/${RUN}`);
      await job.scrollIntoViewIfNeeded();
      await check(page, w, info, 'vm1001-progress-cards', { keepLayout: true });

      // Stop the job: it ends, the card shows the outcome the session was told.
      await job.getByRole('button', { name: 'Stop' }).click();
      await expect(job).toHaveAttribute('data-state', 'answered');
      await expect(job).toContainText('cancelled');
      await expect(job).toContainText('The session was told: cancelled after 1m 40s');
      await expect(job.getByRole('button', { name: 'Stop' })).toHaveCount(0);

      // Retry the failed run: the card follows the new run.
      await run.getByRole('button', { name: 'Retry' }).click();
      await expect(run).toHaveAttribute('data-state', 'pending');
      await expect(run).toContainText('queued');
      await expect(run).toContainText('retried 1×');
      await expect(run.getByRole('link', { name: 'Open' })).toHaveAttribute('href', `/projects/shop/runs/${NEXT}`);
      await run.scrollIntoViewIfNeeded();
      await check(page, w, info, 'vm1001-progress-retried', { keepLayout: true });
      expect(calls).toEqual(['cancel job', 'retry PG2']);
    },
  );
  await part(
    page,
    'follow-up card (VM-1002): waiting with its condition and Cancel, fired with its result, the header requests panel (VM-1363)',
    async () => {
      const w = watch(page);
      const shop = await api<Item>(page, '/projects/shop');
      const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
      const chat = runs.find((r) => r.mode === 'chat' && r.status === 'idle')!;
      const fired = new Date(Date.now() - 600_000).toISOString();
      const request = (id: string, i: number, over: Record<string, unknown>) => ({
        id: `01M97Z00000000000000000${id}`,
        project_id: shop.id,
        run_id: chat.id,
        kind: 'follow_up',
        state: 'pending',
        answer: null,
        summary: null,
        resolved_by: null,
        delivered_to: null,
        created_by: `run:${chat.id}`,
        created_at: new Date(Date.now() + 2 * 3600_000 + i * 1000).toISOString(),
        resolved_at: null,
        expires_at: new Date(Date.now() + 7 * 86400_000).toISOString(),
        ...over,
      });
      const requests = [
        request('FU1', 0, {
          spec: {
            when: { on: 'task_merged', task: 'SHOP-12', task_id: '01M97Z0000000000000000TASK' },
            instruction:
              'Verify the **push** of SHOP-12 on main: run the checkout tests and tell the owner what failed — ' +
              '日本語の説明も折り返す. Then close the task.',
          },
        }),
        request('FU2', 1, {
          spec: {
            when: { on: 'time', at: fired },
            title: 'Morning queue check',
            instruction: 'Look at the review queue.',
          },
          state: 'answered',
          answer: {
            fired_at: fired,
            met: true,
            note: 'it is 09:00 UTC',
            results: [{ item: 'result', status: 'applied', note: '3 tasks in review, SHOP-9 waits for the owner' }],
          },
          summary: 'fired: it is 09:00 UTC · result applied: 3 tasks in review',
          resolved_by: 'system',
          delivered_to: chat.id,
          resolved_at: fired,
        }),
        // Of an earlier session: only in the header's requests panel (VM-1363).
        request('FU3', 2, {
          run_id: '01M97Z0000000000000000RVN9',
          spec: { when: { on: 'run_ended', run: '01M97Z0000000000000000RVN8' }, instruction: 'Read its handoff.' },
        }),
      ];
      const cancelled: string[] = [];
      await page.route(`**/api/v1/runs/${chat.id}/chat-requests*`, (r) => r.fulfill({ json: { items: requests } }));
      await page.route('**/api/v1/chat-requests/*/cancel', async (r) => {
        const id = r.request().url().split('/chat-requests/')[1]!.split('/')[0]!;
        cancelled.push(id.slice(-3));
        const req = requests.find((x) => x.id === id)!;
        Object.assign(req, { state: 'cancelled', summary: 'dismissed by the owner', resolved_by: 'owner' });
        await r.fulfill({ json: req });
      });
      await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
      await settle(page);
      const cards = page.locator('[data-testid="chat-request"][data-kind="follow_up"]');
      await expect(cards).toHaveCount(2);
      const waiting = cards.nth(0);
      await expect(waiting).toHaveAttribute('data-state', 'pending');
      await expect(waiting).toContainText('Follow-up: SHOP-12 merged');
      await expect(waiting).toContainText('When: SHOP-12 merged');
      await expect(waiting).toContainText('Verify the push of SHOP-12 on main');
      await expect(waiting.getByRole('button', { name: 'Cancel follow-up' })).toBeVisible();
      const done = cards.nth(1);
      await expect(done).toHaveAttribute('data-state', 'answered');
      await expect(done).toContainText('Morning queue check');
      await expect(done).toContainText('it is 09:00 UTC');
      await expect(done).toContainText('3 tasks in review, SHOP-9 waits for the owner');
      await expect(done.getByRole('button', { name: /Cancel/ })).toHaveCount(0);
      await waiting.scrollIntoViewIfNeeded();
      await check(page, w, info, 'vm1002-follow-ups', { keepLayout: true });

      // The header's requests button (VM-1363): the waiting follow-ups (an earlier session's too) and the recent one.
      const button = page.getByTestId('chat-requests-button');
      await expect(page.getByTestId('chat-requests-count')).toHaveText('2');
      // Beside it and the filter the status pill stays whole, on a phone too (VM-1371: Compact is in the session menu there).
      const pill = page.getByTestId('chat-status-bar').getByText('sleeping', { exact: true }).first();
      const [pillBox, group] = await Promise.all([
        pill.boundingBox(),
        pill.evaluate((el) => el.closest('.overflow-hidden')!.getBoundingClientRect().toJSON() as DOMRect),
      ]);
      expect(pillBox!.x + pillBox!.width, 'status pill not clipped').toBeLessThanOrEqual(group.x + group.width + 1);
      await button.click();
      const panel = page.getByTestId('chat-requests-panel');
      await expect(panel.getByTestId('chat-requests-follow-up')).toHaveCount(2);
      await expect(panel).toContainText('SHOP-12 merged');
      await expect(panel).toContainText('run 01M97Z0000000000000000RVN8 ended');
      await expect(panel).toContainText('Read its handoff.');
      await panel.getByTestId('chat-requests-recent').locator('summary').click();
      await expect(panel.getByTestId('chat-requests-recent-item')).toContainText('3 tasks in review, SHOP-9 waits');
      await check(page, w, info, 'vm1363-requests-panel', { keepLayout: true });
      await page.keyboard.press('Escape');
      await expect(panel).toHaveCount(0);

      // Cancel from the card and from the panel (an earlier session's follow-up).
      await waiting.getByRole('button', { name: 'Cancel follow-up' }).click();
      // Now one line (no card): the follow-up and why it no longer waits.
      await expect(page.locator('[data-testid="chat-request"][data-state="cancelled"]')).toContainText(
        'Follow-up: SHOP-12 merged — cancelled: dismissed by the owner',
      );
      await expect(cards).toHaveCount(1);
      await expect(page.getByTestId('chat-requests-count')).toHaveText('1');
      await button.click();
      await panel.getByTestId('chat-requests-follow-up').getByRole('button', { name: 'Cancel' }).click();
      // Nothing armed any more: no badge; the button stays for the recent ones.
      await expect(page.getByTestId('chat-requests-count')).toHaveCount(0);
      expect(cancelled).toEqual(['FU1', 'FU3']);
    },
  );
  await part(
    page,
    'controller chat follows a session the platform started in place of a lost one (VM-453)',
    async () => {
      const w = watch(page);
      const phone = info.project.name === 'phone';
      const bar = page.getByTestId('chat-status-bar');
      // The shown session (Shop's idle one) is lost by the provider and VibeMachine starts a new one by itself: nothing in
      // this tab asks for it, only `run.*` events on the live socket say so. The new session is served by routes (the
      // global controller's run under another model) so the seeded data is left alone.
      const shop = await api<Item>(page, '/projects/shop');
      const old = await api<Item>(page, '/projects/shop/controller');
      const global = await api<Item & { model: string }>(page, '/controller');
      const fresh = { ...global, project_id: shop.id, status: 'running', model: 'claude-opus-5-5', effort: 'low' };
      const reason = 'refreshed (the provider lost the session; the message went to a new session)';
      let replaced = false;
      let streamed = false;
      let socket: WebSocketRoute | null = null;
      await page.routeWebSocket(/\/api\/v1\/events/, (ws) => {
        ws.connectToServer();
        socket = ws;
      });
      const at = (s: number) => new Date(Date.now() - 30_000 + s * 1000).toISOString();
      const entries = [
        { seq: 1, at: at(0), events: [{ kind: 'session', sessionId: '0f1e2d3c-4b5a-4968-8776-655443322110' }] },
        { seq: 2, at: at(1), events: [{ kind: 'text', text: 'Picked up from the summary: SHO-2 is next.' }] },
      ];
      const live = { seq: 3, at: at(20), events: [{ kind: 'text', text: 'Streamed live into the new session.' }] };
      await page.route(`**/api/v1/runs/${global.id}/transcript**`, async (r) => {
        const after = Number(new URL(r.request().url()).searchParams.get('after_seq') ?? 0);
        const all = streamed ? [...entries, live] : entries;
        await r.fulfill({
          json: {
            run_id: global.id,
            format: 'normalized',
            items: all.filter((e) => e.seq > after),
            last_seq: all.length,
            next_after_seq: null,
          },
        });
      });
      await page.route('**/api/v1/projects/*/controller', async (r) => {
        // GET: the new session; POST: a message goes to it (the master answers with the session that took it).
        return replaced ? r.fulfill({ json: fresh }) : r.fallback();
      });
      await page.route('**/api/v1/runs?*mode=controller*', async (r) => {
        const response = await r.fetch();
        const body = (await response.json()) as { items: Record<string, unknown>[] };
        if (replaced) {
          for (const it of body.items) {
            if (it.id === old.id) Object.assign(it, { status: 'stopped', reason, ended_at: at(10) });
          }
          body.items.unshift(fresh);
        }
        await r.fulfill({ response, json: body });
      });
      await page.goto(`${base()}/projects/shop/controller`);
      await settle(page);
      const transcript = page.getByRole('region', { name: 'Transcript' }).last();
      await expect(bar.getByText('sleeping', { exact: true })).toBeVisible();
      expect(socket, 'the page listens on the events socket').not.toBeNull();

      replaced = true;
      const send = (e: Record<string, unknown>) =>
        socket!.send(JSON.stringify({ project_id: shop.id, actor: 'system', ...e }));
      send({ type: 'run.ended', run_id: old.id, summary: `run stopped: ${reason}` });
      send({ type: 'run.queued', run_id: global.id, summary: 'controller run queued' });
      // Within seconds, without a reload: the new session's transcript, its state and model, the old one above with its
      // divider.
      await expect(transcript.getByText('Picked up from the summary: SHO-2 is next.')).toBeVisible({
        timeout: loadMs(5000),
      });
      await expect(bar.getByText('running', { exact: true })).toBeVisible();
      await expect(
        page.getByRole('separator', {
          name: 'Session ended: Fresh context (the provider lost the session; the message went to a new session)',
        }),
      ).toBeVisible();
      if (!phone) await expect(page.getByTitle(/claude-opus-5-5/).first()).toBeVisible();
      // New replies stream in: a live transcript entry of the new run shows (the old run's loader would drop it).
      streamed = true;
      send({ type: 'run.event', run_id: global.id, data: { run_id: global.id, entries: [live] } });
      await expect(transcript.getByText('Streamed live into the new session.')).toBeVisible({ timeout: loadMs(5000) });
      // Messages go to the new session: its inputs are read again after the send.
      const inputs = page.waitForRequest((q) => q.url().includes(`run=${global.id}`) && q.url().includes('run.input'));
      await page.getByRole('textbox', { name: 'Message' }).fill('Go on with SHO-2.');
      await page.getByRole('button', { name: 'Send', exact: true }).click();
      await inputs;
      await check(page, w, info, 'chat-platform-replaced');
    },
  );
});

/** A mocked pending chat request of the seeded idle chat (VM-996): the seeded node never connects. */
async function mockedRequest(page: Page, id: string, kind: string, spec: unknown) {
  const shop = await api<Item>(page, '/projects/shop');
  const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
  const chat = runs.find((r) => r.mode === 'chat' && r.status === 'idle')!;
  const request = {
    id,
    project_id: shop.id,
    run_id: chat.id,
    kind,
    spec,
    state: 'pending',
    answer: null as unknown,
    summary: null as string | null,
    resolved_by: null as string | null,
    delivered_to: null as string | null,
    created_by: `run:${chat.id}`,
    // After the seeded chat's newest turn, as in the VM-994 test above.
    created_at: new Date(Date.now() + 2 * 3600_000).toISOString(),
    resolved_at: null as string | null,
    expires_at: new Date(Date.now() + 7 * 86400_000).toISOString(),
  };
  const answers: unknown[] = [];
  await page.route(`**/api/v1/runs/${chat.id}/chat-requests*`, (r) => r.fulfill({ json: { items: [request] } }));
  return { chat, request, answers };
}

/**
 * The transcript usage row (VM-385, VM-719): every part shows a "·" (its ::before) and the separator of each part that
 * starts a line lies left of the clipped group, so no line starts with "·".
 */
async function expectUsageSeparators(usage: ReturnType<Page['locator']>): Promise<void> {
  const parts = usage.getByTestId('usage-parts').locator('> span');
  const rows = await parts.evaluateAll((els) => {
    const box = els[0]!.parentElement!.parentElement!.getBoundingClientRect();
    return els.map((e) => {
      const r = e.getBoundingClientRect();
      return { dot: getComputedStyle(e, '::before').content, top: Math.round(r.top), left: r.left, clip: box.left };
    });
  });
  expect(rows.length).toBeGreaterThan(2);
  for (const [i, r] of rows.entries()) {
    expect(r.dot).toBe('"·"');
    const lineStart = i === 0 || r.top > rows[i - 1]!.top;
    // A part that starts a line begins (with its 2ch lead) left of the clip box; the others inside it.
    if (lineStart) expect(r.left).toBeLessThan(r.clip);
    else expect(r.left).toBeGreaterThanOrEqual(r.clip - 1);
  }
}

/** Intercepts `POST …/controller` (records the body, answers with the session) and plays the master's side back. */
async function interceptController(page: Page): Promise<{ sent: () => SentMessage | null }> {
  let sent: SentMessage | null = null;
  const session = await api<{ id: string; project_id: string }>(page, '/projects/shop/controller');
  await page.route('**/api/v1/projects/*/controller', async (r) => {
    if (r.request().method() !== 'POST') return r.fallback();
    sent = r.request().postDataJSON() as SentMessage;
    await r.fulfill({ json: session });
  });
  await page.route('**/api/v1/activity?*', async (r) => {
    const url = new URL(r.request().url());
    if (!sent || url.searchParams.get('type') !== 'run.input' || url.searchParams.get('run') !== session.id) {
      return r.fallback();
    }
    const res = await r.fetch();
    const body = (await res.json()) as { items: Record<string, unknown>[] };
    const msg: SentMessage = sent;
    body.items.unshift({
      ...body.items[0],
      id: '01M8E2E0000000000000000E01',
      ts: new Date().toISOString(),
      actor: 'owner',
      data: {
        text: msg.text,
        attachments: (msg.attachments ?? []).map((a, i) => ({
          artifact_id: `01M8E2E00000000000000ART${i}`,
          name: `153012-${a.name}`,
          mime: a.mime ?? 'application/octet-stream',
          size: Buffer.from(a.data, 'base64').length,
          kind: (a.mime ?? '').startsWith('image/') ? 'image' : 'file',
          path: `attachments/2026-11-29/153012-${a.name}`,
        })),
      },
    });
    await r.fulfill({ response: res, json: body });
  });
  await page.route('**/api/v1/artifacts/*/content', async (r) => {
    const m = /ART(\d+)\/content/.exec(r.request().url());
    const a = m && sent?.attachments?.[Number(m[1])];
    if (!a) return r.fallback();
    await r.fulfill({ body: Buffer.from(a.data, 'base64'), contentType: a.mime ?? 'application/octet-stream' });
  });
  return { sent: () => sent };
}

/** Pastes a generated PNG (`w`×`h`, drawn noise so it does not compress away) into the composer's textarea. */
async function pastePng(page: Page, w: number, h: number): Promise<void> {
  await page.evaluate(
    async ([width, height]) => {
      const c = document.createElement('canvas');
      c.width = width!;
      c.height = height!;
      const g = c.getContext('2d')!;
      g.fillStyle = '#f4f1ea';
      g.fillRect(0, 0, width!, height!);
      g.fillStyle = '#d9541e';
      g.fillRect(0, 0, width!, Math.round(height! / 6));
      for (let i = 0; i < 40; i++) {
        g.fillStyle = `hsl(${(i * 37) % 360} 60% 60%)`;
        g.fillRect((i * 53) % width!, (i * 97) % height!, width! / 8, height! / 10);
      }
      g.fillStyle = '#222';
      g.font = `${Math.round(height! / 8)}px sans-serif`;
      g.fillText('Checkout error 500', width! / 10, height! / 2);
      const blob = await new Promise<Blob>((res) => c.toBlob((b) => res(b!), 'image/png'));
      const dt = new DataTransfer();
      dt.items.add(new File([blob], 'image.png', { type: 'image/png' }));
      const ta = document.querySelector('textarea[aria-label="Message"]')!;
      ta.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    },
    [w, h],
  );
}

// ── Chat attachments (task 537) ────────────────────────────────────────────────────────────────────────────────
// The seeded master has no node, so the message route is intercepted: the test checks what the composer sends and
// feeds the stored refs back as the master would (a `run.input` event with attachments, artifact content). That the
// CLI receives the image as a stream-json image block is covered by packages/master/test/attachments.e2e.test.ts.

interface SentMessage {
  text: string;
  attachments?: { name: string; mime?: string; data: string }[];
}
