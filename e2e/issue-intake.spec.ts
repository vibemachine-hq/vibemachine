/**
 * Issue intake confirm cards (task VM-1227) end to end, each test against its own fresh master configured with a
 * Gitea — the small HTTP stand-in `packages/master/test/fake-gitea.ts` (issues, comments, close), since this suite
 * runs without Docker. Three issues by people who are not collaborators reach the Inbox as cards (gate
 * `issue_intake`: Create task / Merge into a task… / Decline); the owner answers each from the card: Create makes a
 * backlog task and comments its key on the issue, Merge with the task key in a note links the issue to that task,
 * Decline with a note posts the note on the issue. The Repos page lists what became of each issue. 1280 and 390 px.
 */
import {
  LOAD,
  expect,
  quiet,
  startMaster,
  stopProcess,
  test,
  type Page,
  type TestInfo,
  reservePort,
} from './fixtures.js';
import { spawnSync, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { startFakeGitea, type FakeGitea } from '../packages/master/test/fake-gitea.js';

const SHOTS = process.env.VIBEM_E2E_SHOTS ?? '/var/tmp/VibeMachine-shots/e2e';
const PASSWORD = 'issue-intake-owner-password';
const TOKEN = 'gitea-admin-token-intake-e2e-0123456789';
const root = resolve(import.meta.dirname, '..');

interface Item {
  id: string;
  title: string;
  gate: string | null;
  status: string;
  answer: { option: string | null; text: string | null } | null;
}
interface Link {
  number: number;
  intake: string | null;
  intake_reason: string | null;
  task_ids: string[];
}

let master: ChildProcess | null = null;
let gitea: FakeGitea | null = null;
let releaseGitea = () => {};
let dir = '';
let base = '';

// Its own master: no seeded owner session.
test.use({ storageState: { cookies: [], origins: [] } });
test.describe.configure({ timeout: Math.round(180_000 * LOAD) });

test.beforeEach(async () => {
  const reserved = await reservePort();
  releaseGitea = reserved.release;
  gitea = await startFakeGitea({ token: TOKEN, port: reserved.port });
  dir = mkdtempSync(join(process.env.VIBEM_E2E_TMP ?? tmpdir(), 'vibem-e2e-intake-'));
  const env = {
    ...process.env,
    VIBEM_DATA_DIR: dir,
    VIBEM_ROLE: 'master',
    VIBEM_SCHEDULER: '0',
    VIBEM_LOG_LEVEL: 'warn',
    VIBEM_GITEA_URL: gitea.url,
  };
  // reset-password needs the database: a first start creates it.
  const init = await startMaster(env);
  await stopProcess(init.proc);
  const reset = spawnSync(process.execPath, [join(root, 'packages/master/dist/main.js'), 'reset-password'], {
    env,
    input: `${PASSWORD}\n`,
    encoding: 'utf8',
  });
  if (reset.status !== 0) throw new Error(`reset-password failed: ${reset.stderr}`);
  const started = await startMaster(env);
  master = started.proc;
  base = started.base;
});

test.afterEach(async () => {
  if (master) await stopProcess(master);
  master = null;
  await gitea?.close();
  gitea = null;
  releaseGitea();
  rmSync(dir, { recursive: true, force: true });
});

async function api<T>(page: Page, method: 'GET' | 'POST' | 'PATCH', path: string, data?: object): Promise<T> {
  const res = await page.request.fetch(`${base}/api/v1${path}`, { method, ...(data ? { data } : {}) });
  expect(res.ok(), `${method} ${path}: ${res.status()} ${await res.text()}`).toBe(true);
  return (await res.json()) as T;
}

async function shot(page: Page, info: TestInfo, name: string): Promise<void> {
  await quiet(page);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  expect(overflow, `${name}: horizontal scrolling`).toBe(false);
  const text = await page.locator('body').innerText();
  expect(text, `${name}: raw placeholder`).not.toMatch(/\bundefined\b|\bNaN\b|\[object Object\]/);
  const shots = join(SHOTS, info.project.name);
  mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: join(shots, `${name}.png`), fullPage: true });
}

