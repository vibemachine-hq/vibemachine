/**
 * First run (VM-1433 merged the old setup and fresh-install specs into one flow test):
 * - the setup wizard (task 379) against its own fresh master (no owner password yet; one per viewport project, since
 *   setup succeeds only once): a wrong setup code returns to step 1, the right one plus a password and the "Minimal"
 *   tools preset finish setup, sign in and store `tools.preinstall`; the guided steps (VM-1657) add an API-key account
 *   and a first project with its sample task, and the dashboard checklist starts the first run (answered by a stand-in
 *   run: this master has no node). Screenshots of every step.
 * - the first self-test of a fresh install (VM-415, desktop only) against another empty master whose start-up
 *   self-test runs at once (`VIBEM_DOCTOR_DELAY_S=0`): Activity, the Dashboard and Settings › Diagnostics call it
 *   "first start" (not an upgrade), count warnings with correct plurals, say "no lag" for the outbox and show no raw
 *   ISO timestamps.
 */
import { LOAD, expect, loadMs, quiet, test, startMaster, stopProcess, type Page, type TestInfo } from './fixtures.js';
import { spawnSync, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SHOTS = process.env.VIBEM_E2E_SHOTS ?? '/var/tmp/VibeMachine-shots/e2e';
const CODE = 'K7QM-2RXV-9TNA-H4PE';
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const FRESH_PASSWORD = 'fresh-selftest-e2e-password';

let master: ChildProcess | null = null;
let dir = '';
let base = '';

test.use({ storageState: { cookies: [], origins: [] } });
// Starting a fresh master and hashing the new password take longer while other workers load the CPUs (VM-530).
test.describe.configure({ timeout: Math.round(150_000 * LOAD) }); // stretched by the load like the default (VM-1202)

test.beforeAll(async () => {
  dir = mkdtempSync(join(process.env.VIBEM_E2E_TMP ?? tmpdir(), 'vibem-e2e-setup-'));
  // Its own master on a free, claimed test port (fixtures.ts).
  const started = await startMaster({
    ...process.env,
    VIBEM_DATA_DIR: dir,
    VIBEM_ROLE: 'master',
    VIBEM_SCHEDULER: '0',
    VIBEM_LOG_LEVEL: 'warn',
    VIBEM_SETUP_CODE: CODE,
    // No trusted network: the browser must sign in through setup like a remote owner.
    VIBEM_TRUSTED_CIDRS: '',
  });
  master = started.proc;
  base = started.base;
});

test.afterAll(async () => {
  if (master && master.exitCode === null) {
    master.kill('SIGTERM');
    await new Promise((r) => master!.once('exit', r));
  }
  rmSync(dir, { recursive: true, force: true });
});

test('setup: first-run wizard', { tag: ['@smoke', '@both'] }, async ({ page }, info) => {
  await test.step('setup wizard: code → password → tools → git provider', () => wizard(page, info));
  if (info.project.name === 'phone') return;
  await test.step('fresh install: first self-test reads "first start" on Activity, Dashboard and Diagnostics (VM-415)', () =>
    freshSelfTest(page, info));
});

async function wizard(page: Page, info: TestInfo): Promise<void> {
  const shots = join(SHOTS, info.project.name);
  mkdirSync(shots, { recursive: true });
  const problems: string[] = [];
  page.on('pageerror', (e) => problems.push(e.message));
  const shot = async (name: string) => {
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    expect(overflow, `${name}: horizontal scrolling`).toBe(false);
    await page.screenshot({ path: join(shots, `${name}.png`), fullPage: true });
  };
  // One command for the master's install kind (VM-622, VM-1857): this master is a compose install; the native journal
  // command is checked with `install_kind` answered as native. No word of a command is split across lines.
  const kinds = [
    { kind: 'compose', label: 'Docker Compose log command', other: 'Native install log command' },
    { kind: 'native', label: 'Native install log command', other: 'Docker Compose log command' },
  ] as const;
  for (const { kind, label, other } of kinds) {
    if (kind === 'native') {
      await page.route('**/api/v1/auth/setup', async (route) => {
        if (route.request().method() !== 'GET') return route.fallback();
        const res = await route.fetch();
        await route.fulfill({ response: res, json: { ...(await res.json()), install_kind: 'native' } });
      });
    }
    await page.goto(base);
    await expect(page.getByRole('heading', { name: 'Enter the setup code' })).toBeVisible();
    const block = page.getByLabel(label, { exact: true });
    await expect(block).toContainText("grep 'Setup code:'");
    await expect(page.getByLabel(other, { exact: true })).toHaveCount(0);
    const split = await block.evaluate((pre) => {
      const node = pre.firstChild!;
      const text = node.textContent ?? '';
      const words: string[] = [];
      for (const m of text.matchAll(/\S+/g)) {
        const r = document.createRange();
        r.setStart(node, m.index);
        r.setEnd(node, m.index + m[0].length);
        const tops = new Set([...r.getClientRects()].map((x) => Math.round(x.top)));
        if (tops.size > 1) words.push(m[0]);
      }
      return words;
    });
    expect(split, `${label}: words split across lines`).toEqual([]);
  }
  await page.unroute('**/api/v1/auth/setup');
  await page.goto(base);
  await expect(page.getByRole('heading', { name: 'Enter the setup code' })).toBeVisible();
  await shot('setup-1-code');
  const cont = page.getByRole('button', { name: /^Continue|^Finish/ });

  // A wrong code is only checked at the end: the wizard returns to step 1 with the error.
  await page.getByRole('textbox', { name: 'Setup code' }).fill('AAAA-BBBB-CCCC-DDDD');
  await cont.click();
  await page.getByLabel('Password', { exact: true }).fill('correct horse battery');
  await page.getByLabel('Repeat password').fill('correct horse battery');
  await shot('setup-2-password');
  await cont.click();
  await expect(page.getByRole('heading', { name: /Which tools/ })).toBeVisible();
  await expect(page.getByRole('radio', { name: 'Recommended' })).toHaveAttribute('aria-checked', 'true');
  await shot('setup-3-tools');
  await page.getByRole('radio', { name: 'Minimal (agents only)' }).click();
  await expect(page.getByRole('radio', { name: 'Minimal (agents only)' })).toHaveAttribute('aria-checked', 'true');
  await cont.click();
  await expect(page.getByRole('heading', { name: 'Git provider' })).toBeVisible();
  // First-run defaults (VM-1658): the browser's time zone and this address, the scheduler note with its switch.
  const defaults = page.getByRole('group', { name: 'Defaults' });
  await expect(defaults.getByRole('textbox', { name: /Time zone/ })).not.toHaveValue('');
  await expect(defaults.getByRole('textbox', { name: /Address of this UI/ })).toHaveValue(base);
  // This master was started with VIBEM_SCHEDULER=0: the switch starts off, as the master has it.
  const scheduler = defaults.getByRole('switch', { name: 'Scheduler' });
  await expect(scheduler).not.toBeChecked();
  await scheduler.check();
  await expect(page.getByTestId('setup-scheduler-note')).toContainText('runs start on their own');
  await scheduler.uncheck();
  await expect(page.getByTestId('setup-scheduler-note')).toContainText('only when you press Run now');
  await shot('setup-4-git');
  await cont.click();
  await expect(page.getByText('Wrong setup code: copy it from the master log.')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Enter the setup code' })).toBeVisible();
  await shot('setup-1-wrong-code');

  // The right code: password and tools are kept, setup finishes and signs in.
  await page.getByRole('textbox', { name: 'Setup code' }).fill(CODE.toLowerCase());
  // One step at a time (VM-1202): a click while the next step still renders could land on the same step twice.
  await cont.click();
  await expect(page.getByLabel('Repeat password')).toHaveValue('correct horse battery');
  await cont.click();
  await expect(page.getByRole('radio', { name: 'Minimal (agents only)' })).toHaveAttribute('aria-checked', 'true');
  await cont.click();
  await expect(page.getByRole('heading', { name: 'Git provider' })).toBeVisible();
  await cont.click();
  // Signed in, the guided first run follows (VM-1657): step 5 adds an AI account. Hashing the password is slow under
  // load: the budget is stretched like every other timeout (VM-560; an explicit timeout is not).
  await expect(page.getByRole('heading', { name: 'Add an AI account' })).toBeVisible({
    timeout: Math.round(20_000 * LOAD),
  });
  await expect(page.getByText('No account yet.')).toBeVisible();
  await shot('setup-5-account');
  await page.getByRole('button', { name: 'Add an AI account' }).click();
  await page.getByRole('button', { name: /^Anthropic API key/ }).click();
  await page.getByLabel(/^API key/).fill('sk-ant-api03-e2e-guided-first-run-key'); // secret-scan: allow (fake)
  await page.getByRole('button', { name: 'Add account' }).click();
  await expect(page.getByRole('dialog').getByText(/added/)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('list', { name: 'AI accounts' }).getByRole('listitem')).toHaveCount(1);
  await page.getByRole('button', { name: 'Continue — first project' }).click();
  // Step 6: a new project from the generic template with its sample task.
  await expect(page.getByRole('heading', { name: 'First project' })).toBeVisible();
  await page.getByRole('textbox', { name: 'Name' }).fill('First app');
  await expect(page.getByRole('checkbox', { name: /Add a sample first task/ })).toBeChecked();
  await shot('setup-6-project');
  await page.getByRole('button', { name: 'Create project and finish' }).click();
  // The app shell replaces the wizard; the dashboard checklist has account, project and task done.
  await expect(page.getByRole('heading', { name: 'Set up VibeMachine' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Dashboard', level: 1 })).toBeVisible();
  const checklist = page.getByRole('list', { name: 'First run checklist' });
  await expect(page.getByTestId('first-run-progress')).toHaveText('3 of 4 done');
  await expect(checklist.getByRole('listitem')).toHaveCount(4);
  await shot('setup-7-checklist');
  // This master has no node: the start answers with a run as the fake provider would (no provider is called).
  const fakeRun = '01M9NFAKERUN0000000000E2E1';
  await page.route('**/api/v1/projects/*/runs', (route) =>
    route.request().method() === 'POST'
      ? route.fulfill({
          status: 201,
          contentType: 'application/json',
          body: JSON.stringify({ id: fakeRun, status: 'queued' }),
        })
      : route.fallback(),
  );
  await page.getByRole('button', { name: 'Start the first run' }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/first-app/runs/${fakeRun}$`));
  await page.unroute('**/api/v1/projects/*/runs');
  const tasks = await (await page.request.get(`${base}/api/v1/projects/first-app/tasks`)).json();
  expect(tasks.items.map((t: { title: string; status: string }) => [t.title, t.status])).toEqual([
    ['Add a README section', 'ready'],
  ]);
  const me = await (await page.request.get(`${base}/api/v1/auth/me`)).json();
  expect(me).toMatchObject({ setup_required: false, authenticated: true, via: 'session' });
  const config = await (await page.request.get(`${base}/api/v1/config?effective=1`)).json();
  expect(config.effective).toMatchObject({ notifications: { ui_url: base }, cluster: { scheduler: 'off' } });
  expect(config.effective.schedule.timezone).toBeTruthy();
  const catalog = await (await page.request.get(`${base}/api/v1/tools/catalog`)).json();
  expect([...catalog.preinstall].sort()).toEqual(['claude', 'codex']);
  expect((await page.request.get(`${base}/api/v1/auth/setup`)).status()).toBe(409);
  expect(problems).toEqual([]);
}

/** A second empty master (stopped before its first self-test, then given an owner password) and its first self-test. */
async function freshSelfTest(page: Page, info: TestInfo): Promise<void> {
  const freshDir = mkdtempSync(join(process.env.VIBEM_E2E_TMP ?? tmpdir(), 'vibem-e2e-fresh-'));
  let fresh: ChildProcess | null = null;
  try {
    const env = {
      ...process.env,
      VIBEM_DATA_DIR: freshDir,
      VIBEM_ROLE: 'master',
      // The run scheduler stays off; the self-test schedule starts anyway (server.ts).
      VIBEM_SCHEDULER: '0',
      VIBEM_DOCTOR_DELAY_S: '0',
      VIBEM_LOG_LEVEL: 'warn',
      VIBEM_TRUSTED_CIDRS: '',
    };
    // A first start creates the database (stopped before its self-test is due), then the owner password is set.
    const init = await startMaster({ ...env, VIBEM_DOCTOR_DELAY_S: '3600' });
    await stopProcess(init.proc);
    const reset = spawnSync(process.execPath, [join(root, 'packages/master/dist/main.js'), 'reset-password'], {
      env,
      input: `${FRESH_PASSWORD}\n`,
      encoding: 'utf8',
    });
    if (reset.status !== 0) throw new Error(`reset-password failed: ${reset.stderr}`);
    const started = await startMaster(env);
    fresh = started.proc;
    const at = started.base;

    const problems: string[] = [];
    page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
    page.on('response', (r) => {
      if (r.status() >= 500) problems.push(`HTTP ${r.status()} ${r.url()}`);
    });
    const shot = async (name: string) => {
      await quiet(page);
      await expect(page.getByText('Loading…', { exact: true })).toHaveCount(0);
      const overflow = await page.evaluate(() => {
        const els = [document.documentElement, document.getElementById('main')].filter(Boolean) as HTMLElement[];
        return els.some((e) => e.scrollWidth > e.clientWidth + 1);
      });
      expect(overflow, `${name}: horizontal scrolling`).toBe(false);
      const text = await page.locator('body').innerText();
      expect(text, `${name}: raw placeholder`).not.toMatch(/\bundefined\b|\bNaN\b|\[object Object\]/);
      expect(text, `${name}: raw ISO timestamp`).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
      expect(text, `${name}: called an upgrade`).not.toMatch(/upgrade/i);
      expect(text, `${name}: wrong plural`).not.toMatch(/\b1 warnings\b|\b1 events\b/);
      const out = join(SHOTS, info.project.name);
      mkdirSync(out, { recursive: true });
      await page.screenshot({ path: join(out, `${name}.png`), fullPage: true });
      expect(problems, `${name}: errors`).toEqual([]);
    };
    const login = await page.request.post(`${at}/api/v1/auth/login`, { data: { password: FRESH_PASSWORD } });
    expect(login.ok(), 'login').toBe(true);
    // The start-up self-test runs at once (VIBEM_DOCTOR_DELAY_S=0): wait for its report.
    await expect
      .poll(
        async () =>
          ((await (await page.request.get(`${at}/api/v1/doctor`)).json()) as { report: { trigger: string } | null })
            .report?.trigger ?? null,
        { timeout: loadMs(30_000) },
      )
      .toBe('first');

    await page.goto(`${at}/activity`);
    await expect(page.getByText(/self-test \(first start\): 0 failing, \d+ warnings?, \d+ ok/).first()).toBeVisible();
    await shot('vm415-activity');

    await page.goto(`${at}/`);
    await expect(page.getByText(/self-test \(first start\)/).first()).toBeVisible();
    await shot('vm415-dashboard');

    await page.goto(`${at}/settings?section=diagnostics`);
    await expect(page.getByText(/Last self-test .*\(first start, version /)).toBeVisible();
    await expect(page.getByText(/\d+ failing · \d+ warnings? · \d+ ok/).first()).toBeVisible();
    await expect(page.getByText(/valid until \d{1,2} [A-Z][a-z]{2} \d{4}/).first()).toBeVisible();
    const outbox = page.getByText('Event outbox lag', { exact: true });
    if (await outbox.count()) await expect(page.getByText('no lag', { exact: true })).toBeVisible();
    await expect(page.getByText(/largest lag: —/)).toHaveCount(0);
    await shot('vm415-diagnostics');
  } finally {
    if (fresh) await stopProcess(fresh);
    rmSync(freshDir, { recursive: true, force: true });
  }
}
