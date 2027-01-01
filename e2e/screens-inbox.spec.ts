/**
 * The inbox area (VM-1428 split, VM-1434 flows): answers, grouping, agent decisions, health items and design reviews.
 * Each test walks one flow; its parts are the former per-task tests and the former inbox-*.spec.ts flows as steps. A
 * part's routes, viewport and theme are reset when it ends, so the next part starts from the seeded master.
 */
import { expect, loadMs, quiet, test, type Page, type TestInfo } from './fixtures.js';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { watch, settle, check, api, base, type Item } from './helpers.js';

/**
 * Where the inbox's project, status and sort selects, the type chips and Select are: the page on desktops, the Filter
 * and sort sheet on phones (VM-1631), opened when it is not.
 */
async function filtersOf(page: Page, info: TestInfo): Promise<Page | ReturnType<Page['getByRole']>> {
  if (info.project.name !== 'phone') return page;
  const sheet = page.getByRole('dialog', { name: 'Filter and sort' });
  if (!(await sheet.isVisible())) await page.getByRole('button', { name: /^Filter and sort/ }).click();
  await expect(sheet).toBeVisible();
  return sheet;
}

/** Phones: closes the Filter and sort sheet (its scrim covers the page). */
async function closeFilters(page: Page): Promise<void> {
  const sheet = page.getByRole('dialog', { name: 'Filter and sort' });
  if (await sheet.isVisible()) await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
}

/** One part of a flow test: its routes, viewport and theme are reset when it ends. */
async function part(page: Page, title: string, body: () => Promise<void>): Promise<void> {
  const size = page.viewportSize();
  await test.step(title, async () => {
    try {
      await body();
    } finally {
      await page.unrouteAll({ behavior: 'ignoreErrors' });
      if (size) await page.setViewportSize(size);
      await page.evaluate(() => localStorage.removeItem('vm-theme')).catch(() => undefined);
    }
  });
}

test('inbox: one-click answers', { tag: ['@smoke', '@both'] }, async ({ page }, info) => {
  test.setTimeout(240_000);
  await part(
    page,
    'inbox: one-click answers with undo, recommended option, approvals and owner checks on the card (VM-930)',
    async () => {
      // Task VM-930: one-click answers on inbox cards (design VM-928 artboards 03/04). A click on an option answers at once
      // (the card turns into its answered row, a toast offers Undo); the answer is sent after the ~5 s undo window, so Undo
      // restores the card and nothing reaches the master. The recommended option is marked and the auto-answer time is on
      // the card; Approve / Reject and Done / Failed are on the card itself (the "…" options ask for a reason first, VM-931); keys
      // 1-9 pick an option of the focused card on desktop, gated approvals and owner checks need the key twice.
      // At 1280 px and 390 px (projects desktop/phone).
      // Former inbox-answers.spec.ts.
      const SHOTS = process.env.VIBEM_E2E_SHOTS ?? '/var/tmp/VibeMachine-shots/e2e';
      const base = () => process.env.VIBEM_E2E_BASE!;

      async function shot(page: Page, info: TestInfo, name: string, settle = true): Promise<void> {
        // The undo window's progress bar is a 5 s animation: `quiet()` would wait it out (and the answer would be sent).
        if (settle) await quiet(page);
        const overflow = await page.evaluate(() => {
          const els = [document.documentElement, document.getElementById('main')].filter(Boolean) as HTMLElement[];
          return els.some((e) => e.scrollWidth > e.clientWidth + 1);
        });
        expect(overflow, `${name}: horizontal scrolling`).toBe(false);
        const text = await page.locator('body').innerText();
        expect(text, `${name}: raw placeholder`).not.toMatch(/\bundefined\b|\bNaN\b|\[object Object\]/);
        const dir = join(SHOTS, info.project.name);
        mkdirSync(dir, { recursive: true });
        const was = await page.evaluate(() => document.documentElement.className);
        for (const theme of ['dark', 'light'] as const) {
          await page.evaluate((t) => {
            document.documentElement.classList.remove('vm-dark', 'vm-light');
            document.documentElement.classList.add(`vm-${t}`);
          }, theme);
          if (settle) await quiet(page);
          await page.screenshot({ path: join(dir, `${name}-${theme}.png`) });
        }
        await page.evaluate((c) => (document.documentElement.className = c), was);
      }

      type Item = { id: string; status: string; answer: { option: string | null; text: string | null } | null };

      async function post<T>(page: Page, path: string, data?: object): Promise<T> {
        const res = await page.request.post(`${base()}/api/v1${path}`, data ? { data } : {});
        expect(res.ok(), `POST ${path}: ${res.status()} ${await res.text()}`).toBe(true);
        return (await res.json()) as T;
      }
      async function get(page: Page, id: string): Promise<Item> {
        return (await (await page.request.get(`${base()}/api/v1/inbox/${id}`)).json()) as Item;
      }

      const desktop = info.project.name !== 'phone';
      const problems: string[] = [];
      page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
      page.on('response', (r) => {
        if (r.status() >= 400 && r.url().includes('/api/v1/inbox')) problems.push(`HTTP ${r.status()} ${r.url()}`);
      });
      const sent = new Map<string, number>();
      page.on('request', (r) => {
        const m = /\/api\/v1\/inbox\/([^/?]+)\/answer/.exec(r.url());
        if (m && r.method() === 'POST') sent.set(m[1]!, (sent.get(m[1]!) ?? 0) + 1);
      });

      const tag = info.project.name;
      const project = await post<{ id: string; slug: string }>(page, '/projects', { name: `One-click shop ${tag}` });
      const task = await post<{ key: string }>(page, `/projects/${project.slug}/tasks`, {
        title: 'Checkout webhooks',
        allow_duplicate: true,
      });
      const item = (extra: object) => post<Item>(page, '/inbox', { project_id: project.id, ...extra });
      const options = [
        { key: 'a', label: 'Vault secret per environment' },
        { key: 'b', label: 'One shared secret', description: 'simpler, one rotation' },
        { key: 'c', label: 'Ask me at deploy time' },
      ];
      const q = await item({
        type: 'question',
        title: `Which webhook signing secret should checkout use? (${tag})`,
        options,
        default: 'a',
        recommended: 'b',
        auto_resolve_after: 38,
        task_ids: [task.key],
      });
      const approval = await item({
        type: 'approval',
        gate: 'publish',
        title: `Merge the checkout branch? (${tag})`,
        options: [
          { key: 'approve', label: 'Approve' },
          { key: 'reject', label: 'Reject' },
        ],
      });
      const rejected = await item({
        type: 'approval',
        gate: 'publish',
        title: `Publish the beta build? (${tag})`,
        options: [
          { key: 'approve', label: 'Approve' },
          { key: 'reject', label: 'Reject' },
        ],
      });
      const check = await item({
        type: 'owner_task',
        title: `Check the checkout on your phone (${tag})`,
        options: [
          { key: 'done', label: 'Done' },
          { key: 'failed', label: 'Failed' },
        ],
      });

      await page.goto(`${base()}/inbox?project=${project.id}`);
      const card = (title: string) => page.locator('article').filter({ hasText: title });
      const qCard = card('Which webhook signing secret');
      const answer = qCard.getByRole('group', { name: 'Answer' });

      // Recommended option marked, the default's auto-answer time on the card.
      await expect(answer.locator('[data-answer-key]')).toHaveCount(3);
      const rec = qCard.locator('[data-recommended]');
      await expect(rec).toHaveCount(1);
      await expect(rec).toContainText('One shared secret');
      await expect(rec).toContainText(/recommended/i);
      await expect(qCard.getByText('default', { exact: true })).toBeVisible();
      await expect(qCard.getByTestId('auto-answer')).toContainText(/A · auto-answers in 3\d min/);
      await expect(card('Merge the checkout branch').getByTestId('auto-answer')).toHaveText(
        'Approvals never auto-answer',
      );
      await expect(card('Merge the checkout branch').getByRole('button', { name: 'Approve' })).toBeVisible();
      await expect(card('Merge the checkout branch').getByRole('button', { name: 'Reject…' })).toBeVisible();
      await expect(card('Check the checkout on your phone').getByRole('button', { name: 'Done' })).toBeVisible();
      await expect(card('Check the checkout on your phone').getByRole('button', { name: 'Failed…' })).toBeVisible();
      await shot(page, info, 'vm930-inbox-cards');

      // One click answers; Undo within the window restores the card and sends nothing.
      await answer.getByRole('button', { name: /Ask me at deploy time/ }).click();
      const row = page.getByTestId('answered-row').filter({ hasText: 'C · Ask me at deploy time' });
      await expect(row).toBeVisible();
      // The card is in view: its own Undo, no toast over the next question (VM-2760).
      const toast = page.getByTestId('undo-toast');
      await expect(toast).toHaveCount(0);
      // Undo at once: two screenshots here could outlast the 5 s window under load, the answer would go out and the Undo
      // button vanish (VM-1073). The answered state is photographed in the Approve step below, where sending is expected.
      await row.getByRole('button', { name: 'Undo' }).click();
      await expect(row).toHaveCount(0);
      await expect(answer.locator('[data-answer-key]')).toHaveCount(3);

      // Approve with one click: sent after the window (this also proves the undone answer never went out).
      await card('Merge the checkout branch').getByRole('button', { name: 'Approve' }).click();
      await expect(page.getByTestId('answered-row').filter({ hasText: 'Approve' })).toBeVisible();
      await shot(page, info, 'vm930-inbox-answered', false);
      await expect
        .poll(async () => (await get(page, approval.id)).answer?.option, { timeout: loadMs(20_000) })
        .toBe('approve');
      expect(sent.get(q.id) ?? 0, 'the undone answer reached the master').toBe(0);
      expect((await get(page, q.id)).status).toBe('open');
      await expect(card('Merge the checkout branch')).toHaveCount(0);

      // Reject… asks for a reason in the ReasonDialog (VM-931); the reason goes with the answer.
      const rCard = card('Publish the beta build');
      await rCard.getByRole('button', { name: 'Reject…' }).click();
      const dialog = page.getByRole('dialog', { name: /Reject: Publish the beta build/ });
      await expect(dialog).toBeVisible();
      await expect(dialog.getByRole('button', { name: 'Reject', exact: true })).toBeDisabled();
      await dialog.getByRole('textbox').fill('The beta still logs card numbers');
      await dialog.getByRole('button', { name: 'Reject', exact: true }).click();
      await expect(dialog).toHaveCount(0);
      await expect
        .poll(async () => (await get(page, rejected.id)).answer, { timeout: loadMs(20_000) })
        .toMatchObject({ option: 'reject', text: 'The beta still logs card numbers' });

      if (desktop) {
        // Keys on the focused card: 2 picks B, u undoes, 1 picks A and it is sent.
        await qCard.locator('[data-row-link]').first().focus();
        await expect(qCard.locator('[data-answer-index="2"]').getByTestId('option-key')).toContainText('2');
        await page.keyboard.press('2');
        await expect(page.getByTestId('answered-row').filter({ hasText: 'B · One shared secret' })).toBeVisible();
        await page.keyboard.press('u');
        await expect(answer.locator('[data-answer-key]')).toHaveCount(3);
        await qCard.locator('[data-row-link]').first().focus();
        await page.keyboard.press('1');
        await expect(
          page.getByTestId('answered-row').filter({ hasText: 'A · Vault secret per environment' }),
        ).toBeVisible();
        await expect.poll(async () => (await get(page, q.id)).answer?.option, { timeout: loadMs(20_000) }).toBe('a');

        // An owner check by key needs the key twice.
        const cCard = card('Check the checkout on your phone');
        await cCard.locator('[data-row-link]').first().focus();
        await page.keyboard.press('a');
        await expect(cCard.getByText('Press a again to answer')).toBeVisible();
        await page.keyboard.press('a');
        await expect(page.getByTestId('answered-row').filter({ hasText: 'Done' })).toBeVisible();
      } else {
        // Phone: full-width buttons, one tap.
        await answer.getByRole('button', { name: /Vault secret per environment/ }).click();
        await expect.poll(async () => (await get(page, q.id)).answer?.option, { timeout: loadMs(20_000) }).toBe('a');
        await card('Check the checkout on your phone').getByRole('button', { name: 'Done' }).click();
      }
      await expect
        .poll(async () => (await get(page, check.id)).answer?.option, { timeout: loadMs(20_000) })
        .toBe('done');
      expect(problems).toEqual([]);
    },
  );
  await part(
    page,
    'inbox: an owner check shows its steps as a checklist; Failed needs a note, Done answers (VM-139)',
    async () => {
      const w = watch(page);
      const items = await api<{ items: { id: string; type: string }[] }>(page, '/inbox?status=open');
      // Not a system health item: those get a Mute section of their own (VM-145).
      const target = items.items.find((i) => i.type !== 'health')!.id;
      const steps = [
        '1. Run `scripts/gitea-it.sh` on the host — it starts a throwaway Gitea, runs the integration test and removes it again; a very long line that has to wrap on a phone without scrolling sideways',
        '2. Відкрийте http://10.0.1.20:3100 і перевірте, що 日本語 і кирилиця читаються',
        '3. Check that the dashboard shows the new node',
      ].join('\n');
      // The build section the master writes for a check from a running run (VM-276).
      const build = [
        '## How to get this build',
        'Not merged yet: the work is on the run branch, pushed 2026-12-01 18:20 UTC.',
        '- `workspace`: branch `vibem/run-01M8RJ0018YGCE6V72JHRQVAS7` at `0123456789ab` (3 commits)',
        '',
        'Test it without touching your checkout — in your clone of each repo:',
        '```sh',
        'git fetch origin vibem/run-01M8RJ0018YGCE6V72JHRQVAS7 && git worktree add --detach /tmp/sh-14-workspace FETCH_HEAD',
        'cd /tmp/sh-14-workspace   # install, then the steps above; afterwards:',
        'git worktree remove /tmp/sh-14-workspace',
        '```',
      ].join('\n');
      const answers: unknown[] = [];
      // Seeded items have no owner check: present one as `wait-owner` writes it (only the API shape is mocked).
      await page.route(`**/api/v1/inbox/${target}`, async (r) => {
        const res = await r.fetch();
        const item = await res.json();
        return r.fulfill({
          response: res,
          json: {
            ...item,
            type: 'owner_task',
            title: 'Owner check needed: SH-14 Gitea integration on the host',
            context: `## Steps for the owner\n${steps}\n\n## Evidence\n- Verified in: test_machine\n- Reference: artifact 01JDEMOARTIFACT (IT log)\n- Left for the owner: real Pi\n\n## Already verified by run:01JDEMO\nUnit tests and the fixtures e2e.\n\n${build}\n\nAnswer **Done** when it works, or **Failed** with what you saw: the task is verified or goes back to ready with your note.`,
            options: [
              { key: 'done', label: 'Done — it works' },
              { key: 'failed', label: 'Failed' },
            ],
            default_option: null,
            status: 'open',
            answer: null,
          },
        });
      });
      await page.route(`**/api/v1/inbox/${target}/answer`, async (r) => {
        answers.push(r.request().postDataJSON());
        await r.fulfill({ json: { ok: true } });
      });
      await page.goto(`${base()}/inbox?item=${target}`);
      await settle(page);
      const list = page.getByRole('list', { name: 'Steps' });
      await expect(list.getByRole('checkbox')).toHaveCount(3);
      await list.getByRole('checkbox').first().check();
      await expect(page.getByText('1 of 3 checked')).toBeVisible();
      // Run evidence first (VM-1662): where the run checked it and what is left for the owner.
      await expect(page.getByLabel('Run evidence')).toContainText(
        'Tested by the run: in a test machine. Unit tests and the fixtures e2e.',
      );
      await expect(page.getByLabel('Run evidence')).toContainText('Left for you: real Pi');
      await expect(page.getByLabel('Run evidence')).toContainText('01JDEMOARTIFACT');
      await expect(page.getByText('Answer **Done**')).toHaveCount(0);
      const buildBlock = page.getByTestId('owner-check-build');
      await expect(buildBlock).toContainText('Not merged yet: the work is on the run branch');
      await expect(buildBlock.locator('pre')).toContainText(
        'git worktree add --detach /tmp/sh-14-workspace FETCH_HEAD',
      );
      await expect(buildBlock).not.toContainText('```');
      // Inline code is code, never raw backticks — in the build section and the steps (VM-315).
      await expect(buildBlock.locator('code', { hasText: 'vibem/run-01M8RJ0018YGCE6V72JHRQVAS7' })).toBeVisible();
      await expect(buildBlock).not.toContainText('`');
      // The repo line is a list item, not a literal '- ' (VM-637).
      await expect(buildBlock.getByRole('listitem').filter({ hasText: 'workspace' })).toBeVisible();
      await expect(buildBlock).not.toContainText('- workspace');
      await expect(list.locator('code', { hasText: 'scripts/gitea-it.sh' })).toBeVisible();
      await expect(list).not.toContainText('`');
      await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
      await buildBlock.getByRole('button', { name: 'Copy' }).click();
      await expect(buildBlock.getByRole('button', { name: 'Copied' })).toBeVisible();
      await check(page, w, info, 'inbox-owner-check');
      // Failed without a note asks for one; with a note it answers.
      await page.getByRole('button', { name: 'Failed', exact: true }).click();
      await expect(page.getByRole('alert').filter({ hasText: 'Say what failed' })).toBeVisible();
      expect(answers).toEqual([]);
      await page.getByLabel('What you saw (needed for Failed)').fill('step 1: port 3118 busy');
      await page.getByRole('button', { name: 'Failed', exact: true }).click();
      await expect.poll(() => answers).toEqual([{ option: 'failed', text: 'step 1: port 3118 busy' }]);
      await page.getByRole('button', { name: 'Done — it works' }).click();
      await expect.poll(() => answers.length).toBe(2);
      expect(answers[1]).toEqual({ option: 'done', text: 'step 1: port 3118 busy' });
      await expect(page.getByRole('button', { name: 'Discuss', exact: true })).toBeVisible();
      // Refetches after the answers may still be in the mocked handler when the page closes ("Response has been disposed").
      await page.unrouteAll({ behavior: 'ignoreErrors' });
    },
  );
  await part(
    page,
    'inbox: an approval answers with one click on Approve or Reject, with the note typed before; no Answer button (VM-210)',
    async () => {
      const w = watch(page);
      const items = (await api<{ items: { id: string; type: string; title: string }[] }>(page, '/inbox?status=open'))
        .items;
      const approval = items.find((i) => i.title === 'Deploy v1.4 of Shop to production')!;
      // Answers are recorded, not applied: the seeded master stays the same for the other tests.
      const answers: unknown[] = [];
      let release: () => void = () => undefined;
      const held = new Promise<void>((r) => (release = r));
      await page.route(`**/api/v1/inbox/${approval.id}/answer`, async (r) => {
        answers.push(r.request().postDataJSON());
        await held; // keeps the answer pending: the buttons must be disabled meanwhile
        const res = await page.request.get(`${base()}/api/v1/inbox/${approval.id}`);
        await r.fulfill({ json: { ...(await res.json()), status: 'answered' } });
      });
      await page.goto(`${base()}/inbox?item=${approval.id}`);
      await settle(page);
      const detail = page.locator('section:has(> h3:text-is("Options"))');
      await expect(detail.getByTestId('answer-button')).toHaveCount(0);
      await expect(detail.getByText('Approve or Reject sends it with your note.')).toBeVisible();
      await expect(detail.getByText(/Enter sends/)).toHaveCount(0);
      await check(page, w, info, 'inbox-approval-one-click');
      const note = detail.getByPlaceholder('Explain or add constraints…');
      await note.fill('Deploy after 18:00');
      // Enter is a new line here, never an answer without Approve / Reject.
      await note.press('Enter');
      expect(answers).toEqual([]);
      const approve = detail.getByRole('button', { name: /Approve/ });
      await approve.click();
      await expect.poll(() => answers).toEqual([{ option: 'approve', text: 'Deploy after 18:00' }]);
      await expect(approve).toBeDisabled();
      await expect(detail.getByRole('button', { name: /Reject/ })).toBeDisabled();
      await detail.getByRole('button', { name: /Reject/ }).click({ force: true });
      release();
      await page.waitForTimeout(300);
      expect(answers).toHaveLength(1);
      expect(w.problems).toEqual([]);
    },
  );
});