test(
  'inbox: issue intake cards create, merge and decline issues; repos lists the outcome (VM-1227)',
  { tag: '@both' },
  async ({ page }, info) => {
    const problems: string[] = [];
    page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
    page.on('response', (r) => {
      if (r.status() >= 500) problems.push(`HTTP ${r.status()} ${r.url()}`);
    });
    await api(page, 'POST', '/auth/login', { password: PASSWORD });
    await api(page, 'POST', '/secrets', { name: 'GITEA_ADMIN_TOKEN', value: TOKEN });
    const project = await api<{ id: string; slug: string }>(page, 'POST', '/projects', {
      name: 'Intake',
      repos: [{ name: 'app' }],
    });
    expect(gitea!.repos.has('intake-app')).toBe(true);
    await api(page, 'PATCH', `/projects/${project.slug}/repos/app`, { issue_sync: true });
    const target = await api<{ id: string; key: string }>(page, 'POST', `/projects/${project.slug}/tasks`, {
      title: 'Theme switcher in the settings',
      allow_duplicate: true,
    });
    const csv = gitea!.addIssue('intake-app', {
      title: 'Export the report to CSV',
      body: 'The monthly report should download as **CSV** too.',
      author: 'stranger',
      labels: ['enhancement'],
    });
    const night = gitea!.addIssue('intake-app', { title: 'Night colours for the app', author: 'visitor' });
    const spam = gitea!.addIssue('intake-app', {
      title: 'Купіть підписників — найкраща ціна',
      body: 'Реклама',
      author: 'spammer',
    });
    const report = await api<{ issues_pending: number; tasks_created: number; errors: string[] }>(
      page,
      'POST',
      `/projects/${project.slug}/git/sync`,
    );
    expect(report).toMatchObject({ issues_pending: 3, tasks_created: 0, errors: [] });
    const items = (await api<{ items: Item[] }>(page, 'GET', `/inbox?project=${project.id}&type=approval`)).items;
    const cardOf = (n: number) => items.find((i) => i.gate === 'issue_intake' && i.title.startsWith(`Issue #${n} `))!;
    const [csvCard, nightCard, spamCard] = [cardOf(csv.number), cardOf(night.number), cardOf(spam.number)];
    for (const c of [csvCard, nightCard, spamCard]) expect(c, 'one card per issue').toBeTruthy();

    await page.goto(`${base}/inbox?project=${project.slug}`);
    const card = (id: string) => page.locator(`#inbox-item-${id}`);
    const first = card(csvCard.id);
    await expect(first).toContainText('Export the report to CSV');
    await expect(first.locator('[data-answer-key="create"]')).toContainText('Create task');
    await expect(first.locator('[data-answer-key="merge"]')).toContainText('Merge into a task…');
    await expect(first.locator('[data-answer-key="decline"]')).toContainText('Decline');
    await expect(card(spamCard.id)).toContainText('Купіть підписників');
    await shot(page, info, 'vm1227-intake-cards');

    // Create: one click; after the undo window the master makes the task and comments its key on the issue.
    await first.locator('[data-answer-key="create"]').click();
    await expect(card(csvCard.id).getByTestId('answered-row')).toContainText('Create task');
    const links = async () =>
      (await api<{ items: Link[] }>(page, 'GET', `/projects/${project.slug}/git-links?filter[kind]=issue`)).items;
    const linkOf = async (n: number) => (await links()).find((l) => l.number === n);
    await expect.poll(async () => (await linkOf(csv.number))?.intake, { timeout: 20_000 * LOAD }).toBe('task');
    const created = await api<{ key: string; status: string; title: string }>(
      page,
      'GET',
      `/tasks/${(await linkOf(csv.number))!.task_ids[0]}`,
    );
    expect(created).toMatchObject({ title: 'Export the report to CSV', status: 'backlog' });
    await expect
      .poll(() => csv.comments.map((c) => c.body).join('\n'), { timeout: 10_000 * LOAD })
      .toContain(`Tracked in VibeMachine as ${created.key}.`);

    // Merge into a task…: the key goes in the note.
    const second = card(nightCard.id);
    await second.getByRole('button', { name: 'Add note' }).click();
    await second.getByPlaceholder('A note to send with your answer…').fill(`Same as ${target.key}`);
    await shot(page, info, 'vm1227-intake-merge-note');
    await second.locator('[data-answer-key="merge"]').click();
    await expect.poll(async () => (await linkOf(night.number))?.intake, { timeout: 20_000 * LOAD }).toBe('merged');
    expect((await linkOf(night.number))!.task_ids).toEqual([target.id]);
    await expect
      .poll(() => night.comments.map((c) => c.body).join('\n'), { timeout: 10_000 * LOAD })
      .toContain(`Tracked in VibeMachine as ${target.key}.`);

    // Decline with a note: no task, the note is posted on the issue, which stays open.
    const third = card(spamCard.id);
    await third.getByRole('button', { name: 'Add note' }).click();
    await third.getByPlaceholder('A note to send with your answer…').fill('Not for this project, sorry.');
    await third.locator('[data-answer-key="decline"]').click();
    await expect.poll(async () => (await linkOf(spam.number))?.intake, { timeout: 20_000 * LOAD }).toBe('declined');
    await expect
      .poll(() => spam.comments.map((c) => c.body).join('\n'), { timeout: 10_000 * LOAD })
      .toContain('Not for this project, sorry.');
    expect(spam.state).toBe('open');
    const tasks = await api<{ items: { title: string }[] }>(page, 'GET', `/projects/${project.slug}/tasks`);
    expect(tasks.items.map((t) => t.title).sort()).toEqual([
      'Export the report to CSV',
      'Theme switcher in the settings',
    ]);
    await shot(page, info, 'vm1227-intake-answered');

    // The Repos page's review list: the merged and declined issues say so, the created one shows its task.
    await page.goto(`${base}/projects/${project.slug}/repos`);
    const rows = page.getByTestId('git-link');
    await expect(rows.filter({ hasText: 'Night colours for the app' }).getByTestId('issue-intake')).toContainText(
      'merged into a task',
    );
    await expect(rows.filter({ hasText: 'Купіть підписників' }).getByTestId('issue-intake')).toContainText('declined');
    await expect(rows.filter({ hasText: 'Export the report to CSV' })).toContainText(created.key);
    await shot(page, info, 'vm1227-intake-repos');

    // The stranger's task is marked untrusted in the drawer, with its source and no approval yet (VM-844).
    await page.goto(`${base}/projects/${project.slug}/board?task=${created.key}`);
    if (info.project.name === 'phone') {
      // Phones fold the fields into 'All fields' (VM-1630): a closed fold hides the source link (VM-1652).
      const drawer = page.getByRole('complementary', { name: 'Task details' });
      await drawer.locator('details[data-fold="All fields"] > summary').click();
    }
    const trust = page.getByTestId('task-untrusted');
    await expect(trust).toContainText('untrusted');
    await expect(trust).toContainText('needs approval');
    await expect(trust.getByRole('link')).toContainText(`/issues/${csv.number}`);
    await shot(page, info, 'vm844-untrusted-drawer');
    expect(problems).toEqual([]);
  },
);
