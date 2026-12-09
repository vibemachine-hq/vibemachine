/**
 * Task VM-927: one question per card, related questions in a group. Three questions of one group show under one
 * collapsible head ("3 questions · <group>", "0 of 3 answered"); each card is answered on its own (the head counts
 * it, the others stay open), one auto-resolves on its own deadline, and the head collapses. A question that packs
 * several (Q1/Q2) is refused by the API. At 1280 px and 390 px (projects desktop/phone).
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

type Item = { id: string; status: string; answer: { option: string | null; by: string } | null };

async function post<T>(page: Page, path: string, data?: object): Promise<T> {
  const res = await page.request.post(`${base()}/api/v1${path}`, data ? { data } : {});
  expect(res.ok(), `POST ${path}: ${res.status()} ${await res.text()}`).toBe(true);
  return (await res.json()) as T;
}
const get = async (page: Page, id: string) =>
  (await (await page.request.get(`${base()}/api/v1/inbox/${id}`)).json()) as Item;

test(
  'inbox: a question group shows together, each question answered on its own (VM-927)',
  { tag: '@both' },
  async ({ page }, info) => {
    // One auto-resolve of 1 min waits for the master's minute sweep.
    test.setTimeout(240_000);
    const problems: string[] = [];
    page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
    page.on('response', (r) => {
      if (r.status() >= 400 && r.url().includes('/api/v1/inbox')) problems.push(`HTTP ${r.status()} ${r.url()}`);
    });
    const tag = info.project.name;
    const project = await post<{ id: string; slug: string }>(page, '/projects', { name: `Group shop ${tag}` });
    const group = `VM-823-ai-${tag}`;
    const ask = (title: string, extra: object = {}) =>
      post<Item>(page, '/inbox', {
        project_id: project.id,
        type: 'question',
        title,
        context: 'Background: docs/proposals/VM-823.md',
        options: [
          { key: 'a', label: 'API key' },
          { key: 'b', label: 'OAuth login' },
        ],
        default: 'a',
        recommended: 'b',
        group,
        ...extra,
      });

    // Several questions in one item are refused with a message to split them.
    const packed = await page.request.post(`${base()}/api/v1/inbox`, {
      data: { project_id: project.id, type: 'question', title: 'Open points', context: 'Q1: auth?\nQ2: host?' },
    });
    expect(packed.status()).toBe(400);
    expect(await packed.text()).toContain('one question/decision item per question');

    const q1 = await ask(`Gemini: API key or OAuth? (${tag})`);
    const q2 = await ask(`OpenRouter: one shared key? (${tag})`);
    const q3 = await ask(`Trials: capped test keys? (${tag})`, { auto_resolve_after: 1 });
    await page.goto(`${base()}/inbox?project=${project.id}`);
    const head = page.getByTestId('question-group').filter({ hasText: group });
    await expect(head.getByRole('button', { name: new RegExp(`3 questions · ${group}`) })).toBeVisible();
    await expect(head.getByTestId('group-progress')).toHaveText('0 of 3 answered');
    await expect(head.locator('article')).toHaveCount(3);
    // The asker's recommendation is the marked option button on each card (VM-930).
    await expect(head.locator('[data-recommended]').first()).toContainText('OAuth login');
    await expect(head.locator('[data-recommended]').first()).toContainText(/recommended/i);
    await shot(page, info, 'inbox-question-group');

    // Answer one question from its detail: only that one closes; the head counts it.
    await head.getByText(`OpenRouter: one shared key? (${tag})`).click();
    await page
      .getByRole('group', { name: 'Options' })
      .last()
      .getByRole('button', { name: /OAuth login/ })
      .click();
    await expect.poll(async () => (await get(page, q2.id)).status).toBe('answered');
    expect((await get(page, q1.id)).status).toBe('open');
    await page.goto(`${base()}/inbox?project=${project.id}`);
    await expect(head.getByTestId('group-progress')).toHaveText('1 of 3 answered');
    await expect(head.locator('article')).toHaveCount(2);

    // The third question auto-resolves on its own deadline (1 min; the sweep runs every minute).
    await expect
      .poll(async () => (await get(page, q3.id)).status, { timeout: loadMs(150_000), intervals: [5_000] })
      .toBe('expired');
    expect((await get(page, q3.id)).answer).toMatchObject({ option: 'a', by: 'auto' });
    expect((await get(page, q1.id)).status).toBe('open');
    await page.goto(`${base()}/inbox?group=${encodeURIComponent(group)}`);
    await expect(page.getByRole('button', { name: `Clear the group filter ${group}` })).toBeAttached();
    await expect(head.getByTestId('group-progress')).toHaveText('2 of 3 answered');
    await expect(head.locator('article')).toHaveCount(1);
    await shot(page, info, 'inbox-question-group-filtered');

    // The head collapses and opens again.
    const toggle = head.getByRole('button', { name: new RegExp(`1 question · ${group}`) });
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(head.locator('article')).toHaveCount(0);
    await toggle.click();
    await expect(head.locator('article')).toHaveCount(1);
    expect(problems).toEqual([]);
  },
);
