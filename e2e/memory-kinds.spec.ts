/**
 * Task VM-1018: the Memory tab opens with what matters — the project state, decisions and facts; run summaries and
 * notes appear when their chip is on, the chips are kept in the URL (`?kinds=`) and a search finds every kind. At
 * 1280 px and 390 px.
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

/** A former test as one step of its flow; the routes it played back end with it (VM-1436). */
async function step(page: Page, title: string, body: () => Promise<void>): Promise<void> {
  await test.step(title, body);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
}

test('project: memory', async ({ page }, info) => {
  test.setTimeout(30_000);
  await step(
    page,
    'memory opens with decisions, facts and state; summaries behind their chip; search finds every kind (VM-1018)',
    async () => {
      const problems: string[] = [];
      page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
      page.on('response', (r) => {
        if (r.status() >= 400 && r.url().includes('/memory')) problems.push(`HTTP ${r.status()} ${r.url()}`);
      });
      // A project of its own with one entry of each kind the list shows, all sharing a search word.
      const tag = info.project.name;
      const res = await page.request.post(`${base()}/api/v1/projects`, { data: { name: `Memory kinds ${tag}` } });
      expect(res.ok(), `create project: ${res.status()}`).toBe(true);
      const project = (await res.json()) as { slug: string };
      const add = async (kind: string, title: string) => {
        const r = await page.request.post(`${base()}/api/v1/projects/${project.slug}/memory`, {
          data: { kind, title, body: `${title}: zephyr marker.` },
        });
        expect(r.ok(), `memory ${kind}: ${r.status()} ${await r.text()}`).toBe(true);
      };
      await add('decision', 'Cursor paging everywhere');
      await add('fact', 'Invoices are in EUR');
      await add('note', 'Ask about the logo');
      await add('run_summary', 'Run summary of dev run');
      const entries = page.getByRole('region', { name: 'Entries' });
      const chip = (name: string) => entries.getByRole('button', { name, exact: true });

      await page.goto(`${base()}/projects/${project.slug}/memory`);
      await expect(entries).toContainText('Cursor paging everywhere');
      await expect(entries).toContainText('Invoices are in EUR');
      await expect(entries).toContainText('Project state');
      await expect(entries).not.toContainText('Run summary of dev run');
      await expect(entries).not.toContainText('Ask about the logo');
      // Nothing is open yet: the project state is on the right (VM-2764).
      await expect(page.getByRole('region', { name: 'Entry', exact: true })).toContainText(
        'goes into every run prompt',
      );
      for (const k of ['State', 'Decisions', 'Facts']) await expect(chip(k)).toHaveAttribute('aria-pressed', 'true');
      for (const k of ['Summaries', 'Notes']) await expect(chip(k)).toHaveAttribute('aria-pressed', 'false');
      await shot(page, info, 'memory1018-default');

      // Summaries on: kept in the URL, survives a reload.
      await chip('Summaries').click();
      await expect(page).toHaveURL(/kinds=state%2Cdecision%2Cfact%2Crun_summary/);
      await expect(entries).toContainText('Run summary of dev run');
      await page.reload();
      await expect(entries).toContainText('Run summary of dev run');
      await expect(chip('Summaries')).toHaveAttribute('aria-pressed', 'true');
      await expect(entries).not.toContainText('Ask about the logo');
      // Decisions off: only what is left.
      await chip('Decisions').click();
      await expect(entries).not.toContainText('Cursor paging everywhere');
      await expect(entries).toContainText('Invoices are in EUR');
      await shot(page, info, 'memory1018-chosen');

      // A search from the plain page finds every kind.
      await page.goto(`${base()}/projects/${project.slug}/memory`);
      await entries.getByRole('textbox', { name: 'Search memory' }).fill('zephyr');
      await expect(page).toHaveURL(/q=zephyr/);
      for (const t of [
        'Cursor paging everywhere',
        'Invoices are in EUR',
        'Ask about the logo',
        'Run summary of dev run',
      ]) {
        await expect(entries).toContainText(t);
      }
      await expect(chip('All')).toHaveAttribute('aria-pressed', 'true');
      await shot(page, info, 'memory1018-search');
      expect(problems).toEqual([]);
    },
  );
});
