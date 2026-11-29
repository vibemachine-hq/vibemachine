/**
 * Setup wizard git provider step (task VM-44), each test against its own fresh master (setup succeeds only once):
 * Gitea with a pasted admin token — a wrong token fails the test, the right one passes with capability badges; after
 * Finish the Gitea instance is the default, its token is an auto-created vault secret used by it, and a new project's
 * repo is created on it. The built-in choice and "Decide later" finish too. The Gitea is a small HTTP stand-in
 * (packages/master/test/fake-gitea.ts) since this suite runs without Docker. At 1280 px and 390 px.
 */
import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { startFakeGitea, type FakeGitea } from '../packages/master/test/fake-gitea.js';
import { freeTestPort } from '../packages/master/test/ports.js';

/** The fields of the API answers this spec reads. */
interface GitProviderEntry {
  name: string;
  kind: string;
  url: string | null;
  is_default: boolean;
  token_secret: string | null;
}
interface Secret {
  name: string;
  used_by?: { label: string }[];
}

const root = resolve(import.meta.dirname, '..');
const SHOTS = process.env.VIBEM_E2E_SHOTS ?? '/var/tmp/VibeMachine-shots/e2e';
const CODE = 'K7QM-2RXV-9TNA-H4PE';
const PASSWORD = 'correct horse battery';
const TOKEN = 'gitea-admin-token-wizard-0123456789';

let master: ChildProcess | null = null;
let gitea: FakeGitea | null = null;
let dir = '';
let base = '';

test.use({ storageState: { cookies: [], origins: [] } });

test.beforeEach(async () => {
  gitea = await startFakeGitea({ token: TOKEN });
  dir = mkdtempSync(join(process.env.VIBEM_E2E_TMP ?? tmpdir(), 'vibem-e2e-setup-git-'));
  const port = await freeTestPort();
  base = `http://127.0.0.1:${port}`;
  master = spawn(process.execPath, [join(root, 'packages/master/dist/main.js')], {
    env: {
      ...process.env,
      VIBEM_DATA_DIR: dir,
      VIBEM_ROLE: 'master',
      VIBEM_SCHEDULER: '0',
      VIBEM_LOG_LEVEL: 'warn',
      VIBEM_SETUP_CODE: CODE,
      VIBEM_HOST: '127.0.0.1',
      VIBEM_PORT: String(port),
      VIBEM_TRUSTED_CIDRS: '',
    },
    stdio: 'ignore',
  });
  const deadline = Date.now() + 30_000;
  for (;;) {
    const ok = await fetch(`${base}/api/v1/health`).then(
      (r) => r.ok,
      () => false,
    );
    if (ok) break;
    if (Date.now() > deadline) throw new Error('fresh master did not start');
    await new Promise((r) => setTimeout(r, 300));
  }
});

test.afterEach(async () => {
  if (master && master.exitCode === null) {
    master.kill('SIGTERM');
    await new Promise((r) => master!.once('exit', r));
  }
  master = null;
  await gitea?.close();
  gitea = null;
  rmSync(dir, { recursive: true, force: true });
});

/** Code, password and the default tools: arrives at the git step. */
async function toGitStep(page: Page, info: TestInfo) {
  const shots = join(SHOTS, info.project.name);
  mkdirSync(shots, { recursive: true });
  const shot = async (name: string) => {
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    expect(overflow, `${name}: horizontal scrolling`).toBe(false);
    await page.screenshot({ path: join(shots, `${name}.png`), fullPage: true });
  };
  await page.goto(base);
  const cont = page.getByRole('button', { name: /^Continue|^Finish/ });
  await page.getByRole('textbox', { name: 'Setup code' }).fill(CODE);
  await cont.click();
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByLabel('Repeat password').fill(PASSWORD);
  await cont.click();
  await expect(page.getByRole('heading', { name: /Which tools/ })).toBeVisible();
  await cont.click();
  await expect(page.getByRole('heading', { name: 'Git provider' })).toBeVisible();
  return { cont, shot };
}

