/**
 * Task VM-935: the inbox on the phone (design VM-928 artboards 11 and 12). Touch gestures on cards at 390 px: swipe
 * right answers with the recommended option (held for Undo like a tap), swipe left opens the reason sheet of the
 * negative option, a gated approval only opens on a right swipe, a long press starts selection with the action bar in
 * place of the tab bar. And on both widths: a notification tap (the service worker's navigate message) opens the card
 * in its group without reloading the app.
 *
 * Gestures are real pointer events with `pointerType: 'touch'` dispatched on the card (Playwright's touchscreen only
 * taps).
 */
import type { Locator } from '@playwright/test';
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

type Item = {
  id: string;
  status: string;
  answer: { option: string | null; text: string | null } | null;
};

async function post<T>(page: Page, path: string, data?: object): Promise<T> {
  const res = await page.request.post(`${base()}/api/v1${path}`, data ? { data } : {});
  expect(res.ok(), `POST ${path}: ${res.status()} ${await res.text()}`).toBe(true);
  return (await res.json()) as T;
}
const get = async (page: Page, id: string) =>
  (await (await page.request.get(`${base()}/api/v1/inbox/${id}`)).json()) as Item;

/** Dispatches a touch pointer sequence on the card's swipe row: down, moves to `dx`, then up (or a held press). */
async function touch(card: Locator, dx: number, holdMs = 0): Promise<void> {
  const row = card.locator('xpath=ancestor::*[@data-testid="swipe-row"][1]');
  await row.evaluate(
    async (el, { dx, holdMs }) => {
      const r = el.getBoundingClientRect();
      const x = r.left + r.width / 2 - dx / 2;
      const y = r.top + Math.min(24, r.height / 2);
      const fire = (type: string, cx: number) =>
        el.dispatchEvent(
          new PointerEvent(type, {
            bubbles: true,
            cancelable: true,
            pointerId: 7,
            pointerType: 'touch',
            isPrimary: true,
            clientX: cx,
            clientY: y,
          }),
        );
      fire('pointerdown', x);
      if (holdMs) await new Promise((res) => setTimeout(res, holdMs));
      const steps = 8;
      for (let i = 1; i <= steps && dx; i++) {
        fire('pointermove', x + (dx * i) / steps);
        await new Promise((res) => requestAnimationFrame(() => res(null)));
      }
      fire('pointerup', x + dx);
    },
    { dx, holdMs },
  );
}

/** One part of the flow: its routes are reset when it ends. */
async function part(page: Page, title: string, body: () => Promise<void>): Promise<void> {
  await test.step(title, async () => {
    try {
      await body();
    } finally {
      await page.unrouteAll({ behavior: 'ignoreErrors' });
    }
  });
}

