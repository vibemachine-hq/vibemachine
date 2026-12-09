/** Split from screens.spec.ts (VM-1428): the chat area. */
import { expect, loadMs, test, type Page, type WebSocketRoute } from './fixtures.js';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { chatRequestMessage } from '../packages/shared/src/schemas/chat-request.js';
import { watch, settle, check, api, SHOTS, base, type Item } from './helpers.js';

test(
  'controller chat: a resume the provider could not find shows the continuation note, not a failed turn (VM-252)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const global = await api<Item>(page, '/controller');
    const at = (s: number) => new Date(Date.now() - 60_000 + s * 1000).toISOString();
    const entries = [
      { seq: 1, at: at(0), events: [{ kind: 'session', sessionId: 'ab830ce3-7e86-4471-be18-43d09b9670d5' }] },
      {
        seq: 2,
        at: at(1),
        events: [{ kind: 'text', text: 'Deployed; the dev instance answers on its health check.' }],
      },
      { seq: 3, at: at(2), events: [{ kind: 'result', ok: true }] },
      {
        seq: 4,
        at: at(30),
        events: [
          {
            kind: 'error',
            message: 'No conversation found with session ID: 6972dedd-0000-4000-8000-000000000000',
            reason: 'resume_not_found',
          },
          { kind: 'result', ok: false },
        ],
      },
    ];
    await page.route(`**/api/v1/runs/${global.id}/transcript**`, async (r) => {
      const after = Number(new URL(r.request().url()).searchParams.get('after_seq') ?? 0);
      await r.fulfill({
        json: {
          run_id: global.id,
          format: 'normalized',
          items: entries.filter((e) => e.seq > after),
          last_seq: 4,
          next_after_seq: null,
        },
      });
    });
    await page.goto(`${base()}/controller`);
    await settle(page);
    const transcript = page.getByRole('region', { name: 'Transcript' }).last();
    await expect(
      transcript.getByRole('separator', { name: /could not be resumed .* continued in a new session/ }),
    ).toBeVisible();
    await expect(transcript.getByText('turn failed')).toHaveCount(0);
    await expect(transcript.getByText('No conversation found')).toHaveCount(0);
    await check(page, w, info, 'chat-resume-lost');
  },
);

test(
  'controller chat at its usage limit: a notice and a queued status line, not a failed answer (VM-645)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const global = await api<Item>(page, '/controller');
    const at = (s: number) => new Date(Date.now() - 120_000 + s * 1000).toISOString();
    const resetAt = new Date(Date.now() + 35 * 60_000).toISOString();
    const limitText = "You've hit your session limit · resets 5pm (UTC)";
    const entries = [
      { seq: 1, at: at(0), events: [{ kind: 'session', sessionId: 'ab830ce3-7e86-4471-be18-43d09b9670d5' }] },
      { seq: 2, at: at(1), events: [{ kind: 'text', text: 'Merged VM-12 into main.' }] },
      { seq: 3, at: at(2), events: [{ kind: 'result', ok: true }] },
      {
        seq: 4,
        at: at(60),
        events: [{ kind: 'limit', message: 'usage limit reached (five_hour)', reason: 'usage', resetAt }],
      },
      { seq: 5, at: at(61), events: [{ kind: 'limit', message: limitText, reason: 'usage' }] },
      {
        seq: 6,
        at: at(62),
        events: [
          { kind: 'limit', message: limitText },
          { kind: 'result', ok: false, summary: limitText },
        ],
      },
    ];
    await page.route(`**/api/v1/runs/${global.id}/transcript**`, async (r) => {
      const after = Number(new URL(r.request().url()).searchParams.get('after_seq') ?? 0);
      await r.fulfill({
        json: {
          run_id: global.id,
          format: 'normalized',
          items: entries.filter((e) => e.seq > after),
          last_seq: 6,
          next_after_seq: null,
        },
      });
    });
    const held = (id: string, actor: string, text: string, redelivery: boolean) => ({
      id,
      project_id: 'P',
      text,
      actor,
      inbox_item_id: null,
      reason: 'usage limit reached (five_hour)',
      limited_until: resetAt,
      redelivery,
      created_at: at(60),
    });
    await page.route('**/api/v1/controller/pending', (r) =>
      r.fulfill({
        json: {
          limited_until: resetAt,
          items: [
            held('M1', 'run:01M8Y8MZVNGKVC9S5S2TPE12M7', 'Merge the lost run branch', true),
            held('M2', 'owner', 'Перенеси VM-564 на перевірку, будь ласка', false),
          ],
        },
      }),
    );
    await page.goto(`${base()}/controller`);
    await settle(page);
    const transcript = page.getByRole('region', { name: 'Transcript' }).last();
    await expect(transcript.getByText('Usage limit reached', { exact: true })).toHaveCount(1);
    await expect(transcript.getByText('turn failed')).toHaveCount(0);
    await expect(
      page.getByRole('status').filter({ hasText: /Limited until \d\d:\d\d · 2 messages queued/ }),
    ).toBeVisible();
    await check(page, w, info, 'chat-usage-limit');
  },
);

