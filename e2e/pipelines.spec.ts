/**
 * Pipelines page (task VM-990, SPEC §17.45.7): the owner creates a pipeline in the editor (two HTTP steps against the
 * seeded master's own health endpoint, reordered), edits it, looks at the YAML view, dry-runs it, runs it, opens a
 * step's log, reruns from the second step and cancels a run that waits for its window. Then the global page lists it.
 * The agent check step, list rows that open their pipeline and project pipelines opened by id on the global route are
 * steps of the same flow test (VM-1433); desktop, with the phone link sizes checked at 390 px. Entity values (the
 * project, a step's node, the rerun-of run, the job) are links to their pages (VM-2162).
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

/** A weekday three days from today (UTC): outside any timezone's today, so a window on it is closed now. */
function closedDay(): string {
  const days = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  return days[(new Date().getUTCDay() + 3) % 7]!;
}

test('pipelines: create, run, logs', { tag: '@smoke' }, async ({ page }, info) => {
  test.setTimeout(240_000);
  const problems: string[] = [];
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('response', (r) => {
    if (r.status() >= 500) problems.push(`HTTP ${r.status()} ${r.url()}`);
  });
  const health = `${base()}/api/v1/health`;

  await test.step('create, edit, YAML, dry-run, run, step log, rerun from a step, cancel (VM-990)', async () => {
    const pipeline = `e2e-${info.project.name}`;

    // The project's Pipelines tab: the list (empty at first in the light pass).
    await page.goto(`${base()}/projects/shop/pipelines`);
    await expect(page.getByRole('region', { name: 'Pipelines' })).toBeVisible();
    await shot(page, info, `pipelines-list`);

    // New pipeline: a name, the first step as an HTTP request, a second step, reordered with the arrows.
    await page.getByRole('button', { name: 'New pipeline' }).click();
    await expect(page).toHaveURL(/\/pipelines\/_new$/);
    await page.getByLabel('Name', { exact: true }).fill(pipeline);
    const steps = page.getByRole('list', { name: 'Steps', exact: true });
    const first = steps.getByRole('listitem', { name: 'Step build' });
    await first.getByLabel('Target', { exact: true }).selectOption('http');
    await first.getByLabel('URL', { exact: true }).fill(health);
    await first.getByLabel('Step name').fill('ping');
    await page.getByRole('region', { name: 'Steps', exact: true }).getByRole('button', { name: 'Add step' }).click();
    const second = steps.getByRole('listitem').nth(1);
    await second.getByLabel('Target', { exact: true }).selectOption('http');
    await second.getByLabel('URL', { exact: true }).fill(health);
    // Typed letter by letter: the field keeps the focus (VM-2650).
    await second.getByLabel('Step name').fill('');
    await second.getByLabel('Step name').pressSequentially('check');
    await expect(second.getByLabel('Step name')).toHaveValue('check');
    await shot(page, info, `pipelines-new`);
    await steps.getByRole('button', { name: 'Move check up' }).click();
    await expect(steps.getByRole('listitem').first()).toHaveAccessibleName('Step check');
    await steps.getByRole('button', { name: 'Move check down' }).click();
    await expect(steps.getByRole('listitem').first()).toHaveAccessibleName('Step ping');
    await page.getByRole('button', { name: 'Create' }).click();
    await expect(page).toHaveURL(new RegExp(`/projects/shop/automation/pipelines/${pipeline}$`));
    await expect(page.getByText('v1', { exact: true })).toBeVisible();

    // Edit: a description; Save makes version 2.
    await page.getByLabel('Description').fill('Pings the master’s health endpoint — проверка связи.');
    await expect(page.getByText('unsaved')).toBeVisible();
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('v2', { exact: true })).toBeVisible();
    await expect(page.getByText('unsaved')).toHaveCount(0);
    await shot(page, info, `pipelines-editor`);

    // The YAML view shows the definition.
    await page.getByRole('radio', { name: 'YAML' }).click();
    await expect(page.getByLabel('Pipeline YAML')).toHaveValue(new RegExp(`name: ${pipeline}`));
    await expect(page.getByLabel('Pipeline YAML')).toHaveValue(/- name: ping/);
    await shot(page, info, `pipelines-yaml`);
    // Discard brings the saved text back, also from YAML that does not parse (VM-2581).
    await page.getByLabel('Pipeline YAML').fill('name: [broken');
    await page.getByRole('button', { name: 'Discard', exact: true }).click();
    await expect(page.getByLabel('Pipeline YAML')).toHaveValue(/- name: ping/);
    await expect(page.getByText('unsaved')).toHaveCount(0);
    await page.getByRole('radio', { name: 'Form' }).click();

    // Dry-run: the plan lists both steps; nothing runs.
    await page.getByRole('button', { name: 'Test', exact: true }).click();
    const testDialog = page.getByRole('dialog');
    await testDialog.getByRole('button', { name: 'Test', exact: true }).click();
    const plan = testDialog.getByRole('list', { name: 'Planned steps' });
    await expect(plan.locator(':scope > li')).toHaveCount(2);
    await expect(plan).toContainText('/api/v1/health');
    await shot(page, info, `pipelines-test`);
    await page.keyboard.press('Escape');
    await expect(testDialog).toHaveCount(0);

    // Run: the run view shows both steps succeeded and a step's log.
    await page.getByRole('button', { name: 'Run', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Run', exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/pipelines/${pipeline}/runs/[0-9A-Z]{26}$`));
    const runUrl = page.url();
    const runSteps = page.getByRole('region', { name: 'Steps' });
    await expect(runSteps.getByRole('listitem', { name: 'Step check: succeeded' })).toBeVisible({
      timeout: loadMs(30_000),
    });
    await runSteps.getByRole('button', { name: 'Show log of ping' }).click();
    await expect(page.getByLabel('Log of ping', { exact: true })).toContainText('HTTP 200');
    await shot(page, info, `pipelines-run`);

    // Rerun from the second step: a new run whose first step is skipped with copied outputs.
    await runSteps.getByRole('button', { name: 'Rerun from check' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Rerun' }).click();
    await expect(page).not.toHaveURL(runUrl);
    await expect(page.getByText('Rerun of')).toBeVisible();
    await expect(runSteps.getByRole('listitem', { name: 'Step ping: skipped' })).toBeVisible();
    await expect(runSteps.getByRole('listitem', { name: 'Step check: succeeded' })).toBeVisible({
      timeout: loadMs(30_000),
    });
    await shot(page, info, `pipelines-rerun`);

    // A window that is closed now: a run waits for it; Cancel ends it.
    await page.goto(`${base()}/projects/shop/automation/pipelines/${pipeline}`);
    const rules = page.getByRole('region', { name: 'Rules' });
    await rules.getByRole('button', { name: /^Rules: queue/ }).click(); // folded to one line (VM-2783)
    await rules.getByRole('button', { name: 'Add window' }).click();
    await page.getByLabel('Window 1 days').fill(closedDay());
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('v3', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Run', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Run', exact: true }).click();
    const header = page.getByRole('region', { name: /^Pipeline run / });
    await expect(header.getByText('waiting window').first()).toBeVisible();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(header.getByText('cancelled').first()).toBeVisible();
    await shot(page, info, `pipelines-cancelled`);

    // The runs tab lists the three runs.
    await page.goto(`${base()}/projects/shop/automation/pipelines/${pipeline}/runs`);
    await expect(page.getByRole('list', { name: 'Runs' }).getByRole('listitem')).toHaveCount(3);
    await shot(page, info, `pipelines-runs`);

    // The global page lists it with its project.
    await page.goto(`${base()}/pipelines`);
    const row = page.getByRole('list', { name: 'Pipeline list' }).getByRole('listitem').filter({ hasText: pipeline });
    await expect(row).toContainText('Shop');
    await shot(page, info, `pipelines-global`);
  });

  await test.step('the agent check is the exception, with its form and expected token cost (VM-1192)', async () => {
    await page.goto(`${base()}/projects/shop/automation/pipelines/_new`);
    await page.getByLabel('Name', { exact: true }).fill(`e2e-agent-${info.project.name}`);
    await page.getByRole('button', { name: /^Variables and secrets: none/ }).click();
    await page.getByLabel('Variables', { exact: true }).fill('APP_URL=https://app.example.com');
    // The first step is a command step; the second becomes the agent check.
    const steps = page.getByRole('list', { name: 'Steps', exact: true });
    const first = steps.getByRole('listitem', { name: 'Step build' });
    await expect(first.getByLabel('Command')).toBeVisible();
    await first.getByLabel('Command').fill('make image');
    await page.getByRole('region', { name: 'Steps', exact: true }).getByRole('button', { name: 'Add step' }).click();
    const second = steps.getByRole('listitem').nth(1);
    await expect(second.getByLabel('Command')).toBeVisible(); // new steps are command steps
    await second.getByLabel('Target', { exact: true }).selectOption('agent');
    await expect(second.getByRole('note').filter({ hasText: 'An agent check starts a run' })).toBeVisible();
    await second.getByLabel('Instruction').fill('Open the app and check that the checkout page loads.');
    await second.getByRole('button', { name: '+ APP_URL' }).click();
    await expect(second.getByLabel('Inputs', { exact: true })).toHaveValue('APP_URL');
    await expect(second.getByLabel('Token cap')).toHaveValue('200000');
    await expect(second.getByRole('note').filter({ hasText: 'Expected cost: up to 200,000 tokens' })).toBeVisible();
    await second.getByLabel('Step name').fill('check');
    await second.getByLabel('Instruction').scrollIntoViewIfNeeded();
    await shot(page, info, 'pipelines-agent-step');
    await page.getByRole('button', { name: 'Create' }).click();
    await expect(page).toHaveURL(new RegExp(`/projects/shop/automation/pipelines/e2e-agent-${info.project.name}$`));
  });

  await test.step('a list row opens its pipeline from anywhere; phone links are 44 px tall (VM-1253)', async () => {
    const name = `e2e-row-${info.project.name}`;
    const made = await page.request.post(`${base()}/api/v1/pipelines`, {
      data: { project: 'shop', name, steps: [{ name: 'health', target: { http: { method: 'GET', url: health } } }] },
    });
    expect(made.ok(), `POST /pipelines: ${made.status()} ${await made.text()}`).toBe(true);
    const { id } = (await made.json()) as { id: string };
    const ran = await page.request.post(`${base()}/api/v1/pipelines/${id}/run`, { data: {} });
    expect(ran.ok()).toBe(true);
    for (const width of [1280, 390]) {
      const phone = width === 390;
      await page.setViewportSize({ width, height: phone ? 844 : 860 });
      for (const path of ['/pipelines', '/projects/shop/pipelines']) {
        await page.goto(`${base()}${path}`);
        const row = page.getByRole('list', { name: 'Pipeline list' }).getByRole('listitem').filter({ hasText: name });
        await expect(row.getByRole('link', { name: /^Last run of / })).toBeVisible({ timeout: loadMs(30_000) });
        for (const link of await row.getByRole('link').all()) {
          const box = (await link.boundingBox())!;
          if (phone) expect(box.height, `${path}: link height on a phone`).toBeGreaterThanOrEqual(44);
        }
        await shot(page, info, `vm1253-${path === '/pipelines' ? 'global' : 'project'}-${width}`);
      }
      // A click on the row's empty space opens the pipeline.
      const row = page.getByRole('list', { name: 'Pipeline list' }).getByRole('listitem').filter({ hasText: name });
      const box = (await row.boundingBox())!;
      await page.mouse.click(box.x + box.width / 2, box.y + box.height - 4);
      await expect(page).toHaveURL(new RegExp(`/projects/shop/automation/pipelines/${name}$`));
    }
    await page.setViewportSize({ width: 1280, height: 860 });
  });

  await test.step("a project pipeline opened by id on the global route moves to its project's page (VM-1370)", async () => {
    const name = `e2e-by-id-${info.project.name}`;
    const made = await page.request.post(`${base()}/api/v1/pipelines`, {
      data: { project: 'shop', name, steps: [{ name: 'health', target: { http: { method: 'GET', url: health } } }] },
    });
    expect(made.ok(), `POST /pipelines: ${made.status()} ${await made.text()}`).toBe(true);
    const { id } = (await made.json()) as { id: string };
    // Not the global editor (which has no project-only targets and would show a git step as 'SSH host').
    await page.goto(`${base()}/pipelines/${id}`);
    await expect(page).toHaveURL(new RegExp(`/projects/shop/automation/pipelines/${name}$`));
    await page.goto(`${base()}/pipelines/${id}/runs`);
    await expect(page).toHaveURL(new RegExp(`/projects/shop/automation/pipelines/${name}/runs$`));
    await shot(page, info, 'vm1370-by-id');
  });
  await test.step('entity values are links: project, node, rerun-of run, job (VM-2162)', async () => {
    const name = `e2e-links-${info.project.name}`;
    const nodes = (await (await page.request.get(`${base()}/api/v1/nodes`)).json()) as {
      items: { id: string; name: string }[];
    };
    const node = nodes.items[0]!;
    // A node step: the seeded node never connects, so the run fails at once and a rerun of it is allowed.
    const made = await page.request.post(`${base()}/api/v1/pipelines`, {
      data: { project: 'shop', name, steps: [{ name: 'build', target: { node: { node: node.name } }, run: 'true' }] },
    });
    expect(made.ok(), `POST /pipelines: ${made.status()} ${await made.text()}`).toBe(true);
    const { id } = (await made.json()) as { id: string };
    const first = (await (await page.request.post(`${base()}/api/v1/pipelines/${id}/run`, { data: {} })).json()) as {
      id: string;
    };
    const status = async (run: string) =>
      ((await (await page.request.get(`${base()}/api/v1/pipeline-runs/${run}`)).json()) as { status: string }).status;
    // In the master's first 60 s a node step waits for its node to connect before it fails (VM-2261).
    await expect.poll(() => status(first.id), { timeout: loadMs(90_000) }).toMatch(/^(failed|succeeded|cancelled)$/);
    const rerun = await page.request.post(`${base()}/api/v1/pipeline-runs/${first.id}/rerun`, { data: {} });
    expect(rerun.ok(), `rerun: ${rerun.status()} ${await rerun.text()}`).toBe(true);
    const second = (await rerun.json()) as { id: string };
    await expect.poll(() => status(second.id), { timeout: loadMs(30_000) }).toMatch(/^(failed|succeeded|cancelled)$/);

    const runPage = `${base()}/projects/shop/automation/pipelines/${name}/runs/${second.id}`;
    const pipelines = `/projects/shop/automation/pipelines/${name}`;
    const links: [string, string | RegExp][] = [
      ['node', `/nodes/${node.id}`],
      ['pipeline', `${pipelines}/runs/${first.id}`],
      ['job', /^\/activity\/jobs\?job=[0-9A-Z]{26}$/],
    ];
    for (const [kind, href] of links) {
      await page.goto(runPage);
      const link = page.locator(`main a[data-entity="${kind}"]`).first();
      await expect(link).toHaveAttribute('href', href, { timeout: loadMs(15_000) });
      const to = (await link.getAttribute('href'))!;
      await link.click();
      await expect(page).toHaveURL(`${base()}${to}`);
    }
    // The global list: a project pipeline's project pill opens its project.
    await page.goto(`${base()}/pipelines`);
    const row = page.getByRole('list', { name: 'Pipeline list' }).getByRole('listitem').filter({ hasText: name });
    const project = row.locator('a[data-entity="project"]');
    await expect(project).toHaveAttribute('href', '/projects/shop');
    await project.click();
    await expect(page).toHaveURL(new RegExp('/projects/shop(/[a-z]+)?$'));
  });

  expect(problems).toEqual([]);
});