test('inbox: phone gestures and notification tap', { tag: '@both' }, async ({ page }, info) => {
  test.setTimeout(240_000);
  await part(
    page,
    'inbox on the phone: swipe right answers, swipe left asks for a reason, long press selects (VM-935)',
    async () => {
      // touch gestures are a phone feature
      if (info.project.name !== 'phone') return;
      const problems: string[] = [];
      page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
      page.on('response', (r) => {
        if (r.status() >= 400 && r.url().includes('/api/v1/inbox')) problems.push(`HTTP ${r.status()} ${r.url()}`);
      });
      const project = await post<{ id: string; slug: string }>(page, '/projects', { name: 'Swipe shop' });
      const task = await post<{ key: string }>(page, `/projects/${project.slug}/tasks`, {
        title: 'Payment retries',
        allow_duplicate: true,
      });
      const item = (extra: object) =>
        post<Item>(page, '/inbox', { project_id: project.id, task_ids: [task.key], ...extra });
      const question = await item({
        type: 'question',
        title: 'Where do the retry secrets live?',
        options: [
          { key: 'a', label: 'Vault secret per environment' },
          { key: 'b', label: 'One shared secret' },
        ],
        default: 'a',
      });
      const request = await item({
        type: 'question',
        title: 'Cancel SH-180? It duplicates the retries task',
        options: [
          { key: 'done', label: 'Done' },
          { key: 'declined', label: 'Declined' },
        ],
      });
      const deploy = await item({
        type: 'approval',
        gate: 'publish',
        title: 'Deploy the retries to prod',
        options: [
          { key: 'approve', label: 'Approve' },
          { key: 'reject', label: 'Reject' },
        ],
      });
      const other = await item({
        type: 'question',
        title: 'Retry budget per hour?',
        options: [
          { key: 'a', label: '10' },
          { key: 'b', label: '100' },
        ],
        default: 'b',
      });

      await page.goto(`${base()}/inbox?project=${project.id}`);
      const card = (title: string) => page.locator('article').filter({ hasText: title });
      await expect(card('Where do the retry secrets live?')).toBeVisible();
      await shot(page, info, 'vm935-phone-rest');

      // A short drag does not arm: nothing is answered and the card stays.
      await touch(card('Where do the retry secrets live?'), 60);
      await expect(card('Where do the retry secrets live?').getByTestId('card-answers')).toBeVisible();

      // Swipe right = the recommended (here the default) option, held for Undo like a tap.
      await touch(card('Where do the retry secrets live?'), 260);
      const answered = page.locator(`#inbox-item-${question.id}`);
      await expect(answered).toHaveAttribute('data-testid', 'inbox-card-answered');
      await expect(answered).toContainText('Answered A · Vault secret per environment');
      await expect(answered.getByRole('button', { name: 'Undo' })).toBeVisible();
      await shot(page, info, 'vm935-phone-swiped-right');
      await expect
        .poll(async () => (await get(page, question.id)).answer?.option, { timeout: loadMs(20_000) })
        .toBe('a');

      // Swipe left = the negative option's reason sheet; nothing is sent without a reason.
      await touch(card('Cancel SH-180?'), -260);
      const sheet = page.getByRole('dialog', { name: /Decline: Cancel SH-180\?/ });
      await expect(sheet).toBeVisible();
      expect((await get(page, request.id)).status).toBe('open');
      await shot(page, info, 'vm935-phone-swiped-left');
      await sheet.getByRole('textbox').fill('It covers the refunds endpoint too, keep it');
      await sheet.getByRole('button', { name: 'Decline', exact: true }).click();
      await expect(sheet).toHaveCount(0);
      await expect
        .poll(async () => (await get(page, request.id)).answer, { timeout: loadMs(20_000) })
        .toMatchObject({ option: 'declined', text: 'It covers the refunds endpoint too, keep it' });

      // A gated approval is never approved by a swipe: a right swipe only opens it.
      await touch(card('Deploy the retries to prod'), 260);
      await expect(page).toHaveURL(new RegExp(`item=${deploy.id}`));
      await expect(page.getByTestId('inbox-expanded')).toBeVisible();
      expect((await get(page, deploy.id)).status).toBe('open');
      await page.goto(`${base()}/inbox?project=${project.id}`);

      // Long press = selection mode with this card selected and the action bar over the tab bar; a note typed on the
      // card is still there afterwards (VM-2911).
      await card('Retry budget per hour?').getByRole('button', { name: 'Add note' }).click();
      await card('Retry budget per hour?').getByRole('textbox', { name: 'Note' }).fill('Ask again in spring');
      await touch(card('Retry budget per hour?'), 0, 700);
      const bar = page.getByTestId('bulk-bar');
      await expect(bar.getByTestId('bulk-count')).toHaveText('1 selected');
      const box = await bar.boundingBox();
      expect(box && box.y + box.height).toBeGreaterThan(844 - 4);
      await expect(page).not.toHaveURL(new RegExp(`item=${other.id}`));
      await shot(page, info, 'vm935-phone-long-press');
      await bar.getByRole('button', { name: 'Leave selection' }).click();
      await expect(bar).toHaveCount(0);
      await expect(card('Retry budget per hour?').getByRole('textbox', { name: 'Note' })).toHaveValue(
        'Ask again in spring',
      );
      expect((await get(page, other.id)).status).toBe('open');
      expect(problems).toEqual([]);
    },
  );
  await part(page, 'inbox: a notification tap opens the card in its group without a reload (VM-935)', async () => {
    const tag = info.project.name;
    const project = await post<{ id: string; slug: string }>(page, '/projects', { name: `Notify shop ${tag}` });
    const task = await post<{ key: string }>(page, `/projects/${project.slug}/tasks`, {
      title: 'Refund flow',
      allow_duplicate: true,
    });
    const it = await post<Item>(page, '/inbox', {
      project_id: project.id,
      type: 'question',
      title: `Refund to the card or as credit? (${tag})`,
      options: [
        { key: 'card', label: 'To the card' },
        { key: 'credit', label: 'As credit' },
      ],
      task_ids: [task.key],
    });
    // The owner is elsewhere in the app, in another view, with the project group closed.
    await page.goto(`${base()}/inbox?view=fyi`);
    // The shell registers its service-worker listener once it has rendered: a message before that goes unanswered.
    await expect(page.getByRole('heading', { name: 'Inbox', level: 1 })).toBeVisible();
    await quiet(page);
    await page.evaluate(() => ((window as unknown as { vmMarker: number }).vmMarker = 1));
    // What sw.js posts to an open window on a notification tap.
    const answered = await page.evaluate(
      (url) =>
        new Promise<unknown>((resolve) => {
          const channel = new MessageChannel();
          channel.port1.onmessage = (e) => resolve(e.data);
          setTimeout(() => resolve(null), 3000);
          navigator.serviceWorker.dispatchEvent(
            new MessageEvent('message', { data: { type: 'vibem:navigate', url }, ports: [channel.port2] }),
          );
        }),
      `/inbox?item=${it.id}`,
    );
    expect(answered).toEqual({ ok: true });
    await expect(page).toHaveURL(new RegExp(`/inbox\\?item=${it.id}$`));
    expect(await page.evaluate(() => (window as unknown as { vmMarker?: number }).vmMarker)).toBe(1);
    const expanded = page.getByTestId('inbox-expanded');
    await expect(expanded).toBeVisible();
    await expect(expanded).toContainText(`Refund to the card or as credit? (${tag})`);
    // In its group; a task's only item has no row above it (VM-2760).
    const group = page.locator('[data-testid="inbox-task"]').filter({ has: expanded });
    await expect(group).toHaveAttribute('aria-label', `Task ${task.key}`);
    await expect(expanded).toBeInViewport();
    await shot(page, info, 'vm935-notification-open');
  });
});