test('inbox: negative answers with reason', { tag: ['@smoke', '@both'] }, async ({ page }, info) => {
  test.setTimeout(420_000);
  await part(
    page,
    'inbox: one-click answers with a note, keys and the Failed reason of an owner check (VM-930)',
    async () => {
      // Task VM-930 (kept beside inbox-answers.spec.ts by the VM-1045 merge: Add note, keys on a second question, the
      // owner check's Failed… reason): one-click answers on inbox cards. A click on an option answers at once (the card turns into an
      // answered row with Undo, a toast with Undo) and the answer is sent after the ~5 s undo window; Undo restores the card
      // and nothing reaches the master. The recommended option (★) and the default badge, the auto-answer time, Approve /
      // Reject… and Done / Failed… sit on the card; "Add note" goes with the next click; keys 1–9 / a / u on desktop.
      // Former inbox-answers-note.spec.ts.
      const SHOTS = process.env.VIBEM_E2E_SHOTS ?? '/var/tmp/VibeMachine-shots/e2e';
      const base = () => process.env.VIBEM_E2E_BASE!;

      async function shot(page: Page, info: TestInfo, name: string, settle = true): Promise<void> {
        // The undo window's progress bar is a 5 s animation: `quiet()` would wait it out (and the answer would be sent).
        if (settle) await quiet(page);
        const overflow = await page.evaluate(() => {
          const els = [document.documentElement, document.getElementById('main')].filter(Boolean) as HTMLElement[];
          return els.some((e) => e.scrollWidth > e.clientWidth + 1);
        });
        expect(overflow, `${name}: horizontal scrolling`).toBe(false);
        const text = await page.locator('body').innerText();
        expect(text, `${name}: raw placeholder`).not.toMatch(/\bundefined\b|\bNaN\b|\[object Object\]/);
        const dir = join(SHOTS, info.project.name);
        mkdirSync(dir, { recursive: true });
        const was = await page.evaluate(() => document.documentElement.className);
        for (const theme of ['dark', 'light'] as const) {
          await page.evaluate((t) => {
            document.documentElement.classList.remove('vm-dark', 'vm-light');
            document.documentElement.classList.add(`vm-${t}`);
          }, theme);
          await page.screenshot({ path: join(dir, `${name}-${theme}.png`) });
        }
        await page.evaluate((c) => (document.documentElement.className = c), was);
      }

      type Item = {
        id: string;
        status: string;
        answer: { option: string | null; text: string | null } | null;
      };

      async function post<T>(page: Page, path: string, data?: object): Promise<T> {
        const res = await page.request.post(`${base()}/api/v1${path}`, data ? { data } : {});
        expect(res.ok(), `POST ${path}: ${res.status()} ${await res.text()}`).toBe(true);
        return (await res.json()) as T;
      }
      async function get(page: Page, id: string): Promise<Item> {
        return (await (await page.request.get(`${base()}/api/v1/inbox/${id}`)).json()) as Item;
      }
      /** The answer reaches the master only after the undo window. */
      async function answeredWith(page: Page, id: string, option: string): Promise<Item> {
        await expect
          .poll(async () => (await get(page, id)).answer?.option ?? null, { timeout: loadMs(20_000) })
          .toBe(option);
        return get(page, id);
      }

      const problems: string[] = [];
      page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
      page.on('response', (r) => {
        if (r.status() >= 400 && r.url().includes('/api/v1/inbox')) problems.push(`HTTP ${r.status()} ${r.url()}`);
      });
      const tag = info.project.name;
      const desktop = tag === 'desktop';
      const shop = await post<{ id: string; slug: string }>(page, '/projects', { name: `Answers shop ${tag}` });
      const task = await post<{ key: string }>(page, `/projects/${shop.slug}/tasks`, {
        title: 'Checkout: webhooks',
        allow_duplicate: true,
      });
      const ask = (title: string, extra: object = {}) =>
        post<Item>(page, '/inbox', { project_id: shop.id, type: 'question', title, task_ids: [task.key], ...extra });
      const secret = await ask(`Which webhook signing secret should checkout use? (${tag})`, {
        context: 'The run needs a signing secret to finish `webhooks/stripe.ts`.',
        options: [
          { key: 'a', label: 'Vault secret per environment' },
          { key: 'b', label: 'One shared secret', description: 'simpler, one value for dev and prod' },
          { key: 'c', label: 'Ask me at deploy time' },
        ],
        default: 'a',
        recommended: 'b',
        auto_resolve_after: 38,
        urgency: 'urgent',
        blocking: true,
      });
      const retries = await ask(`Retry failed deliveries with backoff? (${tag})`, {
        options: [
          { key: 'a', label: 'Exponential backoff' },
          { key: 'b', label: 'Fixed interval' },
        ],
        default: 'a',
      });
      const deploy = await post<Item>(page, '/inbox', {
        project_id: shop.id,
        type: 'approval',
        title: `Release checkout 2.4 (${tag})`,
        gate: 'publish',
        options: [
          { key: 'approve', label: 'Approve' },
          { key: 'reject', label: 'Reject' },
        ],
      });
      const check = await post<Item>(page, '/inbox', {
        project_id: shop.id,
        type: 'owner_task',
        title: `Owner check: pay on a real phone (${tag})`,
        context: '## Steps for the owner\n1. Open the checkout on a phone\n2. Pay with the test card',
        options: [
          { key: 'done', label: 'Done — it works' },
          { key: 'failed', label: 'Failed' },
        ],
      });

      await page.goto(`${base()}/inbox?project=${shop.slug}`);
      const card = (id: string) => page.locator(`#inbox-item-${id}`);
      const first = card(secret.id);
      // The recommendation (B) carries the star; the default (A) its badge; the auto-answer time in the foot.
      const rec = first.locator('[data-recommended]');
      await expect(rec).toHaveCount(1);
      await expect(rec).toContainText('One shared secret');
      await expect(rec).toContainText(/Recommended/i);
      await expect(first.locator('[data-answer-key="a"]')).toContainText(/default/i);
      await expect(first.getByTestId('auto-answer')).toContainText(/A · auto-answers in 3\d min/);
      await expect(card(retries.id).getByTestId('auto-answer')).toContainText(/A · auto-answers in \d+ d/);
      // Approve / Reject… and Done / Failed… are on the cards.
      await expect(card(deploy.id).getByRole('button', { name: 'Approve' })).toBeVisible();
      await expect(card(deploy.id).getByRole('button', { name: 'Reject…' })).toBeVisible();
      await expect(card(deploy.id).getByTestId('auto-answer')).toContainText('Approvals never auto-answer');
      await expect(card(check.id).getByRole('button', { name: /Done — it works/ })).toBeVisible();
      await expect(card(check.id).getByRole('button', { name: 'Failed…' })).toBeVisible();
      await shot(page, info, 'vm930-note-cards');

      // One click answers; Undo in the row within the window restores the card; nothing was sent.
      await first.locator('[data-answer-key="a"]').click();
      const row = card(secret.id).getByTestId('answered-row');
      await expect(row).toContainText('Answered A · Vault secret per environment');
      await shot(page, info, 'vm930-note-answered-undo', false);
      await row.getByRole('button', { name: 'Undo' }).click();
      await expect(row).toHaveCount(0);
      await expect(first.locator('[data-answer-key="a"]')).toBeVisible();
      await page.waitForTimeout(6_000); // past the undo window: the undone answer must not have been sent
      expect((await get(page, secret.id)).status).toBe('open');

      // Add note goes with the next click; the answer is sent after the window and the card leaves the open list.
      await first.getByRole('button', { name: 'Add note' }).click();
      await first.getByPlaceholder('A note to send with your answer…').fill('Rotate it every quarter');
      await shot(page, info, 'vm930-note-add-note');
      await first.locator('[data-answer-key="b"]').click();
      await expect(card(secret.id).getByTestId('answered-row')).toContainText('Answered B · One shared secret');
      const answered = await answeredWith(page, secret.id, 'b');
      expect(answered.answer?.text).toBe('Rotate it every quarter');
      await expect(card(secret.id)).toHaveCount(0, { timeout: loadMs(15_000) });

      // Approve: one click from the list.
      await card(deploy.id).getByRole('button', { name: 'Approve' }).click();
      await expect(card(deploy.id).getByTestId('answered-row')).toContainText('Answered Approve');
      await answeredWith(page, deploy.id, 'approve');

      // Failed… asks what was seen first in the ReasonDialog (VM-931), then answers with that reason.
      await card(check.id).getByRole('button', { name: 'Failed…' }).click();
      const reason = page.getByRole('dialog', { name: /Failed: Owner check: pay on a real phone/ });
      await expect(reason).toBeVisible();
      await expect(reason.getByRole('button', { name: 'Send as failed' })).toBeDisabled();
      await reason.getByRole('textbox').fill('Step 2 showed "card declined" on the test card');
      await shot(page, info, 'vm930-note-failed-reason');
      await reason.getByRole('button', { name: 'Send as failed' }).click();
      await expect(reason).toHaveCount(0);
      const failed = await answeredWith(page, check.id, 'failed');
      expect(failed.answer?.text).toContain('card declined');

      if (desktop) {
        // Keys on the focused card: numbers show on its options; 2 picks B, u undoes, 1 picks A.
        const keyed = card(retries.id);
        await keyed.locator('[data-row-link]').focus();
        await expect(keyed.locator('[data-answer-key="b"]')).toContainText('2');
        await shot(page, info, 'vm930-note-keyboard-focus');
        await page.keyboard.press('2');
        await expect(card(retries.id).getByTestId('answered-row')).toContainText('Answered B · Fixed interval');
        await page.keyboard.press('u');
        await expect(card(retries.id).locator('[data-answer-key="a"]')).toBeVisible();
        await card(retries.id).locator('[data-row-link]').focus();
        await page.keyboard.press('1');
        await answeredWith(page, retries.id, 'a');

        // An owner check by keyboard needs `a` twice.
        const second = await post<Item>(page, '/inbox', {
          project_id: shop.id,
          type: 'owner_task',
          title: `Owner check: rotate the phone (${tag})`,
          options: [
            { key: 'done', label: 'Done — it works' },
            { key: 'failed', label: 'Failed' },
          ],
        });
        await expect(card(second.id)).toBeVisible({ timeout: loadMs(15_000) });
        await card(second.id).locator('[data-row-link]').focus();
        await page.keyboard.press('a');
        await expect(card(second.id)).toContainText('Press a again to answer');
        await page.keyboard.press('a');
        await expect(card(second.id).getByTestId('answered-row')).toContainText('Answered Done — it works');
        await answeredWith(page, second.id, 'done');
      } else {
        // Phone: the option buttons are full width and 44 px tall.
        const b = card(retries.id).locator('[data-answer-key="a"]');
        const box = (await b.boundingBox())!;
        expect(box.height).toBeGreaterThanOrEqual(44);
        expect(box.width).toBeGreaterThan(300);
      }
      expect(problems).toEqual([]);
    },
  );
  await part(
    page,
    'inbox: negative answers ask for a reason in a dialog; it lands in the thread and on the task (VM-931)',
    async () => {
      // Task VM-931: negative options (Failed…, Declined…, Reject…) open the ReasonDialog (a bottom sheet on phones) and
      // cannot be sent without a reason of at least 20 characters; quick reasons fill the field, owner checks take
      // screenshots (they go to the linked task), "Where it goes" names the thread and the task. The reason lands in the
      // item's thread and as a note on the linked task. From the list card and from the expanded card. At 1280 px and
      // 390 px (projects desktop/phone).
      // Former inbox-reasons.spec.ts.
      const SHOTS = process.env.VIBEM_E2E_SHOTS ?? '/var/tmp/VibeMachine-shots/e2e';
      const base = () => process.env.VIBEM_E2E_BASE!;
      // An 8×8 PNG: enough for the screenshot tray.
      const PNG = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP438CAFWEXHbQSAKmzX8FBxi1QAAAAAElFTkSuQmCC',
        'base64',
      );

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
        const was = await page.evaluate(() => document.documentElement.className);
        for (const theme of ['dark', 'light'] as const) {
          await page.evaluate((t) => {
            document.documentElement.classList.remove('vm-dark', 'vm-light');
            document.documentElement.classList.add(`vm-${t}`);
          }, theme);
          await quiet(page);
          await page.screenshot({ path: join(dir, `${name}-${theme}.png`) });
        }
        await page.evaluate((c) => (document.documentElement.className = c), was);
      }

      type Item = {
        id: string;
        status: string;
        answer: { option: string | null; text: string | null } | null;
        thread: { by: string; text: string }[];
      };

      async function post<T>(page: Page, path: string, data?: object): Promise<T> {
        const res = await page.request.post(`${base()}/api/v1${path}`, data ? { data } : {});
        expect(res.ok(), `POST ${path}: ${res.status()} ${await res.text()}`).toBe(true);
        return (await res.json()) as T;
      }
      async function get<T = Item>(page: Page, path: string): Promise<T> {
        return (await (await page.request.get(`${base()}/api/v1${path}`)).json()) as T;
      }

      const problems: string[] = [];
      page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
      page.on('response', (r) => {
        if (r.status() >= 400 && r.url().includes('/api/v1/inbox')) problems.push(`HTTP ${r.status()} ${r.url()}`);
      });
      const tag = info.project.name;
      const project = await post<{ id: string; slug: string }>(page, '/projects', { name: `Reasons shop ${tag}` });
      const mobile = await post<{ key: string }>(page, `/projects/${project.slug}/tasks`, {
        title: 'Mobile checkout layout',
        allow_duplicate: true,
      });
      const webhooks = await post<{ key: string }>(page, `/projects/${project.slug}/tasks`, {
        title: 'Stripe webhooks',
        allow_duplicate: true,
      });
      const item = (extra: object) => post<Item>(page, '/inbox', { project_id: project.id, ...extra });
      const check = await item({
        type: 'owner_task',
        title: `Check the checkout on a real phone (${tag})`,
        options: [
          { key: 'done', label: 'Done — it works' },
          { key: 'failed', label: 'Failed' },
        ],
        task_ids: [mobile.key],
      });
      const request = await item({
        type: 'question',
        title: `Cancel SH-180? It duplicates the webhooks task (${tag})`,
        options: [
          { key: 'done', label: 'Done' },
          { key: 'declined', label: 'Declined' },
        ],
        task_ids: [webhooks.key],
      });
      const deploy = await item({
        type: 'approval',
        gate: 'publish',
        title: `Deploy shop 2.4.0 to prod (${tag})`,
        options: [
          { key: 'approve', label: 'Approve' },
          { key: 'reject', label: 'Reject' },
        ],
        task_ids: [webhooks.key],
      });

      await page.goto(`${base()}/inbox?project=${project.id}`);
      const card = (title: string) => page.locator('article').filter({ hasText: title });

      // Failed… opens the dialog: required reason, nothing sent without one.
      await card('Check the checkout on a real phone').getByRole('button', { name: 'Failed…' }).click();
      const dialog = page.getByRole('dialog', { name: /Failed: Check the checkout on a real phone/ });
      await expect(dialog).toBeVisible();
      await expect(dialog).toContainText(`Owner check · ${mobile.key} Mobile checkout layout`);
      await expect(dialog).toContainText('What you saw (required)');
      await expect(dialog.getByTestId('reason-count')).toHaveText('0 of at least 20 characters');
      const send = dialog.getByRole('button', { name: 'Send as failed' });
      await expect(send).toBeDisabled();
      await expect(dialog.getByTestId('reason-where')).toContainText(`a note on ${mobile.key}`);
      await shot(page, info, 'vm931-reason-empty');
      await dialog.getByRole('textbox').fill('Cart empty');
      await send.click();
      await expect(dialog.getByRole('alert')).toHaveText(
        'Say a bit more — at least 20 characters, so the run can act on it.',
      );
      await expect(dialog.getByTestId('reason-count')).toHaveText('10 of at least 20 characters');
      await shot(page, info, 'vm931-reason-short');
      // Esc asks before it drops the typed reason (VM-2585); discarded: still open, nothing sent.
      await page.keyboard.press('Escape');
      await page
        .getByRole('dialog', { name: 'Discard the reason?' })
        .getByRole('button', { name: 'Discard', exact: true })
        .click();
      await expect(dialog).toHaveCount(0);
      expect((await get(page, `/inbox/${check.id}`)).status).toBe('open');

      // Again, with a full reason and a screenshot; Ctrl+Enter sends.
      await card('Check the checkout on a real phone').getByRole('button', { name: 'Failed…' }).click();
      await expect(dialog).toBeVisible();
      const why = 'Step 3: rotating the phone closes the payment sheet and empties the cart';
      await dialog.getByRole('textbox').fill(why);
      await dialog
        .getByTestId('attach-photos')
        .setInputFiles({ name: 'phone-1.png', mimeType: 'image/png', buffer: PNG });
      await expect(dialog.getByTestId('attachment-thumb')).toHaveCount(1);
      await expect(dialog.getByTestId('reason-count')).toHaveText(`${why.length} chars`);
      await expect(dialog.getByTestId('reason-where')).toContainText('the screenshots go to the task');
      await shot(page, info, 'vm931-reason-failed');
      await dialog.getByRole('textbox').press('Control+Enter');
      await expect(dialog).toHaveCount(0);
      await expect(page.getByTestId('answered-row').filter({ hasText: 'Failed' })).toBeVisible();
      await expect
        .poll(async () => (await get(page, `/inbox/${check.id}`)).answer?.option, { timeout: loadMs(20_000) })
        .toBe('failed');
      const failed = await get(page, `/inbox/${check.id}`);
      expect(failed.answer!.text).toContain(why);
      expect(failed.answer!.text).toContain(`Screenshots on ${mobile.key}: phone-1.png`);
      expect(failed.thread.at(-1)!.text).toContain(`Failed: ${why}`);
      const files = await get<{ items: { name: string }[] }>(page, `/tasks/${mobile.key}/attachments`);
      expect(files.items.map((f) => f.name).join()).toContain('phone-1.png');

      // Declined… with a quick reason.
      await card('Cancel SH-180?').getByRole('button', { name: 'Declined…' }).click();
      const decline = page.getByRole('dialog', { name: /Decline: Cancel SH-180\?/ });
      await expect(decline).toContainText('Why not (required)');
      await decline
        .getByRole('group', { name: 'Quick reasons' })
        .getByRole('button', { name: 'Not a duplicate' })
        .click();
      await expect(decline.getByRole('textbox')).toHaveValue('Not a duplicate: ');
      await decline.getByRole('textbox').pressSequentially('it covers the refunds endpoint');
      await shot(page, info, 'vm931-reason-decline');
      await decline.getByRole('button', { name: 'Decline', exact: true }).click();
      await expect
        .poll(async () => (await get(page, `/inbox/${request.id}`)).answer?.text, { timeout: loadMs(20_000) })
        .toBe('Not a duplicate: it covers the refunds endpoint');
      expect((await get(page, `/inbox/${request.id}`)).thread.at(-1)!.text).toBe(
        'Declined: Not a duplicate: it covers the refunds endpoint',
      );
      const notes = await get<{ items: { task_id: string | null; summary: string; data: { action?: string } }[] }>(
        page,
        `/activity?project=${project.id}&type=task.updated&limit=100`,
      );
      expect(
        notes.items.some(
          (e) => e.data.action === 'note' && e.summary.includes('Declined: Not a duplicate: it covers the refunds'),
        ),
      ).toBe(true);

      // The expanded card's Reject asks too.
      await page.goto(`${base()}/inbox?item=${deploy.id}`);
      await page
        .getByRole('group', { name: 'Options' })
        .last()
        .getByRole('button', { name: /Reject/ })
        .click();
      const reject = page.getByRole('dialog', { name: /Reject: Deploy shop 2.4.0 to prod/ });
      await expect(reject).toBeVisible();
      await expect(reject).toContainText('Approval · gate publish');
      expect((await get(page, `/inbox/${deploy.id}`)).status).toBe('open');
      await reject.getByRole('textbox').fill('Wait for the freeze to end on Monday');
      await reject.getByRole('button', { name: 'Reject', exact: true }).click();
      await expect(reject).toHaveCount(0);
      await expect
        .poll(async () => (await get(page, `/inbox/${deploy.id}`)).answer, { timeout: loadMs(20_000) })
        .toMatchObject({ option: 'reject', text: 'Wait for the freeze to end on Monday' });
      expect(problems).toEqual([]);
    },
  );
});