test(
  'tool call groups: collapsed rows with counts, failed group open, expand all remembered (VM-51)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const shop = await api<Item>(page, '/projects/shop');
    const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
    const chat = runs.find((r) => r.mode === 'chat' && r.status === 'idle')!;
    await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
    await page.evaluate(() => localStorage.removeItem('vm-expand-tool-calls'));
    await page.reload();
    await settle(page);
    // The newest turn: 5 calls, one failed → the group is open and says so.
    const group = page.locator('[data-tool-group="5"]').last();
    await expect(group).toBeVisible();
    const header = group.getByRole('button', { name: /5 tool calls/ });
    await expect(header).toHaveAttribute('aria-expanded', 'true');
    await expect(header).toContainText('Bash ×2, Grep, Read, Edit');
    await expect(header).toContainText('1 failed');
    await check(page, w, info, 'tool-group-chat');
    await header.click();
    await expect(header).toHaveAttribute('aria-expanded', 'false');
    await page.screenshot({ path: join(SHOTS, info.project.name, 'tool-group-chat-collapsed.png') });

    // A run transcript (Codex: shell, MCP, patch in a row) shows the group collapsed; Expand all opens it and is remembered.
    const long = await api<Item>(page, '/projects/kvartyrna-bukhhalteriia');
    const lr = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${long.id}&limit=50`)).items;
    const testRun = lr.find((r) => r.mode === 'test' && r.status === 'running')!;
    await page.goto(`${base()}/projects/kvartyrna-bukhhalteriia/runs/${testRun.id}`);
    await settle(page);
    const runGroup = page.locator('[data-tool-group]').first();
    await expect(runGroup.getByRole('button', { name: /tool calls/ })).toHaveAttribute('aria-expanded', 'false');
    await check(page, w, info, 'tool-group-run');
    await page.getByRole('button', { name: 'Expand all tool calls' }).click();
    await expect(runGroup.getByRole('button', { name: /tool calls/ })).toHaveAttribute('aria-expanded', 'true');
    await page.reload();
    await settle(page);
    await expect(page.getByRole('button', { name: 'Expand all tool calls' })).toHaveAttribute('aria-pressed', 'true');
    await expect(
      page
        .locator('[data-tool-group]')
        .first()
        .getByRole('button', { name: /tool calls/ }),
    ).toHaveAttribute('aria-expanded', 'true');
    await check(page, w, info, 'tool-group-run-expanded');
    await page.evaluate(() => localStorage.removeItem('vm-expand-tool-calls'));
  },
);

test(
  'chat Sleep (VM-957, VM-967): a running chat offers Sleep (phones: in the session menu), the request asks the node to sleep, an idle one reads sleeping',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const shop = await api<Item>(page, '/projects/shop');
    const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
    const chat = runs.find((r) => r.mode === 'chat' && r.status === 'idle')!;
    let status = 'running';
    const bodies: unknown[] = [];
    // The seeded chat is idle and its node never connects: the run shows as running until the (mocked) sleep.
    await page.route(`**/api/v1/runs/${chat.id}`, async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      const res = await r.fetch();
      await r.fulfill({ response: res, json: { ...(await res.json()), status } });
    });
    await page.route(`**/api/v1/runs/${chat.id}/control`, async (r) => {
      bodies.push(r.request().postDataJSON());
      status = 'idle';
      const res = await page.request.get(`${base()}/api/v1/runs/${chat.id}`);
      await r.fulfill({ json: { ...(await res.json()), status: 'running' } });
    });
    await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
    await settle(page);
    mkdirSync(join(SHOTS, info.project.name), { recursive: true });
    const phone = info.project.name === 'phone';
    const menu = page.getByRole('button', { name: 'Session actions' });
    // Phones fold the session actions into one menu so the state stays readable; Sleep is its first item (VM-967).
    const sleep = phone
      ? page.getByRole('menuitem', { name: 'Sleep', exact: true })
      : page.getByRole('button', { name: 'Sleep', exact: true });
    if (phone) {
      await expect(page.getByRole('button', { name: 'Sleep', exact: true })).toBeHidden();
      await expect(page.getByText('running', { exact: true }).filter({ visible: true }).first()).toBeVisible();
      await page.screenshot({ path: join(SHOTS, info.project.name, 'vm957-chat-phone.png') });
      await menu.click();
    }
    await expect(sleep).toBeVisible();
    await page.screenshot({ path: join(SHOTS, info.project.name, 'vm957-chat-sleep-running.png') });
    await sleep.click();
    await expect.poll(() => bodies).toEqual([{ action: 'sleep' }]);
    await expect(page.getByText('sleeping', { exact: true }).filter({ visible: true }).first()).toBeVisible();
    if (phone) {
      await expect(page.getByRole('menu', { name: 'Session actions' })).toHaveCount(0);
      await menu.click();
    }
    await expect(sleep).toHaveCount(0);
    await page.screenshot({ path: join(SHOTS, info.project.name, 'vm957-chat-sleeping.png') });
    expect(w.problems, 'chat sleep: errors').toEqual([]);
  },
);

test(
  'chat request (VM-994): a pending request is a window in the chat; a quick answer sends it and leaves one line',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const shop = await api<Item>(page, '/projects/shop');
    const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
    const chat = runs.find((r) => r.mode === 'chat' && r.status === 'idle')!;
    // Mocked: the seeded chat's node never connects, so a real answer could not be delivered; no state is left behind.
    const request = {
      id: '01M96Z00000000000000000E2E',
      project_id: shop.id,
      run_id: chat.id,
      kind: 'text',
      spec: {
        title: 'Which region should the deploy use? Яка область для розгортання?',
        text: 'The **staging** cluster runs in both; pick one or write another.',
        options: ['eu-west-1', 'us-east-1', 'a much longer option that has to wrap or truncate on a phone screen'],
      },
      state: 'pending',
      answer: null as unknown,
      summary: null as string | null,
      resolved_by: null as string | null,
      delivered_to: null as string | null,
      created_by: `run:${chat.id}`,
      // After the seeded chat's newest turn (seed-ui.mjs dates it an hour ahead): a pending request is the newest item;
      // mid-transcript the windowed list would not mount it.
      created_at: new Date(Date.now() + 2 * 3600_000).toISOString(),
      resolved_at: null as string | null,
      expires_at: new Date(Date.now() + 7 * 86400_000).toISOString(),
    };
    const answers: unknown[] = [];
    await page.route(`**/api/v1/runs/${chat.id}/chat-requests*`, (r) => r.fulfill({ json: { items: [request] } }));
    await page.route(`**/api/v1/chat-requests/${request.id}/answer`, async (r) => {
      answers.push(r.request().postDataJSON());
      Object.assign(request, {
        state: 'answered',
        answer: { text: 'eu-west-1' },
        summary: 'eu-west-1',
        resolved_by: 'owner',
        delivered_to: chat.id,
        resolved_at: new Date().toISOString(),
      });
      await r.fulfill({ json: request });
    });
    await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
    await settle(page);
    const card = page.getByTestId('chat-request');
    await expect(card).toHaveAttribute('data-state', 'pending');
    await expect(card.getByRole('heading', { name: /Which region should the deploy use\?/ })).toBeVisible();
    await expect(card.getByRole('textbox', { name: /^Answer:/ })).toBeVisible();
    await card.scrollIntoViewIfNeeded();
    await check(page, w, info, 'vm994-chat-request-pending', { keepLayout: true });
    await card.getByRole('group', { name: 'Quick answers' }).getByRole('button', { name: 'eu-west-1' }).click();
    await expect.poll(() => answers).toEqual([{ answer: { text: 'eu-west-1' } }]);
    await expect(card).toHaveAttribute('data-state', 'answered');
    await expect(card).toContainText('answered: eu-west-1');
    await check(page, w, info, 'vm994-chat-request-answered', { keepLayout: true });
  },
);

test(
  'secret window (VM-995): paste or generate an SSH key pair in the chat; the answered window shows the public key',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const shop = await api<Item>(page, '/projects/shop');
    const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
    const chat = runs.find((r) => r.mode === 'chat' && r.status === 'idle')!;
    // Mocked like VM-994's window: the seeded chat's node never connects, so a real answer could not be delivered.
    const request = {
      id: '01M96Z00000000000000000E2S',
      project_id: shop.id,
      run_id: chat.id,
      kind: 'secret',
      spec: {
        name: 'WEB1_DEPLOY_SSH_KEY',
        scope: 'project',
        project: 'shop',
        type: 'ssh_private_key',
        description: 'SSH key for deploys to **web-1** (ключ для розгортання).',
        public_key_hint: '~/.ssh/authorized_keys of deploy@web-1',
      },
      state: 'pending',
      answer: null as unknown,
      summary: null as string | null,
      resolved_by: null as string | null,
      delivered_to: null as string | null,
      created_by: `run:${chat.id}`,
      // After the seeded chat's newest turn, as in the VM-994 test above.
      created_at: new Date(Date.now() + 2 * 3600_000).toISOString(),
      resolved_at: null as string | null,
      expires_at: new Date(Date.now() + 7 * 86400_000).toISOString(),
    };
    const publicKey = `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${'x'.repeat(43)} vibemachine-web1_deploy_ssh_key`;
    const answers: unknown[] = [];
    await page.route(`**/api/v1/runs/${chat.id}/chat-requests*`, (r) => r.fulfill({ json: { items: [request] } }));
    await page.route(`**/api/v1/chat-requests/${request.id}/answer`, async (r) => {
      answers.push(r.request().postDataJSON());
      Object.assign(request, {
        state: 'answered',
        answer: {
          name: 'WEB1_DEPLOY_SSH_KEY',
          scope: 'project',
          type: 'ssh_private_key',
          project: 'shop',
          public_key: publicKey,
        },
        summary: 'WEB1_DEPLOY_SSH_KEY (project shop, SSH private key, key pair generated)',
        resolved_by: 'owner',
        delivered_to: chat.id,
        resolved_at: new Date().toISOString(),
      });
      await r.fulfill({ json: request });
    });
    await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
    await settle(page);
    const card = page.getByTestId('chat-request');
    await expect(card).toHaveAttribute('data-state', 'pending');
    await expect(card).toHaveAttribute('data-kind', 'secret');
    await expect(card.getByRole('heading', { name: 'Secret WEB1_DEPLOY_SSH_KEY' })).toBeVisible();
    await expect(card.getByRole('textbox', { name: 'Name' })).toHaveValue('WEB1_DEPLOY_SSH_KEY');
    await expect(card.getByRole('radio', { name: 'Project shop' })).toHaveAttribute('aria-checked', 'true');
    // Paste: a multi-line key, masked; the submit is enabled once there is a value.
    const store = card.getByRole('button', { name: 'Store secret' });
    await expect(store).toBeDisabled();
    await card
      .getByRole('textbox', { name: 'SSH private key value' })
      .fill('-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n');
    await expect(store).toBeEnabled();
    await card.scrollIntoViewIfNeeded();
    await check(page, w, info, 'vm995-secret-pending', { keepLayout: true });
    // Generate instead: switching drops the pasted value; the master generates the pair.
    await card.getByRole('radio', { name: 'Generate key pair' }).click();
    await expect(card.getByTestId('secret-generate')).toContainText('authorized_keys of deploy@web-1');
    await card.getByRole('button', { name: 'Generate key pair' }).click();
    await expect
      .poll(() => answers)
      .toEqual([{ answer: { source: 'generate', name: 'WEB1_DEPLOY_SSH_KEY', scope: 'project' } }]);
    await expect(card).toHaveAttribute('data-state', 'answered');
    await expect(card).toContainText('answered: WEB1_DEPLOY_SSH_KEY (project shop');
    await expect(card.getByRole('textbox', { name: 'Public key' })).toHaveValue(publicKey);
    await expect(card.getByRole('button', { name: 'Copy public key' })).toBeVisible();
    await check(page, w, info, 'vm995-secret-answered', { keepLayout: true });
  },
);

test(
  'questions window (VM-996): several questions with options, a recommended one and Other, submitted at once',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const { chat, request, answers } = await mockedRequest(page, '01M96Z00000000000000000E2Q', 'questions', {
      title: 'Deploy setup · Налаштування розгортання',
      text: 'Three decisions before the **first** deploy.',
      questions: [
        {
          id: 'strategy',
          question: 'How should the deploy roll out?',
          options: ['blue-green', { value: 'rolling', description: 'one host at a time, no second stack needed' }],
          recommended: 'rolling',
          multi: false,
          other: true,
          required: false,
        },
        {
          id: 'checks',
          question: 'Which checks gate it?',
          options: [
            'smoke',
            'load',
            'a very long option text that has to wrap on a phone without pushing the page sideways',
          ],
          multi: true,
          other: true,
          required: true,
        },
        { id: 'notes', question: 'Anything else? 他に何か？', options: [], multi: false, other: true, required: false },
      ],
    });
    await page.route(`**/api/v1/chat-requests/${request.id}/answer`, async (r) => {
      const body = r.request().postDataJSON() as { answer: unknown };
      answers.push(body);
      Object.assign(request, {
        state: 'answered',
        answer: body.answer,
        summary: 'strategy: blue-green · checks: smoke, Other: a11y · 1 unanswered',
        resolved_by: 'owner',
        delivered_to: chat.id,
        resolved_at: new Date().toISOString(),
      });
      await r.fulfill({ json: request });
    });
    await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
    await settle(page);
    const card = page.getByTestId('chat-request');
    await expect(card).toHaveAttribute('data-kind', 'questions');
    await expect(card.getByRole('radio', { name: /^rolling/ })).toBeChecked();
    const submit = card.getByRole('button', { name: 'Submit answers' });
    await expect(submit).toBeDisabled(); // 'checks' is required
    await card.scrollIntoViewIfNeeded();
    await check(page, w, info, 'vm996-questions-pending', { keepLayout: true });
    await card.getByRole('radio', { name: /^blue-green/ }).check();
    await card.getByRole('checkbox', { name: /^smoke/ }).check();
    await card.getByRole('textbox', { name: 'Other answer: Which checks gate it?' }).fill('a11y');
    await expect(submit).toBeEnabled();
    await submit.click();
    await expect
      .poll(() => answers)
      .toEqual([
        {
          answer: {
            answers: { strategy: { selected: ['blue-green'] }, checks: { selected: ['smoke'], other: 'a11y' } },
          },
        },
      ]);
    await expect(card).toHaveAttribute('data-state', 'answered');
    await expect(card.getByRole('list', { name: 'Answers' })).toContainText('smoke, Other: a11y');
    await check(page, w, info, 'vm996-questions-answered', { keepLayout: true });
  },
);

test(
  'chat request answer (VM-1150): the delivered answer is a compact row on a phone, its JSON one tap away',
  { tag: '@both' },
  async ({ page }, info) => {
    test.skip(
      info.project.name !== 'phone',
      'the raw JSON bubble filled the phone screen; desktop renders the same row',
    );
    const flags = { multi: false, other: true, required: false };
    const spec = {
      title: 'Інбокс: 2 рішення',
      questions: [
        {
          id: 'nightly_heavy',
          question: 'Nightly heavy suite?',
          options: ['Поки ні: додати разом з M15', 'Now'],
          ...flags,
        },
        {
          id: 'smoke_accounts',
          question: 'Smoke test accounts?',
          options: ['Чекліст ок: закрий VM-861, акаунти створю пізніше'],
          ...flags,
        },
      ],
    };
    const answer = {
      answers: {
        nightly_heavy: { selected: ['Поки ні: додати разом з M15'] },
        smoke_accounts: { selected: ['Чекліст ок: закрий VM-861, акаунти створю пізніше'] },
      },
    };
    const { chat, request } = await mockedRequest(page, '01M96Z00000000000000001150', 'questions', spec);
    Object.assign(request, {
      state: 'answered',
      answer,
      summary: 'nightly_heavy: Поки ні · smoke_accounts: Чекліст ок',
      resolved_by: 'owner',
      delivered_to: chat.id,
      resolved_at: new Date(Date.now() + 2 * 3600_000 + 60_000).toISOString(),
    });
    const text = chatRequestMessage({ id: request.id, kind: 'questions', spec }, answer);
    // The delivered input, linked to its request by data (no delivery record: its own text is shown).
    await page.route(`**/api/v1/activity?*`, (r) => {
      const q = new URL(r.request().url()).searchParams;
      if (q.get('run') !== chat.id || q.get('type') !== 'run.input') return r.fallback();
      return r.fulfill({
        json: {
          items: [
            {
              id: '01M96Z0000000000000000115E',
              ts: request.resolved_at,
              type: 'run.input',
              actor: 'owner',
              project_id: chat.project_id,
              run_id: chat.id,
              summary: 'message from owner',
              data: {
                text,
                input_id: '01M96Z0000000000000000115K',
                chat_request_id: request.id,
                chat_request_kind: 'questions',
              },
            },
          ],
          next_cursor: null,
        },
      });
    });
    const w = watch(page);
    for (const theme of ['light', 'dark'] as const) {
      await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
      await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
      await page.reload();
      await settle(page);
      const row = page.locator(`[data-chat-answer="${request.id}"]`);
      await row.scrollIntoViewIfNeeded();
      await expect(row).toContainText('owner · answered');
      await expect(row).toContainText('Nightly heavy suite? → Поки ні: додати разом з M15');
      await expect(row).toContainText('Smoke test accounts? → Чекліст ок');
      // No JSON and no raw bubble by default; the agent's text opens from the row.
      await expect(page.getByText('"request_id"')).toBeHidden();
      await expect(page.locator('[data-owner-message]').filter({ hasText: '[chat request' })).toHaveCount(0);
      const box = await row.boundingBox();
      expect(box!.height, 'the answer row stays compact on a phone').toBeLessThan(260);
      await check(page, w, info, `vm1150-answer-row-${theme}`, { keepLayout: true });
      await row.getByText('Message sent to the agent').click();
      await expect(row.locator('pre')).toContainText('"request_id"');
    }
  },
);

test(
  'form window (VM-996): typed fields, a node picker and a file upload, submitted at once',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const { chat, request, answers } = await mockedRequest(page, '01M96Z00000000000000000E2F', 'form', {
      title: 'Deploy target',
      text: 'Where the controller should deploy **shop**.',
      fields: [
        { id: 'host', label: 'Host', type: 'text', required: true, placeholder: 'web-1.example.com' },
        {
          id: 'port',
          label: 'SSH port',
          type: 'number',
          integer: true,
          min: 1,
          max: 65535,
          default: 22,
          required: false,
        },
        { id: 'env', label: 'Environment', type: 'select', options: ['staging', 'production'], required: false },
        { id: 'dry', label: 'Dry run first', type: 'toggle', default: true, required: false },
        { id: 'node', label: 'Build on node', type: 'node', required: false },
        {
          id: 'config',
          label: 'Server config or screenshot',
          type: 'file',
          required: true,
          help: 'nginx.conf or a screenshot of the panel',
        },
      ],
      submit_label: 'Save target',
    });
    await page.route(`**/api/v1/chat-requests/${request.id}/answer`, async (r) => {
      answers.push(r.request().postDataJSON());
      Object.assign(request, {
        state: 'answered',
        answer: {
          values: {
            host: 'web-1.example.com',
            port: 2222,
            dry: true,
            node: 'pi5-master',
            config: { name: 'nginx.conf', mime: 'text/plain', size: 13, attachment: 'config-nginx.conf' },
          },
        },
        summary: 'Host: web-1.example.com · SSH port: 2222',
        resolved_by: 'owner',
        delivered_to: chat.id,
        resolved_at: new Date().toISOString(),
      });
      await r.fulfill({ json: request });
    });
    await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
    await settle(page);
    const card = page.getByTestId('chat-request');
    await expect(card).toHaveAttribute('data-kind', 'form');
    const save = card.getByRole('button', { name: 'Save target' });
    await expect(save).toBeDisabled();
    await card.getByRole('textbox', { name: /^Host/ }).fill('web-1.example.com');
    await card.getByRole('spinbutton', { name: /^SSH port/ }).fill('2222');
    // The node picker lists the seeded nodes by name.
    const node = card.getByRole('combobox', { name: /^Build on node/ });
    await expect(node.locator('option', { hasText: 'pi5-master' })).toHaveCount(1);
    await node.selectOption('pi5-master');
    await card.locator('input[type="file"]').setInputFiles({
      name: 'nginx.conf',
      mimeType: 'text/plain',
      buffer: Buffer.from('listen 8080;\n'),
    });
    await expect(card.getByRole('button', { name: 'Remove nginx.conf' })).toBeVisible();
    await expect(save).toBeEnabled();
    await card.scrollIntoViewIfNeeded();
    await check(page, w, info, 'vm996-form-pending', { keepLayout: true });
    await save.click();
    await expect
      .poll(() => answers)
      .toEqual([
        {
          answer: {
            values: { host: 'web-1.example.com', port: 2222, dry: true, node: 'pi5-master' },
            files: {
              config: {
                name: 'nginx.conf',
                mime: 'text/plain',
                data: Buffer.from('listen 8080;\n').toString('base64'),
              },
            },
          },
        },
      ]);
    await expect(card).toHaveAttribute('data-state', 'answered');
    await expect(card.getByRole('list', { name: 'Values' })).toContainText('nginx.conf');
    await check(page, w, info, 'vm996-form-answered', { keepLayout: true });
  },
);

test(
  'apply as owner (VM-998): what, why, risk and a diff preview; Reject needs a reason, Apply sends the call',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const { chat, request, answers } = await mockedRequest(page, '01M96Z00000000000000000E2O', 'owner_action', {
      title: 'Remove push_public from the gates of shop',
      method: 'PATCH',
      path: '/projects/shop/config',
      body: { gates: { push_public: null } },
      what: 'Deletes the **push_public** gate of shop: pushes to the public mirror no longer wait for approval.',
      why: 'The mirror is private now (зеркало закрыто).',
      risk: 'high',
      diff: ' gates:\n-  push_public: owner\n+  (no gate)',
    });
    await page.route(`**/api/v1/chat-requests/${request.id}/answer`, async (r) => {
      const body = r.request().postDataJSON() as { answer: { decision: string; reason?: string } };
      answers.push(body);
      const rejected = body.answer.decision === 'reject';
      Object.assign(request, {
        state: 'answered',
        answer: rejected ? { decision: 'rejected', reason: body.answer.reason } : { decision: 'applied', status: 200 },
        summary: rejected ? `rejected: ${body.answer.reason}` : 'applied: PATCH /projects/shop/config → 200',
        resolved_by: 'owner',
        delivered_to: chat.id,
        resolved_at: new Date().toISOString(),
      });
      await r.fulfill({ json: request });
    });
    await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
    await settle(page);
    const card = page.getByTestId('chat-request');
    await expect(card).toHaveAttribute('data-kind', 'owner_action');
    await expect(card).toContainText('high risk');
    await expect(card).toContainText('The mirror is private now');
    await expect(card.getByText('PATCH /api/v1/projects/shop/config')).toBeVisible();
    await card.scrollIntoViewIfNeeded();
    await check(page, w, info, 'vm998-owner-action-pending', { keepLayout: true });
    // Reject asks for a reason first; Back returns to Apply.
    await card.getByRole('button', { name: 'Reject…' }).click();
    const reject = card.getByRole('button', { name: 'Reject', exact: true });
    await expect(reject).toBeDisabled();
    await card.getByRole('button', { name: 'Back' }).click();
    await card.getByRole('button', { name: 'Apply' }).click();
    await expect.poll(() => answers).toEqual([{ answer: { decision: 'apply' } }]);
    await expect(card).toHaveAttribute('data-state', 'answered');
    await expect(card).toContainText('applied: PATCH /projects/shop/config');
    await check(page, w, info, 'vm998-owner-action-applied', { keepLayout: true });
  },
);

test(
  'plan window (VM-999): untick and edit items, Apply selected; the per-item results show afterwards',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const task = (id: string, title: string, priority: number) => ({
      id,
      kind: 'task',
      title,
      checked: true,
      fields: [
        { key: 'type', value: 'feature', options: ['feature', 'bug', 'chore'] },
        { key: 'priority', value: priority },
        { key: 'acceptance', value: 'Pages of 50 with a cursor; the last page says so', multiline: true },
      ],
    });
    const { chat, request, answers } = await mockedRequest(page, '01M96Z00000000000000000E2P', 'plan', {
      title: 'Paging for the runs list',
      text: 'Three tasks and a decision; untick what you do not want.',
      items: [
        task('api', 'Cursor paging for GET /runs', 1),
        task('ui', 'Load more button on the runs page (довга назва, щоб перевірити перенос рядка на телефоні)', 2),
        task('cli', 'vibem run ls --cursor', 3),
        { id: 'mem', kind: 'memory', title: 'Decision: cursor paging everywhere', checked: false, fields: [] },
      ],
    });
    await page.route(`**/api/v1/chat-requests/${request.id}/answer`, async (r) => {
      answers.push(r.request().postDataJSON());
      Object.assign(request, {
        state: 'answered',
        answer: {
          approved: [
            {
              id: 'api',
              kind: 'task',
              title: 'Cursor paging for GET /runs and /tasks',
              fields: {},
              edited: ['title', 'priority'],
            },
            { id: 'cli', kind: 'task', title: 'vibem run ls --cursor', fields: {}, edited: [] },
          ],
          declined: ['ui', 'mem'],
          results: [
            { item: 'api', status: 'applied', ref: 'SHOP-90' },
            { item: 'cli', status: 'failed', note: 'duplicate of SHOP-12' },
          ],
        },
        summary: '2 of 4 approved (1 edited) · 1 applied, 1 failed',
        resolved_by: 'owner',
        delivered_to: chat.id,
        resolved_at: new Date().toISOString(),
      });
      await r.fulfill({ json: request });
    });
    await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
    await settle(page);
    const card = page.getByTestId('chat-request');
    await expect(card).toHaveAttribute('data-kind', 'plan');
    await expect(card).toContainText('3 of 4 selected');
    await card.getByRole('checkbox', { name: /^Include: Load more button/ }).uncheck();
    await card.getByRole('button', { name: 'Edit Cursor paging for GET /runs' }).click();
    await card
      .getByRole('textbox', { name: 'Title of Cursor paging for GET /runs' })
      .fill('Cursor paging for GET /runs and /tasks');
    await card.locator('[data-item="api"]').getByRole('spinbutton', { name: 'priority' }).fill('0');
    await card.scrollIntoViewIfNeeded();
    await check(page, w, info, 'vm999-plan-pending', { keepLayout: true });
    await card.getByRole('button', { name: 'Apply selected (2)' }).click();
    await expect
      .poll(() => answers)
      .toEqual([
        {
          answer: {
            items: [
              { id: 'api', approved: true, title: 'Cursor paging for GET /runs and /tasks', fields: { priority: 0 } },
              { id: 'ui', approved: false },
              { id: 'cli', approved: true },
              { id: 'mem', approved: false },
            ],
          },
        },
      ]);
    await expect(card).toHaveAttribute('data-state', 'answered');
    const items = card.getByRole('list', { name: 'Plan items' });
    await expect(items).toContainText('created SHOP-90');
    await expect(items).toContainText('failed: duplicate of SHOP-12');
    await check(page, w, info, 'vm999-plan-answered', { keepLayout: true });
  },
);

test(
  'diff window (VM-1000): config, prompt, lane and pipeline changes as a diff, unified or side by side; Apply and Reject',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const changes = [
      {
        id: '01M96Z00000000000000000ED1',
        spec: {
          title: 'Remove push_public from the gates of shop',
          target: 'config',
          subject: 'gates of project shop',
          format: 'yaml',
          before: 'gates:\n  deploy: owner\n  push_public: owner\n',
          after: 'gates:\n  deploy: owner\n',
          what: 'Pushes to the mirror no longer wait for approval.',
          risk: 'medium',
          apply: { method: 'PATCH', path: '/projects/shop/config', body: { gates: { push_public: null } } },
        },
      },
      {
        id: '01M96Z00000000000000000ED2',
        spec: {
          title: 'Dev prompt: one test command at a time',
          target: 'prompt',
          subject: 'prompt dev (project shop)',
          format: 'markdown',
          before: '## Tests\n- Run the tests of the files you touched.\n',
          after:
            '## Tests\n- Run the tests of the files you touched, one command at a time.\n- Never in the background.\n',
          risk: 'low',
        },
      },
      {
        id: '01M96Z00000000000000000ED3',
        spec: {
          title: 'Lane R order',
          target: 'lane',
          subject: 'lane R',
          before: 'SHOP-1\nSHOP-2\nSHOP-3\n',
          after: 'SHOP-2\nSHOP-1\nSHOP-3\n',
          risk: 'low',
        },
      },
      {
        id: '01M96Z00000000000000000ED4',
        spec: {
          title: 'Pipeline deploy-web: add a smoke step',
          target: 'pipeline',
          subject: 'pipeline deploy-web',
          format: 'yaml',
          before: 'steps:\n  - name: build\n    run: pnpm build\n  - name: deploy\n    run: ./deploy.sh\n',
          after:
            'steps:\n  - name: build\n    run: pnpm build\n  - name: deploy\n    run: ./deploy.sh\n  - name: smoke\n    run: curl -fsS https://shop.example.com/health\n',
          risk: 'low',
        },
      },
    ];
    const shop = await api<Item>(page, '/projects/shop');
    const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
    const chat = runs.find((r) => r.mode === 'chat' && r.status === 'idle')!;
    const requests = changes.map((c, i) => ({
      id: c.id,
      project_id: shop.id,
      run_id: chat.id,
      kind: 'diff',
      spec: c.spec,
      state: 'pending',
      answer: null as unknown,
      summary: null as string | null,
      resolved_by: null as string | null,
      delivered_to: null as string | null,
      created_by: `run:${chat.id}`,
      // After the seeded chat's newest turn, in order (as in the VM-994 test above).
      created_at: new Date(Date.now() + 2 * 3600_000 + i * 1000).toISOString(),
      resolved_at: null as string | null,
      expires_at: new Date(Date.now() + 7 * 86400_000).toISOString(),
    }));
    const answers: { id: string; body: unknown }[] = [];
    await page.route(`**/api/v1/runs/${chat.id}/chat-requests*`, (r) => r.fulfill({ json: { items: requests } }));
    await page.route('**/api/v1/chat-requests/*/answer', async (r) => {
      const id = r.request().url().split('/chat-requests/')[1]!.split('/')[0]!;
      const body = r.request().postDataJSON() as { answer: { decision: string; reason?: string } };
      answers.push({ id, body });
      const req = requests.find((x) => x.id === id)!;
      const rejected = body.answer.decision === 'reject';
      const owner = !!(req.spec as { apply?: unknown }).apply;
      Object.assign(req, {
        state: 'answered',
        answer: rejected
          ? { decision: 'rejected', reason: body.answer.reason }
          : owner
            ? { decision: 'applied', status: 200 }
            : { decision: 'approved' },
        summary: rejected
          ? `rejected: ${body.answer.reason}`
          : owner
            ? 'applied: PATCH /projects/shop/config → 200'
            : 'approved',
        resolved_by: 'owner',
        delivered_to: chat.id,
        resolved_at: new Date().toISOString(),
      });
      await r.fulfill({ json: req });
    });
    // The transcript is virtualised (VirtualList: rows within 900 px of the viewport are mounted). On an 844 px phone
    // the four tall diff cards at the end did not always fit that window, so the first one was sometimes not mounted
    // (VM-1231): a taller phone viewport keeps all four mounted; the width stays 390 px.
    if (info.project.name === 'phone') await page.setViewportSize({ width: 390, height: 2400 });
    await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
    await settle(page);
    const cards = page.locator('[data-testid="chat-request"][data-kind="diff"]');
    await expect(cards).toHaveCount(4);
    // By title: once answered a card becomes the compact done line, which has no data-kind.
    const config = page
      .locator('[data-testid="chat-request"]')
      .filter({ hasText: 'Remove push_public from the gates' });
    await expect(config).toContainText('Apply makes PATCH /api/v1/projects/shop/config with your rights');
    await expect(config).toContainText('push_public: owner');
    await config.getByRole('radio', { name: 'side by side' }).click();
    await expect(config.getByRole('region', { name: 'Before' })).toContainText('push_public: owner');
    await expect(config.getByRole('region', { name: 'After' })).not.toContainText('push_public');
    await config.scrollIntoViewIfNeeded();
    await check(page, w, info, 'vm1000-diff-config-side-by-side', { keepLayout: true });
    await config.getByRole('button', { name: 'Apply' }).click();
    await expect(config).toHaveAttribute('data-state', 'answered');
    await expect(config).toContainText('applied: PATCH /projects/shop/config');
    // The prompt, lane and pipeline diffs: Apply approves (the session makes the change), one is rejected with a reason.
    const prompt = page.locator('[data-testid="chat-request"]').filter({ hasText: 'Dev prompt: one test command' });
    await expect(prompt).toContainText('Never in the background.');
    await expect(prompt).toContainText('the session makes the change and reports the result here');
    await prompt.getByRole('button', { name: 'Apply' }).click();
    await expect(prompt).toContainText('answered: approved');
    const lane = page.locator('[data-testid="chat-request"]').filter({ hasText: 'Lane R order' });
    await lane.getByRole('button', { name: 'Reject…' }).click();
    await lane.getByRole('textbox', { name: 'Why reject' }).fill('SHOP-1 must stay first');
    await lane.getByRole('button', { name: 'Reject', exact: true }).click();
    await expect(lane).toContainText('rejected: SHOP-1 must stay first');
    const pipeline = page.locator('[data-testid="chat-request"]').filter({ hasText: 'Pipeline deploy-web' });
    await expect(pipeline).toContainText('curl -fsS https://shop.example.com/health');
    await pipeline.scrollIntoViewIfNeeded();
    await check(page, w, info, 'vm1000-diff-pipeline', { keepLayout: true });
    expect(answers.map((a) => [a.id.slice(-3), a.body])).toEqual([
      ['ED1', { answer: { decision: 'apply' } }],
      ['ED2', { answer: { decision: 'apply' } }],
      ['ED3', { answer: { decision: 'reject', reason: 'SHOP-1 must stay first' } }],
    ]);
  },
);

test(
  'progress card (VM-1001): a job and a run live in the chat with status, log tail, Stop, Retry and Open',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const shop = await api<Item>(page, '/projects/shop');
    const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
    const chat = runs.find((r) => r.mode === 'chat' && r.status === 'idle')!;
    const JOB = '01M96Z00000000000000000J0B';
    const RUN = '01M96Z0000000000000000RVN1';
    const NEXT = '01M96Z0000000000000000RVN2';
    const started = new Date(Date.now() - 95_000).toISOString();
    const progress: Record<string, Record<string, unknown>> = {
      PG1: {
        ref: { type: 'job', id: JOB },
        label: 'package_sync',
        status: 'running',
        ended: false,
        ok: false,
        percent: 40,
        message: 'nix profile for shop',
        error: null,
        created_at: started,
        started_at: started,
        ended_at: null,
        log: [
          'resolving jq 1.7.1, ripgrep 14.1.0',
          'fetching 12 store paths (38.2 MiB)',
          'building profile generation 7 — 日本語のログ行も折り返す',
        ],
        can_stop: true,
        can_retry: false,
        open_path: `/jobs?job=${JOB}`,
        project: null,
      },
      PG2: {
        ref: { type: 'run', id: RUN },
        label: 'dev',
        status: 'failed',
        ended: true,
        ok: false,
        percent: null,
        message: null,
        error: 'exit 1: pnpm test failed (3 files)',
        created_at: started,
        started_at: started,
        ended_at: new Date(Date.now() - 20_000).toISOString(),
        log: ['placement node-a', 'container started', 'agent exited with code 1'],
        can_stop: false,
        can_retry: true,
        open_path: `/projects/shop/runs/${RUN}`,
        project: 'shop',
      },
    };
    const request = (id: string, i: number, spec: Record<string, unknown>, answered?: Record<string, unknown>) => ({
      id: `01M96Z00000000000000000${id}`,
      project_id: shop.id,
      run_id: chat.id,
      kind: 'progress',
      spec,
      state: answered ? 'answered' : 'pending',
      answer: answered ?? null,
      summary: answered ? 'failed after 1m 15s: exit 1: pnpm test failed (3 files)' : null,
      resolved_by: answered ? 'system' : null,
      delivered_to: answered ? chat.id : null,
      created_by: `run:${chat.id}`,
      created_at: new Date(Date.now() + 2 * 3600_000 + i * 1000).toISOString(),
      resolved_at: answered ? new Date().toISOString() : null,
      expires_at: new Date(Date.now() + 7 * 86400_000).toISOString(),
    });
    const requests = [
      request('PG1', 0, {
        ref: { type: 'job', id: JOB },
        title: 'Job package_sync',
        what: 'Installing **jq** and **ripgrep** for the deploy scripts',
      }),
      request(
        'PG2',
        1,
        { ref: { type: 'run', id: RUN }, title: 'Run dev' },
        { ref: { type: 'run', id: RUN }, status: 'failed', ok: false, error: 'exit 1', retries: 0 },
      ),
    ];
    const calls: string[] = [];
    await page.route(`**/api/v1/runs/${chat.id}/chat-requests*`, (r) => r.fulfill({ json: { items: requests } }));
    await page.route('**/api/v1/chat-requests/*/progress', (r) => {
      const id = r.request().url().split('/chat-requests/')[1]!.split('/')[0]!;
      return r.fulfill({ json: progress[id.slice(-3)] });
    });
    await page.route(`**/api/v1/jobs/${JOB}/cancel`, async (r) => {
      calls.push('cancel job');
      Object.assign(progress.PG1!, {
        status: 'cancelled',
        ended: true,
        ended_at: new Date().toISOString(),
        can_stop: false,
        can_retry: true,
      });
      Object.assign(requests[0]!, {
        state: 'answered',
        answer: { ref: { type: 'job', id: JOB }, status: 'cancelled', ok: false, error: null, retries: 0 },
        summary: 'cancelled after 1m 40s',
        resolved_by: 'system',
      });
      await r.fulfill({ json: {} });
    });
    await page.route('**/api/v1/chat-requests/*/retry', async (r) => {
      calls.push(`retry ${r.request().url().split('/chat-requests/')[1]!.split('/')[0]!.slice(-3)}`);
      Object.assign(progress.PG2!, {
        ref: { type: 'run', id: NEXT },
        status: 'queued',
        ended: false,
        error: null,
        ended_at: null,
        started_at: null,
        created_at: new Date().toISOString(),
        log: [],
        can_stop: true,
        can_retry: false,
        open_path: `/projects/shop/runs/${NEXT}`,
      });
      Object.assign(requests[1]!, {
        state: 'pending',
        answer: null,
        summary: null,
        spec: { ref: { type: 'run', id: NEXT }, title: 'Run dev', retries: 1 },
      });
      await r.fulfill({ json: requests[1] });
    });
    await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
    await settle(page);
    const cards = page.locator('[data-testid="chat-request"][data-kind="progress"]');
    await expect(cards).toHaveCount(2);
    const job = cards.nth(0);
    await expect(job).toContainText('Job package_sync');
    await expect(job).toContainText('running');
    await expect(job).toContainText('40% · nix profile for shop');
    await expect(job.getByRole('progressbar', { name: 'Progress' })).toHaveAttribute('aria-valuenow', '40');
    await expect(job.getByLabel('Last log lines')).toContainText('building profile generation 7');
    await expect(job.getByRole('link', { name: 'Open' })).toHaveAttribute('href', `/jobs?job=${JOB}`);
    await expect(job.getByRole('button', { name: 'Retry' })).toHaveCount(0);
    await expect(job.getByRole('button', { name: 'Send answer' })).toHaveCount(0);
    const run = cards.nth(1);
    await expect(run).toHaveAttribute('data-state', 'answered');
    await expect(run).toContainText('exit 1: pnpm test failed (3 files)');
    await expect(run).toContainText('The session was told: failed after 1m 15s');
    await expect(run.getByRole('link', { name: 'Open' })).toHaveAttribute('href', `/projects/shop/runs/${RUN}`);
    await job.scrollIntoViewIfNeeded();
    await check(page, w, info, 'vm1001-progress-cards', { keepLayout: true });

    // Stop the job: it ends, the card shows the outcome the session was told.
    await job.getByRole('button', { name: 'Stop' }).click();
    await expect(job).toHaveAttribute('data-state', 'answered');
    await expect(job).toContainText('cancelled');
    await expect(job).toContainText('The session was told: cancelled after 1m 40s');
    await expect(job.getByRole('button', { name: 'Stop' })).toHaveCount(0);

    // Retry the failed run: the card follows the new run.
    await run.getByRole('button', { name: 'Retry' }).click();
    await expect(run).toHaveAttribute('data-state', 'pending');
    await expect(run).toContainText('queued');
    await expect(run).toContainText('retried 1×');
    await expect(run.getByRole('link', { name: 'Open' })).toHaveAttribute('href', `/projects/shop/runs/${NEXT}`);
    await run.scrollIntoViewIfNeeded();
    await check(page, w, info, 'vm1001-progress-retried', { keepLayout: true });
    expect(calls).toEqual(['cancel job', 'retry PG2']);
  },
);

test(
  'follow-up card (VM-1002): waiting with its condition and Cancel, fired with its result, the header requests panel (VM-1363)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const shop = await api<Item>(page, '/projects/shop');
    const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
    const chat = runs.find((r) => r.mode === 'chat' && r.status === 'idle')!;
    const fired = new Date(Date.now() - 600_000).toISOString();
    const request = (id: string, i: number, over: Record<string, unknown>) => ({
      id: `01M97Z00000000000000000${id}`,
      project_id: shop.id,
      run_id: chat.id,
      kind: 'follow_up',
      state: 'pending',
      answer: null,
      summary: null,
      resolved_by: null,
      delivered_to: null,
      created_by: `run:${chat.id}`,
      created_at: new Date(Date.now() + 2 * 3600_000 + i * 1000).toISOString(),
      resolved_at: null,
      expires_at: new Date(Date.now() + 7 * 86400_000).toISOString(),
      ...over,
    });
    const requests = [
      request('FU1', 0, {
        spec: {
          when: { on: 'task_merged', task: 'SHOP-12', task_id: '01M97Z0000000000000000TASK' },
          instruction:
            'Verify the **push** of SHOP-12 on main: run the checkout tests and tell the owner what failed — ' +
            '日本語の説明も折り返す. Then close the task.',
        },
      }),
      request('FU2', 1, {
        spec: {
          when: { on: 'time', at: fired },
          title: 'Morning queue check',
          instruction: 'Look at the review queue.',
        },
        state: 'answered',
        answer: {
          fired_at: fired,
          met: true,
          note: 'it is 09:00 UTC',
          results: [{ item: 'result', status: 'applied', note: '3 tasks in review, SHOP-9 waits for the owner' }],
        },
        summary: 'fired: it is 09:00 UTC · result applied: 3 tasks in review',
        resolved_by: 'system',
        delivered_to: chat.id,
        resolved_at: fired,
      }),
      // Of an earlier session: only in the header's requests panel (VM-1363).
      request('FU3', 2, {
        run_id: '01M97Z0000000000000000RVN9',
        spec: { when: { on: 'run_ended', run: '01M97Z0000000000000000RVN8' }, instruction: 'Read its handoff.' },
      }),
    ];
    const cancelled: string[] = [];
    await page.route(`**/api/v1/runs/${chat.id}/chat-requests*`, (r) => r.fulfill({ json: { items: requests } }));
    await page.route('**/api/v1/chat-requests/*/cancel', async (r) => {
      const id = r.request().url().split('/chat-requests/')[1]!.split('/')[0]!;
      cancelled.push(id.slice(-3));
      const req = requests.find((x) => x.id === id)!;
      Object.assign(req, { state: 'cancelled', summary: 'dismissed by the owner', resolved_by: 'owner' });
      await r.fulfill({ json: req });
    });
    await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
    await settle(page);
    const cards = page.locator('[data-testid="chat-request"][data-kind="follow_up"]');
    await expect(cards).toHaveCount(2);
    const waiting = cards.nth(0);
    await expect(waiting).toHaveAttribute('data-state', 'pending');
    await expect(waiting).toContainText('Follow-up: SHOP-12 merged');
    await expect(waiting).toContainText('When: SHOP-12 merged');
    await expect(waiting).toContainText('Verify the push of SHOP-12 on main');
    await expect(waiting.getByRole('button', { name: 'Cancel follow-up' })).toBeVisible();
    const done = cards.nth(1);
    await expect(done).toHaveAttribute('data-state', 'answered');
    await expect(done).toContainText('Morning queue check');
    await expect(done).toContainText('it is 09:00 UTC');
    await expect(done).toContainText('3 tasks in review, SHOP-9 waits for the owner');
    await expect(done.getByRole('button', { name: /Cancel/ })).toHaveCount(0);
    await waiting.scrollIntoViewIfNeeded();
    await check(page, w, info, 'vm1002-follow-ups', { keepLayout: true });

    // The header's requests button (VM-1363): the waiting follow-ups (an earlier session's too) and the recent one.
    const button = page.getByTestId('chat-requests-button');
    await expect(page.getByTestId('chat-requests-count')).toHaveText('2');
    // Beside it and the filter the status pill stays whole, on a phone too (VM-1371: Compact is in the session menu there).
    const pill = page.getByTestId('chat-status-bar').getByText('sleeping', { exact: true }).first();
    const [pillBox, group] = await Promise.all([
      pill.boundingBox(),
      pill.evaluate((el) => el.closest('.overflow-hidden')!.getBoundingClientRect().toJSON() as DOMRect),
    ]);
    expect(pillBox!.x + pillBox!.width, 'status pill not clipped').toBeLessThanOrEqual(group.x + group.width + 1);
    await button.click();
    const panel = page.getByTestId('chat-requests-panel');
    await expect(panel.getByTestId('chat-requests-follow-up')).toHaveCount(2);
    await expect(panel).toContainText('SHOP-12 merged');
    await expect(panel).toContainText('run 01M97Z0000000000000000RVN8 ended');
    await expect(panel).toContainText('Read its handoff.');
    await panel.getByTestId('chat-requests-recent').locator('summary').click();
    await expect(panel.getByTestId('chat-requests-recent-item')).toContainText('3 tasks in review, SHOP-9 waits');
    await check(page, w, info, 'vm1363-requests-panel', { keepLayout: true });
    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);

    // Cancel from the card and from the panel (an earlier session's follow-up).
    await waiting.getByRole('button', { name: 'Cancel follow-up' }).click();
    // Now one line (no card): the follow-up and why it no longer waits.
    await expect(page.locator('[data-testid="chat-request"][data-state="cancelled"]')).toContainText(
      'Follow-up: SHOP-12 merged — cancelled: dismissed by the owner',
    );
    await expect(cards).toHaveCount(1);
    await expect(page.getByTestId('chat-requests-count')).toHaveText('1');
    await button.click();
    await panel.getByTestId('chat-requests-follow-up').getByRole('button', { name: 'Cancel' }).click();
    // Nothing armed any more: no badge; the button stays for the recent ones.
    await expect(page.getByTestId('chat-requests-count')).toHaveCount(0);
    expect(cancelled).toEqual(['FU1', 'FU3']);
  },
);

test(
  'screen long chat opens at its newest message above the pinned composer (task 538)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const shop = await api<Item>(page, '/projects/shop');
    const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
    const chat = runs.find((r) => r.mode === 'chat' && r.status === 'idle')!;
    await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
    await settle(page);
    const composer = page.getByRole('textbox', { name: 'Message' });
    await expect(composer).toBeVisible();
    // At the end: the main area cannot scroll further, and the last transcript row ends above the composer.
    await expect
      .poll(() => page.locator('#main').evaluate((m) => m.scrollHeight - m.clientHeight - m.scrollTop), {
        timeout: loadMs(5000),
      })
      .toBeLessThan(2);
    const lastRow = await page.locator('[data-vkey]').last().boundingBox();
    const box = await page.getByTestId('composer-box').boundingBox();
    expect(lastRow && box && lastRow.y + lastRow.height <= box.y, 'newest row above the composer').toBe(true);
    mkdirSync(join(SHOTS, info.project.name), { recursive: true });
    await page.screenshot({ path: join(SHOTS, info.project.name, 'chat-long-open.png') });
    // Scrolled up: the composer stays in view.
    await page.locator('#main').evaluate((m) => (m.scrollTop = 0));
    await expect(composer).toBeInViewport();
    expect(w.problems, 'chat-long: errors').toEqual([]);
  },
);

test(
  'composer drafts survive tab switches and reloads; a failed send keeps them, a sent one clears (VM-83)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const shop = await api<Item>(page, '/projects/shop');
    const draftKey = `vm-draft:controller:${shop.id}`;
    await page.goto(`${base()}/projects/shop/controller`);
    await settle(page);
    const composer = page.getByRole('textbox', { name: 'Message' });
    await composer.fill('A draft that must not be lost — чернетка');
    await page.getByTestId('attach-files').setInputFiles({
      name: 'notes.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('pending attachment'),
    });
    await expect(page.getByLabel('Attachments').getByText('notes.txt')).toBeVisible();
    // Another tab of the project, then back: the text and the "draft" dot on the Controller tab.
    await page
      .getByRole('navigation', { name: 'Project sections' })
      .getByRole('link', { name: /^Board/ })
      .click();
    await settle(page);
    const controllerTab = page
      .getByRole('navigation', { name: 'Project sections' })
      .getByRole('link', { name: /^Controller/ });
    await expect(controllerTab.getByLabel('(unsent draft)')).toBeVisible();
    await controllerTab.click();
    await expect(composer).toHaveValue('A draft that must not be lost — чернетка');
    // A full reload: the text and the pending attachment are back.
    await page.reload();
    await settle(page);
    await expect(composer).toHaveValue('A draft that must not be lost — чернетка');
    await expect(page.getByLabel('Attachments').getByText('notes.txt')).toBeVisible();
    await check(page, w, info, 'composer-draft-restored');

    // A failed send keeps the draft; a sent message clears it (the send is mocked: the seeded session stays as it is).
    let fail = true;
    await page.route(`**/api/v1/projects/${shop.id}/controller`, async (r) => {
      if (r.request().method() !== 'POST') return r.continue();
      if (fail) return r.fulfill({ status: 409, json: { error: { code: 'conflict', message: 'no node is free' } } });
      const current = await page.request.get(`${base()}/api/v1/projects/${shop.id}/controller`);
      return r.fulfill({ status: 200, json: await current.json() });
    });
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(page.getByText('no node is free')).toBeVisible();
    await page.reload();
    await settle(page);
    await expect(composer).toHaveValue('A draft that must not be lost — чернетка');
    fail = false;
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(composer).toHaveValue('');
    await expect.poll(() => page.evaluate((k) => localStorage.getItem(k), draftKey)).toBeNull();
    await page.reload();
    await settle(page);
    await expect(composer).toHaveValue('');
    await expect(page.getByLabel('Attachments').getByText('notes.txt')).toHaveCount(0);

    // Signing out removes every draft (the logout is mocked so the shared e2e session stays valid).
    await composer.fill('left on a shared machine');
    await page.goto(`${base()}/more`);
    await settle(page);
    expect(await page.evaluate((k) => localStorage.getItem(k), draftKey)).not.toBeNull();
    await page.route('**/api/v1/auth/logout', (r) => r.fulfill({ status: 200, json: { ok: true } }));
    await page.getByRole('button', { name: 'Sign out' }).first().click();
    await expect
      .poll(() => page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('vm-draft:'))))
      .toEqual([]);
  },
);

test('chat messages show HH:mm:ss and a day separator (VM-72)', { tag: '@both' }, async ({ page }, info) => {
  const w = watch(page);
  await page.goto(`${base()}/projects/shop/controller`);
  await settle(page);
  const transcript = page.getByRole('region', { name: 'Transcript' }).last();
  // The messages are seeded when the worker's master starts: a suite that crosses midnight sees them as Yesterday
  // (VM-539). The labels themselves are unit-tested (chatDayLabel).
  await expect(transcript.getByRole('separator', { name: /^(Today|Yesterday)$/ }).first()).toBeVisible();
  const time = transcript.locator('time').first();
  await expect(time).toHaveText(/^\d{2}:\d{2}:\d{2}$/);
  await expect(time).toHaveAttribute('title', /^\w{3}, \d{1,2} \w+ \d{4}, \d{2}:\d{2}:\d{2}$/);
  await check(page, w, info, 'chat-times');
});

test(
  'task keys in the controller chat are links with a preview popover (VM-159)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const phone = info.project.name === 'phone';
    const lookups: string[] = [];
    page.on('request', (r) => {
      if (r.url().includes('/api/v1/tasks/lookup')) lookups.push(r.url());
    });
    await page.goto(`${base()}/projects/shop/controller`);
    await settle(page);
    const transcript = page.getByRole('region', { name: 'Transcript' }).last();
    // Known keys link in the owner's message and the reply (bold, inline code); unknown keys, fenced code and URLs not.
    const link = transcript.locator('[data-task-ref="SHO-1"]').last();
    await expect(link).toBeVisible();
    await expect(transcript.locator('[data-task-ref="SHO-2"]')).toHaveCount(2);
    await expect(transcript.locator('code [data-task-ref="SHO-2"]')).toHaveCount(1);
    await expect(transcript.getByText(/SHO-999 does not exist/)).toBeVisible();
    await expect(transcript.locator('[data-task-ref="SHO-999"]')).toHaveCount(0);
    await expect(transcript.locator('pre [data-task-ref], a[href^="https://"] [data-task-ref]')).toHaveCount(0);
    // One batch request for every key on the screen.
    expect(lookups).toHaveLength(1);

    const popover = page.locator('[data-task-popover="SHO-1"]');
    if (phone) await link.tap();
    else await link.hover();
    await expect(popover).toBeVisible();
    await expect(popover).toContainText('SHO-1');
    await expect(popover).toContainText('Checkout: apply VAT per country');
    await expect(popover).toContainText(/in progress/i);
    await expect(popover).toContainText('P2');
    await expect(popover).toContainText('feature');
    await expect(popover).toContainText('Rates come from the tax table');
    await expect(popover.getByRole('button', { name: 'Open' })).toBeVisible();
    await expect(popover.getByRole('button', { name: 'Copy key' })).toBeVisible();
    // Inside the screen, also at 390 px.
    const box = (await popover.boundingBox())!;
    const view = page.viewportSize()!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(view.width);
    expect(box.y + box.height).toBeLessThanOrEqual(view.height);
    await expect(page).toHaveURL(/\/projects\/shop\/controller/); // the first tap previews, it does not open
    const dir = join(SHOTS, info.project.name);
    mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: join(dir, 'task-ref-popover.png') });

    // Esc closes; keyboard focus opens it again; hovering again asks the server nothing.
    await page.keyboard.press('Escape');
    await expect(popover).toBeHidden();
    if (!phone) {
      await page.mouse.move(0, 0);
      await link.focus();
      await expect(popover).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(popover).toBeHidden();
      await expect(link).toBeFocused();
      await link.hover();
      await expect(popover).toBeVisible();
    } else {
      await link.tap();
      await expect(popover).toBeVisible();
    }
    expect(lookups).toHaveLength(1);

    // Open (button on desktop, second tap on the phone) shows the task drawer.
    if (phone) await link.tap();
    else await popover.getByRole('button', { name: 'Open' }).click();
    await expect(page).toHaveURL(/\/projects\/shop\/board\?task=SHO-1/);
    const drawer = page.locator('[aria-label="Task details"]').first();
    await expect(drawer).toBeVisible();
    await expect(drawer).toContainText('Checkout: apply VAT per country');
    expect(w.problems).toEqual([]);
  },
);

test(
  'tables and charts (VM-1003): a sortable table and dataset charts inline with tooltips, light and dark',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const shop = await api<Item>(page, '/projects/shop');
    const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
    const chat = runs.find((r) => r.mode === 'chat' && r.status === 'idle')!;
    const request = (id: string, i: number, kind: 'table' | 'chart', spec: Record<string, unknown>) => ({
      id: `01M97Z00000000000000000${id}`,
      project_id: shop.id,
      run_id: chat.id,
      kind,
      spec,
      state: 'answered',
      answer: { shown: true },
      summary: spec.dataset ? 'shown: dataset' : 'shown: rows',
      resolved_by: 'system',
      delivered_to: null,
      created_by: `run:${chat.id}`,
      created_at: new Date(Date.now() + 2 * 3600_000 + i * 1000).toISOString(),
      resolved_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 7 * 86400_000).toISOString(),
    });
    const day = (d: number) => new Date(Date.UTC(2026, 11, 1 + d)).toISOString();
    const usage = {
      columns: [
        { key: 'at', label: 'Day', format: 'time' },
        { key: 'acc_a', label: 'main subscription', format: 'usd', account_color: 2 },
        { key: 'acc_b', label: 'チーム', format: 'usd', account_color: 9 },
        { key: 'acc_none', label: 'no account', format: 'usd' },
      ],
      rows: Array.from({ length: 7 }, (_, i) => ({
        at: day(i),
        acc_a: 1.5 + i,
        acc_b: i % 2 ? 0.75 : 0,
        acc_none: 0.2,
      })),
      x: 'at',
      series: ['acc_a', 'acc_b', 'acc_none'],
      type: 'stacked',
      generated_at: new Date().toISOString(),
      note: 'Cost per day, last 7d · project shop',
    };
    const memory = {
      columns: [
        { key: 'at', label: 'Time', format: 'time' },
        { key: 'memory', label: 'Memory', format: 'percent' },
        { key: 'cpu', label: 'CPU', format: 'percent' },
      ],
      rows: Array.from({ length: 60 }, (_, i) => ({
        at: new Date(Date.now() - (60 - i) * 60_000).toISOString(),
        memory: i === 30 ? null : 40 + (i % 10) * 3,
        cpu: 10 + (i % 7) * 5,
      })),
      x: 'at',
      series: ['memory', 'cpu'],
      type: 'line',
      generated_at: new Date().toISOString(),
      note: 'Node node-a, last 1h, averages per minute',
    };
    const data: Record<string, unknown> = { CH1: usage, CH2: memory };
    const requests = [
      request('TB1', 0, 'table', {
        title: 'Run costs this week',
        text: 'The three most expensive runs, **by cost**.',
        rows: [
          { run: 'dev VM-1003 tables and charts', cost: 1.25, tokens: 182_000, status: 'succeeded' },
          {
            run: 'test 夜間テスト run with a long non-Latin title that wraps',
            cost: 3.5,
            tokens: 412_500,
            status: 'failed',
          },
          { run: 'merge', cost: 0.12, tokens: null, status: 'succeeded' },
        ],
        columns: [
          { key: 'run', label: 'Run' },
          { key: 'cost', label: 'Cost', format: 'usd' },
          { key: 'tokens', label: 'Tokens', format: 'tokens' },
          { key: 'status', label: 'Status' },
        ],
      }),
      request('CH1', 1, 'chart', {
        title: 'Account usage',
        dataset: { name: 'account_usage', range: '7d', metric: 'cost' },
      }),
      request('CH2', 2, 'chart', {
        title: 'Memory of node-a',
        dataset: { name: 'node_history', node: '01M97Z0000000000000000NODE', range: '1h', metrics: ['memory', 'cpu'] },
      }),
    ];
    await page.route(`**/api/v1/runs/${chat.id}/chat-requests*`, (r) => r.fulfill({ json: { items: requests } }));
    await page.route('**/api/v1/chat-requests/*/data', (r) => {
      const id = r.request().url().split('/chat-requests/')[1]!.split('/')[0]!;
      return r.fulfill({ json: data[id.slice(-3)] });
    });
    for (const theme of ['light', 'dark'] as const) {
      await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
      await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
      await page.reload();
      await settle(page);
      const table = page.locator('[data-testid="chat-request"][data-kind="table"]');
      await expect(table).toContainText('Shown by');
      await expect(table).toContainText('Run costs this week');
      const rows = table.locator('tbody tr');
      await expect(rows).toHaveCount(3);
      await expect(rows.nth(0)).toContainText('dev VM-1003');
      // Sort by cost: the most expensive first, then the cheapest first.
      await table.getByRole('button', { name: 'Cost' }).click();
      await expect(table.getByRole('columnheader', { name: 'Cost' })).toHaveAttribute('aria-sort', 'descending');
      await expect(rows.nth(0)).toContainText('$3.50');
      await table.getByRole('button', { name: 'Cost' }).click();
      await expect(table.getByRole('columnheader', { name: 'Cost' })).toHaveAttribute('aria-sort', 'ascending');
      await expect(rows.nth(0)).toContainText('$0.12');
      // Tokens: the empty value stays last either way.
      await table.getByRole('button', { name: 'Tokens' }).click();
      await expect(rows.nth(0)).toContainText('413k');
      await expect(rows.nth(2)).toContainText('–');
      await table.scrollIntoViewIfNeeded();
      await check(page, w, info, `vm1003-table-${theme}`, { keepLayout: true });

      const charts = page.locator('[data-testid="chat-request"][data-kind="chart"]');
      await expect(charts).toHaveCount(2);
      const stacked = charts.nth(0);
      await expect(stacked.getByTestId('data-note')).toContainText('Cost per day, last 7d');
      await expect(stacked.getByTestId('data-chart')).toHaveAttribute('data-type', 'stacked');
      await expect(stacked.getByTestId('chart-legend')).toContainText('チーム');
      await expect(stacked.getByTestId('chart-tooltip')).toContainText('max $7.70');
      // The tooltip: the values of the bar under the pointer (the last day).
      const plot = stacked.getByTestId('data-chart');
      // hover() scrolls the chart into view first; a raw mouse move at an off-screen box hits nothing. The pointer
      // moves once: on a loaded node the transcript can still re-render or scroll under it (the chart then sees a
      // pointerleave), so the hover is repeated until the tooltip follows it (VM-1374).
      await expect(async () => {
        const box = (await plot.boundingBox())!;
        await plot.hover({ position: { x: box.width - 4, y: box.height / 2 } });
        await expect(stacked.getByTestId('chart-tooltip')).toContainText('$7.50', { timeout: loadMs(2000) });
      }).toPass({ timeout: loadMs(15_000) });
      await stacked.scrollIntoViewIfNeeded();
      await check(page, w, info, `vm1003-chart-stacked-${theme}`, { keepLayout: true });
      // The chart as a table, sortable too.
      await stacked.getByRole('radio', { name: 'Table' }).click();
      await expect(stacked.locator('tbody tr')).toHaveCount(7);
      await stacked.getByRole('radio', { name: 'Chart' }).click();

      const line = charts.nth(1);
      await expect(line.getByTestId('data-chart')).toHaveAttribute('data-type', 'line');
      await expect(line.getByTestId('data-note')).toContainText('Node node-a');
      const lplot = line.getByTestId('data-chart');
      // Scrolled into view first (a raw mouse move at an off-screen box hits nothing); repeated like the bar chart's.
      await expect(async () => {
        const lbox = (await lplot.boundingBox())!;
        await lplot.hover({ position: { x: 2, y: lbox.height / 2 } });
        await expect(line.getByTestId('chart-tooltip')).toContainText('40%', { timeout: loadMs(2000) });
      }).toPass({ timeout: loadMs(15_000) });
      await expect(line.getByTestId('chart-tooltip')).toContainText('Memory');
      await line.scrollIntoViewIfNeeded();
      await check(page, w, info, `vm1003-chart-line-${theme}`, { keepLayout: true });
    }
  },
);

test(
  'chat widgets round 3 (VM-1261): text columns keep their words, one date format per axis, the toggle at the right, cron in words',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const shop = await api<Item>(page, '/projects/shop');
    const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
    const chat = runs.find((r) => r.mode === 'chat' && r.status === 'idle')!;
    const base0 = {
      project_id: shop.id,
      run_id: chat.id,
      delivered_to: null,
      created_by: `run:${chat.id}`,
      resolved_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 7 * 86400_000).toISOString(),
    };
    const shown = (id: string, i: number, kind: 'table' | 'chart', spec: Record<string, unknown>) => ({
      ...base0,
      id: `01M97Z00000000000000000${id}`,
      kind,
      spec,
      state: 'answered',
      answer: { shown: true },
      summary: 'shown: rows',
      resolved_by: 'system',
      created_at: new Date(Date.now() + 2 * 3600_000 + i * 1000).toISOString(),
    });
    const next = new Date(Date.now() + 5 * 86400_000).toISOString();
    // A line over the last 26 hours: its axis crosses midnight.
    const hours = Array.from({ length: 27 }, (_, i) => new Date(Date.now() - (26 - i) * 3600_000).toISOString());
    const long = 'research-checkout-service-production-eu-west-1-blue-green-deployment';
    const requests = [
      shown('TB1', 0, 'table', {
        title: 'Runs per mode, last 7 days',
        rows: [
          { mode: 'dev', runs: 41, cost: 12.4, tokens: 1_830_000, time: 5_400_000 },
          { mode: 'merge', runs: 9, cost: 0.6, tokens: 41_000, time: 600_000 },
          { mode: long, runs: 2, cost: 1.9, tokens: 230_000, time: 900_000 },
        ],
        columns: [
          { key: 'mode', label: 'Mode' },
          { key: 'runs', format: 'number' },
          { key: 'cost', format: 'usd' },
          { key: 'tokens', format: 'tokens' },
          { key: 'time', label: 'Time', format: 'duration_ms' },
        ],
      }),
      shown('CH1', 1, 'chart', {
        title: 'Cost per day',
        rows: [1, 2, 3, 4, 5, 6, 7].map((d) => ({ day: `2026-12-0${d}`, dev: 1 + d * 0.7, test: 0.5 + (d % 3) })),
        columns: [
          { key: 'day', label: 'Day' },
          { key: 'dev', format: 'usd' },
          { key: 'test', format: 'usd' },
        ],
        type: 'stacked',
        x: 'day',
        series: ['dev', 'test'],
      }),
      shown('CH2', 2, 'chart', {
        title: 'CPU over the last day',
        rows: hours.map((at, i) => ({ at, cpu: 10 + (i % 7) * 5 })),
        columns: [
          { key: 'at', label: 'Time', format: 'time' },
          { key: 'cpu', label: 'CPU', format: 'percent' },
        ],
        type: 'line',
        x: 'at',
        series: ['cpu'],
      }),
      {
        ...base0,
        id: '01M97Z00000000000000000FU1',
        kind: 'follow_up',
        spec: {
          when: { on: 'cron', cron: '0 9 * * 1', tz: 'Europe/Kyiv', at: next },
          title: 'Weekly summary',
          instruction: 'Summarise what moved.',
        },
        state: 'pending',
        answer: null,
        summary: null,
        resolved_by: null,
        resolved_at: null,
        created_at: new Date(Date.now() + 2 * 3600_000 + 3000).toISOString(),
      },
    ];
    await page.route(`**/api/v1/runs/${chat.id}/chat-requests*`, (r) => r.fulfill({ json: { items: requests } }));
    for (const theme of ['light', 'dark'] as const) {
      await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
      await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
      await page.reload();
      await settle(page);
      // Table: a short text value stays on one line on a phone too ('merg / e' before); the long one wraps.
      const table = page.locator('[data-testid="chat-request"][data-kind="table"]');
      await table.scrollIntoViewIfNeeded();
      const cell = (text: string) => table.locator('td', { hasText: text }).first();
      const merge = (await cell('merge').boundingBox())!;
      const dev = (await cell('dev').boundingBox())!;
      expect(merge.height, '"merge" on one line').toBeLessThanOrEqual(dev.height + 0.5);
      expect(merge.width, 'the text column keeps at least 12ch').toBeGreaterThan(80);
      await check(page, w, info, `vm1261-table-${theme}`, { keepLayout: true });
      // Charts: dates as everywhere ('1 Dec', not '2026-12-01'); an axis over two days dates every label.
      const charts = page.locator('[data-testid="chat-request"][data-kind="chart"]');
      const days = charts.nth(0);
      await days.scrollIntoViewIfNeeded();
      await expect(days).toContainText('1 Dec');
      await expect(days).not.toContainText('2026-12-0');
      const line = charts.nth(1);
      await line.scrollIntoViewIfNeeded();
      const ticks = await line.locator('[data-testid="data-chart"] + div > span').allInnerTexts();
      expect(ticks).toHaveLength(3);
      for (const t of ticks)
        expect(t, `axis label ${t} carries its date`).toMatch(/^\d{1,2} [A-Z][a-z]{2}( \d{2}:\d{2})?$/);
      // The Chart/Table toggle sits at the right edge of the chart in both cards.
      for (const c of [days, line]) {
        const [t, chart] = [
          await c.getByTestId('data-view-toggle').boundingBox(),
          await c.getByTestId('data-chart').boundingBox(),
        ];
        expect(Math.abs(t!.x + t!.width - (chart!.x + chart!.width)), 'toggle at the right').toBeLessThan(2);
      }
      await check(page, w, info, `vm1261-charts-${theme}`, { keepLayout: true });
      // Follow-up: the cron in words with its next time in the page's format; no raw expression, no UTC.
      const fu = page.locator('[data-testid="chat-request"][data-kind="follow_up"]');
      await fu.scrollIntoViewIfNeeded();
      await expect(fu.getByTestId('follow-up-when')).toHaveText(
        /^every Monday at 09:00 \(Europe\/Kyiv\), next \d{1,2} [A-Z][a-z]{2} \d{4}, \d{2}:\d{2}$/,
      );
      await expect(fu).not.toContainText('UTC');
      await expect(fu).not.toContainText('0 9 * * 1');
      await check(page, w, info, `vm1261-follow-up-${theme}`, { keepLayout: true });
    }
    expect(w.problems).toEqual([]);
  },
);

test(
  'controller before and after the first message: model chip, readable status line, HH:mm:ss turn time (VM-708)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    for (const theme of ['light', 'dark'] as const) {
      // Before: no session yet on sync-music.
      await page.goto(`${base()}/projects/sync-music/controller`);
      await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
      await page.reload();
      await settle(page);
      const bar = page.getByTestId('chat-status-bar');
      const hint = bar.locator('span.text-tx3', { hasText: 'Your first message starts the session.' });
      await expect(hint).toBeVisible();
      expect(await hint.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), `${theme}: hint cut`).toBe(true);
      await expect(page.getByTestId('composer-box')).toContainText(/claude-|gpt-/);
      const code = page.locator('#main code').filter({ hasText: 'vibem controller say' });
      expect(await code.evaluate((el) => el.getClientRects().length), `${theme}: inline code breaks`).toBe(1);
      await check(page, w, info, `controller-first-message-${theme}`);
      // After: the global controller's finished turn shows HH:mm:ss like its messages.
      await page.goto(`${base()}/controller`);
      await settle(page);
      const finished = page.getByText('turn finished').first().locator('xpath=ancestor::p[1]');
      await expect(finished).toContainText(/\d\d:\d\d:\d\d/);
      await check(page, w, info, `controller-after-first-message-${theme}`);
    }
  },
);

test(
  'chat status bar stays on screen in one compact line; filters, stats and Fresh context work (VM-76)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const phone = info.project.name === 'phone';
    const shop = await api<Item>(page, '/projects/shop');
    const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
    const chat = runs.find((r) => r.mode === 'chat' && r.status === 'idle')!;
    // The global controller (no project header) gets the long chat's transcript, like VM-41 above.
    const global = await api<Item>(page, '/controller');
    await page.route(`**/api/v1/runs/${global.id}/transcript**`, async (r) => {
      const response = await r.fetch({ url: r.request().url().replace(`/runs/${global.id}/`, `/runs/${chat.id}/`) });
      await r.fulfill({ response });
    });
    const main = page.locator('#main');
    const bar = page.getByTestId('chat-status-bar');
    for (const [name, path] of [
      ['chat', `/projects/shop/chats/${chat.id}`],
      ['controller-global', '/controller'],
    ] as const) {
      await page.goto(`${base()}${path}`);
      await settle(page);
      expect(await main.evaluate((m) => m.scrollHeight > m.clientHeight * 1.5), `${name}: long enough`).toBe(true);
      for (const at of [0, 0.5, 1]) {
        await main.evaluate((m, f) => (m.scrollTop = (m.scrollHeight - m.clientHeight) * f), at);
        await expect(bar).toBeInViewport({ ratio: 1 });
      }
      // Stuck right below the project header (or the top of main), no gap; one row (≤ 46 px desktop; phones keep 44 px touch targets).
      // A chat's title rides in the same sticky block, right above the bar (VM-399).
      const b = (await bar.boundingBox())!;
      const titleRow = page.getByTestId('chat-title');
      const stuckTop = (await titleRow.count()) ? (await titleRow.boundingBox())!.y : b.y;
      const head = page.getByTestId('project-head');
      const top = (await head.count())
        ? (await head.boundingBox())!.y + (await head.boundingBox())!.height
        : (await main.boundingBox())!.y;
      expect(Math.abs(stuckTop - top), `${name}: bar right below the header`).toBeLessThan(3);
      expect(b.height, `${name}: one line`).toBeLessThanOrEqual(phone ? 58 : 46);
      // Exactly one scroller.
      expect(await page.evaluate(() => document.documentElement.scrollHeight <= window.innerHeight + 1)).toBe(true);
      expect(await bar.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), `${name}: bar fits its width`).toBe(
        true,
      );
      await page.screenshot({ path: join(SHOTS, info.project.name, `chat-status-bar-${name}.png`) });
    }
    // Filters from the bar (radio group on desktop, a select on phones) narrow the transcript.
    await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
    await settle(page);
    // The chat card is narrow (chat list beside it on desktop), so it shows the select; the wider controller tab the radios.
    await bar.getByRole('combobox', { name: 'Show' }).selectOption('tools');
    await expect(page.locator('[data-tool-group]').first()).toBeVisible();
    // Only tool groups (and day separators) are left in the list.
    const rows = page.getByRole('region', { name: 'Transcript' }).last().locator('[data-vkey]');
    await expect(rows.first()).toBeVisible();
    await expect(rows.and(page.locator(':not(:has([data-tool-group])):not(:has([role=separator]))'))).toHaveCount(0);
    if (!phone) {
      await bar.getByRole('button', { name: /^Session stats/ }).click();
      await expect(page.getByRole('dialog', { name: 'Session stats' })).toContainText(/\d+ msg · \d+ tools?/);
      await expect(page.getByRole('dialog', { name: 'Session stats' })).toContainText(/ in · .* out · .* cache/);
      await check(page, w, info, 'chat-status-bar-stats');
      await page.keyboard.press('Escape');
    }
    // Fresh context (icon button) still asks first.
    await page.goto(`${base()}/projects/shop/controller`);
    await settle(page);
    if (!phone) {
      await bar.getByRole('radio', { name: /^Messages/ }).click();
      await expect(bar.getByRole('radio', { name: /^Messages/ })).toHaveAttribute('aria-checked', 'true');
      await bar.getByRole('radio', { name: /^All/ }).click();
    }
    const fresh = bar.getByRole('button', { name: 'Fresh context' });
    if (await fresh.count()) {
      await fresh.click();
      await expect(page.getByRole('dialog', { name: 'Start with fresh context?' })).toBeVisible();
      await page.getByRole('button', { name: 'Keep session' }).click();
    }
    await check(page, w, info, 'chat-status-bar-controller');
  },
);

test(
  'compaction and fresh context show in the chat: dividers, live state with elapsed time, summary link (VM-77)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const phone = info.project.name === 'phone';
    const bar = page.getByTestId('chat-status-bar');
    // The global session (running) gets a transcript with an auto compaction and a /compact still running at its end.
    const global = await api<Item>(page, '/controller');
    const t0 = Date.now() - 60_000;
    const at = (s: number) => new Date(t0 + s * 1000).toISOString();
    const usage = (input: number, cacheWrite: number, output: number) => ({
      kind: 'usage',
      model: 'claude-haiku-5-5',
      usage: { input, output, cache_read: 0, cache_write: cacheWrite, requests: 1, cost_usd: 0.01 },
    });
    const entries = [
      { seq: 1, at: at(0), events: [{ kind: 'session', sessionId: 'ab830ce3-7e86-4471-be18-43d09b9670d5' }] },
      { seq: 2, at: at(1), events: [{ kind: 'text', text: 'Plan written: six tasks for the checkout milestone.' }] },
      { seq: 3, at: at(2), events: [usage(10, 140_000, 9_000), { kind: 'result', ok: true }] },
      { seq: 4, at: at(20), events: [{ kind: 'compacting' }] },
      { seq: 5, at: at(31), events: [{ kind: 'compaction', trigger: 'auto', preTokens: 149_210 }] },
      { seq: 6, at: at(32), events: [{ kind: 'text', text: 'Continuing with the checkout tests.' }] },
      { seq: 7, at: at(33), events: [usage(4, 12_300, 50), { kind: 'result', ok: true }] },
      { seq: 8, at: at(50), events: [{ kind: 'compacting' }] },
    ];
    await page.route(`**/api/v1/runs/${global.id}/transcript**`, async (r) => {
      const after = Number(new URL(r.request().url()).searchParams.get('after_seq') ?? 0);
      const items = entries.filter((e) => e.seq > after);
      await r.fulfill({
        json: { run_id: global.id, format: 'normalized', items, last_seq: 8, next_after_seq: null },
      });
    });
    await page.goto(`${base()}/controller`);
    await settle(page);
    const transcript = page.getByRole('region', { name: 'Transcript' }).last();
    await expect(transcript.getByRole('separator', { name: 'Context compacted (auto) · 149k → ~12k' })).toBeVisible();
    // Running: a pending divider in the list and a live step in the bar, both with a ticking elapsed time.
    const pending = transcript.getByRole('status', { name: 'Compacting context…' });
    await expect(pending).toBeVisible();
    const live = bar.getByRole('status', { name: 'Compacting context…' });
    await expect(live).toBeVisible();
    const first = await live.innerText();
    await expect.poll(() => live.innerText(), { timeout: loadMs(4000) }).not.toBe(first);
    // The meter counts from the compaction and says so.
    if (!phone) await expect(bar).toContainText('compacted ×1');
    expect(await bar.evaluate((b) => b.scrollWidth <= b.clientWidth + 1), 'bar fits its width').toBe(true);
    await page.screenshot({ path: join(SHOTS, info.project.name, 'chat-compaction.png') });

    // Fresh context on the project controller: "Writing summary…" while the call runs, then the ended session stays in
    // view with its divider and summary link. Served by routes so the seeded session is left alone.
    const session = await api<Item & { reason?: string | null }>(page, '/projects/shop/controller');
    let refreshed = false;
    await page.route('**/api/v1/projects/*/controller/refresh', async (r) => {
      await new Promise((res) => setTimeout(res, 2500));
      refreshed = true;
      await r.fulfill({ json: { ...session, status: 'stopped', reason: 'refreshed (by owner)' } });
    });
    await page.route('**/api/v1/projects/*/controller', async (r) => {
      if (r.request().method() === 'GET' && refreshed) await r.fulfill({ status: 404, json: { error: 'not_found' } });
      else await r.fallback();
    });
    await page.route('**/api/v1/runs?*mode=controller*', async (r) => {
      const response = await r.fetch();
      const body = (await response.json()) as { items: (Item & { reason?: string | null; ended_at?: string })[] };
      if (refreshed) {
        for (const it of body.items) {
          if (it.id === session.id)
            Object.assign(it, {
              status: 'stopped',
              reason: 'refreshed (by owner)',
              ended_at: new Date().toISOString(),
            });
        }
      }
      await r.fulfill({ response, json: body });
    });
    await page.goto(`${base()}/projects/shop/controller`);
    await settle(page);
    // Phones reach it through the session menu (VM-967).
    if (phone) {
      await bar.getByRole('button', { name: 'Session actions' }).click();
      await bar.getByRole('menuitem', { name: 'Fresh context' }).click();
    } else await bar.getByRole('button', { name: 'Fresh context' }).click();
    await page
      .getByRole('dialog', { name: 'Start with fresh context?' })
      .getByRole('button', { name: 'Fresh context' })
      .click();
    await expect(bar.getByRole('status', { name: 'Writing summary…' })).toBeVisible();
    await expect(page.getByRole('status', { name: 'Writing summary… then a fresh session starts' })).toBeVisible();
    await page.screenshot({ path: join(SHOTS, info.project.name, 'chat-refresh-pending.png') });
    const divider = page.getByRole('separator', { name: 'Session ended: Fresh context (by owner)' }).last();
    await expect(divider).toBeVisible({ timeout: loadMs(10_000) });
    await expect(divider).toContainText('the next session starts from its summary');
    await expect(bar).toContainText('your next message starts a new session');
    await check(page, w, info, 'chat-refresh-done');
  },
);

test(
  'controller chat follows a session the platform started in place of a lost one (VM-453)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const phone = info.project.name === 'phone';
    const bar = page.getByTestId('chat-status-bar');
    // The shown session (Shop's idle one) is lost by the provider and VibeMachine starts a new one by itself: nothing in
    // this tab asks for it, only `run.*` events on the live socket say so. The new session is served by routes (the
    // global controller's run under another model) so the seeded data is left alone.
    const shop = await api<Item>(page, '/projects/shop');
    const old = await api<Item>(page, '/projects/shop/controller');
    const global = await api<Item & { model: string }>(page, '/controller');
    const fresh = { ...global, project_id: shop.id, status: 'running', model: 'claude-opus-5-5', effort: 'low' };
    const reason = 'refreshed (the provider lost the session; the message went to a new session)';
    let replaced = false;
    let streamed = false;
    let socket: WebSocketRoute | null = null;
    await page.routeWebSocket(/\/api\/v1\/events/, (ws) => {
      ws.connectToServer();
      socket = ws;
    });
    const at = (s: number) => new Date(Date.now() - 30_000 + s * 1000).toISOString();
    const entries = [
      { seq: 1, at: at(0), events: [{ kind: 'session', sessionId: '0f1e2d3c-4b5a-4968-8776-655443322110' }] },
      { seq: 2, at: at(1), events: [{ kind: 'text', text: 'Picked up from the summary: SHO-2 is next.' }] },
    ];
    const live = { seq: 3, at: at(20), events: [{ kind: 'text', text: 'Streamed live into the new session.' }] };
    await page.route(`**/api/v1/runs/${global.id}/transcript**`, async (r) => {
      const after = Number(new URL(r.request().url()).searchParams.get('after_seq') ?? 0);
      const all = streamed ? [...entries, live] : entries;
      await r.fulfill({
        json: {
          run_id: global.id,
          format: 'normalized',
          items: all.filter((e) => e.seq > after),
          last_seq: all.length,
          next_after_seq: null,
        },
      });
    });
    await page.route('**/api/v1/projects/*/controller', async (r) => {
      // GET: the new session; POST: a message goes to it (the master answers with the session that took it).
      return replaced ? r.fulfill({ json: fresh }) : r.fallback();
    });
    await page.route('**/api/v1/runs?*mode=controller*', async (r) => {
      const response = await r.fetch();
      const body = (await response.json()) as { items: Record<string, unknown>[] };
      if (replaced) {
        for (const it of body.items) {
          if (it.id === old.id) Object.assign(it, { status: 'stopped', reason, ended_at: at(10) });
        }
        body.items.unshift(fresh);
      }
      await r.fulfill({ response, json: body });
    });
    await page.goto(`${base()}/projects/shop/controller`);
    await settle(page);
    const transcript = page.getByRole('region', { name: 'Transcript' }).last();
    await expect(bar.getByText('sleeping', { exact: true })).toBeVisible();
    expect(socket, 'the page listens on the events socket').not.toBeNull();

    replaced = true;
    const send = (e: Record<string, unknown>) =>
      socket!.send(JSON.stringify({ project_id: shop.id, actor: 'system', ...e }));
    send({ type: 'run.ended', run_id: old.id, summary: `run stopped: ${reason}` });
    send({ type: 'run.queued', run_id: global.id, summary: 'controller run queued' });
    // Within seconds, without a reload: the new session's transcript, its state and model, the old one above with its
    // divider.
    await expect(transcript.getByText('Picked up from the summary: SHO-2 is next.')).toBeVisible({
      timeout: loadMs(5000),
    });
    await expect(bar.getByText('running', { exact: true })).toBeVisible();
    await expect(
      page.getByRole('separator', {
        name: 'Session ended: Fresh context (the provider lost the session; the message went to a new session)',
      }),
    ).toBeVisible();
    if (!phone) await expect(page.getByTitle(/claude-opus-5-5/).first()).toBeVisible();
    // New replies stream in: a live transcript entry of the new run shows (the old run's loader would drop it).
    streamed = true;
    send({ type: 'run.event', run_id: global.id, data: { run_id: global.id, entries: [live] } });
    await expect(transcript.getByText('Streamed live into the new session.')).toBeVisible({ timeout: loadMs(5000) });
    // Messages go to the new session: its inputs are read again after the send.
    const inputs = page.waitForRequest((q) => q.url().includes(`run=${global.id}`) && q.url().includes('run.input'));
    await page.getByRole('textbox', { name: 'Message' }).fill('Go on with SHO-2.');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await inputs;
    await check(page, w, info, 'chat-platform-replaced');
  },
);

test(
  'context meter shows the window with the refresh tick; past the threshold it explains and offers Fresh context (VM-78)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const bar = page.getByTestId('chat-status-bar');
    // The project controller session reports 170k of a 200k window: past the default threshold (0.8 × 200k = 160k).
    await page.route('**/api/v1/projects/*/controller', async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      const response = await r.fetch();
      const run = (await response.json()) as Record<string, unknown>;
      await r.fulfill({ response, json: { ...run, context_tokens: 170_000, context_window: 200_000 } });
    });
    await page.goto(`${base()}/projects/shop/controller`);
    await settle(page);
    // Phones show the size only (the window is in the tooltip).
    await expect(bar).toContainText(info.project.name === 'phone' ? '170k' : '170k / 200k');
    await expect(bar.locator('[title*="refresh at 160k"]')).toHaveCount(1);
    const note = page.getByRole('note').filter({ hasText: 'Context past the refresh threshold (160k)' });
    await expect(note).toBeVisible();
    await expect(note).toContainText(/next message/);
    await note.getByRole('button', { name: 'Fresh context now' }).click();
    await expect(page.getByRole('dialog', { name: 'Start with fresh context?' })).toBeVisible();
    // The dialog's scrim covers the whole page, not just the chat card (the bar's query container must not contain it).
    const scrim = await page.locator('div.fixed.inset-0.z-50').boundingBox();
    const view = page.viewportSize()!;
    expect(scrim && scrim.x <= 0 && scrim.y <= 0 && scrim.width >= view.width && scrim.height >= view.height).toBe(
      true,
    );
    await page.screenshot({ path: join(SHOTS, info.project.name, 'chat-fresh-dialog.png') });
    await page.getByRole('button', { name: 'Keep session' }).click();
    await check(page, w, info, 'chat-context-meter');
  },
);

test(
  'Compact in the status bar and /compact in the composer compact in place; Codex sessions get the reason (VM-79)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const bar = page.getByTestId('chat-status-bar');
    const session = await api<Item>(page, '/projects/shop/controller');
    const bodies: unknown[] = [];
    await page.route('**/api/v1/projects/*/controller/compact', async (r) => {
      bodies.push(r.request().postDataJSON());
      await r.fulfill({ json: session });
    });
    await page.goto(`${base()}/projects/shop/controller`);
    await settle(page);
    // Phones: Compact is in the session menu, its button would crowd the status group (VM-1372).
    const phone = info.project.name === 'phone';
    const menu = page.getByRole('menu', { name: 'Session actions' });
    if (phone) {
      await expect(bar.getByRole('button', { name: 'Compact', exact: true })).toBeHidden();
      await bar.getByRole('button', { name: 'Session actions' }).click();
      await menu.getByRole('menuitem', { name: 'Compact' }).click();
    } else await bar.getByRole('button', { name: 'Compact', exact: true }).click();
    const pop = page.getByRole('dialog', { name: 'Compact context' });
    await expect(pop).toBeVisible();
    await pop.getByLabel('What to keep (optional)').fill('the open checkout tasks');
    await check(page, w, info, 'chat-compact-popover');
    await pop.getByRole('button', { name: 'Compact' }).click();
    await expect(pop).toBeHidden();
    expect(bodies).toEqual([{ instructions: 'the open checkout tasks' }]);
    // Typing /compact sends the same action, not a message.
    const composer = page.getByRole('textbox', { name: 'Message' });
    await composer.fill('/compact keep the decisions');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect.poll(() => bodies.length).toBe(2);
    expect(bodies[1]).toEqual({ instructions: 'keep the decisions' });
    await expect(composer).toHaveValue('');

    // A Codex session cannot compact in place: the button is disabled and says why.
    await page.route('**/api/v1/projects/*/controller', async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      const response = await r.fetch();
      const run = (await response.json()) as Record<string, unknown>;
      await r.fulfill({ response, json: { ...run, provider: 'codex', model: 'gpt-5.5-codex' } });
    });
    await page.reload();
    await settle(page);
    if (phone) await bar.getByRole('button', { name: 'Session actions' }).click();
    const disabled = phone
      ? menu.getByRole('menuitem', { name: 'Compact' })
      : bar.getByRole('button', { name: 'Compact', exact: true });
    await expect(disabled).toBeDisabled();
    await expect(disabled).toHaveAttribute('title', /codex sessions cannot compact in place — use Fresh context/);
    expect(w.problems).toEqual([]);
  },
);

test(
  'slash commands: / opens the list, keyboard and mouse pick, results are system lines, unknown /x goes to the agent (VM-80)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const dir = join(SHOTS, info.project.name);
    mkdirSync(dir, { recursive: true });
    const said: unknown[] = [];
    const session = await api<Item>(page, '/projects/shop/controller');
    await page.route('**/api/v1/projects/*/controller', async (r) => {
      if (r.request().method() !== 'POST') return r.fallback();
      said.push(r.request().postDataJSON());
      await r.fulfill({ json: session });
    });
    await page.goto(`${base()}/projects/shop/controller`);
    await settle(page);
    const composer = page.getByRole('textbox', { name: 'Message' });
    const menu = page.getByTestId('slash-menu');
    const lines = page.getByTestId('system-line');

    // '/' lists the base set; typing filters it.
    await composer.fill('/');
    await expect(menu).toBeVisible();
    for (const name of ['help', 'status', 'fresh', 'compact', 'stop', 'model', 'effort', 'attach']) {
      await expect(menu.getByRole('option', { name: new RegExp(`^/${name}\\b`) })).toHaveCount(1);
    }
    const box = await menu.boundingBox();
    const view = page.viewportSize()!;
    expect(box && box.x >= 0 && box.x + box.width <= view.width && box.y >= 0, 'menu inside the viewport').toBe(true);
    await page.screenshot({ path: join(dir, 'chat-slash-menu.png') });
    await composer.press('Escape');
    await expect(menu).toBeHidden();

    // Keyboard: filter, arrows, Enter runs a built-in without arguments; the result is a system line.
    await composer.fill('/st');
    await expect(menu.getByRole('option')).toHaveCount(2); // status, stop
    await composer.press('ArrowDown');
    await expect(menu.getByRole('option', { name: /^\/stop/ })).toHaveAttribute('aria-selected', 'true');
    await composer.press('ArrowUp');
    await composer.press('Enter');
    await expect(composer).toHaveValue('');
    await expect(lines.last()).toContainText('/status · only you see this');
    await expect(lines.last()).toContainText('State:');
    await expect(lines.last()).toContainText('Model:');

    // Mouse: a click picks.
    await composer.fill('/he');
    await menu.getByRole('option', { name: /^\/help/ }).click();
    await expect(lines.last()).toContainText('/model [model]');
    // A command with arguments completes the name; sending it runs it.
    await composer.fill('/eff');
    await composer.press('Tab');
    await expect(composer).toHaveValue('/effort ');
    // The list is closed now: send it (on a touch screen Enter is a new line).
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(lines.last()).toContainText('Choices:');
    await page.screenshot({ path: join(dir, 'chat-slash-lines.png') });

    // /attach opens the file picker.
    const chooser = page.waitForEvent('filechooser');
    await composer.fill('/attach');
    await composer.press('Enter');
    await chooser;

    // Unknown commands go to the agent unchanged; built-ins never do.
    expect(said).toEqual([]);
    await composer.fill('/foo bar');
    await expect(menu).toBeHidden();
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect.poll(() => said).toEqual([{ text: '/foo bar' }]);
    await check(page, w, info, 'chat-slash-done');
  },
);

test(
  'slash menu: every row is visible and hit-testable above the sticky status bar, controller and chat (VM-614)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const shop = await api<Item>(page, '/projects/shop');
    const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
    const chat = runs.find((r) => r.mode === 'chat' && r.status === 'idle')!;
    // The session's node is offline: the status block grows by the "Node … offline" note (the audit's state).
    await page.route('**/api/v1/nodes/*', async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      const response = await r.fetch();
      const node = (await response.json()) as Record<string, unknown>;
      await r.fulfill({ response, json: { ...node, status: 'unreachable' } });
    });
    for (const [name, url] of [
      ['controller', '/projects/shop/controller'],
      ['chat', `/projects/shop/chats/${chat.id}`],
    ] as const) {
      await page.goto(`${base()}${url}`);
      await settle(page);
      const composer = page.getByRole('textbox', { name: 'Message' });
      await composer.fill('/');
      const menu = page.getByTestId('slash-menu');
      await expect(menu).toBeVisible();
      const options = menu.getByRole('option');
      const n = await options.count();
      expect(n, `${name}: commands listed`).toBeGreaterThan(3);
      for (let i = 0; i < n; i++) {
        const option = options.nth(i);
        await option.scrollIntoViewIfNeeded();
        // The row's centre hits the row itself: nothing (the sticky status bar, a note) paints over it.
        const hit = await option.evaluate((el) => {
          const r = el.getBoundingClientRect();
          const at = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
          return !!at && el.contains(at);
        });
        expect(hit, `${name}: row ${i} (${await option.getAttribute('id')}) hit-testable`).toBe(true);
      }
      await options.first().scrollIntoViewIfNeeded();
      mkdirSync(join(SHOTS, info.project.name), { recursive: true });
      await page.screenshot({ path: join(SHOTS, info.project.name, `slash-menu-${name}.png`) });
      await composer.press('Escape');
    }
    expect(w.problems, 'slash-menu: errors').toEqual([]);
  },
);

test(
  'slash commands in a manual chat: /model says the chat keeps its model, /stop asks to end the chat (VM-80)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const shop = await api<Item>(page, '/projects/shop');
    const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
    const chat = runs.find((r) => r.mode === 'chat' && r.status === 'idle')!;
    await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
    await settle(page);
    const composer = page.getByRole('textbox', { name: 'Message' });
    await composer.fill('/model sonnet');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(page.getByTestId('system-line').last()).toContainText('A chat keeps the model it started with');
    await composer.fill('/fresh');
    await composer.press('Enter');
    await expect(page.getByTestId('system-line').last()).toContainText('a chat has no Fresh context');
    await composer.fill('/stop');
    await composer.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'End this chat?' });
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Keep chatting' }).click();
    await check(page, w, info, 'chat-slash-manual');
  },
);

test(
  'slash menu: an unavailable command shows its reason as visible text, also on phones (VM-419)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const shop = await api<Item>(page, '/projects/shop');
    const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
    const chat = runs.find((r) => r.mode === 'chat' && r.status === 'idle')!;
    for (const theme of ['light', 'dark'] as const) {
      await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
      await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
      await page.reload();
      await settle(page);
      await page.getByRole('textbox', { name: 'Message' }).fill('/');
      const fresh = page.getByTestId('slash-menu').getByRole('option').filter({ hasText: '/fresh' });
      await expect(fresh).toHaveAttribute('aria-disabled', 'true');
      const reason = fresh.locator('[data-slash-reason]');
      await expect(reason).toBeVisible();
      await expect(reason).toHaveText('unavailable: a chat has no Fresh context — start a new chat');
      // Not clipped: the whole reason fits inside its row (no ellipsis, no overflow).
      const clipped = await reason.evaluate((el) => {
        const row = el.closest('[role="option"]')!.getBoundingClientRect();
        const r = el.getBoundingClientRect();
        return el.scrollWidth > el.clientWidth + 1 || r.right > row.right + 1 || r.bottom > row.bottom + 1;
      });
      expect(clipped, `${theme}: reason clipped`).toBe(false);
      await check(page, w, info, `slash-menu-unavailable-${theme}`);
    }
  },
);

test(
  'screen global controller: composer at the bottom with a short transcript (task 559)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    await page.goto(`${base()}/controller`);
    await settle(page);
    const composer = page.getByRole('textbox', { name: 'Message' });
    await expect(composer).toBeInViewport();
    const view = page.viewportSize()!;
    // The chat fills the visible height: the composer ends near the viewport bottom (phone: above the bottom tabs).
    await expect
      .poll(async () => {
        const box = await page.getByTestId('composer-box').boundingBox();
        return box ? view.height - (box.y + box.height) : 9999;
      })
      .toBeLessThan(info.project.name === 'phone' ? 160 : 90);
    // The per-turn usage line: "·" between every number group, like the status bar's stats (VM-385).
    const usage = page.getByTestId('usage-line').first();
    await expect(usage).toHaveText(/usage\s*claude-haiku-5-5\s*\d+ in\s*\d+ out\s*[\d.]+k? cache\s*\$[\d.]+/);
    // Each part's "·" is its ::before (VM-719): visible between parts, clipped away at the start of every line.
    await expectUsageSeparators(usage);
    mkdirSync(join(SHOTS, info.project.name), { recursive: true });
    await page.screenshot({ path: join(SHOTS, info.project.name, 'controller-global.png') });
    expect(w.problems, 'controller-global: errors').toEqual([]);
  },
);

test(
  'controller chat: messages sent mid-turn wait in the Queued block, editable and removable (task VM-173)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const global = await api<Item>(page, '/controller');
    // The session is mid-turn (running) and two messages wait on the master (fixture of GET /runs/:id/inputs).
    await page.route('**/api/v1/controller', async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      const res = await r.fetch();
      await r.fulfill({ response: res, json: { ...((await res.json()) as object), status: 'running' } });
    });
    const at = new Date(Date.now() - 40_000).toISOString();
    const rec = (id: string, text: string, actor = 'owner') => ({
      id,
      run_id: global.id,
      text,
      actor,
      state: 'queued',
      created_at: at,
      delivered_at: null,
      dropped_at: null,
      drop_reason: null,
    });
    let items = [
      rec('01JQUEUED00000000000000001', 'Also check the README and the release notes.'),
      rec(
        '01JQUEUED00000000000000002',
        'І ще: перевір, будь ласка, довгі назви проєктів у списку — ' + 'дуже-довге-слово-без-пробілів-'.repeat(3),
        'controller:01KCTRL',
      ),
    ];
    const edits: string[] = [];
    await page.route(`**/api/v1/runs/${global.id}/inputs**`, async (r) => {
      const method = r.request().method();
      const id = r.request().url().split('/inputs/')[1];
      if (method === 'PATCH') {
        const text = (r.request().postDataJSON() as { text: string }).text;
        edits.push(text);
        items = items.map((i) => (i.id === id ? { ...i, text } : i));
        return r.fulfill({ json: items.find((i) => i.id === id) });
      }
      if (method === 'DELETE') {
        items = items.filter((i) => i.id !== id);
        return r.fulfill({ json: { ...rec(id!, 'x'), state: 'dropped', drop_reason: 'cancelled' } });
      }
      return r.fulfill({ json: { busy: true, items } });
    });
    await page.goto(`${base()}/controller`);
    await settle(page);
    const block = page.getByRole('region', { name: 'Queued messages' });
    await expect(block).toBeVisible();
    await expect(block.getByText('queued', { exact: true })).toHaveCount(2);
    await expect(page.getByText('2 queued', { exact: true })).toBeVisible();
    await check(page, w, info, 'controller-queued');
    await block.screenshot({ path: join(SHOTS, info.project.name, 'controller-queued-block.png') });
    // Edit the first, remove the second.
    await block.getByRole('button', { name: 'Edit queued message' }).first().click();
    await block.getByRole('textbox', { name: 'Queued message' }).fill('Also check the README.');
    await block.getByRole('button', { name: 'Save' }).click();
    await expect(block.getByText('Also check the README.', { exact: true })).toBeVisible();
    expect(edits).toEqual(['Also check the README.']);
    await block.getByRole('button', { name: 'Remove queued message' }).nth(1).click();
    await expect(block.getByText('queued', { exact: true })).toHaveCount(1);
    await expect(page.getByText('1 queued', { exact: true })).toBeVisible();
    await block.screenshot({ path: join(SHOTS, info.project.name, 'controller-queued-edited.png') });
    expect(w.problems, 'controller-queued: errors').toEqual([]);
  },
);

test(
  'controller chat: node offline is readable at every width, the queued chip is never cut (VM-286)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const nodes = await api<{ items: { id: string; name: string }[] }>(page, '/nodes');
    const node = nodes.items[0]!;
    // The session runs on that node, which is unreachable; two messages wait.
    await page.route('**/api/v1/projects/*/controller', async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      const res = await r.fetch();
      const body = (await res.json()) as { id: string };
      await r.fulfill({ response: res, json: { ...body, status: 'running', node_id: node.id } });
    });
    await page.route(`**/api/v1/nodes/${node.id}`, async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      const res = await r.fetch();
      await r.fulfill({ response: res, json: { ...((await res.json()) as object), status: 'unreachable' } });
    });
    await page.route('**/api/v1/runs/*/inputs**', (r) =>
      r.request().method() === 'GET'
        ? r.fulfill({
            json: {
              busy: true,
              items: ['01JQUEUED00000000000000011', '01JQUEUED00000000000000012'].map((id) => ({
                id,
                run_id: 'x',
                text: 'Later, please.',
                actor: 'owner',
                state: 'queued',
                created_at: new Date().toISOString(),
                delivered_at: null,
                dropped_at: null,
                drop_reason: null,
              })),
            },
          })
        : r.fallback(),
    );
    const phone = info.project.name === 'phone';
    for (const theme of ['light', 'dark'] as const) {
      await page.goto(`${base()}/projects/shop/controller`);
      await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
      await page.reload();
      await settle(page);
      const bar = page.getByTestId('chat-status-bar');
      const strip = page.getByRole('note', { name: 'node offline' });
      const pill = bar.getByText('node offline', { exact: true });
      if (phone) {
        // A line of its own below the bar, fully inside the card.
        await expect(strip).toBeVisible();
        await expect(strip).toContainText(`Node ${node.name} offline`);
        await expect(pill).toBeHidden();
      } else {
        await expect(pill).toBeVisible();
        await expect(strip).toBeHidden();
      }
      const shown = phone ? strip : pill;
      const fits = await shown.evaluate((el) => el.scrollWidth <= el.clientWidth + 1);
      expect(fits, 'offline indicator not clipped').toBe(true);
      const queued = page.getByText('2 queued', { exact: true });
      await expect(queued).toBeVisible();
      expect(await queued.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), 'queued chip not cut').toBe(true);
      await check(page, w, info, `controller-node-offline-${theme}`);
    }
    await page.evaluate(() => localStorage.setItem('vm-theme', 'light'));
  },
);

test(
  'controller chat: a message sent mid-turn shows once — queued, then delivered, after a reload; Enter + double click send once (VM-299)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const global = await api<Item>(page, '/controller');
    const TEXT = 'Open the second lane again — відкрий знову другу лінію';
    const INPUT = '01JDUPL1CATE00000000000001';
    const sentAt = new Date(Date.now() + 1_000).toISOString();
    const deliveredAt = new Date(Date.now() + 3_000).toISOString();
    let posts = 0;
    let delivered = false;
    // The session is mid-turn (running); the send is mocked and counted (a slow answer, as on a busy master).
    await page.route('**/api/v1/controller', async (r) => {
      const res = await page.request.get(`${base()}/api/v1/controller`);
      const run = { ...((await res.json()) as object), status: 'running' };
      if (r.request().method() === 'POST') {
        posts++;
        await new Promise((ok) => setTimeout(ok, 400));
      }
      await r.fulfill({ status: 200, json: run });
    });
    // The activity list as the master returns it for `type=run.input` (a type prefix): the message and its delivery.
    await page.route('**/api/v1/activity?**', async (r) => {
      const url = new URL(r.request().url());
      if (url.searchParams.get('type') !== 'run.input' || url.searchParams.get('run') !== global.id)
        return r.fallback();
      const ev = (id: string, type: string, ts: string, data: object, actor = 'owner') => ({
        id,
        seq: 1,
        ts,
        type,
        actor,
        project_id: null,
        summary: '',
        data,
        run_id: global.id,
        task_id: null,
        node_id: null,
        schema_version: 1,
        request_id: null,
        trace_id: null,
      });
      const items =
        posts === 0
          ? []
          : [
              ev('01JDUPLEV00000000000000002', 'run.input.delivered', deliveredAt, { input_id: INPUT }, 'system'),
              ev('01JDUPLEV00000000000000001', 'run.input', sentAt, { input_id: INPUT, text: TEXT }),
            ];
      return r.fulfill({ json: { items, next_cursor: null } });
    });
    await page.route(`**/api/v1/runs/${global.id}/inputs`, async (r) => {
      const item = {
        id: INPUT,
        run_id: global.id,
        text: TEXT,
        actor: 'owner',
        state: delivered ? 'delivered' : 'queued',
        created_at: sentAt,
        delivered_at: delivered ? deliveredAt : null,
        dropped_at: null,
        drop_reason: null,
      };
      return r.fulfill({ json: { busy: !delivered, items: posts ? [item] : [] } });
    });
    await page.goto(`${base()}/controller`);
    await settle(page);
    const composer = page.getByRole('textbox', { name: 'Message' });
    await composer.fill(TEXT);
    // Enter, then two clicks on Send while the first POST is still on its way: one input.
    await composer.press('Enter');
    await page.getByRole('button', { name: 'Send', exact: true }).dblclick({ force: true });
    await expect(composer).toHaveValue('');
    await page.waitForTimeout(800);
    expect(posts, 'one POST for Enter + double click').toBe(1);
    // Queued: only in the Queued block.
    const block = page.getByRole('region', { name: 'Queued messages' });
    await expect(block.getByText(TEXT)).toHaveCount(1);
    await expect(page.getByText(TEXT)).toHaveCount(1);
    await check(page, w, info, 'controller-dup-queued');
    // Delivered: once, in the transcript (the delivery event in the activity list is not another message).
    delivered = true;
    await expect(block).toHaveCount(0, { timeout: loadMs(10_000) });
    await expect(page.getByText(TEXT)).toHaveCount(1);
    await check(page, w, info, 'controller-dup-delivered');
    // A reload shows the same list.
    await page.reload();
    await settle(page);
    await expect(page.getByText(TEXT)).toHaveCount(1);
    await check(page, w, info, 'controller-dup-reloaded');
  },
);

test(
  'screen global controller with a long transcript opens at the end above the pinned composer (VM-41)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    // The seeded global session is short (the test above); serve it the long Shop chat's transcript instead.
    const global = await api<Item>(page, '/controller');
    const shop = await api<Item>(page, '/projects/shop');
    const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
    const chat = runs.find((r) => r.mode === 'chat' && r.status === 'idle')!;
    await page.route(`**/api/v1/runs/${global.id}/transcript**`, async (r) => {
      const response = await r.fetch({ url: r.request().url().replace(`/runs/${global.id}/`, `/runs/${chat.id}/`) });
      await r.fulfill({ response });
    });
    await page.goto(`${base()}/controller`);
    await settle(page);
    const composer = page.getByRole('textbox', { name: 'Message' });
    await expect(composer).toBeInViewport();
    // Long: the page scrolls, and it opens at the end with the newest row right above the composer.
    const main = page.locator('#main');
    expect(await main.evaluate((m) => m.scrollHeight > m.clientHeight * 2), 'transcript several screens long').toBe(
      true,
    );
    await expect
      .poll(() => main.evaluate((m) => m.scrollHeight - m.clientHeight - m.scrollTop), { timeout: loadMs(5000) })
      .toBeLessThan(2);
    const lastRow = await page.locator('[data-vkey]').last().boundingBox();
    const box = await page.getByTestId('composer-box').boundingBox();
    expect(lastRow && box && lastRow.y + lastRow.height <= box.y, 'newest row above the composer').toBe(true);
    const view = page.viewportSize()!;
    expect(box && view.height - (box.y + box.height), 'composer at the bottom').toBeLessThan(
      info.project.name === 'phone' ? 160 : 90,
    );
    mkdirSync(join(SHOTS, info.project.name), { recursive: true });
    await page.screenshot({ path: join(SHOTS, info.project.name, 'controller-global-long.png') });
    // Scrolled up: the composer stays pinned in view.
    await main.evaluate((m) => (m.scrollTop = 0));
    await expect(composer).toBeInViewport();
    expect(w.problems, 'controller-global-long: errors').toEqual([]);
  },
);

test(
  'screen controller history: earlier sessions load above with why-it-ended dividers (VM-96)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    await page.goto(`${base()}/projects/shop/controller`);
    await settle(page);
    const more = page.getByRole('button', { name: /^Show earlier session/ });
    await expect(more).toHaveText('Show earlier session (2 more)');
    await more.click();
    await expect(
      page.getByRole('separator', { name: 'Session ended: Error: claude exited 1: API overloaded' }),
    ).toBeVisible();
    await expect(more).toHaveText('Show earlier session (1 more)');
    await more.click();
    await expect(more).toHaveCount(0);
    const fresh = page.getByRole('separator', { name: 'Session ended: Fresh context (by owner)' });
    await expect(fresh).toBeVisible();
    await expect(fresh.getByRole('link', { name: 'Summary' })).toHaveAttribute(
      'href',
      /\/projects\/shop\/memory\?entry=/,
    );
    // Oldest first: the fresh-context divider comes before the error one, the current session last.
    const order = await page
      .getByRole('separator', { name: /^Session ended/ })
      .evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')));
    expect(order).toEqual([
      'Session ended: Fresh context (by owner)',
      'Session ended: Error: claude exited 1: API overloaded',
    ]);
    await fresh.scrollIntoViewIfNeeded();
    mkdirSync(join(SHOTS, info.project.name), { recursive: true });
    await page.screenshot({ path: join(SHOTS, info.project.name, 'controller-history.png') });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    expect(overflow, 'controller-history: horizontal scrolling').toBe(false);
    expect(w.problems, 'controller-history: errors').toEqual([]);
  },
);

test(
  'screen global controller history: earlier sessions without a current one (VM-613)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    // The seeded global session was lost with its node: GET /controller answers 404 (no current session) and the runs
    // of the internal project list it as ended.
    const global = await api<Item & { project_id: string }>(page, '/controller');
    await page.route('**/api/v1/controller', (r) =>
      r.request().method() === 'GET'
        ? r.fulfill({
            status: 404,
            json: { error: { code: 'not_found', message: 'the global controller has no session' } },
          })
        : r.fallback(),
    );
    await page.route(`**/api/v1/runs?project=${global.project_id}&mode=controller**`, (r) =>
      r.fulfill({
        json: {
          items: [{ ...global, status: 'lost', reason: 'node went away', ended_at: new Date().toISOString() }],
          next_cursor: null,
        },
      }),
    );
    await page.goto(`${base()}/controller`);
    await settle(page);
    await expect(page.getByText('Your next message starts a new session.').first()).toBeVisible();
    await expect(page.getByText('Your first message starts the session.')).toHaveCount(0);
    const more = page.getByRole('button', { name: /^Show earlier session/ });
    await expect(more).toHaveText('Show earlier session (1 more)');
    await more.click();
    await expect(more).toHaveCount(0);
    await expect(page.getByRole('separator', { name: 'Session ended: Lost: node went away' })).toBeVisible();
    await check(page, w, info, 'controller-global-history');
  },
);

test(
  'screen global controller history: requests a lost session left pending wait above, counted (VM-1265)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    // As VM-613: the seeded global session was lost; it left a question and a plan pending.
    const global = await api<Item & { project_id: string }>(page, '/controller');
    await page.route('**/api/v1/controller', (r) =>
      r.request().method() === 'GET'
        ? r.fulfill({
            status: 404,
            json: { error: { code: 'not_found', message: 'the global controller has no session' } },
          })
        : r.fallback(),
    );
    await page.route(`**/api/v1/runs?project=${global.project_id}&mode=controller**`, (r) =>
      r.fulfill({
        json: {
          items: [{ ...global, status: 'lost', reason: 'node went away', ended_at: new Date().toISOString() }],
          next_cursor: null,
        },
      }),
    );
    const now = new Date().toISOString();
    const request = (id: string, kind: string, spec: object) => ({
      id,
      project_id: global.project_id,
      run_id: global.id,
      kind,
      spec,
      state: 'pending',
      answer: null,
      summary: null,
      resolved_by: null,
      delivered_to: null,
      created_by: `run:${global.id}`,
      created_at: now,
      resolved_at: null,
      expires_at: new Date(Date.now() + 86_400_000).toISOString(),
    });
    await page.route(`**/api/v1/runs/${global.id}/chat-requests**`, (r) =>
      r.fulfill({
        json: {
          items: [
            request('01M9AJ0000000000000000000A', 'text', {
              title: 'Which region should the new node use? Пожалуйста, выберите регион',
              options: ['eu-west', 'us-east'],
            }),
            request('01M9AJ0000000000000000000B', 'text', { title: 'Name of the staging pipeline?' }),
          ],
        },
      }),
    );
    await page.goto(`${base()}/controller`);
    await settle(page);
    const waiting = page.getByTestId('earlier-requests');
    await expect(waiting).toBeVisible();
    await expect(waiting.getByText('2 requests from earlier sessions wait')).toBeVisible();
    await expect(waiting.getByText(/Which region should the new node use/)).toBeVisible();
    const more = page.getByRole('button', { name: /^Show earlier session/ });
    await expect(more).toHaveText('Show earlier session (1 more · 2 requests waiting)');
    await check(page, w, info, 'controller-global-waiting-requests');
    // Expanded, the session shows them in its transcript; the box above the current session goes.
    await more.click();
    await expect(page.getByRole('separator', { name: 'Session ended: Lost: node went away' })).toBeVisible();
    await expect(waiting).toHaveCount(0);
  },
);

test(
  'chats: an unknown chat id shows a not-found card with the way back, no composer (VM-402)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const phone = info.project.name === 'phone';
    for (const theme of ['light', 'dark'] as const) {
      await page.goto(`${base()}/`);
      await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
      await page.goto(`${base()}/projects/shop/chats/01XXXXXXXXXXXXXXXXXXXXXXXX`);
      await settle(page);
      await expect(page.getByText('Chat not found', { exact: true })).toBeVisible();
      await expect(page.locator('textarea')).toHaveCount(0);
      await expect(page.getByText('Your first message starts the session')).toHaveCount(0);
      await check(page, w, info, `vm402-unknown-chat-${theme}`);
      await page.getByRole('link', { name: 'Back to Chats' }).click();
      // Chats are in the Controller tab (VM-1440).
      await expect(page).toHaveURL(/\/projects\/shop\/controller\?view=chats$/);
      if (phone) await expect(page.getByRole('heading', { name: 'Chats', exact: true })).toBeVisible();
    }
  },
);

test('composer hint matches what Enter does on the device (VM-403)', { tag: '@both' }, async ({ page }, info) => {
  const w = watch(page);
  const phone = info.project.name === 'phone';
  const touch = await page.evaluate(
    () => matchMedia('(pointer: coarse)').matches && !matchMedia('(any-pointer: fine)').matches,
  );
  expect(touch, 'the phone project emulates a touch-only device').toBe(phone);
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.goto(`${base()}/projects/sync-music/controller`);
    await settle(page);
    const box = page.locator('textarea').filter({ visible: true }).first();
    await expect(box).toBeVisible();
    const hint = page.getByText(phone ? /Enter adds a new line · tap Send to send/ : /Enter sends · Shift\+Enter/);
    await expect(hint.first()).toBeVisible();
    if (phone) {
      await expect(page.getByText(/Enter sends/)).toHaveCount(0);
      // And it is true: Enter inserts a new line, nothing is sent.
      await box.fill('hello');
      await box.press('Enter');
      await expect(box).toHaveValue('hello\n');
      await box.fill('');
    }
    await check(page, w, info, `vm403-hint-${theme}`);
  }
});

test(
  'transcript: owner chat messages are right-aligned bubbles; a steer note keeps the steer look (VM-368)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    // The seeded Shop controller session starts with the owner's message (run.input).
    await page.goto(`${base()}/projects/shop/controller`);
    await settle(page);
    const shop = page.getByRole('region', { name: 'Transcript' }).last();
    const bubble = shop.locator('[data-owner-message]').last();
    await expect(bubble).toBeVisible();
    await expect(shop).not.toContainText('owner · message');
    // Right-aligned: its right edge is at the transcript's, its left edge well inside.
    const [b, t] = await Promise.all([bubble.boundingBox(), shop.boundingBox()]);
    expect(t!.x + t!.width - (b!.x + b!.width)).toBeLessThan(24);
    expect(b!.x - t!.x).toBeGreaterThan(24);
    await check(page, w, info, 'transcript-owner-bubble');

    // A session with an owner message, the agent's answer and a steer note (stubbed transcript).
    const global = await api<Item>(page, '/controller');
    const t0 = Date.now() - 60_000;
    const at = (s: number) => new Date(t0 + s * 1000).toISOString();
    const entries = [
      {
        seq: 1,
        at: at(1),
        events: [{ kind: 'owner', action: 'message', text: 'Plan the v1.4 release, please.', by: 'owner' }],
      },
      { seq: 2, at: at(5), events: [{ kind: 'text', text: 'Three tasks block v1.4: SHO-1, SHO-2 and SHO-3.' }] },
      { seq: 3, at: at(9), events: [{ kind: 'owner', action: 'steer', text: 'Leave SHO-3 for v1.5.', by: 'owner' }] },
      {
        seq: 4,
        at: at(12),
        events: [
          { kind: 'text', text: 'Moved SHO-3 to v1.5.' },
          { kind: 'result', ok: true },
        ],
      },
    ];
    await page.route(`**/api/v1/runs/${global.id}/transcript**`, async (r) => {
      const after = Number(new URL(r.request().url()).searchParams.get('after_seq') ?? 0);
      await r.fulfill({
        json: {
          run_id: global.id,
          format: 'normalized',
          items: entries.filter((e) => e.seq > after),
          last_seq: 4,
          next_after_seq: null,
        },
      });
    });
    await page.goto(`${base()}/controller`);
    await settle(page);
    const transcript = page.getByRole('region', { name: 'Transcript' }).last();
    await expect(transcript.locator('[data-owner-message]').filter({ hasText: 'Plan the v1.4 release' })).toBeVisible();
    await expect(transcript.getByText('owner · steer')).toBeVisible();
    await expect(transcript.locator('[data-owner-message]').filter({ hasText: 'Leave SHO-3' })).toHaveCount(0);
    await check(page, w, info, 'transcript-owner-bubble-steer');
    expect(w.problems).toEqual([]);
  },
);

test(
  'chat attachments: paste a PNG and drop a log into the controller composer, send, see them in the transcript (task 537)',
  { tag: '@both' },
  async ({ page }, info) => {
    test.skip(
      info.project.name === 'phone',
      'paste and drag & drop are desktop gestures; the phone picker has its own test',
    );
    const w = watch(page);
    const ctl = await interceptController(page);
    await page.goto(`${base()}/projects/shop/controller`);
    await settle(page);
    const box = page.locator('textarea[aria-label="Message"]');
    await box.click();
    await pastePng(page, 640, 400);
    await expect(page.getByTestId('attachment-thumb')).toHaveCount(1);
    // Drag a log file onto the composer.
    await page.evaluate(() => {
      const dt = new DataTransfer();
      dt.items.add(
        new File(['npm ERR! code 1\nnpm ERR! missing script: build\n'], 'build.log', { type: 'text/plain' }),
      );
      const form = document.querySelector('textarea[aria-label="Message"]')!.closest('form')!;
      for (const type of ['dragenter', 'dragover', 'drop']) {
        form.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }));
      }
    });
    const tray = page.getByLabel('Attachments');
    await expect(tray.getByText('build.log')).toBeVisible();
    await expect(tray.getByText(/^pasted-\d{4}-\d{2}-\d{2}-\d{6}\.png$/)).toBeVisible();
    await box.fill('Why does the checkout build fail?');
    await check(page, w, info, 'chat-attachments-composer');
    // Remove works before sending: drop the log, add it again.
    await tray.getByRole('button', { name: 'Remove build.log' }).click();
    await expect(tray.getByText('build.log')).toHaveCount(0);
    await page.evaluate(() => {
      const dt = new DataTransfer();
      dt.items.add(
        new File(['npm ERR! code 1\nnpm ERR! missing script: build\n'], 'build.log', { type: 'text/plain' }),
      );
      const form = document.querySelector('textarea[aria-label="Message"]')!.closest('form')!;
      form.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
    });
    await expect(tray.getByText('build.log')).toBeVisible();
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect.poll(() => ctl.sent()).not.toBeNull();
    const sent = ctl.sent()!;
    expect(sent.text).toBe('Why does the checkout build fail?');
    expect(sent.attachments!.map((a) => [a.mime, a.name.replace(/\d/g, '0')])).toEqual([
      ['image/png', 'pasted-0000-00-00-000000.png'],
      ['text/plain', 'build.log'],
    ]);
    expect(Buffer.from(sent.attachments![0]!.data, 'base64').subarray(1, 4).toString()).toBe('PNG');
    expect(Buffer.from(sent.attachments![1]!.data, 'base64').toString()).toContain('missing script: build');
    // Sent: the composer is empty again, the transcript shows the image inline and the log as a chip.
    await expect(page.getByTestId('attachment-thumb')).toHaveCount(0);
    const image = page.getByTestId('owner-image').first();
    await expect(image).toBeVisible();
    expect(await image.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBe(640);
    await expect(page.getByRole('link', { name: /153012-build\.log/ })).toBeVisible();
    await image.scrollIntoViewIfNeeded();
    await check(page, w, info, 'chat-attachments-sent');
  },
);

test(
  'chat attachments: annotate a pasted screenshot (rectangle, arrow, text, blur) and send it; the blur is burned in (VM-1004)',
  { tag: '@both' },
  async ({ page }, info) => {
    test.skip(info.project.name === 'phone', 'paste is a desktop gesture; the editor itself is the same on phones');
    const w = watch(page);
    const ctl = await interceptController(page);
    await page.goto(`${base()}/projects/shop/controller`);
    await settle(page);
    await page.locator('textarea[aria-label="Message"]').click();
    await pastePng(page, 640, 400);
    const tray = page.getByLabel('Attachments');
    await expect(page.getByTestId('attachment-thumb')).toHaveCount(1);
    await tray.getByTestId('attachment-annotate').click();
    const dialog = page.getByRole('dialog', { name: /^Annotate pasted-/ });
    const canvas = dialog.getByTestId('annotate-canvas');
    await expect(canvas).toBeVisible();
    const save = dialog.getByRole('button', { name: 'Save', exact: true });
    await expect(save).toBeDisabled();
    const drag = async (fx1: number, fy1: number, fx2: number, fy2: number) => {
      const b = (await canvas.boundingBox())!;
      await page.mouse.move(b.x + b.width * fx1, b.y + b.height * fy1);
      await page.mouse.down();
      await page.mouse.move(b.x + b.width * fx2, b.y + b.height * fy2, { steps: 4 });
      await page.mouse.up();
    };
    // Rectangle is the default tool.
    await drag(0.1, 0.05, 0.45, 0.3);
    await dialog.getByRole('radio', { name: 'Arrow' }).click();
    await drag(0.9, 0.95, 0.7, 0.7);
    await dialog.getByRole('radio', { name: 'Text' }).click();
    await dialog.getByLabel('Text', { exact: true }).fill('500 here');
    const box = (await canvas.boundingBox())!;
    await page.mouse.click(box.x + box.width * 0.55, box.y + box.height * 0.08);
    // Blur over the "Checkout error 500" line (drawn at half height).
    await dialog.getByRole('radio', { name: 'Blur' }).click();
    await drag(0.05, 0.38, 0.6, 0.58);
    await expect(canvas).toHaveAttribute('aria-label', /with 4 marks$/);
    await check(page, w, info, 'chat-annotate');
    await save.click();
    await expect(dialog).toHaveCount(0);
    await expect(tray.getByText(/-annotated\.png$/)).toBeVisible();
    await expect(tray.locator('li').first()).toContainText('annotated');
    await page.locator('textarea[aria-label="Message"]').fill('The error is marked');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect.poll(() => ctl.sent()).not.toBeNull();
    const a = ctl.sent()!.attachments![0]!;
    expect(a.mime).toBe('image/png');
    expect(a.name).toMatch(/^pasted-\d{4}-\d{2}-\d{2}-\d{6}-annotated\.png$/);
    // The pixels that were sent: inside the blurred band every run of one colour is whole 8 px blocks (no text edges).
    const rows = await page.evaluate(async (data) => {
      const img = new Image();
      img.src = `data:image/png;base64,${data}`;
      await img.decode();
      const c = document.createElement('canvas');
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      const g = c.getContext('2d')!;
      g.drawImage(img, 0, 0);
      const out: number[][] = [];
      for (let y = 176; y < 220; y += 3) {
        const d = g.getImageData(64, y, 256, 1).data;
        const runs: number[] = [];
        let len = 1;
        for (let x = 1; x < 256; x++) {
          const same = d[x * 4] === d[x * 4 - 4] && d[x * 4 + 1] === d[x * 4 - 3] && d[x * 4 + 2] === d[x * 4 - 2];
          if (same) len++;
          else {
            runs.push(len);
            len = 1;
          }
        }
        runs.push(len);
        out.push(runs);
      }
      return out;
    }, a.data);
    expect(rows.some((r) => r.length >= 3)).toBe(true);
    for (const r of rows) for (const len of r.slice(1, -1)) expect(len % 8).toBe(0);
  },
);

test(
  'chat attachments: an oversized image is downscaled in the browser before sending (task 537)',
  { tag: '@both' },
  async ({ page }, info) => {
    test.skip(info.project.name === 'phone', 'one downscale check is enough');
    const w = watch(page);
    const ctl = await interceptController(page);
    await page.goto(`${base()}/projects/shop/controller`);
    await settle(page);
    await page.locator('textarea[aria-label="Message"]').click();
    await pastePng(page, 3200, 1800);
    const thumb = page.getByLabel('Attachments').locator('li').first();
    await expect(thumb).toContainText('downscaled from 3200×1800');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect.poll(() => ctl.sent()).not.toBeNull();
    const [img] = ctl.sent()!.attachments!;
    const size = await page.evaluate(async (data) => {
      const bmp = await createImageBitmap(await (await fetch(`data:image/png;base64,${data}`)).blob());
      return [bmp.width, bmp.height];
    }, img!.data);
    expect(size).toEqual([2000, 1125]);
    expect(Buffer.from(img!.data, 'base64').length).toBeLessThanOrEqual(5 * 1024 * 1024);
    expect(w.problems).toEqual([]);
  },
);

test(
  'chat attachments: the phone composer has the photo and file pickers (task 537)',
  { tag: '@both' },
  async ({ page }, info) => {
    test.skip(info.project.name === 'desktop', 'the phone layout');
    const w = watch(page);
    await page.goto(`${base()}/projects/shop/controller`);
    await settle(page);
    // The camera/gallery picker takes images only; the paperclip takes any file.
    await expect(page.getByTestId('attach-photos')).toHaveAttribute('accept', 'image/*');
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    );
    await page.getByTestId('attach-photos').setInputFiles({ name: 'photo.png', mimeType: 'image/png', buffer: png });
    await page
      .getByTestId('attach-files')
      .setInputFiles({ name: 'server.log', mimeType: 'text/plain', buffer: Buffer.from('GET /checkout 500\n') });
    const tray = page.getByLabel('Attachments');
    await expect(tray.getByTestId('attachment-thumb')).toHaveCount(1);
    await expect(tray.getByText('server.log')).toBeVisible();
    // Both pickers are touch-sized (44 px) next to the message box.
    const pick = await page.getByRole('button', { name: 'Attach a photo' }).boundingBox();
    expect(pick!.height).toBeGreaterThanOrEqual(44);
    await check(page, w, info, 'chat-attachments-phone');
  },
);

// VM-114: a slow upward swipe in a long chat stays where the owner left it, also while content keeps growing (rows
// measured, text streamed); at the end new content follows again. Touch via CDP at 390 px (phone project).
test(
  'chat: slow upward swipe is not snapped back to the end',
  { tag: '@both' },
  async ({ page, browserName }, info) => {
    test.skip(info.project.name !== 'phone' || browserName !== 'chromium', 'touch emulation on the phone project');
    const w = watch(page);
    const shop = await api<Item>(page, '/projects/shop');
    const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
    const chat = runs.find((r) => r.mode === 'chat' && r.status === 'idle')!;
    await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
    await settle(page);
    const main = page.locator('#main');
    const fromEnd = () => main.evaluate((m) => m.scrollHeight - m.clientHeight - m.scrollTop);
    await expect.poll(fromEnd, { timeout: loadMs(5000) }).toBeLessThan(2);
    /** Content growth like streamed text: a block appended to the transcript list. */
    const grow = (px: number) =>
      page.evaluate((h) => {
        const list = document.querySelector('[data-vkey]')!.parentElement!;
        const d = document.createElement('div');
        d.style.height = `${h}px`;
        d.dataset.grow = '1';
        list.appendChild(d);
      }, px);
    const cdp = await page.context().newCDPSession(page);
    const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', y: number) =>
      cdp.send('Input.dispatchTouchEvent', {
        type,
        touchPoints: type === 'touchEnd' ? [] : [{ x: 195, y }],
      });
    let y = 300;
    await touch('touchStart', y);
    // 80 px in 4 px steps: inside the old 120 px "near the end" zone the whole time, growth every other frame.
    for (let i = 0; i < 20; i++) {
      y += 4; // slow: finger moving down = content up
      await touch('touchMove', y);
      // Headless touch emulation does not scroll the page by itself: scroll like the finger would.
      await main.evaluate((m) => (m.scrollTop -= 4));
      if (i % 2 === 0) await grow(40);
      await page.waitForTimeout(16);
    }
    await page.waitForTimeout(100);
    expect(await fromEnd(), 'still up while the finger is down').toBeGreaterThan(40);
    await touch('touchEnd', y);
    await grow(200);
    await page.waitForTimeout(400);
    const away = await fromEnd();
    expect(away, 'stayed up after a slow swipe with growth').toBeGreaterThan(40);
    await check(page, w, info, 'chat-slow-swipe-up');
    // Back at the very end, growth follows again.
    await main.evaluate((m) => m.scrollTo({ top: m.scrollHeight }));
    await page.waitForTimeout(100);
    await grow(300);
    await expect.poll(fromEnd, { timeout: loadMs(3000) }).toBeLessThan(2);
  },
);

test(
  'chats cosmetics: New chat controls in one style, empty and not-found states without a double frame, back link (VM-709)',
  { tag: '@both' },
  async ({ page }, info) => {
    test.setTimeout(90_000);
    const w = watch(page);
    const phone = info.project.name === 'phone';
    const style = (l: ReturnType<Page['locator']>) =>
      l.evaluate((e) => {
        const s = getComputedStyle(e);
        return { bg: s.backgroundColor, font: s.fontFamily, h: Math.round(e.getBoundingClientRect().height) };
      });
    for (const theme of ['light', 'dark'] as const) {
      await page.goto(`${base()}/projects/shop/chats`);
      await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
      await page.reload();
      await settle(page);
      if (!phone) {
        // No chat picked: one dashed frame, not inside another card.
        const empty = page.getByRole('heading', { name: 'Pick a chat or start a new one' }).locator('xpath=..');
        await expect(empty).toBeVisible();
        expect(await empty.locator('xpath=ancestor::section').count()).toBe(0);
      }
      await check(page, w, info, `vm709-chats-${theme}`);

      // New chat: Model, Effort and Node share one surface, height and font.
      await page.getByRole('button', { name: 'New chat' }).first().click();
      const dialog = page.getByRole('dialog');
      await expect(dialog).toBeVisible();
      const model = await style(dialog.getByRole('combobox', { name: 'Model' }));
      const effort = await style(dialog.locator('label', { hasText: 'Effort' }).locator('select'));
      const node = await style(dialog.locator('label', { hasText: 'Node' }).locator('select'));
      expect(effort).toEqual(model);
      expect(node).toEqual(model);
      await check(page, w, info, `vm709-new-chat-${theme}`);
      await page.keyboard.press('Escape');

      // A stale chat id: one frame and the way back.
      await page.goto(`${base()}/projects/shop/chats/01JNOSUCHCHAT0000000000000`);
      await settle(page);
      const missing = page.getByRole('heading', { name: 'Chat not found' }).locator('xpath=..');
      await expect(missing).toBeVisible();
      expect(await missing.locator('xpath=ancestor::section').count()).toBe(0);
      if (phone) {
        // The same back link as Memory: chevron 16 px, 40 px tall.
        const back = page.locator('a', { hasText: /^Chats$/, has: page.locator('svg') }).filter({ visible: true });
        await expect(back).toBeVisible();
        expect(Math.round((await back.boundingBox())!.height)).toBe(40);
        expect(Math.round((await back.locator('svg').boundingBox())!.width)).toBe(16);
        await expect(back.locator('svg')).toHaveClass(/lucide-chevron-left/);
      }
      await check(page, w, info, `vm709-chat-not-found-${theme}`);
    }
  },
);

/** A mocked pending chat request of the seeded idle chat (VM-996): the seeded node never connects. */
async function mockedRequest(page: Page, id: string, kind: string, spec: unknown) {
  const shop = await api<Item>(page, '/projects/shop');
  const runs = (await api<{ items: (Item & { mode: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
  const chat = runs.find((r) => r.mode === 'chat' && r.status === 'idle')!;
  const request = {
    id,
    project_id: shop.id,
    run_id: chat.id,
    kind,
    spec,
    state: 'pending',
    answer: null as unknown,
    summary: null as string | null,
    resolved_by: null as string | null,
    delivered_to: null as string | null,
    created_by: `run:${chat.id}`,
    // After the seeded chat's newest turn, as in the VM-994 test above.
    created_at: new Date(Date.now() + 2 * 3600_000).toISOString(),
    resolved_at: null as string | null,
    expires_at: new Date(Date.now() + 7 * 86400_000).toISOString(),
  };
  const answers: unknown[] = [];
  await page.route(`**/api/v1/runs/${chat.id}/chat-requests*`, (r) => r.fulfill({ json: { items: [request] } }));
  return { chat, request, answers };
}

/**
 * The transcript usage row (VM-385, VM-719): every part shows a "·" (its ::before) and the separator of each part that
 * starts a line lies left of the clipped group, so no line starts with "·".
 */
async function expectUsageSeparators(usage: ReturnType<Page['locator']>): Promise<void> {
  const parts = usage.getByTestId('usage-parts').locator('> span');
  const rows = await parts.evaluateAll((els) => {
    const box = els[0]!.parentElement!.parentElement!.getBoundingClientRect();
    return els.map((e) => {
      const r = e.getBoundingClientRect();
      return { dot: getComputedStyle(e, '::before').content, top: Math.round(r.top), left: r.left, clip: box.left };
    });
  });
  expect(rows.length).toBeGreaterThan(2);
  for (const [i, r] of rows.entries()) {
    expect(r.dot).toBe('"·"');
    const lineStart = i === 0 || r.top > rows[i - 1]!.top;
    // A part that starts a line begins (with its 2ch lead) left of the clip box; the others inside it.
    if (lineStart) expect(r.left).toBeLessThan(r.clip);
    else expect(r.left).toBeGreaterThanOrEqual(r.clip - 1);
  }
}

/** Intercepts `POST …/controller` (records the body, answers with the session) and plays the master's side back. */
async function interceptController(page: Page): Promise<{ sent: () => SentMessage | null }> {
  let sent: SentMessage | null = null;
  const session = await api<{ id: string; project_id: string }>(page, '/projects/shop/controller');
  await page.route('**/api/v1/projects/*/controller', async (r) => {
    if (r.request().method() !== 'POST') return r.fallback();
    sent = r.request().postDataJSON() as SentMessage;
    await r.fulfill({ json: session });
  });
  await page.route('**/api/v1/activity?*', async (r) => {
    const url = new URL(r.request().url());
    if (!sent || url.searchParams.get('type') !== 'run.input' || url.searchParams.get('run') !== session.id) {
      return r.fallback();
    }
    const res = await r.fetch();
    const body = (await res.json()) as { items: Record<string, unknown>[] };
    const msg: SentMessage = sent;
    body.items.unshift({
      ...body.items[0],
      id: '01M8E2E0000000000000000E01',
      ts: new Date().toISOString(),
      actor: 'owner',
      data: {
        text: msg.text,
        attachments: (msg.attachments ?? []).map((a, i) => ({
          artifact_id: `01M8E2E00000000000000ART${i}`,
          name: `153012-${a.name}`,
          mime: a.mime ?? 'application/octet-stream',
          size: Buffer.from(a.data, 'base64').length,
          kind: (a.mime ?? '').startsWith('image/') ? 'image' : 'file',
          path: `attachments/2026-11-29/153012-${a.name}`,
        })),
      },
    });
    await r.fulfill({ response: res, json: body });
  });
  await page.route('**/api/v1/artifacts/*/content', async (r) => {
    const m = /ART(\d+)\/content/.exec(r.request().url());
    const a = m && sent?.attachments?.[Number(m[1])];
    if (!a) return r.fallback();
    await r.fulfill({ body: Buffer.from(a.data, 'base64'), contentType: a.mime ?? 'application/octet-stream' });
  });
  return { sent: () => sent };
}

/** Pastes a generated PNG (`w`×`h`, drawn noise so it does not compress away) into the composer's textarea. */
async function pastePng(page: Page, w: number, h: number): Promise<void> {
  await page.evaluate(
    async ([width, height]) => {
      const c = document.createElement('canvas');
      c.width = width!;
      c.height = height!;
      const g = c.getContext('2d')!;
      g.fillStyle = '#f4f1ea';
      g.fillRect(0, 0, width!, height!);
      g.fillStyle = '#d9541e';
      g.fillRect(0, 0, width!, Math.round(height! / 6));
      for (let i = 0; i < 40; i++) {
        g.fillStyle = `hsl(${(i * 37) % 360} 60% 60%)`;
        g.fillRect((i * 53) % width!, (i * 97) % height!, width! / 8, height! / 10);
      }
      g.fillStyle = '#222';
      g.font = `${Math.round(height! / 8)}px sans-serif`;
      g.fillText('Checkout error 500', width! / 10, height! / 2);
      const blob = await new Promise<Blob>((res) => c.toBlob((b) => res(b!), 'image/png'));
      const dt = new DataTransfer();
      dt.items.add(new File([blob], 'image.png', { type: 'image/png' }));
      const ta = document.querySelector('textarea[aria-label="Message"]')!;
      ta.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    },
    [w, h],
  );
}

// ── Chat attachments (task 537) ────────────────────────────────────────────────────────────────────────────────
// The seeded master has no node, so the message route is intercepted: the test checks what the composer sends and
// feeds the stored refs back as the master would (a `run.input` event with attachments, artifact content). That the
// CLI receives the image as a stream-json image block is covered by packages/master/test/attachments.e2e.test.ts.

interface SentMessage {
  text: string;
  attachments?: { name: string; mime?: string; data: string }[];
}
