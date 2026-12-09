/**
 * Task VM-931: negative options (Failed…, Declined…, Reject…) open the ReasonDialog (a bottom sheet on phones) and
 * cannot be sent without a reason of at least 20 characters; quick reasons fill the field, owner checks take
 * screenshots (they go to the linked task), "Where it goes" names the thread and the task. The reason lands in the
 * item's thread and as a note on the linked task. From the list card and from the expanded card. At 1280 px and
 * 390 px (projects desktop/phone).
 */
import { expect, loadMs, quiet, test, type Page, type TestInfo } from './fixtures.js';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const SHOTS = process.env.VIBEM_E2E_SHOTS ?? '/var/tmp/VibeMachine-shots/e2e';
const base = () => process.env.VIBEM_E2E_BASE!;
// An 8×8 PNG: enough for the screenshot tray.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP438CAFWEXHbQSAKmzX8FBxi1QAAAAAElFTkSuQmCC',
  'base64',
);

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
  const was = await page.evaluate(() => document.documentElement.className);
  for (const theme of ['dark', 'light'] as const) {
    await page.evaluate((t) => {
      document.documentElement.classList.remove('vm-dark', 'vm-light');
      document.documentElement.classList.add(`vm-${t}`);
    }, theme);
    await quiet(page);
    await page.screenshot({ path: join(dir, `${name}-${theme}.png`) });
  }
  await page.evaluate((c) => (document.documentElement.className = c), was);
}

type Item = {
  id: string;
  status: string;
  answer: { option: string | null; text: string | null } | null;
  thread: { by: string; text: string }[];
};

async function post<T>(page: Page, path: string, data?: object): Promise<T> {
  const res = await page.request.post(`${base()}/api/v1${path}`, data ? { data } : {});
  expect(res.ok(), `POST ${path}: ${res.status()} ${await res.text()}`).toBe(true);
  return (await res.json()) as T;
}
async function get<T = Item>(page: Page, path: string): Promise<T> {
  return (await (await page.request.get(`${base()}/api/v1${path}`)).json()) as T;
}