test('inbox: grouping, filters, deep links', { tag: ['@smoke', '@both'] }, async ({ page }, info) => {
  test.setTimeout(480_000);
  await part(
    page,
    'inbox: grouped by project and task, filters in the URL, deep links open the card (VM-929)',
    async () => {
      // Task VM-929: the inbox grouped by project, then task, with counts; items without a task in "Not tied to a task",
      // global items under "Platform". The All / To answer / FYI view, the type chips and the project select filter the
      // list and live in the URL; a deep link (`?item=`) opens the card's groups with the card expanded, and a filter that
      // hides it is lifted with a note. At 1280 px and 390 px (projects desktop/phone).
      // Former inbox-grouping.spec.ts.
      const SHOTS = process.env.VIBEM_E2E_SHOTS ?? '/var/tmp/VibeMachine-shots/e2e';
      const base = () => process.env.VIBEM_E2E_BASE!;

      async function shot(page: Page, info: TestInfo, name: string, fullPage = false): Promise<void> {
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
        const was = await page.evaluate(() => document.documentElement.className);
        for (const theme of ['dark', 'light'] as const) {
          // The theme class alone (lib/theme.ts): no reload, the page state stays.
          await page.evaluate((t) => {
            document.documentElement.classList.remove('vm-dark', 'vm-light');
            document.documentElement.classList.add(`vm-${t}`);
          }, theme);
          await quiet(page);
          await page.screenshot({ path: join(dir, `${name}-${theme}.png`), fullPage });
        }
        await page.evaluate((c) => (document.documentElement.className = c), was);
      }

      type Item = { id: string; status: string };

      async function post<T>(page: Page, path: string, data?: object): Promise<T> {
        const res = await page.request.post(`${base()}/api/v1${path}`, data ? { data } : {});
        expect(res.ok(), `POST ${path}: ${res.status()} ${await res.text()}`).toBe(true);
        return (await res.json()) as T;
      }

      const problems: string[] = [];
      page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
      page.on('response', (r) => {
        if (r.status() >= 400 && r.url().includes('/api/v1/inbox')) problems.push(`HTTP ${r.status()} ${r.url()}`);
      });
      const tag = info.project.name;
      const shop = await post<{ id: string; slug: string; name: string }>(page, '/projects', {
        name: `Grouped shop ${tag}`,
      });
      const long = await post<{ id: string; slug: string; name: string }>(page, '/projects', {
        name: `Квартирна бухгалтерія та облік комунальних платежів ${tag}`,
      });
      const webhooks = await post<{ key: string }>(page, `/projects/${shop.slug}/tasks`, {
        title: 'Checkout: Stripe webhooks',
        allow_duplicate: true,
      });
      const release = await post<{ key: string }>(page, `/projects/${shop.slug}/tasks`, {
        title: 'Release 2.4 to prod',
        allow_duplicate: true,
      });
      const csv = await post<{ key: string }>(page, `/projects/${long.slug}/tasks`, {
        title: 'Імпорт виписок ПриватБанку (CSV) та автоматичне зіставлення платежів з рахунками постачальників',
        allow_duplicate: true,
      });
      const ask = (project: string, title: string, extra: object = {}) =>
        post<Item>(page, '/inbox', { project_id: project, type: 'question', title, ...extra });
      const urgent = await ask(shop.id, `Which webhook signing secret should checkout use? (${tag})`, {
        options: [
          { key: 'a', label: 'Vault secret per environment' },
          { key: 'b', label: 'One shared secret' },
        ],
        default: 'a',
        urgency: 'urgent',
        blocking: true,
        auto_resolve_after: 38,
        task_ids: [webhooks.key],
      });
      await ask(shop.id, `Retry failed deliveries with backoff or a fixed interval? (${tag})`, {
        options: [
          { key: 'a', label: 'Exponential backoff' },
          { key: 'b', label: 'Fixed retry' },
        ],
        default: 'a',
        task_ids: [webhooks.key],
      });
      // Agent decisions (`vibem assume`, run tokens only): the seeded shop's running run files three on a fresh task.
      const seeded = await (await page.request.get(`${base()}/api/v1/projects/shop`)).json();
      const runs = await (await page.request.get(`${base()}/api/v1/runs?project=shop&status=running`)).json();
      const runId = (runs as { items: { id: string }[] }).items[0]!.id;
      const bot = await post<{ secret: string }>(page, '/tokens', { scope: `run:${runId}`, name: `vm929 ${tag}` });
      const bundled = await post<{ key: string }>(page, '/projects/shop/tasks', {
        title: `Webhook replay store ${tag}`,
        allow_duplicate: true,
      });
      const decisions: Item[] = [];
      for (const t of [
        'Kept the raw payload for replay',
        'Used idempotency keys',
        'Logged signatures only as hashes',
      ]) {
        const res = await page.request.post(`${base()}/api/v1/tasks/${bundled.key}/assumptions`, {
          headers: { authorization: `Bearer ${bot.secret}` },
          // risky: a card in the inbox (VM-1621; plain ones are recorded without one).
          data: { text: `${t} (${tag})`, risky: true },
        });
        expect(res.ok(), await res.text()).toBe(true);
        const all = await (
          await page.request.get(`${base()}/api/v1/inbox?status=open&type=assumption&project=shop`)
        ).json();
        decisions.push((all as { items: (Item & { title: string })[] }).items.find((i) => i.title.includes(t))!);
      }
      const seededGroup = page.getByTestId('inbox-project').filter({ hasText: (seeded as { name: string }).name });
      await post<Item>(page, '/inbox', {
        project_id: shop.id,
        type: 'proposal',
        title: `Ship 2.4 behind a flag (${tag})`,
        task_ids: [release.key],
      });
      await ask(shop.id, `Cancel the duplicate checkout task? (${tag})`);
      await ask(long.id, `Який формат дати приймати для «Дата операції»? (${tag})`, {
        options: [
          { key: 'a', label: 'Визначати для кожного файлу' },
          { key: 'b', label: 'Лише ДД.ММ.РРРР' },
        ],
        default: 'a',
        task_ids: [csv.key],
      });

      // Grouped: project → task → cards, counts on the heads, the no-task group last.
      await page.goto(`${base()}/inbox`);
      const shopGroup = page.getByTestId('inbox-project').filter({ hasText: shop.name });
      await expect(shopGroup.getByTestId('group-counts')).toContainText('4 to answer');
      await expect(shopGroup.getByTestId('group-counts')).not.toContainText('FYI');
      await expect(shopGroup.getByTestId('group-counts')).toContainText('1 urgent');
      await expect(shopGroup.getByTestId('group-counts')).toContainText('1 blocking');
      await expect(shopGroup.getByTestId('group-counts')).toContainText(/auto-answer in 3\d min/);
      const tasks = shopGroup.getByTestId('inbox-task');
      await expect(tasks).toHaveCount(3);
      await expect(tasks.nth(0)).toContainText(webhooks.key);
      await expect(tasks.nth(0).getByTestId('task-counts')).toContainText('2 items');
      await expect(tasks.nth(1)).toContainText(release.key);
      // One item: its card alone, naming the task; the row starts with the second item (VM-2760).
      await expect(tasks.nth(1).getByTestId('card-task')).toContainText(release.key);
      await expect(tasks.nth(1).getByTestId('task-counts')).toHaveCount(0);
      await expect(tasks.nth(2)).toHaveAttribute('aria-label', 'Not tied to a task');
      await expect(tasks.nth(2)).toContainText(`Cancel the duplicate checkout task? (${tag})`);
      // The most urgent card first.
      await expect(tasks.nth(0).locator('article').first()).toContainText('Which webhook signing secret');
      // The seeded shop's agent decisions on the fresh task: one bundle row.
      const replay = seededGroup.getByTestId('inbox-task').filter({ hasText: bundled.key });
      await expect(replay.getByTestId('task-counts')).toContainText('3 items');
      const bundle = replay.getByTestId('fyi-bundle');
      await expect(bundle).toContainText(`3 agent decisions on ${bundled.key}`);
      await expect(replay.locator('article')).toHaveCount(0);
      await shot(page, info, 'vm929-inbox-grouped');
      await bundle.getByRole('button', { name: 'Show' }).click();
      await expect(replay.locator('article')).toHaveCount(3);
      await bundle.getByRole('button', { name: 'Hide' }).click();
      await expect(replay.locator('article')).toHaveCount(0);

      // A task group collapses and stays closed after a reload.
      // (An urgent group opens again on a visit: the agent decisions' group is the one to close.)
      await replay.getByRole('button', { expanded: true }).first().click();
      await expect(replay.getByTestId('fyi-bundle')).toHaveCount(0);
      await page.reload();
      await expect(tasks).toHaveCount(3);
      await expect(replay.getByTestId('fyi-bundle')).toHaveCount(0);
      await replay.getByRole('button', { expanded: false }).first().click();
      await expect(replay.getByTestId('fyi-bundle')).toBeVisible();

      // Filters: FYI, a type chip and the project are kept in the URL.
      await page.getByRole('radio', { name: /^FYI/ }).click();
      await expect(page).toHaveURL(/[?&]view=fyi/);
      await expect(shopGroup).toHaveCount(0);
      await expect(replay.locator('article')).toHaveCount(3);
      await (
        await filtersOf(page, info)
      )
        .getByRole('group', { name: 'Types' })
        .getByRole('button', { name: /^Agent decisions/ })
        .click();
      await expect(page).toHaveURL(/[?&]type=assumption/);
      await (await filtersOf(page, info)).getByRole('combobox', { name: 'Project' }).selectOption('shop');
      await expect(page).toHaveURL(/[?&]project=shop(&|$)/);
      // The project joins the type filter, it does not replace it (VM-1410: built on the URL before the type chip).
      await expect(page).toHaveURL(/[?&]type=assumption(&|$)/);
      await expect(page.getByTestId('inbox-project')).toHaveCount(1);
      await expect(replay.locator('article')).toHaveCount(3);
      await closeFilters(page);
      const line = page.getByRole('group', { name: 'Active filters' });
      await expect(line).toContainText('FYI');
      await expect(line).toContainText('Agent decisions');
      await shot(page, info, 'vm929-inbox-fyi-filtered');
      await page.reload();
      await expect(page.getByRole('radio', { name: /^FYI/ })).toHaveAttribute('aria-checked', 'true');
      const filters = await filtersOf(page, info);
      await expect(
        filters.getByRole('group', { name: 'Types' }).getByRole('button', { name: /^Agent decisions/ }),
      ).toHaveAttribute('aria-pressed', 'true');
      await expect(filters.getByRole('combobox', { name: 'Project' })).toHaveValue('shop');
      await expect(replay.locator('article')).toHaveCount(3);
      await filters.getByRole('combobox', { name: 'Project' }).selectOption(shop.slug);
      await closeFilters(page);
      await page.getByRole('radio', { name: /^To answer/ }).click();
      await expect(page).toHaveURL(/[?&]view=needs/);
      await expect(page).not.toHaveURL(/type=assumption/);
      await expect(shopGroup.locator('article')).toHaveCount(4);

      // A deep link (notification, digest) to a card the filters hide: groups open, card expanded, filter lifted.
      await page.goto(`${base()}/inbox?view=needs&project=${shop.slug}&item=${decisions[0]!.id}`);
      await expect(page.getByTestId('filter-lifted')).toBeVisible();
      const expanded = page.getByTestId('inbox-expanded');
      await expect(expanded).toContainText(`Kept the raw payload for replay (${tag})`);
      await expect(expanded).toBeInViewport();
      await shot(page, info, 'vm929-inbox-deep-link-lifted');
      await page.getByRole('button', { name: 'Restore filter' }).click();
      await expect(page.getByTestId('inbox-expanded')).toHaveCount(0);
      await expect(page).toHaveURL(/view=needs/);

      // A deep link to the urgent card: its group opens even if collapsed, the card expanded.
      await page.goto(`${base()}/inbox`);
      await tasks.nth(0).getByRole('button', { expanded: true }).first().click();
      await expect(tasks.nth(0).locator('article')).toHaveCount(0);
      await page.goto(`${base()}/inbox?item=${urgent.id}`);
      await expect(page.getByTestId('inbox-expanded')).toContainText('Which webhook signing secret');
      await expect(page.getByTestId('filter-lifted')).toHaveCount(0);
      await shot(page, info, 'vm929-inbox-deep-link');
      await page.getByRole('button', { name: 'Collapse the card' }).click();
      await expect(page).not.toHaveURL(/item=/);

      // The long Cyrillic project and task.
      await page.goto(`${base()}/inbox?project=${long.slug}`);
      await expect(page.getByTestId('inbox-task')).toContainText(csv.key);
      await shot(page, info, 'vm929-inbox-cyrillic');
      expect(problems).toEqual([]);
    },
  );
  await part(
    page,
    'phones: one toolbar row, a Filter and sort sheet, one-line group heads (VM-1631, VM-2760)',
    async () => {
      if (info.project.name !== 'phone') return;
      const w = watch(page);
      await page.setViewportSize({ width: 448, height: 998 });
      await page.goto(`${base()}/inbox`);
      await settle(page);
      // One row: To answer · FYI · All with counts and the Filter and sort button; no selects or chip row on the page.
      const bar = page.getByRole('group', { name: 'Inbox filters' });
      for (const name of [/^To answer/, /^FYI/, /^All/]) await expect(bar.getByRole('radio', { name })).toBeVisible();
      await expect(page.getByRole('combobox', { name: 'Project' })).toHaveCount(0);
      expect((await page.locator('[id^="inbox-item-"]').first().boundingBox())!.y).toBeLessThanOrEqual(200);
      // The project once, as a one-line heading; single items have no row of their own (VM-2760).
      const head = page.getByTestId('project-heading').first();
      expect((await head.boundingBox())!.height).toBeLessThanOrEqual(44);
      // Every filter of the page is in the sheet, Select too.
      const sheet = await filtersOf(page, info);
      for (const name of ['Project', 'Status', 'Sort'])
        await expect(sheet.getByRole('combobox', { name })).toBeVisible();
      await expect(sheet.getByRole('group', { name: 'Types' })).toBeVisible();
      await expect(sheet.getByRole('button', { name: 'Select items…' })).toBeVisible();
      await check(page, w, info, 'vm1631-inbox-filters', { keepLayout: true });
      await closeFilters(page);
      // A project's Needs you: the project filter is a removable chip and the top bar keeps the project.
      await page.goto(`${base()}/projects/shop/board`);
      await settle(page);
      await page.getByRole('link', { name: /^Needs you/ }).click();
      await expect(page).toHaveURL(/\/inbox\?project=shop$/);
      await expect(
        page.getByRole('group', { name: 'Active filters' }).getByRole('button', { name: 'Clear the project filter' }),
      ).toBeVisible();
      await page.getByRole('link', { name: 'Back to Shop' }).click();
      await expect(page).toHaveURL(/\/projects\/shop\/board$/);
    },
  );
  await part(page, 'inbox: a question group shows together, each question answered on its own (VM-927)', async () => {
    // Task VM-927: one question per card, related questions in a group. Three questions of one group show under one
    // collapsible head ("3 questions · <group>", "0 of 3 answered"); each card is answered on its own (the head counts
    // it, the others stay open), one auto-resolves on its own deadline, and the head collapses. A question that packs
    // several (Q1/Q2) is refused by the API. At 1280 px and 390 px (projects desktop/phone).
    // Former inbox-groups.spec.ts.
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

    // One auto-resolve of 1 min waits for the master's minute sweep.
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

    const q1 = await ask(`Vault: token or AppRole? (${tag})`);
    const q2 = await ask(`Registry: one shared key? (${tag})`);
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
    await head.getByText(`Registry: one shared key? (${tag})`).click();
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
  });
  await part(
    page,
    'project inbox: only this project, Needs you, answers, history, links (VM-1027, VM-1440)',
    async () => {
      // Task VM-1027, VM-1440: a project's inbox lists only the items that project sent (never global or another project's),
      // the inbox's own cards and answers, its filters and resolved history. Since VM-1440 it is the main inbox filtered by
      // `?project=<slug>`: the project header's *Needs you* button (the open count) opens it, the old
      // `/projects/<slug>/inbox` redirects to it and the main inbox links each project group to it. At 1280 px and 390 px.
      // Former project-inbox.spec.ts.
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
      await (await filtersOf(page, info)).getByRole('combobox', { name: 'Status' }).selectOption('answered');
      await closeFilters(page);
      await expect(card(`Card or invoice first? (${tag})`)).toBeVisible();
      await expect(page.getByText(`Other project question (${tag})`)).toHaveCount(0);
      await shot(page, info, 'vm1027-project-inbox-answered');

      // The main inbox links the project's group to the project inbox (phones, VM-1631: the sheet's Project select).
      await page.goto(`${base()}/inbox`);
      if (info.project.name === 'phone') {
        await (await filtersOf(page, info)).getByRole('combobox', { name: 'Project' }).selectOption(mine.slug);
        await closeFilters(page);
      } else {
        const group = page.getByRole('region', { name: `Project ${mine.name}` });
        await group.getByRole('link', { name: `Open the ${mine.name} inbox` }).click();
      }
      await expect(page).toHaveURL(new RegExp(`/inbox\\?project=${mine.slug}$`));
      await expect(card(`Ship the receipts page? (${tag})`)).toBeVisible();
      expect(problems).toEqual([]);
    },
  );
  await part(page, 'live inbox items wait while the pointer is over the list, then fade in (VM-691)', async () => {
    // touch has no hover: new items come in at once
    if (info.project.name === 'phone') return;
    const w = watch(page);
    await page.goto(`${base()}/inbox`);
    await settle(page);
    const list = page.getByRole('region', { name: 'Inbox items' });
    const cards = list.locator('article');
    const target = cards.nth(2);
    const title = await target.locator('button').first().innerText();
    await target.hover();
    const before = (await target.boundingBox())!;
    const ids: string[] = [];
    try {
      for (const n of [1, 2]) {
        const res = await page.request.post(`${base()}/api/v1/inbox`, {
          data: { type: 'question', title: `Live item ${n} (VM-691)`, context: 'arrives over WS', options: [] },
        });
        expect(res.ok()).toBe(true);
        ids.push(((await res.json()) as { id: string }).id);
      }
      // Held behind the button; the row under the pointer has not moved.
      const more = list.getByRole('button', { name: '2 new' });
      await expect(more).toBeVisible();
      await expect(list.getByText('Live item 1 (VM-691)')).toHaveCount(0);
      expect((await cards.nth(2).locator('button').first().innerText()) === title).toBe(true);
      expect(Math.abs((await cards.nth(2).boundingBox())!.y - before.y)).toBeLessThan(1); // the button floats
      // keepLayout: the full-page screenshot moved the list under the pointer, which left it and released the held
      // items before the click below (VM-769).
      await check(page, w, info, 'vm691-inbox-held', { keepLayout: true });
      await expect(more, 'still held after the check').toBeVisible();
      // The button shows them, fading in.
      await more.click();
      const fresh = list.locator('article.vm-fade-in');
      await expect(fresh).toHaveCount(2);
      await expect(fresh.first()).toContainText('Live item');
      await expect(more).toHaveCount(0);
      // Not hovered: the next one comes in at once.
      await page.mouse.move(5, 5);
      const res = await page.request.post(`${base()}/api/v1/inbox`, {
        data: { type: 'question', title: 'Live item 3 (VM-691)', context: 'arrives over WS', options: [] },
      });
      ids.push(((await res.json()) as { id: string }).id);
      await expect(list.getByText('Live item 3 (VM-691)')).toBeVisible();
      await expect(list.getByRole('button', { name: /\d+ new$/ })).toHaveCount(0);
    } finally {
      for (const id of ids) await page.request.post(`${base()}/api/v1/inbox/${id}/resolve`);
    }
  });
});

