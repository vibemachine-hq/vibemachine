/**
 * Task VM-677: inbox items of a project that is gone. Trashing a project closes its open items with a note; the inbox
 * Archive shows them with the project as "(deleted)". An item of an archived project is shown as "<name> (archived)"
 * and the owner closes it from the item (Dismiss) without an error. At 1280 px and 390 px (projects desktop/phone).
 */
import { expect, quiet, test, type Page, type TestInfo } from './fixtures.js';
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

type Item = { id: string; status: string; thread: { text: string }[] };

async function post<T>(page: Page, path: string, data?: object): Promise<T> {
  const res = await page.request.post(`${base()}/api/v1${path}`, data ? { data } : {});
  expect(res.ok(), `POST ${path}: ${res.status()} ${await res.text()}`).toBe(true);
  return (await res.json()) as T;
}

async function del(page: Page, slug: string): Promise<void> {
  const res = await page.request.delete(`${base()}/api/v1/projects/${slug}`, { data: { confirm: slug } });
  expect(res.ok(), `DELETE ${slug}: ${res.status()} ${await res.text()}`).toBe(true);
}

const question = (projectId: string, title: string) => ({
  project_id: projectId,
  type: 'question',
  title,
  options: [
    { key: 'a', label: 'Keep it' },
    { key: 'b', label: 'Drop it' },
  ],
});

test(
  'inbox: items of a deleted or archived project close and show the project as gone (VM-677)',
  { tag: '@both' },
  async ({ page }, info) => {
    const problems: string[] = [];
    page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
    page.on('response', (r) => {
      if (r.status() >= 400 && r.url().includes('/api/v1/inbox')) problems.push(`HTTP ${r.status()} ${r.url()}`);
    });
    const tag = info.project.name;

    // Trashing the project closes its open item with a note; the Archive shows it with the project "(deleted)".
    const gone = await post<{ id: string; slug: string }>(page, '/projects', { name: `Gone shop ${tag}` });
    const a = await post<Item>(page, '/inbox', question(gone.id, `Which payment provider? (${tag})`));
    await del(page, gone.slug);
    const closed = (await (await page.request.get(`${base()}/api/v1/inbox/${a.id}`)).json()) as Item;
    expect(closed.status).toBe('resolved');
    await page.goto(`${base()}/inbox?view=archive&item=${a.id}`);
    const detail = page.getByText(`Closed: project Gone shop ${tag} was deleted.`);
    await expect(detail).toBeVisible();
    await expect(page.getByText('(deleted)').filter({ visible: true }).first()).toBeVisible();
    await shot(page, info, 'inbox-deleted-project-archive');

    // An item of an archived project: shown as "(archived)", dismissed from the item without an error.
    const old = await post<{ id: string; slug: string }>(page, '/projects', { name: `Old shop ${tag}` });
    await post(page, `/projects/${old.slug}/archive`);
    const b = await post<Item>(page, '/inbox', question(old.id, `Keep the old catalogue? (${tag})`));
    await page.goto(`${base()}/inbox?item=${b.id}`);
    await expect(page.getByText(`Old shop ${tag} (archived)`).filter({ visible: true }).first()).toBeVisible();
    await shot(page, info, 'inbox-archived-project-open');
    await page.getByRole('button', { name: 'Dismiss' }).last().click();
    await expect
      .poll(async () => ((await (await page.request.get(`${base()}/api/v1/inbox/${b.id}`)).json()) as Item).status)
      .toBe('resolved');
    await shot(page, info, 'inbox-archived-project-dismissed');
    await del(page, old.slug);
    expect(problems).toEqual([]);
  },
);
