/**
 * Task VM-1027, VM-1440: a project's inbox lists only the items that project sent (never global or another project's),
 * the inbox's own cards and answers, its filters and resolved history. Since VM-1440 it is the main inbox filtered by
 * `?project=<slug>`: the project header's *Needs you* button (the open count) opens it, the old
 * `/projects/<slug>/inbox` redirects to it and the main inbox links each project group to it. At 1280 px and 390 px.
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

type Item = { id: string; status: string; answer: { option: string } | null };

async function post<T>(page: Page, path: string, data?: object): Promise<T> {
  const res = await page.request.post(`${base()}/api/v1${path}`, data ? { data } : {});
  expect(res.ok(), `POST ${path}: ${res.status()} ${await res.text()}`).toBe(true);
  return (await res.json()) as T;
}
const get = async (page: Page, id: string) =>
  (await (await page.request.get(`${base()}/api/v1/inbox/${id}`)).json()) as Item;

test(
  'project inbox: only this project, Needs you, answers, history, links (VM-1027, VM-1440)',
  { tag: '@both' },
  async ({ page }, info) => {
    const problems: string[] = [];
    page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
    page.on('response', (r) => {
      if (r.status() >= 400 && r.url().includes('/api/v1/inbox')) problems.push(`HTTP ${r.status()} ${r.url()}`);
    });
    const tag = info.project.name;
    const mine = await post<{ id: string; slug: string; name: string }>(page, '/projects', {
      name: `Own inbox ${tag}`,
    });
    const other = await post<{ id: string; slug: string }>(page, '/projects', { name: `Other inbox ${tag}` });
    const ask = (project_id: string | null, title: string) =>
      post<Item>(page, '/inbox', {
        ...(project_id ? { project_id } : {}),
        type: 'question',
        title,
        options: [
          { key: 'a', label: 'Card' },
          { key: 'b', label: 'Invoice' },
        ],
        default: 'a',
      });
    const q = await ask(mine.id, `Card or invoice first? (${tag})`);
    await ask(mine.id, `Ship the receipts page? (${tag})`);
    await ask(other.id, `Other project question (${tag})`);
    await ask(null, `Platform question (${tag})`);

    // The project header's Needs you button carries the open count and opens the filtered inbox.
    await page.goto(`${base()}/projects/${mine.slug}`);
    const needsYou = page.getByRole('link', { name: 'Needs you: 2 open inbox items' });
    await expect(needsYou).toBeVisible();
    await needsYou.click();
    await expect(page).toHaveURL(new RegExp(`/inbox\\?project=${mine.slug}$`));
    const card = (title: string) => page.locator('article').filter({ hasText: title });
    await expect(card(`Card or invoice first? (${tag})`)).toBeVisible();
    await expect(card(`Ship the receipts page? (${tag})`)).toBeVisible();
    await expect(page.getByText(`Other project question (${tag})`)).toHaveCount(0);
    await expect(page.getByText(`Platform question (${tag})`)).toHaveCount(0);
    // The old deep link redirects to the same filtered inbox.
    await page.goto(`${base()}/projects/${mine.slug}/inbox`);
    await expect(page).toHaveURL(new RegExp(`/inbox\\?project=${mine.slug}$`));
    await expect(card(`Card or invoice first? (${tag})`)).toBeVisible();
    await expect(page.getByText(`Other project question (${tag})`)).toHaveCount(0);
    await shot(page, info, 'vm1027-project-inbox');

    // The same one-click answers: B, held for Undo, then sent. Not the default: an answer that confirms the default
    // resolves the item at once (Archive), and the Answered history below would not list it.
    await card(`Card or invoice first? (${tag})`).locator('[data-answer-key="b"]').click();
    await expect.poll(async () => (await get(page, q.id)).answer?.option, { timeout: loadMs(20_000) }).toBe('b');

    // Resolved history of the project: the Answered status lists it, still without other projects.
    await page.getByRole('combobox', { name: 'Status' }).selectOption('answered');
    await expect(card(`Card or invoice first? (${tag})`)).toBeVisible();
    await expect(page.getByText(`Other project question (${tag})`)).toHaveCount(0);
    await shot(page, info, 'vm1027-project-inbox-answered');

    // The main inbox links the project's group to the project inbox.
    await page.goto(`${base()}/inbox`);
    const group = page.getByRole('region', { name: `Project ${mine.name}` });
    await group.getByRole('link', { name: `Open the ${mine.name} inbox` }).click();
    await expect(page).toHaveURL(new RegExp(`/inbox\\?project=${mine.slug}$`));
    await expect(card(`Ship the receipts page? (${tag})`)).toBeVisible();
    expect(problems).toEqual([]);
  },
);
