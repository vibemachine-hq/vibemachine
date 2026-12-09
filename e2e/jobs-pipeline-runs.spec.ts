/**
 * Jobs page, pipeline runs (VM-1240, DESIGN §4 JobRow and SortBar): a `pipeline_run` job reads as its pipeline's name
 * beside the kind tag with its short id — in the table, on the phone card and in the drawer header — and links to its
 * run page; the phone Sort bar is one row. Two pipelines (one with a long name, one failing) are created through the
 * API and run; light and dark, at 1280 px and 390 px (projects desktop/phone).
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

async function post<T>(page: Page, path: string, data: unknown): Promise<T> {
  const res = await page.request.post(`${base()}/api/v1${path}`, { data });
  expect(res.ok(), `POST ${path}: ${res.status()} ${await res.text()}`).toBe(true);
  return (await res.json()) as T;
}

type RunStatus = { id: string; status: string; job_id: string | null };

test(
  'jobs: pipeline runs show the pipeline name, short id and a link to the run; one-row phone sort (VM-1240)',
  { tag: '@both' },
  async ({ page }, info) => {
    test.setTimeout(loadMs(120_000));
    const problems: string[] = [];
    page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
    page.on('response', (r) => {
      if (r.status() >= 500) problems.push(`HTTP ${r.status()} ${r.url()}`);
    });
    const phone = info.project.name === 'phone';
    const suffix = phone ? 'p' : 'd';
    const short = `smoke-health-${suffix}`;
    const long = `deploy-web-production-eu-west-with-a-long-name-${suffix}`;
    const step = (url: string) => ({ name: 'ping', target: { http: { url, timeout_seconds: 5 } } });

    // Two pipelines on the seeded project: one passes, one fails (404 is not an expected status).
    const runs: Record<string, RunStatus> = {};
    for (const [name, url] of [
      [short, `${base()}/api/v1/health`],
      [long, `${base()}/api/v1/no-such-endpoint`],
    ] as const) {
      const p = await post<{ id: string }>(page, '/pipelines', { project: 'shop', name, steps: [step(url)] });
      const runId = (await post<RunStatus>(page, `/pipelines/${p.id}/run`, {})).id;
      await expect
        .poll(
          async () => {
            const res = await page.request.get(`${base()}/api/v1/pipeline-runs/${runId}`);
            const run = (await res.json()) as RunStatus;
            runs[name] = run;
            return ['succeeded', 'failed'].includes(run.status) && run.job_id !== null;
          },
          { timeout: loadMs(30_000) },
        )
        .toBe(true);
    }
    expect(runs[short]!.status).toBe('succeeded');
    expect(runs[long]!.status).toBe('failed');
    const shortId = (id: string) => id.slice(-6).toLowerCase();

    for (const theme of ['light', 'dark'] as const) {
      await page.goto(`${base()}/`);
      await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
      await page.goto(`${base()}/activity/jobs?kind=pipeline_run`);
      await expect(page.getByLabel('Jobs summary')).toBeVisible();

      for (const name of [short, long]) {
        const jobId = runs[name]!.job_id!;
        if (phone) {
          const card = page.locator('li[data-status]').filter({ hasText: name });
          await expect(card).toHaveCount(1);
          await expect(card).toContainText('pipeline_run');
          await expect(card).toContainText(shortId(jobId));
          await expect(card.getByRole('link', { name: 'Pipeline run' })).toHaveAttribute(
            'href',
            `/projects/shop/automation/pipelines/${name}/runs/${runs[name]!.id}`,
          );
        } else {
          const row = page.locator('tbody tr[data-status]').filter({ hasText: name });
          await expect(row).toHaveCount(1);
          await expect(row).toContainText(shortId(jobId));
          await expect(row.getByRole('link', { name: `Open pipeline run of ${name}` })).toHaveAttribute(
            'href',
            `/projects/shop/automation/pipelines/${name}/runs/${runs[name]!.id}`,
          );
        }
      }
      if (phone) {
        // One small Sort row: all fields on a single 44 px line.
        const bar = page.getByRole('group', { name: 'Sort by' });
        const box = (await bar.boundingBox())!;
        expect(box.height, 'sort bar is one row').toBeLessThan(56);
        const tops = await bar
          .getByRole('button')
          .evaluateAll((els) => [...new Set(els.map((e) => Math.round(e.getBoundingClientRect().top)))]);
        expect(tops).toHaveLength(1);
      }
      await shot(page, info, `vm1240-jobs-pipeline-${theme}`);

      // The drawer: the pipeline name in the header, a link to the run.
      await page.goto(`${base()}/activity/jobs?job=${runs[long]!.job_id}`);
      const drawer = page.getByRole('complementary', { name: 'Job details' });
      await expect(drawer.locator('header')).toContainText(long);
      await expect(drawer.locator('header')).toContainText('failed');
      await shot(page, info, `vm1240-jobs-drawer-${theme}`);
      await drawer.getByRole('link', { name: new RegExp(`^${long} · `) }).click();
      await expect(page).toHaveURL(new RegExp(`/projects/shop/automation/pipelines/${long}/runs/${runs[long]!.id}$`));
      await expect(page.getByRole('region', { name: /^Pipeline run / })).toBeVisible();
    }

    // The table link opens the run page too.
    if (!phone) {
      await page.goto(`${base()}/activity/jobs`);
      await page.getByRole('link', { name: `Open pipeline run of ${short}` }).click();
      await expect(page).toHaveURL(new RegExp(`/projects/shop/automation/pipelines/${short}/runs/${runs[short]!.id}$`));
    }
    expect(problems).toEqual([]);
  },
);
