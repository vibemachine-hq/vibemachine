/**
 * Task VM-930: one-click answers on inbox cards (design VM-928 artboards 03/04). A click on an option answers at once
 * (the card turns into its answered row, a toast offers Undo); the answer is sent after the ~5 s undo window, so Undo
 * restores the card and nothing reaches the master. The recommended option is marked and the auto-answer time is on
 * the card; Approve / Reject and Done / Failed are on the card itself (the "…" options ask for a reason first, VM-931); keys
 * 1-9 pick an option of the focused card on desktop, gated approvals and owner checks need the key twice.
 * At 1280 px and 390 px (projects desktop/phone).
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
    if (settle) await quiet(page);
    await page.screenshot({ path: join(dir, `${name}-${theme}.png`) });
  }
  await page.evaluate((c) => (document.documentElement.className = c), was);
}

type Item = { id: string; status: string; answer: { option: string | null; text: string | null } | null };

async function post<T>(page: Page, path: string, data?: object): Promise<T> {
  const res = await page.request.post(`${base()}/api/v1${path}`, data ? { data } : {});
  expect(res.ok(), `POST ${path}: ${res.status()} ${await res.text()}`).toBe(true);
  return (await res.json()) as T;
}
async function get(page: Page, id: string): Promise<Item> {
  return (await (await page.request.get(`${base()}/api/v1/inbox/${id}`)).json()) as Item;
}

test(
  'inbox: one-click answers with undo, recommended option, approvals and owner checks on the card (VM-930)',
  { tag: '@both' },
  async ({ page }, info) => {
    test.setTimeout(180_000);
    const desktop = info.project.name !== 'phone';
    const problems: string[] = [];
    page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
    page.on('response', (r) => {
      if (r.status() >= 400 && r.url().includes('/api/v1/inbox')) problems.push(`HTTP ${r.status()} ${r.url()}`);
    });
    const sent = new Map<string, number>();
    page.on('request', (r) => {
      const m = /\/api\/v1\/inbox\/([^/?]+)\/answer/.exec(r.url());
      if (m && r.method() === 'POST') sent.set(m[1]!, (sent.get(m[1]!) ?? 0) + 1);
    });

    const tag = info.project.name;
    const project = await post<{ id: string; slug: string }>(page, '/projects', { name: `One-click shop ${tag}` });
    const task = await post<{ key: string }>(page, `/projects/${project.slug}/tasks`, {
      title: 'Checkout webhooks',
      allow_duplicate: true,
    });
    const item = (extra: object) => post<Item>(page, '/inbox', { project_id: project.id, ...extra });
    const options = [
      { key: 'a', label: 'Vault secret per environment' },
      { key: 'b', label: 'One shared secret', description: 'simpler, one rotation' },
      { key: 'c', label: 'Ask me at deploy time' },
    ];
    const q = await item({
      type: 'question',
      title: `Which webhook signing secret should checkout use? (${tag})`,
      options,
      default: 'a',
      recommended: 'b',
      auto_resolve_after: 38,
      task_ids: [task.key],
    });
    const approval = await item({
      type: 'approval',
      gate: 'publish',
      title: `Merge the checkout branch? (${tag})`,
      options: [
        { key: 'approve', label: 'Approve' },
        { key: 'reject', label: 'Reject' },
      ],
    });
    const rejected = await item({
      type: 'approval',
      gate: 'publish',
      title: `Publish the beta build? (${tag})`,
      options: [
        { key: 'approve', label: 'Approve' },
        { key: 'reject', label: 'Reject' },
      ],
    });
    const check = await item({
      type: 'owner_task',
      title: `Check the checkout on your phone (${tag})`,
      options: [
        { key: 'done', label: 'Done' },
        { key: 'failed', label: 'Failed' },
      ],
    });

    await page.goto(`${base()}/inbox?project=${project.id}`);
    const card = (title: string) => page.locator('article').filter({ hasText: title });
    const qCard = card('Which webhook signing secret');
    const answer = qCard.getByRole('group', { name: 'Answer' });

    // Recommended option marked, the default's auto-answer time on the card.
    await expect(answer.locator('[data-answer-key]')).toHaveCount(3);
    const rec = qCard.locator('[data-recommended]');
    await expect(rec).toHaveCount(1);
    await expect(rec).toContainText('One shared secret');
    await expect(rec).toContainText(/recommended/i);
    await expect(qCard.getByText('default', { exact: true })).toBeVisible();
    await expect(qCard.getByTestId('auto-answer')).toContainText(/default A · auto-answers in 3\d min/);
    await expect(card('Merge the checkout branch').getByTestId('auto-answer')).toHaveText(
      'Approvals never auto-answer',
    );
    await expect(card('Merge the checkout branch').getByRole('button', { name: 'Approve' })).toBeVisible();
    await expect(card('Merge the checkout branch').getByRole('button', { name: 'Reject…' })).toBeVisible();
    await expect(card('Check the checkout on your phone').getByRole('button', { name: 'Done' })).toBeVisible();
    await expect(card('Check the checkout on your phone').getByRole('button', { name: 'Failed…' })).toBeVisible();
    await shot(page, info, 'vm930-inbox-cards');

    // One click answers; Undo within the window restores the card and sends nothing.
    await answer.getByRole('button', { name: /Ask me at deploy time/ }).click();
    const row = page.getByTestId('answered-row').filter({ hasText: 'C · Ask me at deploy time' });
    await expect(row).toBeVisible();
    const toast = page.getByTestId('undo-toast');
    await expect(toast).toContainText('Answered C · Ask me at deploy time');
    await expect(toast).toContainText(`${task.key} · Undo within 5 s`);
    // Undo at once: two screenshots here could outlast the 5 s window under load, the answer would go out and the Undo
    // button vanish (VM-1073). The answered state is photographed in the Approve step below, where sending is expected.
    await toast.getByRole('button', { name: 'Undo' }).click();
    await expect(row).toHaveCount(0);
    await expect(toast).toHaveCount(0);
    await expect(answer.locator('[data-answer-key]')).toHaveCount(3);

    // Approve with one click: sent after the window (this also proves the undone answer never went out).
    await card('Merge the checkout branch').getByRole('button', { name: 'Approve' }).click();
    await expect(page.getByTestId('answered-row').filter({ hasText: 'Approve' })).toBeVisible();
    await expect(toast).toContainText('Approve');
    await shot(page, info, 'vm930-inbox-answered', false);
    await expect
      .poll(async () => (await get(page, approval.id)).answer?.option, { timeout: loadMs(20_000) })
      .toBe('approve');
    expect(sent.get(q.id) ?? 0, 'the undone answer reached the master').toBe(0);
    expect((await get(page, q.id)).status).toBe('open');
    await expect(card('Merge the checkout branch')).toHaveCount(0);

    // Reject… asks for a reason in the ReasonDialog (VM-931); the reason goes with the answer.
    const rCard = card('Publish the beta build');
    await rCard.getByRole('button', { name: 'Reject…' }).click();
    const dialog = page.getByRole('dialog', { name: /Reject: Publish the beta build/ });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Send — Reject' })).toBeDisabled();
    await dialog.getByRole('textbox').fill('The beta still logs card numbers');
    await dialog.getByRole('button', { name: 'Send — Reject' }).click();
    await expect(dialog).toHaveCount(0);
    await expect
      .poll(async () => (await get(page, rejected.id)).answer, { timeout: loadMs(20_000) })
      .toMatchObject({ option: 'reject', text: 'The beta still logs card numbers' });

    if (desktop) {
      // Keys on the focused card: 2 picks B, u undoes, 1 picks A and it is sent.
      await qCard.locator('[data-row-link]').first().focus();
      await expect(qCard.locator('[data-answer-index="2"]').getByTestId('option-key')).toContainText('2');
      await page.keyboard.press('2');
      await expect(page.getByTestId('answered-row').filter({ hasText: 'B · One shared secret' })).toBeVisible();
      await page.keyboard.press('u');
      await expect(answer.locator('[data-answer-key]')).toHaveCount(3);
      await qCard.locator('[data-row-link]').first().focus();
      await page.keyboard.press('1');
      await expect(
        page.getByTestId('answered-row').filter({ hasText: 'A · Vault secret per environment' }),
      ).toBeVisible();
      await expect.poll(async () => (await get(page, q.id)).answer?.option, { timeout: loadMs(20_000) }).toBe('a');

      // An owner check by key needs the key twice.
      const cCard = card('Check the checkout on your phone');
      await cCard.locator('[data-row-link]').first().focus();
      await page.keyboard.press('a');
      await expect(cCard.getByText('Press a again to answer')).toBeVisible();
      await page.keyboard.press('a');
      await expect(page.getByTestId('answered-row').filter({ hasText: 'Done' })).toBeVisible();
    } else {
      // Phone: full-width buttons, one tap.
      await answer.getByRole('button', { name: /Vault secret per environment/ }).click();
      await expect.poll(async () => (await get(page, q.id)).answer?.option, { timeout: loadMs(20_000) }).toBe('a');
      await card('Check the checkout on your phone').getByRole('button', { name: 'Done' }).click();
    }
    await expect.poll(async () => (await get(page, check.id)).answer?.option, { timeout: loadMs(20_000) }).toBe('done');
    expect(problems).toEqual([]);
  },
);
