/**
 * Task VM-933: bulk actions in the inbox. The owner selects every agent decision of a project (Select ▾ → Agent
 * decisions), sees the confirmation with counts per type, and acknowledges them in one action; then selects all
 * visible and sees that *Accept recommended* skips the gated approval. At 1280 px and 390 px.
 */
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

type Item = { id: string; title: string; status: string; answer: { option: string | null } | null };

async function post<T>(page: Page, path: string, data?: object, token?: string): Promise<T> {
  const res = await page.request.post(`${base()}/api/v1${path}`, {
    ...(data ? { data } : {}),
    ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
  });
  expect(res.ok(), `POST ${path}: ${res.status()} ${await res.text()}`).toBe(true);
  return (await res.json()) as T;
}
const get = async (page: Page, id: string) =>
  (await (await page.request.get(`${base()}/api/v1/inbox/${id}`)).json()) as Item;

test(
  'inbox: select all agent decisions of a project and acknowledge them in one action (VM-933)',
  { tag: '@both' },
  async ({ page }, info) => {
    // Two 10 s undo windows (VM-1055) and one that is undone: a budget of its own.
    test.setTimeout(90_000);
    const problems: string[] = [];
    page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
    page.on('response', (r) => {
      if (r.status() >= 400 && r.url().includes('/api/v1/inbox')) problems.push(`HTTP ${r.status()} ${r.url()}`);
    });
    const tag = info.project.name;
    // Agent decisions come from runs (`vibem assume`): the seeded Kvartyrna project's running run files them on a fresh
    // task. Not the shop: acknowledging every agent decision of a project would answer the shop's seeded open one too,
    // which later tests on this worker's master need (VM-97's inbox and task drawer checks, VM-1375).
    const slug = 'kvartyrna-bukhhalteriia';
    const runs = await (await page.request.get(`${base()}/api/v1/runs?project=${slug}&status=running`)).json();
    const runId = (runs as { items: { id: string }[] }).items[0]!.id;
    const bot = await post<{ secret: string }>(page, '/tokens', { scope: `run:${runId}`, name: `vm933 ${tag}` });
    const task = await post<{ key: string }>(page, `/projects/${slug}/tasks`, {
      title: `Bulk replay store ${tag}`,
      allow_duplicate: true,
    });
    const texts = ['Kept raw payloads for replay', 'Used idempotency keys', 'Hashed signatures in logs'];
    for (const t of texts) await post(page, `/tasks/${task.key}/assumptions`, { text: `${t} (${tag})` }, bot.secret);
    const all = (await (
      await page.request.get(`${base()}/api/v1/inbox?status=open&type=assumption&project=${slug}&limit=200`)
    ).json()) as { items: Item[] };
    const mine = all.items.filter((i) => i.title.endsWith(`(${tag})`));
    expect(mine).toHaveLength(3);
    const project = (await (await page.request.get(`${base()}/api/v1/projects/${slug}`)).json()) as { id: string };
    const gate = await post<Item>(page, '/inbox', {
      project_id: project.id,
      type: 'approval',
      gate: 'publish',
      title: `Deploy the replay store? (${tag})`,
      task_ids: [task.key],
    });

    await page.goto(`${base()}/inbox?project=${slug}`);
    await page.getByRole('button', { name: 'Select', exact: true }).click();
    const bar = page.getByTestId('bulk-bar');
    await expect(bar.getByTestId('bulk-count')).toHaveText('0 selected');
    await bar.getByRole('button', { name: 'Select', exact: true }).click();
    await page.getByRole('menuitem', { name: /^Agent decisions/ }).click();
    await expect(bar.getByTestId('bulk-count')).toHaveText(`${all.items.length} selected`);
    await expect(bar.getByRole('button', { name: `Acknowledge · ${all.items.length}` })).toBeEnabled();
    await shot(page, info, 'inbox-bulk-selected');

    await bar.getByRole('button', { name: /^Acknowledge · / }).click();
    const dialog = page.getByTestId('bulk-confirm');
    await expect(dialog).toContainText(`Apply “Acknowledge” to ${all.items.length} of ${all.items.length}`);
    await expect(dialog.getByTestId('bulk-summary')).toContainText('Agent decisions');
    await expect(dialog.getByTestId('bulk-summary')).toContainText('answered with OK');
    await shot(page, info, 'inbox-bulk-confirm');
    // Held for 10 s (VM-1055): the cards show as answered with Undo; Undo sends nothing and brings them back.
    const answered = page.getByTestId('inbox-card-answered');
    const toast = page.getByTestId('undo-toast');
    await dialog.getByRole('button', { name: `Acknowledge · ${all.items.length}` }).click();
    await expect(dialog).toHaveCount(0);
    await expect(answered).toHaveCount(all.items.length);
    await expect(answered.first()).toContainText('Answered OK');
    await expect(toast).toContainText(`Acknowledge: ${all.items.length} items`);
    await expect(toast).toContainText('Undo within 10 s');
    await shot(page, info, 'inbox-bulk-held');
    await toast.getByRole('button', { name: 'Undo' }).click();
    await expect(answered).toHaveCount(0);
    await expect(toast).toHaveCount(0);
    // Past the window: nothing was sent.
    await page.waitForTimeout(11_000);
    for (const i of mine) expect((await get(page, i.id)).status).toBe('open');
    // Again, and this time it goes out when the window ends.
    await bar.getByRole('button', { name: 'Select', exact: true }).click();
    await page.getByRole('menuitem', { name: /^Agent decisions/ }).click();
    await bar.getByRole('button', { name: /^Acknowledge · / }).click();
    await dialog.getByRole('button', { name: `Acknowledge · ${all.items.length}` }).click();
    await expect(answered).toHaveCount(all.items.length);
    expect((await get(page, mine[0]!.id)).status).toBe('open');
    await expect(bar.getByTestId('bulk-result')).toHaveText(`Acknowledge: ${all.items.length} applied`, {
      timeout: loadMs(20_000),
    });
    for (const i of mine) {
      await expect.poll(async () => (await get(page, i.id)).answer?.option).toBe('ok');
    }
    await shot(page, info, 'inbox-bulk-done');

    // Accept recommended never approves a gated approval: the confirmation lists it as skipped.
    const gateCard = page.locator('[data-testid="bulk-row"]').filter({ hasText: `Deploy the replay store? (${tag})` });
    await gateCard.getByRole('checkbox').check();
    await expect(bar.getByRole('button', { name: 'Accept recommended · 0' })).toBeDisabled();
    await bar.getByRole('button', { name: 'Resolve… · 1' }).click();
    await expect(dialog).toContainText('Apply “Resolve” to 0 of 1 item?');
    await expect(dialog).toContainText('skipped: gated approvals are resolved in bulk only with a reason');
    await dialog.getByRole('textbox').fill('Not shipping the replay store this quarter');
    await expect(dialog).toContainText('Apply “Resolve” to 1 of 1 item?');
    await dialog.getByRole('button', { name: 'Resolve · 1' }).click();
    await expect(answered).toContainText('Resolved');
    await page.getByRole('button', { name: 'Leave selection' }).click();
    await expect(bar).toHaveCount(0);
    // Leaving the page inside the undo window sends what is held (VM-1055).
    expect((await get(page, gate.id)).status).toBe('open');
    await page.goto(`${base()}/projects/${slug}/board`);
    await expect.poll(async () => (await get(page, gate.id)).status, { timeout: loadMs(5_000) }).toBe('resolved');
    expect(problems).toEqual([]);
  },
);