test('inbox: agent decisions, bulk acknowledge and discuss', { tag: ['@smoke', '@both'] }, async ({ page }, info) => {
  test.setTimeout(420_000);
  await part(
    page,
    'inbox: agent decisions — filter, low urgency last, OK / Change / Discuss, states in the task drawer (VM-97)',
    async () => {
      const w = watch(page);
      // The open list puts the low-urgency agent decision after every other item.
      await page.goto(`${base()}/inbox`);
      await settle(page);
      // Grouped (VM-929): in every task group the agent decisions (FYI, low urgency) follow the cards that need you —
      // as cards, or rolled into one bundle row.
      const groups = page.getByTestId('inbox-task');
      let decisions = 0;
      for (const g of await groups.all()) {
        const cards = await g.locator('article, [data-testid="fyi-bundle"]').allInnerTexts();
        const first = cards.findIndex((c) => /(^|\n)agent decision/.test(c));
        if (first < 0) continue;
        decisions++;
        expect(cards.slice(first).every((c) => /(^|\n)agent decision/.test(c))).toBe(true);
      }
      expect(decisions).toBeGreaterThan(0);
      // The Agent decisions type chip (VM-929: one chip row at every width).
      const chip = (await filtersOf(page, info))
        .getByRole('group', { name: 'Types' })
        .getByRole('button', { name: /^agent decisions/i });
      await chip.click();
      await expect(page).toHaveURL(/type=assumption/);
      await closeFilters(page);
      await check(page, w, info, 'inbox-agent-decisions');
      const items = await api<{ items: { id: string; title: string }[] }>(page, '/inbox?status=open&type=assumption');
      const target = items.items[0]!;
      const answers: unknown[] = [];
      let discussed = 0;
      // Answers and Discuss are recorded, not applied: the seeded master stays the same for the other tests.
      await page.route(`**/api/v1/inbox/${target.id}/answer`, async (r) => {
        answers.push(r.request().postDataJSON());
        const res = await page.request.get(`${base()}/api/v1/inbox/${target.id}`);
        await r.fulfill({ json: await res.json() });
      });
      await page.route(`**/api/v1/inbox/${target.id}/discuss`, async (r) => {
        discussed++;
        await r.fulfill({ json: { ok: true, run_id: null } });
      });
      await page.goto(`${base()}/inbox?type=assumption&item=${target.id}`);
      await settle(page);
      // In the opened item: list cards and bundle rows say "confirms itself in …" too (VM-1200, other tests' items).
      const opened = page.getByTestId('inbox-expanded');
      await expect(opened.getByText(/^confirms itself/)).toBeVisible();
      await opened.getByText('How answering works').click();
      await expect(opened.getByText(/An agent decided this on its own/)).toBeVisible();
      await check(page, w, info, 'inbox-agent-decision-detail');
      // Change needs a text first (phones too: picking Change never answers on its own).
      await page.getByRole('button', { name: /^B\s*Change/ }).click();
      await expect(page.getByText('What should be done instead?')).toBeVisible();
      const send = page.getByRole('button', { name: 'Answer', exact: true });
      await expect(send).toBeDisabled();
      await page.getByPlaceholder(/Describe the change/).fill('Use the national rates for Ukraine too');
      await check(page, w, info, 'inbox-agent-decision-change');
      await send.click();
      await expect.poll(() => answers).toEqual([{ option: 'change', text: 'Use the national rates for Ukraine too' }]);
      // OK answers right away, on a phone and on desktop (VM-210).
      await page.goto(`${base()}/inbox?type=assumption&item=${target.id}`);
      await settle(page);
      await page.getByRole('button', { name: /^A\s*OK/ }).click();
      await expect.poll(() => answers.at(-1)).toEqual({ option: 'ok' });
      expect(answers).toHaveLength(2);
      // Discuss opens the discussion beside the list (VM-932), still in the inbox; the card goes to the controller.
      await page.goto(`${base()}/inbox?type=assumption&item=${target.id}`);
      await settle(page);
      await page.getByRole('button', { name: 'Discuss', exact: true }).click();
      await expect(page.getByTestId('discuss-panel')).toBeVisible();
      await expect.poll(() => discussed).toBe(1);
      await expect(page).toHaveURL(new RegExp(`/inbox\\?.*discuss=${target.id}`));
      // The task drawer shows each assumption's inbox state.
      const tasks = await api<{ items: { key: string; title: string }[] }>(page, '/projects/shop/tasks');
      const vat = tasks.items.find((t) => t.title === 'Checkout: apply VAT per country')!;
      await page.goto(`${base()}/projects/shop/board?task=${vat.key}`);
      await settle(page);
      const drawer = page.locator('[aria-label="Task details"]').first();
      await expect(drawer).toBeVisible();
      for (const state of ['open', 'OK', 'auto']) {
        await expect(drawer.getByRole('link', { name: state, exact: true })).toBeVisible();
      }
      await drawer.getByText('Assumptions').scrollIntoViewIfNeeded();
      await check(page, w, info, 'board-drawer-assumptions');
      expect(w.problems).toEqual([]);
    },
  );
  await part(
    page,
    'provisioning: the plan approval in the inbox links its session and messages the agent (VM-205)',
    async () => {
      const w = watch(page);
      const sessions = await api<{ items: { id: string; probe_name: string }[] }>(page, '/provisions');
      const gpu = sessions.items.find((s) => s.probe_name === 'gpu box')!;
      const runs = await api<{ items: { id: string }[] }>(page, '/runs?limit=1');
      const runId = runs.items[0]!.id;
      // The seed has no plan card: an open item becomes the plan's confirmation, and the session points at it, its agent
      // running.
      const open = await api<{ items: { id: string }[] }>(page, '/inbox?status=open&limit=1');
      const itemId = open.items[0]!.id;
      await page.route(`**/api/v1/inbox/${itemId}`, async (r) => {
        if (r.request().method() !== 'GET') return r.fallback();
        try {
          const res = await r.fetch();
          const body = (await res.json()) as Record<string, unknown>;
          await r.fulfill({
            response: res,
            json: {
              ...body,
              type: 'approval',
              gate: 'confirm',
              project_id: null,
              task_ids: [],
              title: 'Approve the provisioning plan for "gpu box"',
              context:
                'Turn gpu-box into a node: Docker, the vibem user, the NVIDIA driver and the node service.\n\n' +
                's1. Install Docker\n   why: Runs need a container runtime.\n   changes: docker.io',
              options: [
                { key: 'approve', label: 'Approve' },
                { key: 'reject', label: 'Reject' },
              ],
            },
          });
        } catch {
          // The poll outlived the test (page closing).
        }
      });
      await page.route('**/api/v1/provisions?*', async (r) => {
        try {
          const res = await r.fetch();
          const body = (await res.json()) as { items: { id: string }[] };
          const items = body.items.map((s) =>
            s.id === gpu.id ? { ...s, status: 'awaiting_approval', run_id: runId, inbox_id: itemId } : s,
          );
          await r.fulfill({ response: res, json: { ...body, items } });
        } catch {
          // The poll outlived the test (page closing).
        }
      });
      const sent: unknown[] = [];
      await page.route(`**/api/v1/runs/${runId}/input`, async (r) => {
        sent.push(r.request().postDataJSON());
        await r.fulfill({ status: 200, json: { id: runId } });
      });
      await page.goto(`${base()}/inbox?item=${itemId}`);
      await settle(page);
      const link = page.getByRole('link', { name: 'Open the session page: gpu box' });
      await expect(link).toBeVisible();
      const box = page.getByRole('textbox', { name: 'Message the provisioning agent' });
      await expect(box).toBeVisible();
      await box.fill('Use Docker CE from docker.com — не из пакетов Debian, please.');
      await check(page, w, info, 'inbox-provision-plan');
      await page.getByRole('button', { name: 'Send to the agent' }).click();
      await expect.poll(() => sent.length).toBe(1);
      expect(sent[0]).toEqual({ text: 'Use Docker CE from docker.com — не из пакетов Debian, please.' });
      // One click to the session page.
      await link.click();
      await expect(page).toHaveURL(new RegExp(`/nodes/provisions/${gpu.id}$`));
      await expect(page.getByRole('heading', { name: 'Provisioning gpu box' })).toBeVisible();
      expect(w.problems).toEqual([]);
    },
  );
  await part(
    page,
    'inbox: in danger mode an owner check offers Take this check, which hands it to the global controller (VM-460)',
    async () => {
      const w = watch(page);
      const items = await api<{ items: { id: string; type: string }[] }>(page, '/inbox?status=open');
      const target = items.items.find((i) => i.type !== 'health')!.id;
      const ownerCheck = {
        type: 'owner_task',
        title: 'Owner check needed: SH-15 Host runtime units — перевірка на хості',
        context:
          '## Steps for the owner\n1. Run `scripts/host-it.sh` on the host (needs sudo -n; units vibem-run-it-*, stopped and reset afterwards)\n\nAnswer **Done** when it works, or **Failed** with what you saw.',
        options: [
          { key: 'done', label: 'Done — it works' },
          { key: 'failed', label: 'Failed' },
        ],
        default_option: null,
        status: 'open',
        answer: null,
      };
      await page.route(`**/api/v1/inbox/${target}`, async (r) => {
        const res = await r.fetch();
        return r.fulfill({ response: res, json: { ...(await res.json()), ...ownerCheck } });
      });
      // Danger mode is shown as on (only the state is mocked: turning it on needs the password, VM-471's test does).
      let danger = false;
      await page.route('**/api/v1/config/danger', async (r) => {
        if (r.request().method() !== 'GET' || !danger) return r.fallback();
        const res = await r.fetch();
        const state = await res.json();
        return r.fulfill({
          response: res,
          json: {
            ...state,
            active: [
              {
                switch: 'danger_mode',
                layer: 'global',
                project_id: null,
                project_name: null,
                until: new Date(Date.now() + 90 * 60_000).toISOString(),
                banner: 'Danger mode: the Controller acts as you on the host',
                node: null,
              },
            ],
          },
        });
      });
      const takes: string[] = [];
      await page.route(`**/api/v1/inbox/${target}/take`, async (r) => {
        takes.push(r.request().method());
        await r.fulfill({ json: { ok: true, run_id: '01JTAKERUN00000000000000000' } });
      });
      // Off: no Take button.
      await page.goto(`${base()}/inbox?item=${target}`);
      await settle(page);
      await expect(page.getByRole('button', { name: 'Discuss', exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Take this check' })).toHaveCount(0);
      // On: the button, in danger red, next to Discuss.
      danger = true;
      await page.reload();
      await settle(page);
      const take = page.getByRole('button', { name: 'Take this check' });
      await expect(take).toBeVisible();
      await expect(take).toHaveAttribute('title', /runs the steps on the host and answers with evidence/);
      await check(page, w, info, 'inbox-owner-check-take');
      await take.click();
      await expect.poll(() => takes).toEqual(['POST']);
      await expect(page).toHaveURL(/\/controller$/);
      await page.unrouteAll({ behavior: 'ignoreErrors' });
    },
  );
  await part(
    page,
    'inbox: select all agent decisions of a project and acknowledge them in one action (VM-933)',
    async () => {
      // Task VM-933: bulk actions in the inbox. The owner selects every agent decision of a project (Select ▾ → Agent
      // decisions), sees the confirmation with counts per type, and acknowledges them in one action; then selects all
      // visible and sees that *Accept recommended* skips the gated approval. At 1280 px and 390 px.
      // Former inbox-bulk.spec.ts.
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

      // Two 10 s undo windows (VM-1055) and one that is undone: a budget of its own.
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
      for (const t of texts)
        await post(page, `/tasks/${task.key}/assumptions`, { text: `${t} (${tag})`, risky: true }, bot.secret);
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
      if (info.project.name === 'phone') {
        await (await filtersOf(page, info)).getByRole('button', { name: 'Select items…' }).click();
      } else {
        await page.getByRole('button', { name: 'Select', exact: true }).click();
      }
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
      const gateCard = page
        .locator('[data-testid="bulk-row"]')
        .filter({ hasText: `Deploy the replay store? (${tag})` });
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
  await part(
    page,
    'inbox: Discuss opens the controller chat beside the list; its suggestion is applied with one click (VM-932)',
    async () => {
      // Task VM-932: Discuss on every card opens the conversation with the card's controller beside the list (a full-screen
      // sheet on phones) without leaving the inbox: the pinned card, the thread (the controller replies with `vibem inbox
      // say`), the owner's composer. The controller's suggested answer (`POST /inbox/:id/suggestion`) shows on the card and
      // in the panel; Ignore clears it, Apply answers the item with one click (undo window included). At 1280 px and
      // 390 px (projects desktop/phone). The discuss request itself is stubbed: a real one would start a controller session
      // in the shared seeded master.
      // Former inbox-discuss.spec.ts.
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
        const was = await page.evaluate(() => document.documentElement.className);
        for (const theme of ['dark', 'light'] as const) {
          await page.evaluate((t) => {
            document.documentElement.classList.remove('vm-dark', 'vm-light');
            document.documentElement.classList.add(`vm-${t}`);
          }, theme);
          await quiet(page);
          await page.screenshot({ path: join(dir, `${name}-${theme}.png`) });
        }
        await page.evaluate((c) => (document.documentElement.className = c), was);
      }

      type Item = {
        id: string;
        status: string;
        answer: { option: string | null; text: string | null } | null;
        suggestion?: { option: string | null; text: string | null } | null;
      };

      async function post<T>(page: Page, path: string, data?: object, token?: string): Promise<T> {
        const res = await page.request.post(`${base()}/api/v1${path}`, {
          ...(data ? { data } : {}),
          ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
        });
        expect(res.ok(), `POST ${path}: ${res.status()} ${await res.text()}`).toBe(true);
        return (await res.json()) as T;
      }
      async function get(page: Page, id: string): Promise<Item> {
        return (await (await page.request.get(`${base()}/api/v1/inbox/${id}`)).json()) as Item;
      }

      const desktop = info.project.name !== 'phone';
      const problems: string[] = [];
      page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
      page.on('response', (r) => {
        if (r.status() >= 400 && r.url().includes('/api/v1/inbox')) problems.push(`HTTP ${r.status()} ${r.url()}`);
      });
      const tag = info.project.name;
      const project = await post<{ id: string; slug: string; name: string }>(page, '/projects', {
        name: `Discuss shop ${tag}`,
      });
      const ctl = (
        await post<{ secret: string }>(page, '/tokens', { scope: `controller:${project.id}`, name: `vm932 ${tag}` })
      ).secret;
      const q = await post<Item>(page, '/inbox', {
        project_id: project.id,
        type: 'question',
        title: `Which webhook signing secret should checkout use in prod? (${tag})`,
        options: [
          { key: 'a', label: 'Vault secret per environment' },
          { key: 'b', label: 'One shared secret for all environments' },
        ],
        default: 'a',
      });
      const other = await post<Item>(page, '/inbox', {
        project_id: project.id,
        type: 'question',
        title: `Retry failed deliveries with backoff? (${tag})`,
        options: [
          { key: 'a', label: 'Exponential backoff' },
          { key: 'b', label: 'Fixed retry' },
        ],
      });
      let discussed = 0;
      await page.route('**/api/v1/inbox/*/discuss', async (r) => {
        discussed++;
        await r.fulfill({ json: { ok: true, run_id: null } });
      });

      await page.goto(`${base()}/inbox?project=${project.id}`);
      const card = page.locator('article').filter({ hasText: 'Which webhook signing secret' });
      await card.getByRole('button', { name: 'Discuss this card' }).click();
      const panel = page.getByTestId('discuss-panel');
      await expect(panel).toBeVisible();
      await expect(page).toHaveURL(new RegExp(`/inbox\\?.*discuss=${q.id}`));
      await expect.poll(() => discussed).toBe(1);
      await expect(panel).toContainText(`${project.name} controller`);
      await expect(panel.getByTestId('pinned-card')).toContainText('Which webhook signing secret');
      await expect(panel.getByRole('link', { name: `Open the ${project.name} controller tab` })).toHaveAttribute(
        'href',
        `/projects/${project.slug}/controller`,
      );

      // The owner asks; the controller replies in the thread and suggests an answer.
      const composer = panel.getByRole('textbox', { name: 'Message to the controller' });
      await composer.fill('Why not one shared secret? Rotating one value is simpler.');
      await composer.press('Enter');
      await expect(panel.getByTestId('thread-you')).toContainText('Why not one shared secret?');
      await expect(composer).toHaveValue('');
      await post(page, `/inbox/${q.id}/messages`, { text: 'A leaked dev key would also verify prod events.' }, ctl);
      await post(page, `/inbox/${q.id}/suggestion`, { option: 'a', text: 'Name them STRIPE_WH_<ENV>' }, ctl);
      await expect(panel.getByTestId('thread-controller')).toContainText('A leaked dev key', {
        timeout: loadMs(20_000),
      });
      const suggested = panel.getByTestId('suggested-answer');
      await expect(suggested).toContainText('Vault secret per environment', { timeout: loadMs(20_000) });
      await expect(suggested).toContainText('With the note: “Name them STRIPE_WH_<ENV>”');
      await shot(page, info, 'vm932-discuss-panel');

      // Ignore clears it.
      await suggested.getByRole('button', { name: 'Ignore' }).click();
      await expect(suggested).toHaveCount(0);
      await expect.poll(async () => (await get(page, q.id)).suggestion ?? null).toBeNull();

      // Close; a new suggestion shows on the card, Apply answers it.
      await panel.getByRole('button', { name: 'Close the discussion' }).click();
      await expect(panel).toHaveCount(0);
      await post(page, `/inbox/${q.id}/suggestion`, { option: 'a', text: 'Name them STRIPE_WH_<ENV>' }, ctl);
      await page.reload();
      const strip = card.getByTestId('suggestion-strip');
      await expect(strip).toContainText(`${project.name} controller suggests A`);
      await expect(strip).toContainText('“Name them STRIPE_WH_<ENV>”');
      await shot(page, info, 'vm932-suggestion-strip');
      await strip.getByRole('button', { name: 'Apply A' }).click();
      await expect(
        page.getByTestId('answered-row').filter({ hasText: 'A · Vault secret per environment' }),
      ).toBeVisible();
      await expect
        .poll(async () => (await get(page, q.id)).answer, { timeout: loadMs(20_000) })
        .toMatchObject({ option: 'a', text: 'Name them STRIPE_WH_<ENV>' });

      const otherCard = page.locator('article').filter({ hasText: 'Retry failed deliveries' });
      if (desktop) {
        // `c` on the focused card opens it; Esc closes.
        await otherCard.locator('[data-row-link]').first().focus();
        await page.keyboard.press('c');
        await expect(panel).toBeVisible();
        await expect(panel.getByTestId('pinned-card')).toContainText('Retry failed deliveries');
        await page.keyboard.press('Escape');
        await expect(panel).toHaveCount(0);
      } else {
        // Phone: a full-screen sheet.
        await otherCard.getByRole('button', { name: 'Discuss this card' }).click();
        await expect(panel).toBeVisible();
        const box = (await panel.boundingBox())!;
        expect(box.width).toBeGreaterThanOrEqual(page.viewportSize()!.width - 1);
        await shot(page, info, 'vm932-discuss-sheet');
        await panel.getByRole('button', { name: 'Close the discussion' }).click();
        await expect(panel).toHaveCount(0);
      }
      expect((await get(page, other.id)).status).toBe('open');
      expect(problems).toEqual([]);
    },
  );
  await part(
    page,
    'needs me: every owner action in one queue, what it blocks, answer in place, accept all recommended, nav badge (VM-1752)',
    async () => {
      const w = watch(page);
      const post = async <T>(path: string, data: object): Promise<T> => {
        const res = await page.request.post(`${base()}/api/v1${path}`, { data });
        expect(res.ok(), `POST ${path}: ${res.status()} ${await res.text()}`).toBe(true);
        return (await res.json()) as T;
      };
      const tag = info.project.name;
      const project = await post<{ id: string; slug: string }>('/projects', { name: `Needs me ${tag}` });
      const task = await post<{ key: string }>(`/projects/${project.slug}/tasks`, {
        title: 'Checkout webhooks',
        allow_duplicate: true,
      });
      const ask = (extra: object) => post<Item>('/inbox', { project_id: project.id, ...extra });
      const question = await ask({
        type: 'question',
        title: `Which signing secret should checkout use? (${tag})`,
        options: [
          { key: 'a', label: 'Vault secret per environment' },
          { key: 'b', label: 'One shared secret' },
        ],
        default: 'a',
        recommended: 'b',
        blocking: true,
        task_ids: [task.key],
      });
      const decision = await ask({
        type: 'decision',
        title: `Keep the old webhook path for a week? (${tag})`,
        options: [
          { key: 'a', label: 'Yes, a week' },
          { key: 'b', label: 'Drop it now' },
        ],
        default: 'a',
      });
      const approval = await ask({
        type: 'approval',
        gate: 'publish',
        title: `Publish the checkout release? (${tag})`,
        options: [
          { key: 'approve', label: 'Approve' },
          { key: 'reject', label: 'Reject' },
        ],
      });
      const ownerCheck = await ask({
        type: 'owner_task',
        title: `Owner check: pay with a real card (${tag})`,
        context: '## Steps for the owner\n1. Open the shop\n2. Pay with a real card',
        options: [
          { key: 'done', label: 'Done — it works' },
          { key: 'failed', label: 'Failed' },
        ],
      });

      await page.goto(`${base()}/needs-me?project=${encodeURIComponent(project.slug)}`);
      await settle(page);
      const cards = page.getByTestId('needs-me-item');
      await expect(cards).toHaveCount(4);
      // Blocking first: the question, with the task it holds up and its recommended answer.
      const first = cards.first();
      await expect(first).toContainText(`Which signing secret should checkout use? (${tag})`);
      await expect(first).toContainText('Blocks');
      await expect(first.getByText(task.key, { exact: false })).toBeVisible();
      await expect(first.locator('[data-recommended]')).toContainText('One shared secret');
      // The nav badge counts the whole queue (every project): the sidebar entry on desktops, the first tab on phones.
      const nav = page.getByRole('navigation', { name: 'Main' }).locator('a[href="/needs-me"]:visible');
      await expect(nav).toHaveCount(1);
      await expect
        .poll(async () => {
          const { count } = await api<{ count: number }>(page, '/needs-me');
          const text = (await nav.innerText()).replace(/\s+/g, ' ');
          return text.includes(count > 99 ? '99+' : String(count));
        })
        .toBe(true);
      if (tag === 'phone') {
        const tabs = page.getByRole('navigation', { name: 'Main' }).last().locator('a');
        await expect(tabs.first()).toHaveAttribute('href', '/needs-me');
      }
      const checkCard = cards.filter({ hasText: 'Owner check: pay with a real card' });
      await checkCard.getByRole('button', { name: 'Show steps' }).click();
      await expect(checkCard).toContainText('Pay with a real card');
      await check(page, w, info, 'needs-me');

      // Entity links (VM-2160): the card's project; in the Inbox the item's project and linked task, each a real link.
      const projectHref = `/projects/${project.slug}`;
      await expect(first.locator('a[data-entity="project"]')).toHaveAttribute('href', projectHref);
      await first.locator('a[data-entity="project"]').click();
      await expect(page).toHaveURL(new RegExp(`${projectHref}(/|$)`));
      await page.goto(`${base()}/inbox?item=${question.id}`);
      const expanded = page.getByTestId('inbox-expanded');
      await expect(expanded.locator('a[data-entity="project"]')).toHaveAttribute('href', projectHref);
      const taskLink = expanded.locator('a[data-entity="task"]');
      await expect(taskLink).toHaveAttribute('href', `${projectHref}/board?task=${task.key}`);
      await taskLink.click();
      await expect(page).toHaveURL(new RegExp(`/board\\?task=${task.key}`));
      await page.goto(`${base()}/needs-me?project=${encodeURIComponent(project.slug)}`);
      await settle(page);

      // Answer in place: the decision's option sends at once and the card leaves the queue.
      const decisionCard = cards.filter({ hasText: 'Keep the old webhook path' });
      await decisionCard.locator('[data-answer-key="b"]').click();
      await expect(decisionCard).toHaveCount(0);
      await expect
        .poll(
          async () => (await api<{ answer: { option: string } | null }>(page, `/inbox/${decision.id}`)).answer?.option,
        )
        .toBe('b');

      // Accept all recommended: only the question; the gated approval and the owner check stay.
      await page.getByRole('button', { name: 'Accept all recommended (1)' }).click();
      await page.getByRole('button', { name: 'Accept 1', exact: true }).click();
      await expect(page.getByRole('status')).toContainText('Accepted 1 recommended answer');
      await expect(cards).toHaveCount(2);
      const after = async (id: string) =>
        api<{ status: string; answer: { option: string } | null }>(page, `/inbox/${id}`);
      expect((await after(question.id)).answer?.option).toBe('b');
      expect((await after(approval.id)).status).toBe('open');
      expect((await after(ownerCheck.id)).status).toBe('open');
      await expect(page.getByRole('button', { name: /Accept all recommended/ })).toHaveCount(0);
      await check(page, w, info, 'needs-me-after-accept');
    },
  );
});

test('inbox: health items, digests, stale and orphaned items', { tag: '@both' }, async ({ page }, info) => {
  test.setTimeout(480_000);
  await part(
    page,
    'inbox: system health — shell badge, recovered and muted in the archive, mute from the item (VM-145)',
    async () => {
      const w = watch(page);
      await page.goto(`${base()}/projects`);
      await settle(page);
      const badge = page.getByRole('link', { name: /open system health item/ });
      await expect(badge).toBeVisible();
      await badge.click();
      await expect(page).toHaveURL(/\/inbox\?type=health/);
      await settle(page);
      await expect(page.getByText('The master was unreachable for 12 min')).toBeVisible();
      await check(page, w, info, 'inbox-health-open');

      await page.goto(`${base()}/inbox?type=health&view=archive`);
      await settle(page);
      await expect(page.getByText('recovered after 3 h 12 min')).toBeVisible();
      await expect(page.getByText(/muted until/).first()).toBeVisible();
      await check(page, w, info, 'inbox-health-archive');

      const items = await api<{ items: { id: string; title: string }[] }>(page, '/inbox?status=open&type=health');
      const target = items.items.find((i) => i.title.startsWith('The master was unreachable'))!;
      // Muting is mocked so the seeded item (and the badge other specs see) stays open: after Mute, the item reads muted.
      let mutedItem: Record<string, unknown> | null = null;
      await page.route(`**/api/v1/inbox/${target.id}/mute`, async (r) => {
        const res = await page.request.get(`${base()}/api/v1/inbox/${target.id}`);
        const item = (await res.json()) as { thread: unknown[] };
        const at = new Date().toISOString();
        mutedItem = {
          ...item,
          status: 'resolved',
          muted_until: new Date(Date.now() + 4 * 3_600_000).toISOString(),
          thread: [...item.thread, { by: 'owner', text: 'Muted for 4 h: no new item for this check before then.', at }],
        };
        return r.fulfill({ status: 200, json: mutedItem });
      });
      await page.route(`**/api/v1/inbox/${target.id}`, (r) =>
        mutedItem ? r.fulfill({ status: 200, json: mutedItem }) : r.continue(),
      );
      await page.goto(`${base()}/inbox?type=health&item=${target.id}`);
      await settle(page);
      const row = page.getByTestId('health-actions');
      await expect(row.getByTestId('check-name')).toHaveAttribute('title', /master-down/);
      await expect(row.getByRole('textbox')).toHaveCount(0);
      await check(page, w, info, 'inbox-health-detail');
      await row.getByRole('combobox').selectOption({ label: '4 hours' });
      await row.getByRole('button', { name: 'Mute for' }).click();
      const section = page.locator('section:has(> h3:text-is("Mute this check"))');
      await expect(section.getByRole('button', { name: 'Unmute' })).toBeVisible();
      await check(page, w, info, 'inbox-health-muted');
    },
  );
  await part(
    page,
    'inbox: Got it on health items — one, all like this, the archive pill and the Dashboard (VM-447)',
    async () => {
      const w = watch(page);
      // Two one-shot guard items (stubbed: the seeded health items stay open for the other specs).
      const seeded = await api<{ items: Record<string, unknown>[] }>(page, '/inbox?status=open&type=health&limit=1');
      const at = new Date().toISOString();
      const fake = (n: number) => ({
        ...seeded.items[0],
        id: `01KGOTITGUARD00000000000${n}A`,
        type: 'health',
        status: 'open',
        urgency: 'urgent',
        project_id: null,
        run_id: null,
        node_id: null,
        account_id: null,
        options: [],
        default_option: null,
        answer: null,
        muted_until: null,
        dedup_key: `guard:01KRUN00000000000000000${n}0`,
        title: 'Run stopped by the tasks_created guard (limit 10)',
        context: `The run exceeded its tasks_created guard and was stopped.\n\nCounts: tasks_created ${10 + n}`,
        thread: [],
        created_at: at,
        updated_at: at,
      });
      const items = new Map([1, 2].map((n) => [fake(n).id as string, fake(n) as Record<string, unknown>]));
      const acked = (id: string) => ({
        ...items.get(id)!,
        status: 'resolved',
        answer: { option: 'acknowledged', text: null, by: 'owner', at },
        thread: [
          {
            by: 'owner',
            text: 'Acknowledged by owner: no new item for this check until it recovers (at most 24 h).',
            at,
          },
        ],
      });
      await page.route('**/api/v1/inbox?**', async (r) => {
        if (r.request().method() !== 'GET') return r.fallback();
        const url = new URL(r.request().url());
        const status = url.searchParams.get('status');
        const type = url.searchParams.get('type');
        const res = await r.fetch();
        const body = (await res.json()) as { items: Record<string, unknown>[] };
        const extra = [...items.values()].filter((i) => (!type || type === 'health') && i.status === status);
        // Only the stubbed guard items count for "all 2 like this", whatever the worker's master holds (VM-701).
        const real = body.items.filter((i) => !String(i.dedup_key ?? '').startsWith('guard:'));
        return r.fulfill({ response: res, json: { ...body, items: [...extra, ...real] } });
      });
      for (const id of items.keys()) {
        await page.route(`**/api/v1/inbox/${id}`, (r) => r.fulfill({ json: items.get(id) }));
      }
      const posted: unknown[] = [];
      await page.route('**/api/v1/inbox/acknowledge', async (r) => {
        const { ids } = r.request().postDataJSON() as { ids: string[] };
        posted.push(ids);
        for (const id of ids) items.set(id, acked(id));
        await r.fulfill({ json: { items: ids.map((id) => items.get(id)) } });
      });

      await page.goto(`${base()}/inbox?type=health`);
      await settle(page);
      const first = page
        .locator('article')
        .filter({ has: page.getByTestId('got-it') })
        .filter({ hasText: 'tasks_created guard' })
        .first();
      await expect(first.getByRole('button', { name: 'Got it', exact: true })).toBeVisible();
      await expect(first.getByRole('button', { name: 'Got it for all 2 like this' })).toBeVisible();
      await check(page, w, info, 'inbox-health-got-it');
      // The item page has it too, with what it does.
      await page.goto(`${base()}/inbox?type=health&item=${[...items.keys()][0]}`);
      await settle(page);
      const section = page.getByTestId('health-actions');
      await expect(section).toContainText('The check stays quiet until it recovers');
      await check(page, w, info, 'inbox-health-got-it-detail');
      await section.getByRole('button', { name: 'Got it for all 2 like this' }).click();
      await expect.poll(() => posted).toEqual([[...items.keys()]]);
      await page.goto(`${base()}/inbox?type=health&view=archive`);
      await settle(page);
      await expect(page.getByText('acknowledged by owner').first()).toBeVisible();
      await check(page, w, info, 'inbox-health-acknowledged');
      // Dashboard: the Needs you card offers Got it on health items.
      for (const id of items.keys()) items.set(id, { ...fake(id.endsWith('1A') ? 1 : 2) });
      await page.goto(`${base()}/`);
      await settle(page);
      await expect(page.getByRole('button', { name: 'Got it' }).first()).toBeVisible();
      await check(page, w, info, 'dashboard-got-it');
      expect(w.problems).toEqual([]);
    },
  );
  await part(
    page,
    'inbox: Got it for all like this only groups items of the same self-test check (VM-604)',
    async () => {
      const w = watch(page);
      // An environment warning and two offline nodes (stubbed: the seeded health items stay open for the other specs).
      const seeded = await api<{ items: Record<string, unknown>[] }>(page, '/inbox?status=open&type=health&limit=1');
      const at = new Date().toISOString();
      const fake = (n: number, dedup_key: string, title: string) => ({
        ...seeded.items[0],
        id: `01KSELFTESTFAMILY0000000${n}A`,
        type: 'health',
        status: 'open',
        urgency: 'normal',
        project_id: null,
        run_id: null,
        node_id: null,
        account_id: null,
        options: [],
        default_option: null,
        answer: null,
        muted_until: null,
        dedup_key,
        title,
        context: `${title}.`,
        thread: [],
        created_at: at,
        updated_at: at,
      });
      const env = fake(1, 'doctor:environment.01KENV000000000000000000001', 'Environment shop/dev: warning');
      const off1 = fake(2, 'doctor:node.connection@01KNODE00000000000000000001', 'Node edge-1 is offline');
      const off2 = fake(3, 'doctor:node.connection@01KNODE00000000000000000002', 'Node edge-2 is offline');
      const items = new Map<string, Record<string, unknown>>([env, off1, off2].map((i) => [i.id, i]));
      // The worker's master has real items of these families once its seeded node is offline (the health watch, VM-352's
      // self-test): they would join the stubbed ones ("all 3 like this", VM-701), so the stubs are the only ones.
      const stubbedFamily = (i: Record<string, unknown>) =>
        /^doctor:(node\.connection@|environment)/.test(String(i.dedup_key ?? ''));
      await page.route('**/api/v1/inbox?**', async (r) => {
        if (r.request().method() !== 'GET') return r.fallback();
        const url = new URL(r.request().url());
        const status = url.searchParams.get('status');
        const type = url.searchParams.get('type');
        const res = await r.fetch();
        const body = (await res.json()) as { items: Record<string, unknown>[] };
        const extra = [...items.values()].filter((i) => (!type || type === 'health') && i.status === status);
        const real = body.items.filter((i) => !stubbedFamily(i));
        return r.fulfill({ response: res, json: { ...body, items: [...extra, ...real] } });
      });
      for (const id of items.keys()) {
        await page.route(`**/api/v1/inbox/${id}`, (r) => r.fulfill({ json: items.get(id) }));
      }
      const posted: unknown[] = [];
      await page.route('**/api/v1/inbox/acknowledge', async (r) => {
        const { ids } = r.request().postDataJSON() as { ids: string[] };
        posted.push(ids);
        for (const id of ids) {
          items.set(id, {
            ...items.get(id)!,
            status: 'resolved',
            answer: { option: 'acknowledged', text: null, by: 'owner', at },
          });
        }
        await r.fulfill({ json: { items: ids.map((id) => items.get(id)) } });
      });

      // The environment warning has no sibling: only Got it.
      await page.goto(`${base()}/inbox?type=health&item=${env.id}`);
      await settle(page);
      const section = page.getByTestId('health-actions');
      await expect(section.getByRole('button', { name: 'Got it', exact: true })).toBeVisible();
      await expect(section.getByRole('button', { name: /like this/ })).toHaveCount(0);
      await check(page, w, info, 'inbox-self-test-family-env');
      // An offline node groups with the other offline node only.
      await page.goto(`${base()}/inbox?type=health&item=${off1.id}`);
      await settle(page);
      await section.getByRole('button', { name: 'Got it for all 2 like this' }).click();
      await expect.poll(() => posted).toEqual([[off1.id, off2.id]]);
      expect(items.get(env.id)!.status).toBe('open');
      await check(page, w, info, 'inbox-self-test-family-node');
      expect(w.problems).toEqual([]);
    },
  );
  await part(
    page,
    'inbox: updates are one calm digest with Update all and a resolved daily summary, not red health (VM-486)',
    async () => {
      const w = watch(page);
      const items = (
        await api<{ items: (Item & { type: string; title: string; dedup_key?: string; urgency: string })[] }>(
          page,
          '/inbox?status=open&type=update',
        )
      ).items;
      // Built by the master at start from the seeded node's OS updates and tool check: one item for all of it.
      expect(items.map((i) => [i.dedup_key, i.urgency])).toEqual([['updates', 'low']]);
      expect(items[0]!.title).toBe(
        'Updates available: lighthouse 12.9.0, playwright 1.65.0 on pi5-master · 3 OS updates (1 security), reboot required on pi5-master',
      );
      const health = (await api<{ items: { title: string }[] }>(page, '/inbox?status=open&type=health')).items;
      expect(health.filter((i) => /OS update|Tool update:/.test(i.title))).toEqual([]);

      await page.goto(`${base()}/inbox?type=update`);
      await settle(page);
      const card = page.getByText(items[0]!.title).first();
      await expect(card).toBeVisible();
      await expect(page.getByRole('button', { name: 'Update all' }).first()).toBeVisible();
      await check(page, w, info, 'inbox-updates-digest');
      // The seeded node is not connected: Update all says so instead of pretending.
      const apply = page.waitForResponse((r) => r.url().endsWith('/api/v1/updates/apply'));
      await page.getByRole('button', { name: 'Update all' }).first().click();
      expect((await apply).status()).toBe(409);
      await expect(page.getByText('none of the nodes with offered updates is connected').first()).toBeVisible();
      // The item itself: commands per line.
      await card.click();
      await expect(
        page.getByText('vibem tool update playwright --node pi5-master --version 1.65.0').first(),
      ).toBeVisible();
      await check(page, w, info, 'inbox-updates-digest-detail');

      // Today's automatic updates: one resolved, calm entry.
      await page.goto(`${base()}/inbox?view=archive&type=update`);
      await settle(page);
      await expect(page.getByText(/^Updated claude 2\.1\.333 → 2\.1\.334 on pi5-master/).first()).toBeVisible();
      await check(page, w, info, 'inbox-updates-applied');
    },
  );
  await part(
    page,
    'inbox: open node info items are gray — their options and Resolve in the row, no Got it (VM-488)',
    async () => {
      const w = watch(page);
      const seeded = await api<{ items: Record<string, unknown>[] }>(page, '/inbox?status=open&limit=1');
      const at = new Date().toISOString();
      const base0 = {
        ...seeded.items[0],
        type: 'node',
        status: 'open',
        urgency: 'low',
        blocking: false,
        project_id: null,
        run_id: null,
        node_id: null,
        account_id: null,
        task_ids: [],
        gate: null,
        default_option: null,
        answer: null,
        muted_until: null,
        auto_resolve_after: null,
        auto_resolve_at: null,
        thread: [],
        created_by: 'system',
        created_at: at,
        updated_at: at,
      };
      const items = new Map<string, Record<string, unknown>>([
        [
          '01KT00XXPDATES0000000000A1',
          {
            ...base0,
            id: '01KT00XXPDATES0000000000A1',
            title: 'Tool updates available: 3 on master, steamdeck',
            context:
              '- master: playwright 1.65.1 → 1.65.2, playwright-firefox 1.65.1 → 1.65.2\n- steamdeck: playwright-webkit 1.65.1 → 1.65.2\n\nThese tools have the update policy `notify`. Update all installs every update listed here (smoke-tested; running sessions keep their version).',
            options: [{ key: 'update_all', label: 'Update all' }],
            dedup_key: 'tool-updates-available',
          },
        ],
        [
          '01KT00XXPDATES0000000000A2',
          {
            ...base0,
            id: '01KT00XXPDATES0000000000A2',
            title: 'Tools updated on master, steamdeck: 4 updates',
            context:
              '- master: claude 2.1.330 → 2.1.331, codex 0.176.0 → 0.177.0\n- steamdeck: claude 2.1.330 → 2.1.331, codex 0.176.0 → 0.177.0\n\nInstalled and smoke-tested by the scheduled tool check (policy `auto`). Nothing to do — this note resolves on its own.',
            options: [],
            dedup_key: 'tool-updates:2026-12-02T03:00:00.000Z',
            auto_resolve_after: 4320,
            auto_resolve_at: new Date(Date.now() + 3 * 86_400_000).toISOString(),
          },
        ],
      ]);
      await page.route('**/api/v1/inbox?**', async (r) => {
        if (r.request().method() !== 'GET') return r.fallback();
        const url = new URL(r.request().url());
        const status = url.searchParams.get('status');
        const type = url.searchParams.get('type');
        const res = await r.fetch();
        const body = (await res.json()) as { items: Record<string, unknown>[] };
        const extra = [...items.values()].filter((i) => (!type || type === 'node') && i.status === status);
        return r.fulfill({ response: res, json: { ...body, items: [...extra, ...body.items] } });
      });
      const posted: unknown[] = [];
      for (const id of items.keys()) {
        await page.route(`**/api/v1/inbox/${id}`, (r) => r.fulfill({ json: items.get(id) }));
        await page.route(`**/api/v1/inbox/${id}/answer`, (r) => {
          posted.push(['answer', id, r.request().postDataJSON()]);
          items.set(id, {
            ...items.get(id)!,
            status: 'resolved',
            answer: { option: 'update_all', text: null, by: 'owner', at },
          });
          return r.fulfill({ json: items.get(id) });
        });
        await page.route(`**/api/v1/inbox/${id}/resolve`, (r) => {
          posted.push(['resolve', id]);
          items.set(id, { ...items.get(id)!, status: 'resolved' });
          return r.fulfill({ json: items.get(id) });
        });
      }
      const row = (title: string) => page.locator('article').filter({ hasText: title }).first();
      const available = row('Tool updates available: 3 on master, steamdeck');
      const updated = row('Tools updated on master, steamdeck: 4 updates');
      for (const theme of ['light', 'dark'] as const) {
        if (theme === 'dark') await page.evaluate(() => localStorage.setItem('vm-theme', 'dark'));
        await page.goto(`${base()}/inbox?type=node`);
        await settle(page);
        await expect(available).toBeVisible();
        // Not red: the gray edge of info items, no Got it.
        const edge = await available.evaluate((el) => getComputedStyle(el).borderLeftColor);
        const red = await page.evaluate(() =>
          getComputedStyle(document.documentElement).getPropertyValue('--red').trim(),
        );
        expect(edge).not.toBe(red);
        await expect(available.getByTestId('got-it')).toHaveCount(0);
        await expect(available.getByRole('button', { name: 'Update all', exact: true })).toBeVisible();
        await expect(updated.getByRole('button', { name: 'Resolve', exact: true })).toBeVisible();
        await check(page, w, info, `inbox-tool-updates${theme === 'dark' ? '-dark' : ''}`);
      }
      await page.evaluate(() => localStorage.removeItem('vm-theme'));
      // The detail reads as a note with one line per node.
      // The row itself, not its first button: that is Discuss since VM-932 (VM-1117).
      await updated.getByRole('button', { name: /Tools updated on master, steamdeck/ }).click();
      await expect(page.getByText('claude 2.1.330 → 2.1.331, codex 0.176.0 → 0.177.0').first()).toBeVisible();
      // Its auto-resolve in 3 days names the day, not a bare clock that reads as already past (VM-612).
      const day = await page.evaluate(() =>
        new Date(Date.now() + 3 * 86_400_000).toLocaleString('en-GB', { day: 'numeric', month: 'short' }),
      );
      await expect(page.getByText(new RegExp(`^resolves itself ${day}, \\d\\d:\\d\\d$`)).first()).toBeVisible();
      await check(page, w, info, 'inbox-tool-updates-detail');
      await page.goto(`${base()}/inbox?type=node`);
      await settle(page);
      await available.getByRole('button', { name: 'Update all', exact: true }).click();
      await expect(available).toHaveCount(0);
      await updated.getByRole('button', { name: 'Resolve', exact: true }).click();
      await expect(updated).toHaveCount(0);
      expect(posted).toEqual([
        ['answer', '01KT00XXPDATES0000000000A1', { option: 'update_all' }],
        ['resolve', '01KT00XXPDATES0000000000A2'],
      ]);
    },
  );
  await part(
    page,
    'inbox: the morning digest is one calm item with sections and links into the app; Read closes it (VM-200)',
    async () => {
      const w = watch(page);
      const items = (
        await api<{ items: (Item & { type: string; title: string; urgency: string; options: { key: string }[] })[] }>(
          page,
          '/inbox?status=open&type=digest',
        )
      ).items;
      // Built by the master's own code from the seeded day (scripts/seed-ui.mjs).
      expect(items).toHaveLength(1);
      const digest = items[0]!;
      expect(digest).toMatchObject({ urgency: 'low', options: [{ key: 'read' }] });
      // The seeded assumptions count as agent decisions of the day (VM-1621: most have no inbox card).
      expect(digest.title).toBe(
        'Morning digest: 1 merge · 1 milestone done · 7 run requests handled · 3 agent decisions · 3 waiting for you',
      );

      await page.goto(`${base()}/inbox?type=digest`);
      await settle(page);
      await expect(page.getByText(digest.title).first()).toBeVisible();
      await check(page, w, info, 'inbox-digest');
      await page.goto(`${base()}/inbox?item=${digest.id}`);
      await settle(page);
      const body = page.getByTestId('digest-body').locator('visible=true').first();
      await expect(body.getByRole('heading', { name: 'Waiting for you' })).toBeVisible();
      await expect(body.getByRole('link', { name: 'Shop', exact: true })).toHaveAttribute('href', '/projects/shop');
      await expect(body.getByText('длинное название этапа')).toBeVisible();
      await expect(body.getByText(/Requests from runs handled/).first()).toBeVisible();
      await expect(body.getByText('### ')).toHaveCount(0); // rendered, not raw markdown
      await expect(body.getByText(/Agent decisions \(confirmed unless you change them\)/).first()).toBeVisible();
      await check(page, w, info, 'inbox-digest-detail');
      // Each decision has Change (VM-3122): it opens the decision with Change picked, nothing is answered yet.
      await body.getByRole('link', { name: 'Change', exact: true }).first().click();
      await expect(page.getByText('What should be done instead?').locator('visible=true').first()).toBeVisible();
      await page.goBack();
      await settle(page);
      // A link opens its page in place (client-side), not a new tab.
      await body.getByRole('link', { name: 'Sync Music', exact: true }).click();
      await expect(page).toHaveURL(`${base()}/projects/sync-music`);
      await page.goBack();
      await settle(page);
      // Read: answered, out of the open list.
      await page
        .getByRole('button', { name: /^Read\b/ })
        .locator('visible=true')
        .first()
        .click();
      await expect
        .poll(async () => (await api<{ items: unknown[] }>(page, '/inbox?status=open&type=digest')).items.length)
        .toBe(0);
    },
  );
  await part(
    page,
    'inbox: the weekly project report has done, next, stuck, spend, decisions and UI shots; Read closes it (VM-1778)',
    async () => {
      const w = watch(page);
      // Built by the master's own code for Sync Music (scripts/seed-ui.mjs). Only Sync Music's: on a report day after
      // the report time (default Monday 09:00) the master's minute tick files the other seeded projects' reports too
      // (VM-1941: the step failed with 2+ open reports when the tick had run before it).
      const musicReports = async () =>
        (
          await api<{
            items: (Item & { type: string; title: string; urgency: string; options: { key: string }[] })[];
          }>(page, '/inbox?status=open&type=report')
        ).items.filter((i) => i.title.startsWith('Weekly report: Sync Music'));
      const items = await musicReports();
      expect(items).toHaveLength(1);
      const report = items[0]!;
      expect(report).toMatchObject({ urgency: 'low', options: [{ key: 'read' }] });
      expect(report.title).toMatch(/^Weekly report: Sync Music — 1 task done · 1 stuck · \$/);
      await page.goto(`${base()}/inbox?item=${report.id}`);
      await settle(page);
      const body = page.getByTestId('report-body').locator('visible=true').first();
      for (const h of ['Done', 'Next', 'Stuck', 'Spend', 'Decisions']) {
        await expect(body.getByRole('heading', { name: h, exact: true })).toBeVisible();
      }
      await expect(body.getByText('### ')).toHaveCount(0); // rendered, not raw markdown
      await expect(body.getByText(/this week, .* the week before/)).toBeVisible();
      await expect(body.getByRole('link', { name: /Dedupe tracks by ISRC/ })).toBeVisible();
      // The screenshot links became thumbnails.
      await expect(
        page.getByRole('button', { name: /^View SM-\d+ · playlist-sync$/ }).locator('visible=true'),
      ).toHaveCount(1);
      await check(page, w, info, 'inbox-report-detail');
      await page
        .getByRole('button', { name: /^Read\b/ })
        .locator('visible=true')
        .first()
        .click();
      await expect.poll(async () => (await musicReports()).length).toBe(0);
    },
  );
  await part(page, 'inbox: stale items are marked and cleared with one click (VM-934)', async () => {
    // Task VM-934: stale inbox items. A question whose task is done is marked stale by the inbox sweep: a dashed card
    // with a "stale" pill and the reason, and the header shows "1 stale · Clear"; Clear resolves it with a note. The
    // project is set to `inbox.stale: mark` so nothing resolves itself during the test. At 1280 px and 390 px.
    // Former inbox-stale.spec.ts.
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

    type Item = { id: string; status: string; stale_reason?: string | null };

    async function post<T>(page: Page, path: string, data?: object): Promise<T> {
      const res = await page.request.post(`${base()}/api/v1${path}`, data ? { data } : {});
      expect(res.ok(), `POST ${path}: ${res.status()} ${await res.text()}`).toBe(true);
      return (await res.json()) as T;
    }
    const get = async (page: Page, id: string) =>
      (await (await page.request.get(`${base()}/api/v1/inbox/${id}`)).json()) as Item;

    // The sweep runs every minute.
    const problems: string[] = [];
    page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
    page.on('response', (r) => {
      if (r.status() >= 400 && r.url().includes('/api/v1/inbox')) problems.push(`HTTP ${r.status()} ${r.url()}`);
    });
    const tag = info.project.name;
    const project = await post<{ id: string; slug: string }>(page, '/projects', { name: `Stale shop ${tag}` });
    const cfg = await page.request.patch(`${base()}/api/v1/projects/${project.slug}/config`, {
      data: { inbox: { stale: 'mark' } },
    });
    expect(cfg.ok()).toBe(true);
    const task = await post<{ key: string }>(page, `/projects/${project.slug}/tasks`, {
      title: `Checkout ${tag}`,
      allow_duplicate: true,
    });
    const q = await post<Item>(page, '/inbox', {
      project_id: project.id,
      type: 'question',
      title: `Card or invoice first? (${tag})`,
      options: [
        { key: 'a', label: 'Card' },
        { key: 'b', label: 'Invoice' },
      ],
      task_ids: [task.key],
    });
    const cancel = await page.request.post(`${base()}/api/v1/tasks/${task.key}/cancel`, { data: { note: 'dropped' } });
    expect(cancel.ok(), await cancel.text()).toBe(true);
    await expect
      .poll(async () => (await get(page, q.id)).stale_reason, { timeout: loadMs(150_000), intervals: [5_000] })
      .toBe(`${task.key} is cancelled`);

    await page.goto(`${base()}/inbox?project=${project.id}`);
    // Phones have it in the Filter and sort sheet (VM-2760).
    if (info.project.name === 'phone') await page.getByRole('button', { name: /^Filter and sort/ }).click();
    await expect(page.getByTestId('stale-pill')).toContainText('1 stale');
    const card = page.locator('article').filter({ hasText: `Card or invoice first? (${tag})` });
    await expect(card.getByTestId('stale-reason')).toHaveText(`Stale: ${task.key} is cancelled`);
    await shot(page, info, 'inbox-stale');
    await page.getByTestId('stale-pill').getByRole('button', { name: 'Clear' }).click();
    await expect.poll(async () => (await get(page, q.id)).status).toBe('resolved');
    await expect(page.getByTestId('stale-pill')).toHaveCount(0);
    await expect(card).toHaveCount(0);
    await shot(page, info, 'inbox-stale-cleared');
    expect(problems).toEqual([]);
  });
  await part(
    page,
    'inbox: items of a deleted or archived project close and show the project as gone (VM-677)',
    async () => {
      // Task VM-677: inbox items of a project that is gone. Trashing a project closes its open items with a note; the inbox
      // Archive shows them with the project as "(deleted)". An item of an archived project is shown as "<name> (archived)"
      // and the owner closes it from the item (Dismiss) without an error. At 1280 px and 390 px (projects desktop/phone).
      // Former inbox-gone-project.spec.ts.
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
  await part(
    page,
    'inbox: simple mode shows only what answering needs — /inbox, an open item and /needs-me in both modes (VM-2202)',
    async () => {
      // Task VM-2202 (research VM-2180 D): simple mode hides the type chips, header counts, Select, "n items · oldest x",
      // the "Not tied to a task" heading, the low pill, gate names, "by <actor>", the keyboard hint and the rule hints
      // (a tooltip on the clock); sort and status sit behind the Filter button at every width; an empty thread and the
      // answering mechanics fold away; Needs me says "Holds up". Expert mode
      // shows all of it as before. At 1280 px and 390 px (projects desktop/phone).
      const w = watch(page);
      const phone = info.project.name === 'phone';
      const post = async <T>(path: string, data?: object): Promise<T> => {
        const res = await page.request.post(`${base()}/api/v1${path}`, data ? { data } : {});
        expect(res.ok(), `POST ${path}: ${res.status()} ${await res.text()}`).toBe(true);
        return (await res.json()) as T;
      };
      const setMode = async (mode: 'simple' | 'expert') => {
        const res = await page.request.patch(`${base()}/api/v1/preferences`, { data: { ui_mode: mode } });
        expect(res.ok(), `PATCH /preferences ${mode}`).toBe(true);
      };
      const tag = info.project.name;
      const shop = await post<{ id: string; slug: string }>('/projects', { name: `Simple inbox ${tag}` });
      const task = await post<{ key: string }>(`/projects/${shop.slug}/tasks`, {
        title: 'Checkout: card payments',
        allow_duplicate: true,
      });
      const question = await post<Item>('/inbox', {
        project_id: shop.id,
        type: 'question',
        title: `Which payment provider should checkout use? (${tag})`,
        options: [
          { key: 'a', label: 'Stripe' },
          { key: 'b', label: 'Adyen' },
        ],
        default: 'a',
        blocking: true,
        auto_resolve_after: 600,
        task_ids: [task.key],
      });
      const approval = await post<Item>('/inbox', {
        project_id: shop.id,
        type: 'approval',
        gate: 'publish',
        title: `Publish the checkout build? (${tag})`,
        options: [
          { key: 'approve', label: 'Approve' },
          { key: 'reject', label: 'Reject' },
        ],
      });
      const low = await post<Item>('/inbox', {
        project_id: shop.id,
        type: 'question',
        urgency: 'low',
        title: `Rename the checkout button later? (${tag})`,
        options: [
          { key: 'a', label: 'Yes' },
          { key: 'b', label: 'No' },
        ],
      });
      const main = page.locator('#main');
      const card = (title: string) => page.locator('article').filter({ hasText: title });
      const notTied = page.getByTestId('inbox-task').filter({ hasText: 'Not tied to a task' });
      const sheet = page.getByRole('dialog', { name: 'Filter and sort' });

      try {
        for (const mode of ['expert', 'simple'] as const) {
          await setMode(mode);
          const simple = mode === 'simple';
          const gone = (simple ? 0 : 1) as number;

          // The list.
          await page.goto(`${base()}/inbox?project=${shop.slug}`);
          await settle(page);
          await expect(card('Which payment provider')).toBeVisible();
          const lowCard = card('Rename the checkout button');
          await expect(lowCard.getByText('low', { exact: true })).toHaveCount(gone);
          await expect(card('Publish the checkout build').getByText('publish', { exact: true })).toHaveCount(gone);
          await expect(card('Publish the checkout build').getByText('Approvals never auto-answer')).toHaveCount(gone);
          await expect(card('Publish the checkout build').getByRole('button', { name: 'Approve' })).toBeVisible();
          await expect(page.getByTestId('task-counts')).toHaveCount(gone);
          await expect(notTied).toHaveCount(gone);
          if (phone) {
            await page.getByRole('button', { name: /^Filter and sort/ }).click();
            await expect(sheet).toBeVisible();
            await expect(sheet.getByRole('group', { name: 'Types' })).toHaveCount(gone);
            await expect(sheet.getByRole('button', { name: 'Select items…' })).toHaveCount(gone);
            await expect(sheet.getByRole('combobox', { name: 'Sort' })).toBeVisible();
            await expect(sheet.getByRole('combobox', { name: 'Status' })).toBeVisible();
            await page.keyboard.press('Escape');
            await expect(sheet).toHaveCount(0);
          } else {
            await expect(main.getByRole('group', { name: 'Types' })).toHaveCount(gone);
            await expect(page.getByTestId('count-needs')).toHaveCount(gone);
            await expect(main.getByRole('button', { name: 'Select', exact: true })).toHaveCount(gone);
            await expect(main.getByRole('combobox', { name: 'Project' })).toBeVisible();
            const sort = main.getByRole('combobox', { name: 'Sort' });
            if (simple) {
              await expect(sort).toHaveCount(0);
              await main.getByRole('button', { name: 'Filter and sort' }).click();
              await expect(sort).toBeVisible();
              await expect(main.getByRole('combobox', { name: 'Status' })).toBeVisible();
              // Expert mode with the row open: its own toolbar, not the phones' sheet (VM-2504).
              await page.getByRole('button', { name: / menu$/ }).click();
              await page.getByTestId('ui-mode-switch').click();
              await expect(main.getByRole('group', { name: 'Types' })).toBeVisible();
              await expect(sheet).toHaveCount(0);
              await page.getByTestId('ui-mode-switch').click();
              await expect(main.getByRole('group', { name: 'Types' })).toHaveCount(0);
              await page.keyboard.press('Escape');
              await expect(page.getByTestId('ui-mode-switch')).toHaveCount(0);
            } else {
              await expect(sort).toBeVisible();
            }
          }
          await check(page, w, info, `inbox-${mode}-list`);

          // An open question.
          await page.goto(`${base()}/inbox?project=${shop.slug}&item=${question.id}`);
          await settle(page);
          const options = page.getByRole('group', { name: 'Options' });
          await expect(options).toBeVisible();
          await expect(options.getByText('Recommended', { exact: true })).toBeVisible();
          await expect(page.getByTestId('created-by')).toHaveCount(gone);
          await expect(page.getByText(/^An option sends it with your note/)).toHaveCount(gone);
          await expect(page.getByText(/^Thread \(0\)/)).toHaveCount(0);
          await expect(page.getByText(/auto-answers/).first()).toBeVisible();
          await expect(page.getByTestId('linked-tasks')).toContainText(task.key);
          const hint = page.getByTestId('answer-hint');
          await expect(hint).toBeHidden();
          await page.getByText('How answering works').click();
          await expect(hint).toBeVisible();
          await expect(page.getByRole('button', { name: 'Discuss' }).first()).toBeVisible();
          await check(page, w, info, `inbox-${mode}-item`);

          // Needs me: the seeded health items and this project's questions.
          await page.goto(`${base()}/needs-me`);
          await settle(page);
          const nm = page.getByTestId('needs-me-item').filter({ hasText: 'Which payment provider' });
          await expect(nm).toBeVisible();
          await expect(nm.locator('[data-recommended]')).toBeVisible();
          await expect(nm.getByTestId('needs-me-blocks')).toContainText(simple ? 'Holds up' : 'Blocks');
          await expect(nm.getByRole('link', { name: task.key, exact: false })).toBeVisible();
          const health = page.locator('[data-testid="needs-me-item"][data-kind="health"]');
          await expect(health.first()).toBeVisible();
          await expect(health.first().getByRole('button', { name: 'Got it' })).toBeVisible();
          await expect(main.getByRole('button', { name: 'Open in Inbox' })).toHaveCount(0);
          await expect(
            page.getByTestId('needs-me-item').filter({ hasText: 'Publish the checkout build' }).getByText('publish', {
              exact: true,
            }),
          ).toHaveCount(gone);
          await check(page, w, info, `needs-me-${mode}`);
        }
      } finally {
        await setMode('expert');
        for (const id of [question.id, approval.id, low.id])
          await page.request.post(`${base()}/api/v1/inbox/${id}/resolve`);
      }
    },
  );
});

test('inbox: design reviews and account items', { tag: '@both' }, async ({ page }, info) => {
  test.setTimeout(120_000);
  await part(
    page,
    'inbox: design review — screenshots, Approve / Request changes with the text it needs (VM-218)',
    async () => {
      const w = watch(page);
      // A finished design's review item (stubbed: no design run in the seed) with two screenshots of the design task.
      const seeded = await api<{ items: Record<string, unknown>[] }>(page, '/inbox?status=open&limit=1');
      const projects = await api<{ items: { id: string; slug: string }[] }>(page, '/projects');
      const project = projects.items[0]!;
      const tasks = await api<{ items: { id: string; key: string }[] }>(page, `/projects/${project.id}/tasks?limit=2`);
      const [design, asking] = tasks.items;
      const at = new Date().toISOString();
      const id = '01KDESIGNREVIEW000000000001';
      const shots = [
        { id: '01KDESIGNSHOT0000000000001', name: 'usage-1280.png' },
        { id: '01KDESIGNSHOT0000000000002', name: 'usage-390.png' },
      ];
      const item: Record<string, unknown> = {
        ...seeded.items[0],
        id,
        type: 'approval',
        gate: 'design',
        status: 'open',
        urgency: 'normal',
        blocking: false,
        project_id: project.id,
        run_id: null,
        node_id: null,
        account_id: null,
        dedup_key: null,
        default_option: null,
        auto_resolve_at: null,
        answer: null,
        thread: [],
        task_ids: [design!.id, asking!.id],
        title: `Review the design ${design!.key}: Design the registry usage page`,
        context: [
          `A design run finished **${design!.key} Design the registry usage page** and sent it to review.`,
          `Proposal: \`docs/design/proposals/${design!.key}/\` on the run's branch (merged into the merge branch after the run).`,
          '**Approve** to let the implementation start (its dev runs get this design to match); **Request changes** with what to change: the design task goes back to a design run with your text, starting from this proposal.',
          `## Screenshots\n${shots.map((s) => `- [${s.name}](/api/v1/artifacts/${s.id}/content)`).join('\n')}`,
          "## Summary (the run's handoff)\nTwo artboards: filled and empty; open question: show bytes or GB?",
        ].join('\n\n'),
        options: [
          { key: 'approve', label: 'Approve', description: 'The design is done; its implementation may start.' },
          {
            key: 'changes',
            label: 'Request changes',
            description: 'Say what to change: the design goes back to a design run with your text.',
          },
        ],
        created_by: 'run:01KDESIGNRUN00000000000001',
        created_at: at,
        updated_at: at,
      };
      // The screenshots: real PNGs of this page at the two widths.
      await page.goto(`${base()}/`);
      await settle(page);
      const png = await page.screenshot();
      await page.route('**/api/v1/inbox?**', async (r) => {
        if (r.request().method() !== 'GET') return r.fallback();
        const url = new URL(r.request().url());
        // A request the page dropped while navigating (the phone list refetches) is let go.
        const res = await r.fetch().catch(() => null);
        const body = (await res?.json().catch(() => null)) as { items: Record<string, unknown>[] } | null;
        if (!res || !body) return r.abort().catch(() => undefined);
        const type = url.searchParams.get('type');
        const extra = (!type || type === 'approval') && url.searchParams.get('status') === item.status ? [item] : [];
        return r.fulfill({ response: res, json: { ...body, items: [...extra, ...body.items] } });
      });
      await page.route(`**/api/v1/inbox/${id}`, (r) => r.fulfill({ json: item }));
      await page.route(`**/api/v1/tasks/${design!.id}/attachments**`, (r) =>
        r.fulfill({
          json: {
            items: shots.map((s) => ({
              id: s.id,
              project_id: project.id,
              run_id: '01KDESIGNRUN00000000000001',
              task_ids: [design!.id],
              kind: 'screenshot',
              name: s.name,
              mime: 'image/png',
              size: png.length,
              sha256: 'x',
              created_by: 'run:01KDESIGNRUN00000000000001',
              created_at: at,
              expires_at: '2027-01-01T00:00:00.000Z',
            })),
            next_cursor: null,
          },
        }),
      );
      for (const s of shots) {
        await page.route(`**/api/v1/artifacts/${s.id}/content`, (r) =>
          r.fulfill({ body: png, contentType: 'image/png' }),
        );
      }
      const answers: unknown[] = [];
      await page.route(`**/api/v1/inbox/${id}/answer`, async (r) => {
        const body = r.request().postDataJSON() as { option?: string; text?: string };
        answers.push(body);
        Object.assign(item, {
          status: 'resolved',
          answer: { option: body.option ?? null, text: body.text ?? null, by: 'owner', at },
        });
        await r.fulfill({ json: item });
      });

      await page.goto(`${base()}/inbox?item=${id}`);
      await settle(page);
      const screens = page.locator('section:has(> h3:text-is("Screenshots"))');
      await expect(screens.getByRole('button', { name: /^View usage-/ })).toHaveCount(2);
      await expect(screens.locator('img').first()).toHaveJSProperty('complete', true);
      await page.getByText('How answering works').click();
      await expect(page.getByText('Approve marks the design done and lets its implementation start')).toBeVisible();
      // The context is rendered Markdown, without the screenshot links the gallery shows (VM-572).
      const context = page.locator('section:has(> h3:text-is("Context"))');
      await expect(context.locator('strong').first()).toBeVisible();
      await expect(context.getByText("Summary (the run's handoff)")).toBeVisible();
      for (const raw of ['**', '## ', '/api/v1/artifacts', 'usage-1280.png'])
        await expect(context).not.toContainText(raw);
      await check(page, w, info, 'inbox-design-review');
      await screens.getByRole('button', { name: 'View usage-390.png' }).click();
      await expect(page.getByRole('dialog')).toBeVisible();
      await check(page, w, info, 'inbox-design-review-lightbox');
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);

      // Request changes needs a text: Answer stays off until there is one.
      const options = page.locator('section:has(> h3:text-is("Options"))');
      await options.getByRole('button', { name: /Request changes/ }).click();
      await expect(page.getByText('What should change?')).toBeVisible();
      const answer = page.getByRole('button', { name: 'Answer', exact: true });
      await expect(answer).toBeDisabled();
      await page.getByPlaceholder(/Describe the changes/).fill('Show bytes, not GB; add the error state.');
      await check(page, w, info, 'inbox-design-review-changes');
      await answer.click();
      await expect
        .poll(() => answers)
        .toEqual([{ option: 'changes', text: 'Show bytes, not GB; add the error state.' }]);
      expect(w.problems).toEqual([]);
    },
  );
  await part(
    page,
    'inbox: design variants side by side — screenshots per variant, Pick one, Request changes to one (VM-504)',
    async () => {
      const w = watch(page);
      // A variants review item (stubbed: no design runs in the seed): the design and two variant subtasks.
      const seeded = await api<{ items: Record<string, unknown>[] }>(page, '/inbox?status=open&limit=1');
      const projects = await api<{ items: { id: string; slug: string }[] }>(page, '/projects');
      // A project with three tasks: the design and its two variants.
      let project = projects.items[0]!;
      let picked: { id: string; key: string }[] = [];
      for (const p of projects.items) {
        const list = await api<{ items: { id: string; key: string }[] }>(page, `/projects/${p.id}/tasks?limit=3`);
        if (list.items.length === 3) {
          project = p;
          picked = list.items;
          break;
        }
      }
      const [design, claude, codex] = picked;
      const at = new Date().toISOString();
      const id = '01KDESIGNVARIANTS000000001';
      const variants = [
        {
          name: 'claude',
          task: claude!,
          provider: 'claude',
          model: 'claude-opus-5-5',
          effort: 'high',
          cost: 1.84,
          handoff:
            'Two artboards per state: filled, empty, error, a very long project name and 中文 / العربية labels. Open question: show bytes or GB in the usage column?',
          shots: ['01KDESIGNVSHOT00000000001', '01KDESIGNVSHOT00000000002'],
          run: '01KDESIGNVRUNC000000000001',
        },
        {
          name: 'codex',
          task: codex!,
          provider: 'codex',
          model: 'gpt-6-luna',
          effort: 'high',
          cost: 0.97,
          handoff: 'A denser table with inline bars; the phone layout stacks the bars under each row.',
          shots: ['01KDESIGNVSHOT00000000003', '01KDESIGNVSHOT00000000004'],
          run: '01KDESIGNVRUNX000000000001',
        },
      ];
      const shotName = (v: (typeof variants)[number], i: number) => `${v.name}-${i === 0 ? '1280' : '390'}.png`;
      const item: Record<string, unknown> = {
        ...seeded.items[0],
        id,
        type: 'approval',
        gate: 'design',
        status: 'open',
        urgency: 'normal',
        blocking: false,
        project_id: project.id,
        run_id: null,
        node_id: null,
        account_id: null,
        dedup_key: null,
        default_option: null,
        auto_resolve_at: null,
        answer: null,
        thread: [],
        task_ids: [design!.id, claude!.id, codex!.id],
        title: `Pick a design for ${design!.key}: Design the registry usage page`,
        context: [
          `2 variants of the design **${design!.key} Design the registry usage page** are ready: pick the one to build.`,
          ...variants.map(
            (v) =>
              `## Variant ${v.name} — ${v.task.key}\n\n${v.provider} ${v.model} (${v.effort}) · cost $${v.cost.toFixed(2)} · folder \`docs/design/proposals/${design!.key}/${v.name}/\``,
          ),
        ].join('\n\n'),
        options: [
          ...variants.map((v) => ({ key: `pick:${v.name}`, label: `Pick ${v.name}` })),
          { key: 'changes', label: 'Request changes', description: 'Every variant goes back to its design run.' },
          ...variants.map((v) => ({
            key: `changes:${v.name}`,
            label: `Request changes to ${v.name}`,
            description: `Only variant ${v.name} goes back to its design run with your text; the others wait.`,
          })),
        ],
        created_by: 'run:01KDESIGNRUN00000000000002',
        created_at: at,
        updated_at: at,
      };
      await page.goto(`${base()}/`);
      await settle(page);
      const png = await page.screenshot();
      await page.route('**/api/v1/inbox?**', async (r) => {
        if (r.request().method() !== 'GET') return r.fallback();
        const url = new URL(r.request().url());
        const res = await r.fetch().catch(() => null);
        const body = (await res?.json().catch(() => null)) as { items: Record<string, unknown>[] } | null;
        if (!res || !body) return r.abort().catch(() => undefined);
        const type = url.searchParams.get('type');
        const extra = (!type || type === 'approval') && url.searchParams.get('status') === item.status ? [item] : [];
        return r.fulfill({ response: res, json: { ...body, items: [...extra, ...body.items] } });
      });
      await page.route(`**/api/v1/inbox/${id}`, (r) => r.fulfill({ json: item }));
      for (const v of variants) {
        await page.route(`**/api/v1/tasks/${v.task.id}`, async (r) => {
          if (r.request().method() !== 'GET') return r.fallback();
          const res = await r.fetch();
          const task = await res.json();
          return r.fulfill({ response: res, json: { ...task, handoff: v.handoff } });
        });
        await page.route(`**/api/v1/tasks/${v.task.id}/attachments**`, (r) =>
          r.fulfill({
            json: {
              items: v.shots.map((sid, i) => ({
                id: sid,
                project_id: project.id,
                run_id: v.run,
                task_ids: [v.task.id],
                kind: 'screenshot',
                name: shotName(v, i),
                mime: 'image/png',
                size: png.length,
                sha256: 'x',
                created_by: `run:${v.run}`,
                created_at: at,
                expires_at: '2027-01-01T00:00:00.000Z',
              })),
              next_cursor: null,
            },
          }),
        );
        for (const sid of v.shots) {
          await page.route(`**/api/v1/artifacts/${sid}/content`, (r) =>
            r.fulfill({ body: png, contentType: 'image/png' }),
          );
        }
      }
      // The variants' runs: the column shows provider, model, effort and cost.
      await page.route('**/api/v1/runs?**', async (r) => {
        const url = new URL(r.request().url());
        const v = variants.find((x) => url.searchParams.get('filter[task_ids]') === x.task.id);
        if (!v) return r.fallback();
        return r.fulfill({
          json: {
            items: [
              {
                id: v.run,
                project_id: project.id,
                mode: 'design',
                status: 'succeeded',
                provider: v.provider,
                model: v.model,
                effort: v.effort,
                task_ids: [v.task.id],
                usage: { input: 1000, output: 500, cache_read: 0, cache_write: 0, cost_usd: v.cost },
                created_at: at,
              },
            ],
            next_cursor: null,
          },
        });
      });
      const answers: unknown[] = [];
      await page.route(`**/api/v1/inbox/${id}/answer`, async (r) => {
        const body = r.request().postDataJSON() as { option?: string; text?: string };
        answers.push(body);
        Object.assign(item, {
          status: 'resolved',
          answer: { option: body.option ?? null, text: body.text ?? null, by: 'owner', at },
        });
        await r.fulfill({ json: item });
      });

      await page.goto(`${base()}/inbox?item=${id}`);
      await settle(page);
      const col = (name: string) => page.getByTestId(`variant-${name}`);
      await expect(page.getByTestId('design-variants').getByRole('heading')).toHaveCount(2);
      await expect(col('claude')).toContainText('claude · claude-opus-5-5 · high');
      await expect(col('codex')).toContainText('codex · gpt-6-luna · high');
      await expect(col('claude')).toContainText('$1.84');
      await expect(col('codex').getByRole('button', { name: /^View codex-/ })).toHaveCount(2);
      await expect(col('codex').locator('img').first()).toHaveJSProperty('complete', true);
      await col('claude').getByText('Summary').click();
      await expect(col('claude')).toContainText('中文 / العربية');
      await page.getByText('How answering works').click();
      await expect(page.getByText('Pick makes that variant the design')).toBeVisible();
      // Pick sits in the columns; the option buttons only request changes.
      const options = page.locator('section:has(> h3:text-is("Options"))');
      await expect(options.getByRole('button', { name: /^Pick/ })).toHaveCount(0);
      await check(page, w, info, 'inbox-design-variants');
      await col('codex').getByRole('button', { name: 'View codex-390.png' }).click();
      await expect(page.getByRole('dialog')).toBeVisible();
      await check(page, w, info, 'inbox-design-variants-lightbox');
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);

      // Request changes to one variant needs a text first.
      await options.getByRole('button', { name: /Request changes to claude/ }).click();
      await expect(page.getByText('What should change?')).toBeVisible();
      const answer = page.getByRole('button', { name: 'Answer', exact: true });
      await expect(answer).toBeDisabled();
      await page.getByPlaceholder(/Describe the changes/).fill('Larger type in the table.');
      await check(page, w, info, 'inbox-design-variants-changes');
      await options.getByRole('button', { name: /Request changes to claude/ }).click(); // unpick
      // Pick codex answers at once, with the note typed so far.
      await col('codex').getByRole('button', { name: 'Pick codex' }).click();
      await expect.poll(() => answers).toEqual([{ option: 'pick:codex', text: 'Larger type in the table.' }]);
      await expect(col('codex')).toContainText('picked');
      await check(page, w, info, 'inbox-design-variants-picked');
      expect(w.problems).toEqual([]);
    },
  );
  await part(page, 'inbox: a Re-login account item offers Re-login with the credential dialog (task 555)', async () => {
    const w = watch(page);
    const accounts = await api<{ items: { id: string; name: string; secret: string | null }[] }>(page, '/accounts');
    const vault = accounts.items.find((a) => a.secret)!;
    const items = await api<{ items: { id: string; type: string }[] }>(page, '/inbox?status=open');
    // Not a system health item: those get a Mute section of their own (VM-145).
    const target = items.items.find((i) => i.type !== 'health')!.id;
    // Seeded items carry no account: present one as a re-login item of a vault account (only the API shape is mocked).
    await page.route(`**/api/v1/inbox/${target}`, async (r) => {
      const res = await r.fetch();
      const item = await res.json();
      return r.fulfill({
        response: res,
        json: { ...item, title: `Re-login account ${vault.name}`, account_id: vault.id, node_id: null },
      });
    });
    await page.goto(`${base()}/inbox?item=${target}`);
    await settle(page);
    const section = page.locator('section:has(> h3:text-is("Account"))');
    await expect(section).toContainText(`Store a fresh credential for ${vault.name}`);
    await check(page, w, info, 'inbox-relogin');
    await section.getByRole('button', { name: 'Re-login' }).click();
    await expect(page.getByRole('dialog', { name: new RegExp(vault.name) })).toBeVisible();
    await check(page, w, info, 'inbox-relogin-dialog');
  });
});
