/**
 * Task VM-930 (kept beside inbox-answers.spec.ts by the VM-1045 merge: Add note, keys on a second question, the
 * owner check's Failed… reason): one-click answers on inbox cards. A click on an option answers at once (the card turns into an
 * answered row with Undo, a toast with Undo) and the answer is sent after the ~5 s undo window; Undo restores the card
 * and nothing reaches the master. The recommended option (★) and the default badge, the auto-answer time, Approve /
 * Reject… and Done / Failed… sit on the card; "Add note" goes with the next click; keys 1–9 / a / u on desktop.
 */
import { expect, loadMs, quiet, test, type Page, type TestInfo } from './fixtures.js';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const SHOTS = process.env.VIBEM_E2E_SHOTS ?? '/var/tmp/VibeMachine-shots/e2e';
const base = () => process.env.VIBEM_E2E_BASE!;

async function shot(page: Page, info: TestInfo, name: string, settle = true): Promise<void> {
  // The undo window's progress bar is a 5 s animation: `quiet()` would wait it out (and the answer would be sent).
  if (settle) await quiet(page);
  const overflow = await page.evaluate(() => {
    const els = [document.documentElement, document.getElementById('main')].filter(Boolean) as HTMLElement[];
    return els.some((e) => e.scrollWidth > e.clientWidth + 1);
  });
  expect(overflow, `${name}: horizontal scrolling`).toBe(false);
  const text = await page.locator('body').innerText();
  expect(text, `${name}: raw placeholder`).not.toMatch(/\bundefined\b|\bNaN\b|\[object Object\]/);
  const dir = join(SHOTS, info.project.name);
  mkdirSync(dir, { recursive: true });
  const was = await page.evaluate(() => document.documentElement.className);
  for (const theme of ['dark', 'light'] as const) {
    await page.evaluate((t) => {
      document.documentElement.classList.remove('vm-dark', 'vm-light');
      document.documentElement.classList.add(`vm-${t}`);
    }, theme);
    await page.screenshot({ path: join(dir, `${name}-${theme}.png`) });
  }
  await page.evaluate((c) => (document.documentElement.className = c), was);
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
async function get(page: Page, id: string): Promise<Item> {
  return (await (await page.request.get(`${base()}/api/v1/inbox/${id}`)).json()) as Item;
}
/** The answer reaches the master only after the undo window. */
async function answeredWith(page: Page, id: string, option: string): Promise<Item> {
  await expect.poll(async () => (await get(page, id)).answer?.option ?? null, { timeout: loadMs(20_000) }).toBe(option);
  return get(page, id);
}

test(
  'inbox: one-click answers with a note, keys and the Failed reason of an owner check (VM-930)',
  { tag: '@both' },
  async ({ page }, info) => {
    test.setTimeout(240_000);
    const problems: string[] = [];
    page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
    page.on('response', (r) => {
      if (r.status() >= 400 && r.url().includes('/api/v1/inbox')) problems.push(`HTTP ${r.status()} ${r.url()}`);
    });
    const tag = info.project.name;
    const desktop = tag === 'desktop';
    const shop = await post<{ id: string; slug: string }>(page, '/projects', { name: `Answers shop ${tag}` });
    const task = await post<{ key: string }>(page, `/projects/${shop.slug}/tasks`, {
      title: 'Checkout: webhooks',
      allow_duplicate: true,
    });
    const ask = (title: string, extra: object = {}) =>
      post<Item>(page, '/inbox', { project_id: shop.id, type: 'question', title, task_ids: [task.key], ...extra });
    const secret = await ask(`Which webhook signing secret should checkout use? (${tag})`, {
      context: 'The run needs a signing secret to finish `webhooks/stripe.ts`.',
      options: [
        { key: 'a', label: 'Vault secret per environment' },
        { key: 'b', label: 'One shared secret', description: 'simpler, one value for dev and prod' },
        { key: 'c', label: 'Ask me at deploy time' },
      ],
      default: 'a',
      recommended: 'b',
      auto_resolve_after: 38,
      urgency: 'urgent',
      blocking: true,
    });
    const retries = await ask(`Retry failed deliveries with backoff? (${tag})`, {
      options: [
        { key: 'a', label: 'Exponential backoff' },
        { key: 'b', label: 'Fixed interval' },
      ],
      default: 'a',
    });
    const deploy = await post<Item>(page, '/inbox', {
      project_id: shop.id,
      type: 'approval',
      title: `Release checkout 2.4 (${tag})`,
      gate: 'publish',
      options: [
        { key: 'approve', label: 'Approve' },
        { key: 'reject', label: 'Reject' },
      ],
    });
    const check = await post<Item>(page, '/inbox', {
      project_id: shop.id,
      type: 'owner_task',
      title: `Owner check: pay on a real phone (${tag})`,
      context: '## Steps for the owner\n1. Open the checkout on a phone\n2. Pay with the test card',
      options: [
        { key: 'done', label: 'Done — it works' },
        { key: 'failed', label: 'Failed' },
      ],
    });

    await page.goto(`${base()}/inbox?project=${shop.slug}`);
    const card = (id: string) => page.locator(`#inbox-item-${id}`);
    const first = card(secret.id);
    // The recommendation (B) carries the star; the default (A) its badge; the auto-answer time in the foot.
    const rec = first.locator('[data-recommended]');
    await expect(rec).toHaveCount(1);
    await expect(rec).toContainText('One shared secret');
    await expect(rec).toContainText(/Recommended/i);
    await expect(first.locator('[data-answer-key="a"]')).toContainText(/default/i);
    await expect(first.getByTestId('auto-answer')).toContainText(/default A · auto-answers in 3\d min/);
    await expect(card(retries.id).getByTestId('auto-answer')).toContainText(/default A · auto-answers in \d+ d/);
    // Approve / Reject… and Done / Failed… are on the cards.
    await expect(card(deploy.id).getByRole('button', { name: 'Approve' })).toBeVisible();
    await expect(card(deploy.id).getByRole('button', { name: 'Reject…' })).toBeVisible();
    await expect(card(deploy.id).getByTestId('auto-answer')).toContainText('Approvals never auto-answer');
    await expect(card(check.id).getByRole('button', { name: /Done — it works/ })).toBeVisible();
    await expect(card(check.id).getByRole('button', { name: 'Failed…' })).toBeVisible();
    await shot(page, info, 'vm930-note-cards');

    // One click answers; Undo (in the row or the toast) within the window restores the card; nothing was sent.
    await first.locator('[data-answer-key="a"]').click();
    const row = card(secret.id).getByTestId('answered-row');
    await expect(row).toContainText('Answered A · Vault secret per environment');
    const toast = page.getByTestId('undo-toast');
    await expect(toast).toContainText('Answered A · Vault secret per environment');
    await expect(toast).toContainText(`${task.key} · Undo within 5 s`);
    await shot(page, info, 'vm930-note-answered-undo', false);
    await toast.getByRole('button', { name: 'Undo' }).click();
    await expect(toast).toHaveCount(0);
    await expect(first.locator('[data-answer-key="a"]')).toBeVisible();
    await page.waitForTimeout(6_000); // past the undo window: the undone answer must not have been sent
    expect((await get(page, secret.id)).status).toBe('open');

    // Add note goes with the next click; the answer is sent after the window and the card leaves the open list.
    await first.getByRole('button', { name: 'Add note' }).click();
    await first.getByPlaceholder('A note to send with your answer…').fill('Rotate it every quarter');
    await shot(page, info, 'vm930-note-add-note');
    await first.locator('[data-answer-key="b"]').click();
    await expect(card(secret.id).getByTestId('answered-row')).toContainText('Answered B · One shared secret');
    const answered = await answeredWith(page, secret.id, 'b');
    expect(answered.answer?.text).toBe('Rotate it every quarter');
    await expect(card(secret.id)).toHaveCount(0, { timeout: loadMs(15_000) });

    // Approve: one click from the list.
    await card(deploy.id).getByRole('button', { name: 'Approve' }).click();
    await expect(card(deploy.id).getByTestId('answered-row')).toContainText('Answered Approve');
    await answeredWith(page, deploy.id, 'approve');

    // Failed… asks what was seen first in the ReasonDialog (VM-931), then answers with that reason.
    await card(check.id).getByRole('button', { name: 'Failed…' }).click();
    const reason = page.getByRole('dialog', { name: /Failed: Owner check: pay on a real phone/ });
    await expect(reason).toBeVisible();
    await expect(reason.getByRole('button', { name: 'Send — Failed' })).toBeDisabled();
    await reason.getByRole('textbox').fill('Step 2 showed "card declined" on the test card');
    await shot(page, info, 'vm930-note-failed-reason');
    await reason.getByRole('button', { name: 'Send — Failed' }).click();
    await expect(reason).toHaveCount(0);
    const failed = await answeredWith(page, check.id, 'failed');
    expect(failed.answer?.text).toContain('card declined');

    if (desktop) {
      // Keys on the focused card: numbers show on its options; 2 picks B, u undoes, 1 picks A.
      const keyed = card(retries.id);
      await keyed.locator('[data-row-link]').focus();
      await expect(keyed.locator('[data-answer-key="b"]')).toContainText('2');
      await shot(page, info, 'vm930-note-keyboard-focus');
      await page.keyboard.press('2');
      await expect(card(retries.id).getByTestId('answered-row')).toContainText('Answered B · Fixed interval');
      await page.keyboard.press('u');
      await expect(card(retries.id).locator('[data-answer-key="a"]')).toBeVisible();
      await card(retries.id).locator('[data-row-link]').focus();
      await page.keyboard.press('1');
      await answeredWith(page, retries.id, 'a');

      // An owner check by keyboard needs `a` twice.
      const second = await post<Item>(page, '/inbox', {
        project_id: shop.id,
        type: 'owner_task',
        title: `Owner check: rotate the phone (${tag})`,
        options: [
          { key: 'done', label: 'Done — it works' },
          { key: 'failed', label: 'Failed' },
        ],
      });
      await expect(card(second.id)).toBeVisible({ timeout: loadMs(15_000) });
      await card(second.id).locator('[data-row-link]').focus();
      await page.keyboard.press('a');
      await expect(card(second.id)).toContainText('Press a again to answer');
      await page.keyboard.press('a');
      await expect(card(second.id).getByTestId('answered-row')).toContainText('Answered Done — it works');
      await answeredWith(page, second.id, 'done');
    } else {
      // Phone: the option buttons are full width and 44 px tall.
      const b = card(retries.id).locator('[data-answer-key="a"]');
      const box = (await b.boundingBox())!;
      expect(box.height).toBeGreaterThanOrEqual(44);
      expect(box.width).toBeGreaterThan(300);
    }
    expect(problems).toEqual([]);
  },
);