async function finish(page: Page, cont: ReturnType<Page['getByRole']>) {
  await expect(cont).toHaveText('Finish setup and sign in');
  await cont.click();
  await expect(page.getByRole('heading', { name: 'Set up VibeMachine' })).toHaveCount(0, { timeout: 10_000 });
  await expect(page.getByRole('heading', { name: 'Dashboard', level: 1 })).toBeVisible();
}

const providers = async (page: Page) =>
  (await (await page.request.get(`${base}/api/v1/git/providers`)).json()).items as GitProviderEntry[];

test('wizard adds Gitea by pasted token: Test passes, it becomes the default, a new project is created there', async ({
  page,
}, info) => {
  const problems: string[] = [];
  page.on('pageerror', (e) => problems.push(e.message));
  const { cont, shot } = await toGitStep(page, info);
  await expect(page.getByRole('radio', { name: /^Built-in git server/ })).toBeChecked();
  await expect(page.getByRole('radio', { name: /^Generic remote host/ })).toBeVisible();
  await expect(page.getByRole('radio', { name: /^Decide later/ })).toBeVisible();
  await shot('setup-git-choices');

  await page.getByRole('radio', { name: /^Gitea/ }).check();
  // Nothing to send yet: Finish waits for the URL and token.
  await expect(cont).toBeDisabled();
  await page.getByRole('textbox', { name: 'Gitea URL' }).fill(gitea!.url);
  await page.getByLabel('Admin token value').fill('not-the-token');
  await page.getByRole('button', { name: 'Test connection' }).click();
  await expect(page.getByRole('alert')).toContainText('Test failed');
  await shot('setup-git-gitea-failed');

  await page.getByLabel('Admin token value').fill(TOKEN);
  await page.getByRole('button', { name: 'Test connection' }).click();
  await expect(page.getByRole('status')).toContainText('Connected · Gitea 1.22.6 · owner vibem-admin');
  await expect(page.getByRole('list', { name: 'Capabilities' })).toContainText('Repo creation');
  await shot('setup-git-gitea-ok');
  await finish(page, cont);

  const name = 'gitea-127-0-0-1';
  const list = await providers(page);
  expect(list.find((p) => p.is_default)).toMatchObject({ name, kind: 'gitea', url: gitea!.url });
  const secrets = (await (await page.request.get(`${base}/api/v1/secrets`)).json()).items as Secret[];
  const secret = secrets.find((s) => s.name === list.find((p) => p.name === name)!.token_secret);
  expect(secret?.used_by?.map((u) => u.label)).toEqual([`git provider ${name}`]);
  expect(JSON.stringify(secrets)).not.toContain(TOKEN);

  const project = await page.request.post(`${base}/api/v1/projects`, {
    data: { slug: 'wizard-demo', name: 'Wizard demo', repos: [{ name: 'app' }] },
  });
  expect(project.status(), await project.text()).toBe(201);
  expect((await project.json()).git_provider).toBe(name);
  expect([...gitea!.repos.keys()].some((r) => r.startsWith('wizard-demo'))).toBe(true);

  // Settings › Git lists it as the default.
  await page.goto(`${base}/settings/git`);
  await expect(page.getByText(name).first()).toBeVisible();
  await shot('setup-git-settings-after');
  expect(problems).toEqual([]);
});

test('the built-in choice finishes setup and stays the default', async ({ page }, info) => {
  const { cont } = await toGitStep(page, info);
  await page.getByRole('radio', { name: /^Built-in git server/ }).check();
  await finish(page, cont);
  expect((await providers(page)).find((p) => p.is_default)?.name).toBe('builtin');
});

test('"Decide later" skips the choice and keeps the deploy-time provider', async ({ page }, info) => {
  const { cont, shot } = await toGitStep(page, info);
  await page.getByRole('radio', { name: /^Gitea/ }).check();
  await page.getByRole('radio', { name: /^Decide later/ }).check();
  await expect(page.getByRole('textbox', { name: 'Gitea URL' })).toHaveCount(0);
  await shot('setup-git-later');
  await finish(page, cont);
  const list = await providers(page);
  expect(list.find((p) => p.is_default)?.name).toBe('builtin');
  expect(list.some((p) => p.kind === 'gitea')).toBe(false);
});