test(
  'inbox: negative answers ask for a reason in a dialog; it lands in the thread and on the task (VM-931)',
  { tag: '@both' },
  async ({ page }, info) => {
    test.setTimeout(180_000);
    const problems: string[] = [];
    page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
    page.on('response', (r) => {
      if (r.status() >= 400 && r.url().includes('/api/v1/inbox')) problems.push(`HTTP ${r.status()} ${r.url()}`);
    });
    const tag = info.project.name;
    const project = await post<{ id: string; slug: string }>(page, '/projects', { name: `Reasons shop ${tag}` });
    const mobile = await post<{ key: string }>(page, `/projects/${project.slug}/tasks`, {
      title: 'Mobile checkout layout',
      allow_duplicate: true,
    });
    const webhooks = await post<{ key: string }>(page, `/projects/${project.slug}/tasks`, {
      title: 'Stripe webhooks',
      allow_duplicate: true,
    });
    const item = (extra: object) => post<Item>(page, '/inbox', { project_id: project.id, ...extra });
    const check = await item({
      type: 'owner_task',
      title: `Check the checkout on a real phone (${tag})`,
      options: [
        { key: 'done', label: 'Done — it works' },
        { key: 'failed', label: 'Failed' },
      ],
      task_ids: [mobile.key],
    });
    const request = await item({
      type: 'question',
      title: `Cancel SH-180? It duplicates the webhooks task (${tag})`,
      options: [
        { key: 'done', label: 'Done' },
        { key: 'declined', label: 'Declined' },
      ],
      task_ids: [webhooks.key],
    });
    const deploy = await item({
      type: 'approval',
      gate: 'publish',
      title: `Deploy shop 2.4.0 to prod (${tag})`,
      options: [
        { key: 'approve', label: 'Approve' },
        { key: 'reject', label: 'Reject' },
      ],
      task_ids: [webhooks.key],
    });

    await page.goto(`${base()}/inbox?project=${project.id}`);
    const card = (title: string) => page.locator('article').filter({ hasText: title });

    // Failed… opens the dialog: required reason, nothing sent without one.
    await card('Check the checkout on a real phone').getByRole('button', { name: 'Failed…' }).click();
    const dialog = page.getByRole('dialog', { name: /Failed: Check the checkout on a real phone/ });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText(`Owner check · ${mobile.key} Mobile checkout layout`);
    await expect(dialog).toContainText('What you saw (required)');
    await expect(dialog.getByTestId('reason-count')).toHaveText('0 / 20 min');
    const send = dialog.getByRole('button', { name: 'Send — Failed' });
    await expect(send).toBeDisabled();
    await expect(dialog.getByTestId('reason-where')).toContainText(`a note on ${mobile.key}`);
    await shot(page, info, 'vm931-reason-empty');
    await dialog.getByRole('textbox').fill('Cart empty');
    await send.click();
    await expect(dialog.getByRole('alert')).toHaveText(
      'Say a bit more — at least 20 characters, so the run can act on it.',
    );
    await expect(dialog.getByTestId('reason-count')).toHaveText('10 / 20 min');
    await shot(page, info, 'vm931-reason-short');
    // Esc cancels: still open, nothing sent.
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    expect((await get(page, `/inbox/${check.id}`)).status).toBe('open');

    // Again, with a full reason and a screenshot; Ctrl+Enter sends.
    await card('Check the checkout on a real phone').getByRole('button', { name: 'Failed…' }).click();
    await expect(dialog).toBeVisible();
    const why = 'Step 3: rotating the phone closes the payment sheet and empties the cart';
    await dialog.getByRole('textbox').fill(why);
    await dialog
      .getByTestId('attach-photos')
      .setInputFiles({ name: 'phone-1.png', mimeType: 'image/png', buffer: PNG });
    await expect(dialog.getByTestId('attachment-thumb')).toHaveCount(1);
    await expect(dialog.getByTestId('reason-count')).toHaveText(`${why.length} chars`);
    await expect(dialog.getByTestId('reason-where')).toContainText('the screenshots go to the task');
    await shot(page, info, 'vm931-reason-failed');
    await dialog.getByRole('textbox').press('Control+Enter');
    await expect(dialog).toHaveCount(0);
    await expect(page.getByTestId('answered-row').filter({ hasText: 'Failed' })).toBeVisible();
    await expect
      .poll(async () => (await get(page, `/inbox/${check.id}`)).answer?.option, { timeout: loadMs(20_000) })
      .toBe('failed');
    const failed = await get(page, `/inbox/${check.id}`);
    expect(failed.answer!.text).toContain(why);
    expect(failed.answer!.text).toContain(`Screenshots on ${mobile.key}: phone-1.png`);
    expect(failed.thread.at(-1)!.text).toContain(`Failed: ${why}`);
    const files = await get<{ items: { name: string }[] }>(page, `/tasks/${mobile.key}/attachments`);
    expect(files.items.map((f) => f.name).join()).toContain('phone-1.png');

    // Declined… with a quick reason.
    await card('Cancel SH-180?').getByRole('button', { name: 'Declined…' }).click();
    const decline = page.getByRole('dialog', { name: /Decline: Cancel SH-180\?/ });
    await expect(decline).toContainText('Why not (required)');
    await decline
      .getByRole('group', { name: 'Quick reasons' })
      .getByRole('button', { name: 'Not a duplicate' })
      .click();
    await expect(decline.getByRole('textbox')).toHaveValue('Not a duplicate: ');
    await decline.getByRole('textbox').pressSequentially('it covers the refunds endpoint');
    await shot(page, info, 'vm931-reason-decline');
    await decline.getByRole('button', { name: 'Send — Decline' }).click();
    await expect
      .poll(async () => (await get(page, `/inbox/${request.id}`)).answer?.text, { timeout: loadMs(20_000) })
      .toBe('Not a duplicate: it covers the refunds endpoint');
    expect((await get(page, `/inbox/${request.id}`)).thread.at(-1)!.text).toBe(
      'Declined: Not a duplicate: it covers the refunds endpoint',
    );
    const notes = await get<{ items: { task_id: string | null; summary: string; data: { action?: string } }[] }>(
      page,
      `/activity?project=${project.id}&type=task.updated&limit=100`,
    );
    expect(
      notes.items.some(
        (e) => e.data.action === 'note' && e.summary.includes('Declined: Not a duplicate: it covers the refunds'),
      ),
    ).toBe(true);

    // The expanded card's Reject asks too.
    await page.goto(`${base()}/inbox?item=${deploy.id}`);
    await page
      .getByRole('group', { name: 'Options' })
      .last()
      .getByRole('button', { name: /Reject/ })
      .click();
    const reject = page.getByRole('dialog', { name: /Reject: Deploy shop 2.4.0 to prod/ });
    await expect(reject).toBeVisible();
    await expect(reject).toContainText('Approval · gate publish');
    expect((await get(page, `/inbox/${deploy.id}`)).status).toBe('open');
    await reject.getByRole('textbox').fill('Wait for the freeze to end on Monday');
    await reject.getByRole('button', { name: 'Send — Reject' }).click();
    await expect(reject).toHaveCount(0);
    await expect
      .poll(async () => (await get(page, `/inbox/${deploy.id}`)).answer, { timeout: loadMs(20_000) })
      .toMatchObject({ option: 'reject', text: 'Wait for the freeze to end on Monday' });
    expect(problems).toEqual([]);
  },
);
