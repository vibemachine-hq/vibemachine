/** Split from screens.spec.ts (VM-1428): the project area. */
import { expect, loadMs, test, type Page } from './fixtures.js';
import { join } from 'node:path';
import { watch, settle, check, api, SHOTS, base, type Item, freshNode } from './helpers.js';

test(
  'controller chat works on a paused project (VM-160); the line says what pause stops, Run now stays (VM-939)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    expect((await page.request.post(`${base()}/api/v1/projects/sync-music/pause`)).ok()).toBe(true);
    try {
      await page.goto(`${base()}/projects/sync-music/controller`);
      await settle(page);
      const head = page.getByTestId('project-head');
      await expect(head).toContainText('paused');
      // Paused stops only automatic starts: the scheduler line says so, and a start by hand stays offered.
      // (below the sticky head on phones)
      await expect(page.locator('#main')).toContainText('automatic runs stopped; manual runs and active runs continue');
      await expect(head.getByRole('button', { name: /^Run now/ }).first()).toBeEnabled();
      await page.screenshot({ path: join(SHOTS, info.project.name, 'vm939-paused-head.png') });
      await page.getByRole('textbox', { name: 'Message' }).fill('What is still open before the release?');
      await page.getByRole('button', { name: 'Send', exact: true }).click();
      // The pause no longer refuses the session; this throwaway master has no connected node, so placement answers.
      await expect(page.getByText(/No node can take the run/)).toBeVisible();
      await expect(page.locator('#main')).not.toContainText(/is paused; resume it/);
      await page.screenshot({ path: join(SHOTS, info.project.name, 'controller-paused.png') });
    } finally {
      await page.request.post(`${base()}/api/v1/projects/sync-music/resume`);
    }
    expect(w.problems).toEqual([]);
  },
);

test(
  'workbench files without a ready node: Add node on an empty master, the down node named otherwise; Diff disabled (VM-619)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    let empty = true;
    await page.route('**/api/v1/nodes?*', async (r) => {
      const res = await r.fetch();
      const body = (await res.json()) as { items: { status: string }[] };
      await r.fulfill({
        response: res,
        json: { ...body, items: empty ? [] : body.items.map((n) => ({ ...n, status: 'unreachable' })) },
      });
    });
    // The seeded shop has no repo: a workspace repo is mocked so Files shows its source bar.
    await page.route('**/api/v1/projects/*/repos?*', async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      await r.fulfill({
        json: {
          items: [
            {
              id: '01JZZZZZZZZZZZZZZZZZZZZZZZ',
              version: 1,
              project_id: '01JZZZZZZZZZZZZZZZZZZZZZZY',
              name: 'workspace',
              role: 'workspace',
              remote: null,
              path: '.',
              default_branch: 'main',
              readonly: false,
              push_allow: [],
              push_deny: [],
              agent_branch_pattern: 'vibem/run-{run}',
              merge_to: 'main',
              credential: null,
              mirrors: [],
              provider_access: false,
            },
          ],
          next_cursor: null,
        },
      });
    });
    const notice = page.getByTestId('no-ready-node').filter({ visible: true });
    for (const theme of ['light', 'dark'] as const) {
      for (const e of [true, false]) {
        empty = e;
        await page.goto(`${base()}/`);
        await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
        await page.goto(`${base()}/projects/shop/workbench/files`);
        await settle(page);
        await expect(notice).toContainText("No node is ready: files come from a node's copy of the repo.");
        if (e) {
          await expect(notice.getByRole('link', { name: 'Add node' })).toHaveAttribute('href', '/nodes');
        } else {
          await expect(notice).toContainText(/is unreachable/);
          await expect(notice.getByRole('link', { name: 'Open node' }).first()).toHaveAttribute(
            'href',
            /^\/nodes\/\w+/,
          );
          await expect(notice.getByRole('link', { name: 'Add node' })).toHaveCount(0);
        }
        const diff = page.getByRole('button', { name: /^Diff vs / });
        await expect(diff).toBeDisabled();
        await expect(diff).toHaveAttribute('title', /Needs a ready node/);
        await expect(page.locator('#main')).not.toContainText('Pick a file in the tree');
        await expect(page.getByLabel('Repository')).not.toContainText('workspace (workspace)');
        await check(page, w, info, `vm619-files-${e ? 'no-node' : 'node-down'}-${theme}`);
      }
    }
  },
);

test(
  'repos mirrors: last scan (clean / findings, linked to the job) and last push per mirror (VM-869)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const repoId = '01JZZZZZZZZZZZZZZZZZZZZZZZ';
    await page.route('**/api/v1/projects/*/repos?*', async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      await r.fulfill({
        json: {
          items: [
            {
              id: repoId,
              version: 1,
              project_id: '01JZZZZZZZZZZZZZZZZZZZZZZY',
              name: 'workspace',
              role: 'workspace',
              remote: 'https://gitea.example.com/team/shop.git',
              path: '.',
              default_branch: 'main',
              readonly: false,
              push_allow: [],
              push_deny: [],
              agent_branch_pattern: 'vibem/run-{run}',
              merge_to: 'main',
              credential: null,
              mirrors: [
                {
                  name: 'github',
                  url: 'https://github.com/example-org/shop-public-mirror-with-a-long-name.git',
                  credential: null,
                  auto: true,
                },
                { name: 'gitlab', url: 'https://gitlab.com/example/shop.git', credential: null, auto: false },
                { name: 'codeberg', url: 'https://codeberg.org/example/shop.git', credential: null, auto: false },
                { name: 'forgejo', url: 'https://forgejo.example.com/example/shop.git', credential: null, auto: false },
              ],
              provider_access: false,
            },
          ],
          next_cursor: null,
        },
      });
    });
    const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
    const job = (id: string, mirror: string, status: string, result: Record<string, unknown> | null, min: number) => ({
      id,
      version: 1,
      kind: 'mirror_push',
      scope: 'project',
      project_id: '01JZZZZZZZZZZZZZZZZZZZZZZY',
      node_id: null,
      runs_on: 'master',
      status,
      params: { repo_id: repoId, mirror, branch: 'main' },
      progress: { percent: 0, message: '' },
      result,
      error: null,
      attempts: 1,
      max_attempts: 2,
      key: null,
      created_by: 'system',
      created_at: ago(min),
      started_at: ago(min),
      ended_at: status === 'running' ? null : ago(min),
      next_attempt_at: null,
    });
    await page.route('**/api/v1/jobs?*', async (r) => {
      await r.fulfill({
        json: {
          items: [
            job(
              '01JOBGITLAB0000000000000002',
              'gitlab',
              'failed',
              {
                status: 'blocked',
                sha: 'b'.repeat(40),
                scan: { status: 'findings', commits: 4, gitleaks: 'gitleaks v8.30.1', findings: [{}, {}, {}] },
              },
              5,
            ),
            job(
              '01JOBGITHUB0000000000000001',
              'github',
              'succeeded',
              {
                status: 'pushed',
                sha: 'a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0',
                scan: { status: 'clean', commits: 12, gitleaks: 'gitleaks v8.30.1', findings: [] },
              },
              90,
            ),
            job('01JOBGITLAB0000000000000001', 'gitlab', 'succeeded', { repo: 'workspace', sha: 'c'.repeat(40) }, 3000),
            // Its only push failed (VM-915): one status, no 'never pushed' beside it.
            { ...job('01JOBFORGEJO000000000000001', 'forgejo', 'failed', null, 2), error: 'source fetch failed' },
          ],
          next_cursor: null,
        },
      });
    });
    await page.goto(`${base()}/projects/shop/repos`);
    await settle(page);
    const row = (host: string) => page.locator('li.flex-col', { hasText: host });
    const mirrors = row('github.com');
    await expect(mirrors).toContainText(/scan: clean · 12 commits · gitleaks v8\.30\.1 · /);
    await expect(mirrors).toContainText('pushed a1b2c3d4e5f6');
    await expect(page.getByRole('link', { name: /scan: clean/ })).toHaveAttribute(
      'href',
      '/activity/jobs?job=01JOBGITHUB0000000000000001',
    );
    const gitlab = row('gitlab.com');
    await expect(gitlab).toContainText(/scan: 3 findings · 4 commits/);
    await expect(gitlab).toContainText('pushed cccccccccccc');
    const codeberg = row('codeberg.org');
    await expect(codeberg).toContainText('not scanned yet');
    await expect(codeberg).toContainText('never pushed');
    const forgejo = row('forgejo.example.com');
    await expect(forgejo).toContainText('last push: failed · ');
    await expect(forgejo).toContainText('source fetch failed');
    await expect(forgejo).not.toContainText('never pushed');
    await check(page, w, info, 'vm869-repos-mirror-scan');
  },
);

test(
  'repos mirrors managed on the page: add, edit, auto, private, push now, remove; project settings gates as checkboxes (VM-870, VM-1365)',
  { tag: '@both' },
  async ({ page }, info) => {
    // Many steps (VM-870 + the private mirror of VM-1365): ~28 s alone, over the default budget under load.
    test.setTimeout(60_000);
    const w = watch(page);
    const p = info.project.name;
    // A long name: the auto-named secret chip must wrap inside the card at 390 px (VM-914).
    const mirror = `pub-${p}-mirror-with-a-long-name`;
    const secret = `MIRROR_PICK_${p.toUpperCase()}`;
    type R = {
      name: string;
      version: number;
      merge_to: string;
      mirrors: { name: string; url: string; credential: string | null; auto: boolean; public?: boolean }[];
    };
    const repo = `mirrored-${p}`;
    const workspace = async () =>
      (await api<{ items: R[] }>(page, '/projects/shop/repos?limit=100')).items.find((r) => r.name === repo)!;
    // The seeded shop has no repos: one of its own with a generic remote (the push job queues; it never reaches it).
    const created = await page.request.post(`${base()}/api/v1/projects/shop/repos`, {
      data: { name: repo, remote: `https://git.example.test/team/${repo}.git` },
    });
    expect(created.ok(), await created.text()).toBe(true);
    expect(
      (
        await page.request.post(`${base()}/api/v1/secrets`, { data: { name: secret, value: 'ghp_e2e_0123456789' } })
      ).ok(),
    ).toBe(true);
    const gatesOf = async () => (await api<{ data: { gates?: string[] } }>(page, '/projects/shop/config')).data.gates;
    try {
      await page.goto(`${base()}/projects/shop/repos`);
      await settle(page);
      const card = page.getByRole('region', { name: `Mirrors of ${repo}` });
      // Add with a pasted credential: stored in the vault for the mirror (VM-68).
      await card.getByRole('button', { name: `Add a mirror to ${repo}` }).click();
      let dialog = page.getByRole('dialog');
      await dialog.getByLabel('Mirror name').fill(mirror);
      await dialog
        .getByLabel('Mirror URL')
        .fill(`https://github.example.com/acme/${mirror}-with-a-rather-long-repository-name.git`);
      await dialog.getByLabel('Credential value').fill('ghp_e2e_pasted_0123456789');
      await check(page, w, info, `vm870-mirror-add`);
      await dialog.getByRole('button', { name: 'Add', exact: true }).click();
      await expect(dialog).toHaveCount(0);
      const row = card.locator(`[data-mirror="${mirror}"]`);
      await expect(row).toContainText(/MIRROR_SHOP_/);
      const chip = row.getByTitle("Vault secret with the mirror's credential");
      const [chipBox, rowBox] = [await chip.boundingBox(), await row.boundingBox()];
      expect(chipBox!.x + chipBox!.width, 'the secret chip stays inside the mirror card').toBeLessThanOrEqual(
        rowBox!.x + rowBox!.width + 1,
      );
      await check(page, w, info, 'vm914-mirror-long-secret');
      await expect(row).toContainText('manual pushes only');
      await expect(row).toContainText('never pushed');
      // The push_public gate is on by default: the note links to the gates setting.
      await expect(card.getByTestId('mirror-gate-note')).toContainText(
        'auto pushes to public mirrors still ask for your approval',
      );
      // Auto on, in place.
      await row.getByRole('switch', { name: `Auto push to ${mirror}` }).click();
      await expect(row.getByRole('switch', { name: `Auto push to ${mirror}` })).toHaveAttribute('aria-checked', 'true');
      await expect.poll(async () => (await workspace()).mirrors.find((m) => m.name === mirror)?.auto).toBe(true);
      // Edit: pick an existing vault secret instead.
      await row.getByRole('button', { name: `Edit mirror ${mirror}` }).click();
      dialog = page.getByRole('dialog');
      await dialog.getByRole('radio', { name: 'Use existing secret' }).click();
      await dialog.getByLabel('Search vault secrets for Credential').fill(secret);
      await dialog.getByRole('option', { name: new RegExp(secret) }).click();
      await dialog.getByRole('button', { name: 'Save' }).click();
      await expect(dialog).toHaveCount(0);
      await expect(row).toContainText(secret);
      const saved = (await workspace()).mirrors.find((m) => m.name === mirror)!;
      expect(saved).toMatchObject({ credential: secret, auto: true });
      // A private backup mirror (VM-1365): its auto pushes skip push_public, so the gate note goes; public again after.
      await row.getByRole('button', { name: `Edit mirror ${mirror}` }).click();
      dialog = page.getByRole('dialog');
      await dialog.getByRole('switch', { name: 'Public mirror' }).click();
      await expect(dialog).toContainText('Private backup: auto pushes skip the push_public gate.');
      await check(page, w, info, 'vm1365-mirror-private');
      await dialog.getByRole('button', { name: 'Save' }).click();
      await expect(dialog).toHaveCount(0);
      await expect(row.getByTitle(/^Private mirror/)).toHaveText('private');
      expect((await workspace()).mirrors.find((m) => m.name === mirror)).toMatchObject({ public: false, auto: true });
      await row.getByRole('button', { name: `Edit mirror ${mirror}` }).click();
      dialog = page.getByRole('dialog');
      await dialog.getByRole('switch', { name: 'Public mirror' }).click();
      await dialog.getByRole('button', { name: 'Save' }).click();
      await expect(dialog).toHaveCount(0);
      await expect(row.getByTitle(/^Private mirror/)).toHaveCount(0);
      expect((await workspace()).mirrors.find((m) => m.name === mirror)?.public).toBeUndefined();
      for (const theme of ['light', 'dark'] as const) {
        await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
        await page.reload();
        await settle(page);
        await check(page, w, info, `vm870-repos-mirrors-${theme}`);
      }
      // Push now with a branch choice: a mirror_push job for that branch.
      await row.getByRole('button', { name: `Push now to ${mirror}` }).click();
      dialog = page.getByRole('dialog');
      const ws = await workspace();
      await expect(dialog.getByLabel('Branch to push')).toHaveValue(ws.merge_to);
      await dialog.getByLabel('Branch to push').fill(ws.merge_to);
      await check(page, w, info, `vm870-mirror-push`);
      await dialog.getByRole('button', { name: 'Push now' }).click();
      await expect(dialog).toHaveCount(0);
      await expect(card).toContainText(`Push of ${ws.merge_to} to ${mirror} queued.`);
      const jobs = await api<{ items: { kind: string; params: Record<string, unknown> }[] }>(
        page,
        '/jobs?filter[kind][eq]=mirror_push&limit=50',
      );
      expect(jobs.items.some((j) => j.params.mirror === mirror && j.params.branch === ws.merge_to)).toBe(true);
      // Remove: the other mirrors (none here) are untouched, the secret is kept.
      await row.getByRole('button', { name: `Remove mirror ${mirror}` }).click();
      dialog = page.getByRole('dialog');
      await dialog.getByRole('button', { name: 'Remove' }).click();
      await expect(dialog).toHaveCount(0);
      await expect(card.locator(`[data-mirror="${mirror}"]`)).toHaveCount(0);
      expect((await workspace()).mirrors.some((m) => m.name === mirror)).toBe(false);

      // Project settings: gates as checkboxes with descriptions and the value's source.
      await page.evaluate(() => localStorage.setItem('vm-theme', 'light'));
      await page.goto(`${base()}/projects/shop/settings?setting=gates`);
      await settle(page);
      const gates = page.locator('[data-setting="gates"]');
      await expect(gates.getByRole('checkbox')).toHaveCount(4);
      await expect(gates).toContainText('Push to public remotes');
      await expect(gates).toContainText('auto pushes to repo mirrors');
      await expect(gates.getByText('default', { exact: true }).first()).toBeVisible();
      await check(page, w, info, 'vm870-settings-gates-light');
      await page
        .locator('[data-setting="gates"]')
        .screenshot({ path: join(SHOTS, info.project.name, 'vm870-gates-row-light.png') });
      const pushPublic = gates.getByRole('checkbox', { name: /Push to public remotes/ });
      await expect(pushPublic).toBeChecked();
      await pushPublic.uncheck();
      await gates.getByLabel('Add a custom value to Gated actions').fill('send_email');
      await gates.getByRole('button', { name: 'Add', exact: true }).click();
      await page.getByTestId('save-bar').getByRole('button', { name: 'Save' }).click();
      await expect(page.getByTestId('save-bar')).toHaveCount(0);
      expect(await gatesOf()).toEqual(['publish', 'delete_data', 'hardware_write', 'send_email']);
      await expect(gates.getByText('project', { exact: true }).first()).toBeVisible();
      await page.evaluate(() => localStorage.setItem('vm-theme', 'dark'));
      await page.reload();
      await settle(page);
      await check(page, w, info, 'vm870-settings-gates-dark');
      await page
        .locator('[data-setting="gates"]')
        .screenshot({ path: join(SHOTS, info.project.name, 'vm870-gates-row-dark.png') });
      // Without push_public the Repos page shows no approval note.
      await page.goto(`${base()}/projects/shop/repos`);
      await settle(page);
      await expect(page.getByTestId('mirror-gate-note')).toHaveCount(0);
    } finally {
      await page.evaluate(() => localStorage.removeItem('vm-theme')).catch(() => undefined);
      await page.request.delete(`${base()}/api/v1/projects/shop/repos/${repo}?delete_secret=true`);
      await page.request.patch(`${base()}/api/v1/projects/shop/config`, { data: { gates: null } });
      await page.request.delete(`${base()}/api/v1/secrets/${secret}`);
    }
  },
);

test(
  'automations: a webhook signing secret is pasted into the vault, never echoed (VM-82)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const bodies: unknown[] = [];
    await page.route('**/api/v1/automations', async (r) => {
      if (r.request().method() !== 'POST') return r.continue();
      bodies.push(r.request().postDataJSON());
      return r.fulfill({ status: 400, json: { error: { code: 'validation_failed', message: 'stopped by the test' } } });
    });
    await page.goto(`${base()}/settings?section=automations`);
    await settle(page);
    await page.getByRole('button', { name: 'Add rule' }).click();
    const dialog = page.getByRole('dialog', { name: 'New rule' });
    await dialog.getByLabel('Name').fill('notify ci');
    await dialog.getByPlaceholder('run.ended, task.updated').fill('run.ended');
    await dialog.locator('label:has-text("Then") select').selectOption('webhook');
    await dialog.getByPlaceholder('https://example.com/hooks/vibemachine').fill('https://hooks.example.test/in');
    await dialog.getByLabel('Signing secret (optional) value').fill('pasted-hmac-0123456789');
    await expect(dialog.getByText('Stored encrypted in the vault for you')).toBeVisible();
    await check(page, w, info, 'automation-webhook-secret');
    await dialog.getByRole('button', { name: 'Add rule' }).click();
    await expect.poll(() => bodies.length).toBe(1);
    expect((bodies[0] as { then: unknown }).then).toEqual({
      kind: 'webhook',
      url: 'https://hooks.example.test/in',
      secret: { value: 'pasted-hmac-0123456789' },
    });
  },
);

test('interaction: run a runbook asks for its inputs (task 331)', { tag: '@both' }, async ({ page }, info) => {
  const w = watch(page);
  await page.goto(`${base()}/projects/tcl-tv-cleanup/runbooks`);
  await settle(page);
  await page
    .getByRole('article', { name: 'Runbook Re-apply debloat' })
    .getByRole('button', { name: 'Run now' })
    .click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('button', { name: 'Run now' })).toBeDisabled();
  await dialog.getByLabel('Input ip').fill('10.0.1.61');
  await expect(dialog.getByRole('button', { name: 'Run now' })).toBeEnabled();
  await check(page, w, info, 'runbook-run-dialog');
});

test(
  'workshop Runs empty state names chat sessions and runbook runs, no scheduler or Run now (VM-394)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    for (const theme of ['light', 'dark'] as const) {
      await page.goto(`${base()}/projects/tcl-tv-cleanup/runs`);
      await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
      await page.reload();
      await settle(page);
      const empty = page.locator('section').filter({ has: page.getByRole('heading', { name: 'No runs yet' }) });
      await expect(empty).toContainText('Chat sessions and runbook runs of this workshop appear here.');
      await expect(empty).not.toContainText(/scheduler|Run now/);
      await empty.getByRole('link', { name: 'Open the chat' }).scrollIntoViewIfNeeded();
      await check(page, w, info, `workshop-runs-empty-${theme}`);
    }
    await page.locator('section').getByRole('link', { name: 'Open the chat' }).click();
    await expect(page).toHaveURL(/\/projects\/tcl-tv-cleanup\/chats/);
    expect(w.problems, 'workshop-runs-empty: errors').toEqual([]);
  },
);

test(
  'workshop pages show no scheduler banner; product pages and the dashboard keep it (VM-707)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const banner = page.getByRole('status').filter({ hasText: 'Scheduler is off' });
    // The seeded master runs with the scheduler off: a product project and the dashboard say so.
    for (const path of ['/projects/shop', '/']) {
      await page.goto(`${base()}${path}`);
      await settle(page);
      await expect(banner, path).toBeVisible();
      await expect(banner, path).toContainText('runs start only manually (Run now)');
    }
    // A workshop is not scheduled (chat and runbooks): none of its tabs shows the banner.
    for (const tab of ['', '/runs', '/runbooks', '/chats']) {
      await page.goto(`${base()}/projects/tcl-tv-cleanup${tab}`);
      await settle(page);
      await expect(page.getByRole('heading', { name: 'TCL TV cleanup' }).first()).toBeVisible();
      await expect(banner, `workshop${tab || ' chat'}`).toHaveCount(0);
    }
    await check(page, w, info, 'workshop-no-scheduler-banner');
    expect(w.problems, 'workshop-no-scheduler-banner: errors').toEqual([]);
  },
);

test(
  'workshop Chat tab: DESIGN tabs, a composer, the right column with runbooks, repos and summaries (VM-712)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const phone = info.project.name === 'phone';
    for (const theme of ['light', 'dark'] as const) {
      await page.goto(`${base()}/projects/tcl-tv-cleanup`);
      await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
      await page.reload();
      await settle(page);
      // Tabs: Chat · Files · Runbooks · Memory · Terminal · Settings, then More (closed).
      const tabs = page.getByRole('navigation', { name: 'Project sections' });
      await expect(tabs.getByRole('link')).toHaveText(['Chat', 'Files', 'Runbooks', 'Memory', 'Terminal', 'Settings']);
      await expect(tabs.getByRole('link', { name: 'Chat' })).toHaveAttribute('aria-current', 'page');
      const more = tabs.getByRole('button', { name: 'More' });
      await expect(more).toHaveAttribute('aria-expanded', 'false');
      await expect(page.getByRole('navigation', { name: 'More project sections' })).toHaveCount(0);
      // The composer starts a chat directly; the summary strip stays above it.
      await expect(page.getByRole('region', { name: 'Where we left off' })).toBeVisible();
      const composer = page.getByRole('form', { name: 'Start a chat' });
      await expect(composer).toBeVisible();
      await expect(composer).toContainText('Wakes the workshop');
      await expect(composer.getByRole('button', { name: 'Send' })).toBeDisabled();
      // Right column (below the composer on phones).
      const side = page.getByRole('complementary', { name: 'Workshop' });
      const debloat = side.getByRole('listitem', { name: 'Runbook Re-apply debloat' });
      await expect(debloat.getByRole('button', { name: 'Run Re-apply debloat now' })).toBeVisible();
      await expect(debloat.getByRole('radiogroup')).toBeVisible();
      await expect(debloat).toContainText('last run never');
      const firmware = side.getByRole('listitem', { name: 'Runbook Firmware check' });
      await expect(firmware).toContainText('on demand');
      await expect(firmware.getByRole('radiogroup')).toHaveCount(0);
      const reconnect = side.getByRole('listitem', { name: 'Runbook Check ads after reconnect' });
      await expect(reconnect).toContainText('when TCL TV comes online');
      await expect(reconnect.getByRole('radiogroup')).toBeVisible();
      const repo = side.getByRole('listitem', { name: 'Repo uad' });
      await expect(repo).toContainText('tools/uad');
      await expect(repo).toContainText('github.com/0x192/universal-android-debloater');
      await expect(repo).toContainText('read-only');
      await expect(repo).toContainText('fetched when a chat starts');
      await expect(side.getByRole('region', { name: 'Memory · chat summaries' })).toContainText(
        'the ads are back after the update',
      );
      const [c, s] = [await composer.boundingBox(), await side.boundingBox()];
      if (phone) expect(s!.y).toBeGreaterThan(c!.y + c!.height - 1);
      else expect(s!.x).toBeGreaterThan(c!.x + c!.width - 1);
      // No horizontal scrolling and nothing in the column wider than it.
      const overflow = await page.evaluate(() => {
        const aside = document.querySelector('aside[aria-label="Workshop"]')!;
        const box = aside.getBoundingClientRect();
        const wide = [...aside.querySelectorAll('*')].some((el) => el.getBoundingClientRect().right > box.right + 1);
        return { page: document.documentElement.scrollWidth > window.innerWidth, wide };
      });
      expect(overflow).toEqual({ page: false, wide: false });
      await check(page, w, info, `workshop-chat-tab-${theme}`);
    }
    // Run now with inputs asks for them first.
    const side = page.getByRole('complementary', { name: 'Workshop' });
    await side.getByRole('button', { name: 'Run Re-apply debloat now' }).click();
    const dialog = page.getByRole('dialog', { name: 'Run “Re-apply debloat”' });
    await expect(dialog.getByRole('textbox', { name: 'Input ip' })).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    // Options… carries the typed message into New chat.
    const composer = page.getByRole('form', { name: 'Start a chat' });
    await composer.getByRole('textbox').fill('Check the firmware version');
    await expect(composer.getByRole('button', { name: 'Send' })).toBeEnabled();
    await composer.getByRole('button', { name: 'Options…' }).click();
    const newChat = page.getByRole('dialog', { name: 'New chat' });
    await expect(newChat.getByRole('textbox', { name: 'First message' })).toHaveValue('Check the firmware version');
    await newChat.getByRole('button', { name: 'Cancel' }).click();
    // More opens the product tabs; one of them keeps the row open and More marked.
    const tabs = page.getByRole('navigation', { name: 'Project sections' });
    await tabs.getByRole('button', { name: 'More' }).click();
    const moreRow = page.getByRole('navigation', { name: 'More project sections' });
    // Seven product tabs since VM-1440: a workshop's More keeps the four it does not lead with.
    await expect(moreRow.getByRole('link')).toHaveText(['Controller', 'Board', 'Runs', 'Automation']);
    await moreRow.getByRole('link', { name: 'Automation' }).click();
    await expect(page).toHaveURL(/\/projects\/tcl-tv-cleanup\/automation$/);
    await expect(
      page.getByRole('navigation', { name: 'More project sections' }).getByRole('link', { name: 'Automation' }),
    ).toHaveAttribute('aria-current', 'page');
    await check(page, w, info, 'workshop-more-automation');
    // Terminal is a tab of its own: the terminal pane without the workbench sub-tabs; Files keeps Browser · Files.
    await tabs.getByRole('link', { name: 'Terminal' }).click();
    await expect(page).toHaveURL(/\/workbench\/terminal$/);
    await expect(tabs.getByRole('link', { name: 'Terminal' })).toHaveAttribute('aria-current', 'page');
    await expect(page.getByRole('navigation', { name: 'Workbench sections' })).toHaveCount(0);
    await tabs.getByRole('link', { name: 'Files' }).click();
    await expect(page.getByRole('navigation', { name: 'Workbench sections' }).getByRole('link')).toHaveText([
      'Browser',
      'Files',
    ]);
    await page.evaluate(() => localStorage.removeItem('vm-theme'));
    expect(w.problems, 'workshop-chat-tab: errors').toEqual([]);
  },
);

test(
  'workshop runbooks: cards size to content, the policy switch only with a schedule (VM-429)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    for (const theme of ['light', 'dark'] as const) {
      await page.goto(`${base()}/projects/tcl-tv-cleanup/runbooks`);
      await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
      await page.reload();
      await settle(page);
      const debloat = page.getByRole('article', { name: 'Runbook Re-apply debloat' });
      const firmware = page.getByRole('article', { name: 'Runbook Firmware check' });
      await expect(firmware).toContainText('on demand only');
      await expect(firmware.getByRole('radiogroup')).toHaveCount(0);
      await expect(firmware).not.toContainText('When scheduled');
      await expect(debloat).toContainText('When scheduled');
      // A device trigger (VM-31): shown on the card, and its runs follow the ask | auto switch.
      const reconnect = page.getByRole('article', { name: 'Runbook Check ads after reconnect' });
      await expect(reconnect).toContainText('when TCL TV comes online');
      await expect(reconnect).toContainText('When triggered');
      await expect(reconnect.getByRole('radiogroup')).toBeVisible();
      if (theme === 'light') {
        await reconnect.getByRole('button', { name: 'Edit Check ads after reconnect' }).click();
        const dialog = page.getByRole('dialog');
        const device = dialog.getByRole('textbox', { name: /Run when this device comes online/ });
        await expect(device).toHaveValue('TCL TV');
        // A required input with a trigger: nobody could give its value.
        await dialog.getByRole('button', { name: 'Input' }).click();
        await dialog.getByRole('textbox', { name: 'Input 1 name' }).fill('ip');
        await expect(dialog).toContainText('A device trigger needs a default for every input (ip).');
        await expect(dialog.getByRole('button', { name: 'Save' })).toBeDisabled();
        await settle(page);
        await check(page, w, info, 'workshop-runbook-trigger-dialog');
        await dialog.getByRole('button', { name: 'Cancel' }).click();
      }
      // Side by side on desktop: the short card keeps its own height.
      const [a, b] = [await debloat.boundingBox(), await firmware.boundingBox()];
      if (info.project.name === 'desktop') expect(b!.height).toBeLessThan(a!.height - 20);
      await check(page, w, info, `workshop-runbooks-${theme}`);
    }
    // A product's empty Runbooks tab uses product copy (the example of the TV workshop belongs there only).
    await page.goto(`${base()}/projects/shop/runbooks`);
    await settle(page);
    const empty = page
      .locator('section')
      .filter({ has: page.getByRole('heading', { name: 'No runbooks yet' }) })
      .last();
    await expect(empty).toContainText('Ask the controller');
    await expect(empty).not.toContainText(/TV|in a chat/);
  },
);

test(
  'project header follows a pause/resume made elsewhere without a reload (task 502)',
  { tag: '@both' },
  async ({ page }, info) => {
    test.skip(info.project.name === 'phone', 'live update is viewport-independent');
    const w = watch(page);
    await page.goto(`${base()}/projects/shop/board`);
    await settle(page);
    const header = page.locator('#main');
    await expect(header.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
    try {
      expect((await page.request.post(`${base()}/api/v1/projects/shop/pause`)).ok(), 'pause').toBe(true);
      await expect(header.getByRole('button', { name: 'Resume', exact: true })).toBeVisible({ timeout: loadMs(5000) });
      expect((await page.request.post(`${base()}/api/v1/projects/shop/resume`)).ok(), 'resume').toBe(true);
      await expect(header.getByRole('button', { name: 'Pause', exact: true })).toBeVisible({ timeout: loadMs(5000) });
    } finally {
      await page.request.post(`${base()}/api/v1/projects/shop/resume`);
    }
    expect(w.problems).toEqual([]);
  },
);

test(
  'project settings: grouped settings, a jump to an Advanced key opens Advanced and highlights it (task 550)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    await page.goto(`${base()}/projects/shop/settings?setting=stall.cooldown_minutes`);
    await settle(page);
    await expect(
      page.getByRole('radiogroup', { name: 'Settings shown' }).getByRole('radio', { name: 'Advanced' }),
    ).toHaveAttribute('aria-checked', 'true');
    const row = page.locator('[data-setting="stall.cooldown_minutes"]');
    await expect(row).toBeInViewport();
    await expect(row).toHaveClass(/vm-flash/);
    await expect(page.getByRole('region', { name: 'How agents work' })).toBeVisible();
    await check(page, w, info, 'project-settings-jump');
  },
);

test(
  'project settings cosmetics: links blue, delete dialog copy, secret name error, empty memory card (VM-427)',
  { tag: '@both' },
  async ({ page }, info) => {
    test.setTimeout(120_000);
    const w = watch(page);
    const shop = await api<Item>(page, '/projects/shop');
    const colorOf = (css: string) =>
      page.evaluate((v) => {
        const probe = document.createElement('span');
        probe.style.color = v;
        document.body.append(probe);
        const c = getComputedStyle(probe).color;
        probe.remove();
        return c;
      }, css);
    // The deletion plan with one live run and memory entries; memory stats of a project without measured runs.
    await page.route(`**/api/v1/projects/${shop.id}/deletion-plan*`, async (route) => {
      const res = await route.fetch();
      const body = (await res.json()) as { db: Record<string, number> };
      await route.fulfill({ response: res, json: { ...body, live_runs: 1, db: { ...body.db, memory: 9 } } });
    });
    await page.route(`**/api/v1/projects/${shop.id}/memory-stats*`, (route) =>
      route.fulfill({
        json: { last: 50, modes: [], overall: null, suggestion: null, reason: '0 of the last 0 ended runs measured' },
      }),
    );
    for (const theme of ['light', 'dark'] as const) {
      await page.goto(`${base()}/`);
      await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
      await page.goto(`${base()}/projects/shop/settings`);
      await settle(page);
      const blue = await colorOf('var(--blue)');
      // Memory from data without runs: one sentence, no 'last 50 runs', no '0 of the last 0'.
      await expect(page.getByTestId('memory-stats-empty')).toHaveText(
        'No run of this project has measured its peak memory yet; a suggestion needs 5 such runs.',
      );
      await expect(page.getByText('last 50 runs')).toHaveCount(0);
      await expect(page.getByText(/0 of the last 0/)).toHaveCount(0);
      await check(page, w, info, `settings427-general-${theme}`);
      await page.goto(`${base()}/projects/shop/settings?section=danger`);
      await settle(page);
      // Full machine access: the Settings link is a blue link (shown while no node allows it).
      const link = page.getByRole('link', { name: 'Settings', exact: true }).filter({ visible: true });
      for (const l of await link.all()) {
        if ((await l.getAttribute('href')) === '/nodes')
          expect(await l.evaluate((e) => getComputedStyle(e).color)).toBe(blue);
      }
      // Delete dialog: 'memory entries', 'stop it' for one run, the note aligned with the dialog text.
      await page.getByRole('button', { name: /^Delete project/ }).click();
      const dialog = page.getByRole('dialog', { name: /^Delete Shop/ });
      await expect(dialog).toContainText('9 memory entries');
      const live = dialog.getByText('1 run still live — stop it before deleting.');
      await expect(live).toBeVisible();
      const data = dialog.getByRole('heading', { name: 'Data' });
      expect(Math.abs((await live.boundingBox())!.x - (await data.boundingBox())!.x), 'note aligned').toBeLessThan(2);
      await check(page, w, info, `settings427-delete-${theme}`);
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      // Add secret: an invalid name turns the field and the rule red and says why.
      await page.goto(`${base()}/projects/shop/settings?section=secrets`);
      await settle(page);
      await page.getByRole('button', { name: 'Add secret' }).first().click();
      const add = page.getByRole('dialog', { name: 'Add secret' });
      await add.getByLabel('Secret name').fill('my secret with spaces!');
      await add.getByLabel('Secret value').fill('x');
      await expect(add.getByText(/^Not a valid name: Letters, digits/)).toBeVisible();
      await expect(add.getByLabel('Secret name')).toHaveAttribute('aria-invalid', 'true');
      await expect(add.getByRole('button', { name: 'Save secret' })).toBeDisabled();
      await check(page, w, info, `settings427-secret-${theme}`);
      await add.getByLabel('Secret name').fill('GOOD_NAME');
      await expect(add.getByText(/^Not a valid name/)).toHaveCount(0);
      await add.getByRole('button', { name: 'Cancel' }).click();
    }
  },
);

test(
  'memory cosmetics: decision tag not orange, kind chips wrap on phones, short run ids in tags (VM-428)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const colorOf = (css: string) =>
      page.evaluate((v) => {
        const probe = document.createElement('span');
        probe.style.color = v;
        document.body.append(probe);
        const c = getComputedStyle(probe).color;
        probe.remove();
        return c;
      }, css);
    for (const theme of ['light', 'dark'] as const) {
      await page.goto(`${base()}/`);
      await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
      await page.goto(`${base()}/projects/shop/memory`);
      await settle(page);
      const accent = await colorOf('var(--ac)');
      const decision = page.getByText('decision', { exact: true }).filter({ visible: true }).first();
      await expect(decision).toBeVisible();
      expect(await decision.evaluate((e) => getComputedStyle(e).color)).not.toBe(accent);
      // Every kind chip is inside the viewport (they wrap instead of scrolling sideways).
      for (const name of ['All', 'State', 'Decisions', 'Facts', 'Summaries', 'Notes']) {
        await expect(page.getByRole('button', { name: new RegExp(`^${name}`) }).first()).toBeInViewport({ ratio: 1 });
      }
      // Run tags: the short id of the runs list, never the raw lowercase ULID (on run summaries: their chip is off by
      // default since VM-1018).
      await page.getByRole('button', { name: 'Summaries', exact: true }).click();
      await expect(page).toHaveURL(/kinds=state%2Cdecision%2Cfact%2Crun_summary|kinds=state,decision,fact,run_summary/);
      await expect(page.getByText(/#run:[0-9a-z]{26}/)).toHaveCount(0);
      await expect(page.getByText(/#run [0-9a-z]{8}/).first()).toBeVisible();
      await check(page, w, info, `memory428-${theme}`);
    }
  },
);

test(
  'project settings: Memory from data — peaks per mode, the suggestion, Apply (VM-442)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const stats = {
      last: 50,
      modes: [
        { mode: 'dev', runs: 31, p50_mb: 1180, p95_mb: 2950, max_mb: 3420, oom: 1 },
        { mode: 'test', runs: 12, p50_mb: 2300, p95_mb: 4100, max_mb: 4400, oom: 0 },
        { mode: 'controller', runs: 4, p50_mb: 420, p95_mb: 610, max_mb: 610, oom: 0 },
      ],
      overall: { runs: 47, p50_mb: 1350, p95_mb: 4100, max_mb: 4400, oom: 1 },
      suggestion: { request_mb: 1792, limit_mb: 5248 },
      reason: null,
    };
    await page.route(/\/api\/v1\/projects\/[^/]+\/memory-stats(\?.*)?$/, (r) => r.fulfill({ json: stats }));
    // Apply is captured (the seeded project's config stays as it is for the other tests).
    const patches: unknown[] = [];
    const current = await api<unknown>(page, '/projects/shop/config?effective=1&explain=1');
    await page.route(/\/api\/v1\/projects\/[^/]+\/config(\?.*)?$/, async (r) => {
      if (r.request().method() !== 'PATCH') return r.fallback();
      patches.push(r.request().postDataJSON());
      await r.fulfill({ json: current });
    });
    await page.goto(`${base()}/projects/shop/settings`);
    await settle(page);
    const table = page.getByRole('table', { name: 'Peak memory per mode' });
    await expect(table.getByRole('row')).toHaveCount(5);
    await expect(page.getByTestId('memory-suggestion')).toContainText('request 1.8 GB');
    await check(page, w, info, 'project-memory-stats');
    await page
      .getByText('Memory from data', { exact: true })
      .locator('xpath=ancestor::*[.//table][1]')
      .screenshot({ path: `${SHOTS}/${info.project.name}/project-memory-stats-card.png` });
    await page.getByRole('button', { name: 'Apply', exact: true }).click();
    await expect.poll(() => patches.length).toBe(1);
    expect(patches[0]).toEqual({ resources: { requests: { memory_mb: 1792 }, limits: { memory_mb: 5248 } } });
    expect(w.problems).toEqual([]);
  },
);

// VM-69: adding a repo whose remote is empty shows the master's warnings until dismissed; the form never autofills
// the default branch. The answer is mocked (the seeded master cannot reach a real remote).
test('repos: adding an empty remote shows its warning', { tag: '@both' }, async ({ page }, info) => {
  const w = watch(page);
  await page.route('**/api/v1/projects/*/repos', async (r) => {
    if (r.request().method() !== 'POST') return r.fallback();
    const body = r.request().postDataJSON() as { name: string; remote: string };
    expect(body).not.toHaveProperty('default_branch');
    await r.fulfill({
      status: 201,
      json: {
        id: '01JZZZZZZZZZZZZZZZZZZZZZZZ',
        version: 1,
        project_id: '01JZZZZZZZZZZZZZZZZZZZZZZY',
        name: body.name,
        role: 'code',
        remote: body.remote,
        path: body.name,
        default_branch: 'main',
        readonly: false,
        push_allow: ['origin'],
        push_deny: [],
        agent_branch_pattern: 'vibem/run-{run}',
        merge_to: 'main',
        credential: null,
        mirrors: [],
        provider_access: false,
        warnings: [
          {
            code: 'remote_empty',
            message: 'the remote is empty: the first run starts without history and its merge creates main',
          },
        ],
      },
    });
  });
  await page.goto(`${base()}/projects/shop/repos`);
  await page.getByRole('button', { name: 'Add repo' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel('Default branch')).toHaveAttribute('autocomplete', 'off');
  await dialog.getByLabel('Repo name').fill('внутрішній-репозиторій-з-дуже-довгою-назвою');
  await dialog.getByLabel('Remote').fill('https://git.example/agent/vibemachine-internal.git');
  await dialog.getByRole('button', { name: 'Add', exact: true }).click();
  const note = page.getByRole('status').filter({ hasText: 'remote is not ready yet' });
  await expect(note).toBeVisible();
  await expect(note).toContainText('the first run starts without history');
  await check(page, w, info, 'project-repos-remote-warning');
  await note.getByRole('button', { name: 'Dismiss' }).click();
  await expect(note).toHaveCount(0);
});

// VM-117: runs that cannot start for a reason the owner must fix show a banner under the project header.
test('project: runs cannot start banner', { tag: '@both' }, async ({ page }, info) => {
  const w = watch(page);
  const shop = await api<Item>(page, '/projects/shop');
  const status = await api<{ projects: Record<string, unknown>[] }>(page, '/scheduler');
  await page.route('**/api/v1/scheduler', (r) =>
    r.fulfill({
      json: {
        ...status,
        projects: [
          {
            project_id: shop.id,
            slug: 'shop',
            state: 'waiting',
            reason: 'dev run cannot start: no node can take the run',
            cannot_start: {
              reason:
                "no node can take the run: pi5-master: run limits above the node's per-run max (cpus 4 CPUs > 3 CPUs, memory 6656 MB > 6014 MB)",
              since: new Date().toISOString(),
            },
          },
        ],
      },
    }),
  );
  await page.goto(`${base()}/projects/shop/board`);
  const banner = page.getByTestId('project-cannot-start');
  await expect(banner).toBeVisible();
  await expect(banner).toContainText('memory 6656 MB > 6014 MB');
  await check(page, w, info, 'project-cannot-start');
});

test(
  'automations tab cosmetics: one button style, shared inputs, clause chips, whole names (VM-426)',
  { tag: '@both' },
  async ({ page }, info) => {
    test.setTimeout(120_000);
    const w = watch(page);
    const phone = info.project.name === 'phone';
    const colorOf = (css: string) =>
      page.evaluate((v) => {
        const probe = document.createElement('span');
        probe.style.color = v;
        document.body.append(probe);
        const c = getComputedStyle(probe).color;
        probe.remove();
        return c;
      }, css);
    const bg = (l: ReturnType<Page['locator']>) => l.evaluate((el) => getComputedStyle(el).backgroundColor);
    for (const theme of ['light', 'dark'] as const) {
      await page.goto(`${base()}/`);
      await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
      await page.goto(`${base()}/projects/shop/automations`);
      await settle(page);
      const accent = await colorOf('var(--ac)');
      const s1 = await colorOf('var(--s1)');
      const rules = page.getByRole('region', { name: 'Automations' });
      const schedules = page.getByRole('region', { name: 'Schedules' });
      // The add actions share one (secondary) style; no orange button on the tab.
      const adds = [
        rules.getByRole('button', { name: 'Add rule' }),
        schedules.getByRole('button', { name: 'Add schedule' }),
      ];
      const looks = await Promise.all(adds.map(bg));
      expect(new Set(looks).size, `add buttons ${looks.join(' | ')}`).toBe(1);
      const orange = await page
        .locator('#main section[aria-label="Automations"] button, #main section[aria-label="Schedules"] button')
        .evaluateAll((els, ac) => els.filter((e) => getComputedStyle(e).backgroundColor === ac).length, accent);
      expect(orange, 'orange buttons on the Automations tab').toBe(0);
      await expect(schedules.getByText(/^\d+ schedules? · times in /)).toBeVisible();
      // Rule clauses: chips with the keyword in the accent colour.
      const when = rules.locator('[data-clause="WHEN"]').first();
      await expect(when).toBeVisible();
      expect(
        await when
          .locator('span')
          .first()
          .evaluate((el) => getComputedStyle(el).color),
      ).toBe(accent);
      await expect(rules.locator('[data-clause="THEN"]').first()).toBeVisible();
      // Names are never cut (phones: the buttons move to a row of their own).
      for (const region of [rules, schedules]) {
        const names = await region
          .getByRole('button', { name: /^Edit / })
          .evaluateAll((els) => els.map((e) => (e.getAttribute('aria-label') ?? '').slice(5)));
        expect(names.length).toBeGreaterThan(0);
        for (const name of names) {
          const el = region.locator(`[title="${name.replace(/"/g, '\\"')}"]`).first();
          const cut = await el.evaluate((e) => e.scrollWidth > e.clientWidth + 1);
          expect(cut, `${name} cut`).toBe(false);
        }
      }
      await check(page, w, info, `automations426-${theme}`);

      // Dialogs: the shared input (on s1) and the accent checkbox.
      await rules.getByRole('button', { name: 'Add rule' }).click();
      const rule = page.getByRole('dialog').last();
      const ruleName = rule.locator('input:not([type=checkbox])').first();
      expect(await bg(ruleName)).toBe(s1);
      expect((await ruleName.boundingBox())!.height).toBe(phone ? 44 : 36);
      await check(page, w, info, `automations426-rule-dialog-${theme}`);
      await rule.getByRole('button', { name: 'Cancel' }).click();
      await schedules.getByRole('button', { name: 'Add schedule' }).click();
      const sched = page.getByRole('dialog').last();
      expect(await bg(sched.locator('input:not([type=checkbox])').first())).toBe(s1);
      await check(page, w, info, `automations426-schedule-dialog-${theme}`);
      await sched.getByRole('button', { name: 'Cancel' }).click();
    }
  },
);

test(
  'project pages: Integrations › Git link, no project group on a project inbox, sleeping chats in Runs, stuck lane linked, dormant workshop status (VM-1260)',
  { tag: '@both' },
  async ({ page }, info) => {
    test.setTimeout(loadMs(120_000));
    const w = watch(page);
    for (const theme of ['light', 'dark'] as const) {
      await page.goto(`${base()}/`);
      await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
      // Repos: git providers live under Integrations.
      await page.goto(`${base()}/projects/shop/repos`);
      await settle(page);
      await expect(page.locator('main a[href="/integrations/git"]')).toHaveText('Integrations › Git');
      // A project's own inbox: no project group head repeating the page; OK all sits by Select.
      await page.goto(`${base()}/projects/shop/inbox`);
      await settle(page);
      await expect(page.locator('main [aria-controls^="inbox-project-"]')).toHaveCount(0);
      await expect(page.locator('main [data-testid="inbox-project"]')).toHaveCount(1);
      await check(page, w, info, `vm1260-inbox-${theme}`);
      // One word for an idle session: sleeping, in Chats and in Runs.
      for (const tab of ['chats', 'runs']) {
        await page.goto(`${base()}/projects/shop/${tab}`);
        await settle(page);
        await expect(
          page.locator('main').getByText('sleeping', { exact: true }).locator('visible=true').first(),
        ).toBeVisible();
        await expect(page.locator('main').getByText('idle', { exact: true })).toHaveCount(0);
      }
      // The lane settings (VM-1442: Board › Lanes, the LaneDrawer): the stuck lane's merge task is a link, stuck in red.
      await page.goto(`${base()}/projects/sync-music/board?view=lanes&lane_settings=B`);
      await settle(page);
      const paused = page.getByTestId('lane-paused').first();
      await expect(paused.getByRole('link', { name: /^SM-\d+$/ })).toBeVisible();
      await expect(paused.getByTestId('lane-stuck')).toContainText('stuck:');
      await check(page, w, info, `vm1260-lanes-${theme}`);
      // A dormant workshop is dormant in its settings too.
      await page.goto(`${base()}/projects/tcl-tv-cleanup/settings`);
      await settle(page);
      await expect(
        page.locator('main dt', { hasText: /^Status$/ }).locator('xpath=following-sibling::dd[1]'),
      ).toHaveText('dormant');
    }
    expect(w.problems).toEqual([]);
  },
);

// VM-411: the master refuses to remove the workspace repo, so its card offers no Remove; other repos keep theirs.
test(
  'repos: the workspace repo card has no Remove button, a code repo keeps it (VM-411)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    // A workspace and a code repo (mocked: the seeded Shop has none and cannot reach a real remote).
    const repo = (id: string, name: string, role: 'workspace' | 'code', path: string) => ({
      id,
      version: 1,
      project_id: '01JZZZZZZZZZZZZZZZZZZZZZZY',
      name,
      role,
      remote: `https://git.example/agent/${name}.git`,
      path,
      default_branch: 'main',
      readonly: false,
      push_allow: ['origin'],
      push_deny: [],
      agent_branch_pattern: 'vibem/run-{run}',
      merge_to: 'main',
      credential: null,
      mirrors: [],
    });
    await page.route(/\/api\/v1\/projects\/[^/]+\/repos(\?.*)?$/, async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      const res = await r.fetch();
      const json = (await res.json()) as { items: unknown[] } | unknown[];
      const items = [
        repo('01JZZZZZZZZZZZZZZZZZZZZZZW', 'workspace', 'workspace', '.'),
        repo('01JZZZZZZZZZZZZZZZZZZZZZZX', 'api', 'code', 'repos/api'),
      ];
      await r.fulfill({ response: res, json: Array.isArray(json) ? items : { ...json, items } });
    });
    for (const theme of ['light', 'dark'] as const) {
      await page.goto(`${base()}/projects/shop/repos`);
      await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
      await page.reload();
      await settle(page);
      await expect(page.getByRole('button', { name: 'Edit workspace' })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Remove workspace' })).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Remove api' })).toBeVisible();
      await check(page, w, info, `vm411-repos-workspace-no-remove-${theme}`);
    }
  },
);

test(
  'workbench cosmetics: file header language · lines · size, modified pill, file name kept, repo select ellipsis, plain Root shell switch (VM-710)',
  { tag: '@both' },
  async ({ page }, info) => {
    test.setTimeout(90_000);
    const w = watch(page);
    const phone = info.project.name === 'phone';
    const longRepo = 'shop-frontend-storefront-web-application-monorepo';
    const path = 'src/a/very/deeply/nested/directory/structure/for/components/CheckoutSummary.tsx';
    const content = Array.from({ length: 182 }, (_, i) => `export const line${i} = ${i};`).join('\n') + '\n';
    // A ready node, a workspace repo with a long name and a live tree with one modified file (file APIs mocked).
    await page.route('**/api/v1/nodes?*', async (r) => {
      const res = await r.fetch();
      const body = (await res.json()) as { items: { status: string }[] };
      await r.fulfill({ response: res, json: { ...body, items: body.items.map((n) => ({ ...n, status: 'ready' })) } });
    });
    await page.route('**/api/v1/projects/*/repos?*', async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      await r.fulfill({
        json: {
          items: [
            {
              id: '01JZZZZZZZZZZZZZZZZZZZZZZZ',
              version: 1,
              project_id: '01JZZZZZZZZZZZZZZZZZZZZZZY',
              name: longRepo,
              role: 'workspace',
              remote: null,
              path: '.',
              default_branch: 'main',
              readonly: false,
              push_allow: [],
              push_deny: [],
              agent_branch_pattern: 'vibem/run-{run}',
              merge_to: 'main',
              credential: null,
              mirrors: [],
              provider_access: false,
            },
          ],
          next_cursor: null,
        },
      });
    });
    await page.route('**/api/v1/projects/*/files/tree*', (r) =>
      r.fulfill({
        json: {
          commit: 'abcdef0123456789abcdef0123456789abcdef01',
          truncated: false,
          entries: [
            { path: 'src', type: 'dir', size: null },
            { path, type: 'file', size: content.length, status: 'M' },
          ],
        },
      }),
    );
    await page.route('**/api/v1/projects/*/files/read*', (r) =>
      r.fulfill({
        json: {
          path,
          size: content.length,
          mime: 'text/x-typescript',
          encoding: 'utf8',
          content,
          too_large: false,
          hint: null,
        },
      }),
    );
    for (const theme of ['light', 'dark'] as const) {
      await page.goto(`${base()}/`);
      await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
      await page.goto(`${base()}/projects/shop/workbench/files?path=${encodeURIComponent(path)}`);
      await settle(page);
      const header = page.locator('h2', { hasText: 'CheckoutSummary.tsx' }).locator('xpath=..');
      await expect(header).toContainText(`TypeScript · 182 lines · ${(content.length / 1024).toFixed(1)} KB`);
      await expect(header).not.toContainText('text/x-typescript');
      await expect(header.getByText('modified', { exact: true })).toBeVisible();
      // The file name is visible in full; the directories are what is cut.
      const name = header.locator('h2 > span').last();
      expect(await name.evaluate((e) => e.scrollWidth <= e.clientWidth + 1)).toBe(true);
      // The repo select ends in an ellipsis and leaves room beside it on phones.
      const repo = page.getByLabel('Repository');
      expect(await repo.evaluate((e) => getComputedStyle(e).textOverflow)).toBe('ellipsis');
      if (phone) {
        const main = (await page.locator('#main').boundingBox())!;
        expect((await repo.boundingBox())!.width).toBeLessThanOrEqual(main.width / 2);
      }
      await check(page, w, info, `vm710-file-${theme}`);

      // New terminal: Root shell is a normal switch, not the Danger zone's red one.
      await page.goto(`${base()}/projects/shop/workbench/terminal`);
      await settle(page);
      const target = page.getByLabel('Terminal target').filter({ visible: true });
      const ws = await target
        .locator('option')
        .evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value).find((v) => /workspace/i.test(v)));
      if (ws) await target.selectOption(ws);
      const root = page.getByRole('switch', { name: 'Root shell' }).filter({ visible: true });
      if (await root.count()) {
        await root.click();
        const bg = await root.locator('.vm-switch-track').evaluate((e) => getComputedStyle(e).backgroundColor);
        const red = await page.evaluate(() => {
          const p = document.createElement('span');
          p.style.color = 'var(--red)';
          document.body.append(p);
          const c = getComputedStyle(p).color;
          p.remove();
          return c;
        });
        expect(bg).not.toBe(red);
        await check(page, w, info, `vm710-new-terminal-${theme}`);
        await root.click();
      }
    }
  },
);

test(
  'workbench files: binary and too-large files offer Download of the raw file, the hint says so (VM-692)',
  { tag: '@both' },
  async ({ page }, info) => {
    test.setTimeout(90_000);
    const w = watch(page);
    const font = 'assets/fonts/inter.woff2';
    const video = 'assets/big-video.bin';
    const huge = 'assets/dataset.tar';
    const files: Record<string, { size: number; mime: string; too_large: boolean; hint: string }> = {
      [font]: {
        size: 2048,
        mime: 'font/woff2',
        too_large: false,
        hint: 'Binary file (2 KB): use Download to open it.',
      },
      [video]: {
        size: 3_000_000,
        mime: 'application/octet-stream',
        too_large: true,
        hint: '2.9 MB is more than the 2.0 MB the viewer shows: use Download to get it.',
      },
      [huge]: {
        size: 40 * 1024 * 1024,
        mime: 'application/x-tar',
        too_large: true,
        hint: '40.0 MB is more than the 2.0 MB the viewer shows and more than the 32.0 MB a download carries: clone the repo to get it.',
      },
    };
    // A ready node, a workspace repo and its tree (file APIs mocked).
    await page.route('**/api/v1/nodes?*', async (r) => {
      const res = await r.fetch();
      const body = (await res.json()) as { items: { status: string }[] };
      await r.fulfill({ response: res, json: { ...body, items: body.items.map((n) => ({ ...n, status: 'ready' })) } });
    });
    await page.route('**/api/v1/projects/*/repos?*', async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      await r.fulfill({
        json: {
          items: [
            {
              id: '01JZZZZZZZZZZZZZZZZZZZZZZZ',
              version: 1,
              project_id: '01JZZZZZZZZZZZZZZZZZZZZZZY',
              name: 'storefront',
              role: 'workspace',
              remote: null,
              path: '.',
              default_branch: 'main',
              readonly: false,
              push_allow: [],
              push_deny: [],
              agent_branch_pattern: 'vibem/run-{run}',
              merge_to: 'main',
              credential: null,
              mirrors: [],
              provider_access: false,
            },
          ],
          next_cursor: null,
        },
      });
    });
    await page.route('**/api/v1/projects/*/files/tree*', (r) =>
      r.fulfill({
        json: {
          commit: 'abcdef0123456789abcdef0123456789abcdef01',
          truncated: false,
          entries: [
            { path: 'assets', type: 'dir', size: null },
            { path: 'assets/fonts', type: 'dir', size: null },
            ...Object.entries(files).map(([path, f]) => ({ path, type: 'file', size: f.size })),
          ],
        },
      }),
    );
    await page.route('**/api/v1/projects/*/files/read*', (r) => {
      const path = new URL(r.request().url()).searchParams.get('path')!;
      return r.fulfill({ json: { path, encoding: null, content: null, ...files[path]! } });
    });
    for (const theme of ['light', 'dark'] as const) {
      await page.goto(`${base()}/`);
      await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
      // Binary: the hint points at Download, and Download saves the file's bytes.
      await page.goto(`${base()}/projects/shop/workbench/files?path=${encodeURIComponent(font)}`);
      await settle(page);
      await expect(page.getByText('Binary file — no preview.')).toBeVisible();
      await expect(page.getByText('Binary file (2 KB): use Download to open it.')).toBeVisible();
      const download = page.getByRole('link', { name: 'Download inter.woff2' });
      await expect(download).toBeVisible();
      const [saved] = await Promise.all([page.waitForEvent('download'), download.click()]);
      expect(saved.suggestedFilename()).toBe('inter.woff2');
      // Routes do not see download requests (no node here, so no bytes): the bytes are checked in
      // packages/master/test/files.e2e (a real master and node); here the click downloads the shown path's raw file.
      expect(new URL(saved.url()).pathname).toMatch(/\/files\/raw$/);
      expect(new URL(saved.url()).searchParams.get('path')).toBe(font);
      await check(page, w, info, `vm692-binary-${theme}`);

      // Too large to show: Download links to the raw file of the shown repo.
      await page.goto(`${base()}/projects/shop/workbench/files?path=${encodeURIComponent(video)}`);
      await settle(page);
      await expect(page.getByText('Too large to show here.')).toBeVisible();
      await expect(page.getByText(/use Download to get it\.$/)).toBeVisible();
      const link = page.getByRole('link', { name: 'Download big-video.bin' });
      expect(await link.getAttribute('href')).toMatch(/\/files\/raw\?repo=storefront&path=assets%2Fbig-video\.bin$/);
      await check(page, w, info, `vm692-too-large-${theme}`);

      // Above the download limit: no Download, and the hint does not promise one.
      await page.goto(`${base()}/projects/shop/workbench/files?path=${encodeURIComponent(huge)}`);
      await settle(page);
      await expect(page.getByText(/clone the repo to get it\.$/)).toBeVisible();
      await expect(page.getByRole('link', { name: /^Download/ })).toHaveCount(0);
      await check(page, w, info, `vm692-download-limit-${theme}`);
    }
  },
);

test(
  'workbench files diff: binary changes keep their A/M/D, images show before/after, other binaries say so (VM-693)',
  { tag: '@both' },
  async ({ page }, info) => {
    test.setTimeout(90_000);
    const w = watch(page);
    const baseSha = 'b'.repeat(40);
    // 160×90 PNGs: blue before, orange after.
    const blue =
      'iVBORw0KGgoAAAANSUhEUgAAAKAAAABaCAIAAACwpMoFAAAAoklEQVR42u3RAQ0AAAjDsMtBImIRgw9oMgVrqkeHiwWABViABViABViAAQuwAAuwAAuwAAMWYAEWYAEWYAEWYMACLMACLMACLMCABViABViABViAAQuwAAuwAAuwAAswYAEWYAEWYAEWYMACLMACLMACLMCAXQAswAIswAIswAIMWIAFWIAFWIAFGLAAC7AAC7AAC7AAAxZgARZgARZgAf7VAsvrg97yYJcxAAAAAElFTkSuQmCC';
    const orange =
      'iVBORw0KGgoAAAANSUhEUgAAAKAAAABaCAIAAACwpMoFAAAAoklEQVR42u3RAQ0AAAjDsCtBJ4rRgQ9oMgVrpkuHiwWABViABViABViAAQuwAAuwAAuwAAMWYAEWYAEWYAEWYMACLMACLMACLMCABViABViABViAAQuwAAuwAAuwAAswYAEWYAEWYAEWYMACLMACLMACLMCAXQAswAIswAIswAIMWIAFWIAFWIAFGLAAC7AAC7AAC7AAAxZgARZgARZgAf7VAk/Xg94BhniAAAAAAElFTkSuQmCC';
    // A ready node, a workspace repo and a diff with an added and a changed PNG and a changed font (file APIs mocked).
    await page.route('**/api/v1/nodes?*', async (r) => {
      const res = await r.fetch();
      const body = (await res.json()) as { items: { status: string }[] };
      await r.fulfill({ response: res, json: { ...body, items: body.items.map((n) => ({ ...n, status: 'ready' })) } });
    });
    await page.route('**/api/v1/projects/*/repos?*', async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      await r.fulfill({
        json: {
          items: [
            {
              id: '01JZZZZZZZZZZZZZZZZZZZZZZZ',
              version: 1,
              project_id: '01JZZZZZZZZZZZZZZZZZZZZZZY',
              name: 'storefront',
              role: 'workspace',
              remote: null,
              path: '.',
              default_branch: 'main',
              readonly: false,
              push_allow: [],
              push_deny: [],
              agent_branch_pattern: 'vibem/run-{run}',
              merge_to: 'main',
              credential: null,
              mirrors: [],
              provider_access: false,
            },
          ],
          next_cursor: null,
        },
      });
    });
    await page.route('**/api/v1/projects/*/files/tree*', (r) =>
      r.fulfill({ json: { commit: 'c'.repeat(40), truncated: false, entries: [] } }),
    );
    await page.route('**/api/v1/projects/*/files/diff*', (r) =>
      r.fulfill({
        json: {
          base: baseSha,
          head: 'c'.repeat(40),
          truncated: false,
          files: [
            { path: 'docs/screenshots/cart-new.png', status: 'A', additions: null, deletions: null },
            { path: 'docs/screenshots/cart-desktop.png', status: 'M', additions: null, deletions: null },
            { path: 'assets/fonts/inter.woff2', status: 'M', additions: null, deletions: null },
          ],
          patch: [
            'diff --git a/assets/fonts/inter.woff2 b/assets/fonts/inter.woff2',
            'index 1111111..2222222 100644',
            'Binary files a/assets/fonts/inter.woff2 and b/assets/fonts/inter.woff2 differ',
            'diff --git a/docs/screenshots/cart-desktop.png b/docs/screenshots/cart-desktop.png',
            'index 3333333..4444444 100644',
            'Binary files a/docs/screenshots/cart-desktop.png and b/docs/screenshots/cart-desktop.png differ',
            'diff --git a/docs/screenshots/cart-new.png b/docs/screenshots/cart-new.png',
            'new file mode 100644',
            'index 0000000..5555555',
            'Binary files /dev/null and b/docs/screenshots/cart-new.png differ',
            '',
          ].join('\n'),
        },
      }),
    );
    await page.route('**/api/v1/projects/*/files/read*', (r) => {
      const q = new URL(r.request().url()).searchParams;
      const path = q.get('path')!;
      const content = q.get('ref') === baseSha ? blue : orange;
      return r.fulfill({
        json: { path, size: 400, mime: 'image/png', encoding: 'base64', content, too_large: false, hint: null },
      });
    });
    for (const theme of ['light', 'dark'] as const) {
      await page.goto(`${base()}/`);
      await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
      await page.goto(`${base()}/projects/shop/workbench/files?diff=1`);
      await settle(page);
      await expect(page.getByText('No line changes recorded.')).toHaveCount(0);
      const block = (path: string) => page.locator('button[aria-expanded]', { hasText: path }).locator('xpath=..');
      // The added PNG: A in its block too, only the after image.
      const added = block('docs/screenshots/cart-new.png');
      await expect(added.locator('button[aria-expanded]')).toContainText('A');
      await expect(added.locator('button[aria-expanded]')).toContainText('binary');
      await expect(added.getByRole('img')).toHaveCount(1);
      // The changed PNG: before (the base commit) and after side by side.
      const changed = block('docs/screenshots/cart-desktop.png');
      await expect(changed.getByText(`before · ${baseSha.slice(0, 8)}`)).toBeVisible();
      await expect(changed.getByText('after', { exact: true })).toBeVisible();
      await expect(changed.getByRole('img')).toHaveCount(2);
      expect(await changed.getByRole('img').first().getAttribute('src')).toContain(blue.slice(0, 40));
      // Another binary: a plain line, no counts.
      await expect(block('assets/fonts/inter.woff2').getByText('Binary file changed.')).toBeVisible();
      await check(page, w, info, `vm693-diff-${theme}`);
    }
  },
);

test(
  'repos cosmetics: long name wraps beside its pills, remote breaks at slashes, Add repository uses the screen height (VM-711)',
  { tag: '@both' },
  async ({ page }, info) => {
    test.setTimeout(90_000);
    const w = watch(page);
    const longName = 'very-long-repository-name-for-the-storefront-upstream-documentation';
    const remote = `https://gitea.example.com/organisation-with-a-long-name/${longName}-upstream-docs.git`;
    const repo = (id: string, name: string, role: 'workspace' | 'code', path: string) => ({
      id,
      version: 1,
      project_id: '01JZZZZZZZZZZZZZZZZZZZZZZY',
      name,
      role,
      remote: role === 'workspace' ? 'https://gitea.example.com/agent/workspace.git' : remote,
      path,
      default_branch: 'main',
      readonly: role === 'code',
      push_allow: ['origin'],
      push_deny: [],
      agent_branch_pattern: 'vibem/run-{run}',
      merge_to: 'main',
      credential: null,
      mirrors: [],
    });
    await page.route(/\/api\/v1\/projects\/[^/]+\/repos(\?.*)?$/, async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      const res = await r.fetch();
      const json = (await res.json()) as { items: unknown[] } | unknown[];
      const items = [
        repo('01JZZZZZZZZZZZZZZZZZZZZZZW', 'workspace', 'workspace', '.'),
        repo('01JZZZZZZZZZZZZZZZZZZZZZZX', longName, 'code', 'repos/docs'),
      ];
      await r.fulfill({ response: res, json: Array.isArray(json) ? items : { ...json, items } });
    });
    for (const theme of ['light', 'dark'] as const) {
      await page.goto(`${base()}/projects/shop/repos`);
      await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
      await page.reload();
      await settle(page);
      // The whole name is shown (wrapped), with a title.
      const name = page.getByTitle(longName, { exact: true });
      await expect(name).toBeVisible();
      expect(await name.evaluate((e) => e.scrollWidth <= e.clientWidth + 1)).toBe(true);
      // The remote's lines end at a slash (or the whole host/name segment), never mid-word like '…docs.gi' / 't'.
      const url = page.getByTitle(remote, { exact: true });
      const lines = await url.evaluate((e) => {
        const range = document.createRange();
        const out: string[] = [];
        let top = -1;
        let cur = '';
        const walker = document.createTreeWalker(e, NodeFilter.SHOW_TEXT);
        for (let n = walker.nextNode(); n; n = walker.nextNode()) {
          const t = n.textContent ?? '';
          for (let i = 0; i < t.length; i++) {
            range.setStart(n, i);
            range.setEnd(n, i + 1);
            const y = Math.round(range.getBoundingClientRect().top);
            if (top !== -1 && y > top + 2) {
              out.push(cur);
              cur = '';
            }
            top = y;
            cur += t[i];
          }
        }
        out.push(cur);
        return out;
      });
      for (const l of lines.slice(0, -1)) {
        // A line may end mid-segment only when that segment alone is wider than the line.
        if (!l.endsWith('/')) expect(l.includes('/'), `line '${l}' of ${lines.join(' | ')}`).toBe(false);
      }
      await check(page, w, info, `vm711-repos-${theme}`);

      // Add repository: no inner 65vh cap; the dialog scrolls within the screen.
      await page
        .getByRole('button', { name: /Add repo/ })
        .first()
        .click();
      const dialog = page.getByRole('dialog');
      await expect(dialog).toBeVisible();
      const inner = await dialog.evaluate((d) =>
        [...d.querySelectorAll<HTMLElement>('*')].some(
          (e) => getComputedStyle(e).maxHeight.endsWith('px') && e.closest('form, div') && /65vh/.test(e.className),
        ),
      );
      expect(inner).toBe(false);
      const box = (await dialog.boundingBox())!;
      const vh = page.viewportSize()!.height;
      const body = dialog.locator('div.overflow-y-auto').first();
      const scrolls = await body.evaluate((e) => e.scrollHeight > e.clientHeight + 1);
      // Either it all fits, or the dialog already uses the screen height (16 px margins) before scrolling.
      if (scrolls) expect(box.height).toBeGreaterThanOrEqual(vh - 40);
      await check(page, w, info, `vm711-add-repo-${theme}`);
      await page.keyboard.press('Escape');
    }
  },
);

test(
  'containers tab (docker): an unreachable node means unknown containers, no node means Add node (VM-412)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    let mode: 'unreachable' | 'docker' | 'none' = 'unreachable';
    const docker = {
      code: 'docker_unavailable',
      severity: 'error',
      title: 'Docker unavailable',
      message: 'The node cannot reach Docker.',
      since: null,
      fix: null,
    };
    await page.route(/\/api\/v1\/nodes(\?.*)?$/, async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      const res = await r.fetch();
      const body = (await res.json()) as { items: Record<string, unknown>[] };
      const items =
        mode === 'none'
          ? []
          : body.items.map((n) => {
              const fresh = freshNode(n);
              const hb = fresh.last_heartbeat as Record<string, unknown> | null;
              return mode === 'docker'
                ? { ...fresh, problems: [docker] }
                : {
                    ...fresh,
                    status: 'unreachable',
                    last_heartbeat: hb ? { ...hb, at: new Date(Date.now() - 7 * 60_000).toISOString() } : hb,
                  };
            });
      await r.fulfill({ response: res, json: { ...body, items } });
    });
    await page.route(/\/api\/v1\/projects\/[^/]+\/containers$/, (r) =>
      r.fulfill({ json: { containers: [], images: [], volumes: [] } }),
    );
    for (const theme of ['light', 'dark'] as const) {
      mode = 'unreachable';
      await page.goto(`${base()}/projects/shop/containers`);
      await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
      await page.reload();
      await settle(page);
      const main = page.locator('main');
      await expect(main.getByRole('heading', { name: 'Containers unknown' })).toBeVisible();
      await expect(main).toContainText(
        /pi5-master is unreachable \(last seen \d+ min ago\) — its containers are unknown\./,
      );
      await expect(main).not.toContainText('No containers, images or volumes');
      await expect(main).not.toContainText('0 running');
      await check(page, w, info, `containers-unknown-${theme}`);
    }
    mode = 'docker';
    await page.reload();
    await settle(page);
    await expect(page.locator('main')).toContainText('pi5-master cannot read Docker — its containers are unknown.');
    mode = 'none';
    await page.reload();
    await settle(page);
    await expect(page.locator('main').getByRole('heading', { name: 'No node yet' })).toBeVisible();
    await check(page, w, info, 'containers-no-node');
    await page.locator('main section').getByRole('button', { name: 'Add node' }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.evaluate(() => localStorage.removeItem('vm-theme'));
  },
);

test(
  'project header names the first real blocker and disables Run now: no task, no node, no account (VM-416)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const empty = (pattern: RegExp) =>
      page.route(pattern, async (r) => {
        if (r.request().method() !== 'GET') return r.fallback();
        const res = await r.fetch();
        const body = (await res.json()) as Record<string, unknown>;
        await r.fulfill({ response: res, json: { ...body, items: [], next_cursor: null } });
      });
    const TASKS = /\/api\/v1\/projects\/[^/]+\/tasks(\?.*)?$/;
    const NODES = /\/api\/v1\/nodes(\?.*)?$/;
    const ACCOUNTS = /\/api\/v1\/accounts(\?.*)?$/;
    const line = page.getByTestId('project-blocker-line').filter({ visible: true });
    const runNow = page.getByRole('button', { name: 'Run now' }).filter({ visible: true });
    for (const theme of ['light', 'dark'] as const) {
      await empty(TASKS);
      await page.goto(`${base()}/projects/shop/milestones`);
      await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
      await page.reload();
      await settle(page);
      await expect(line).toHaveAttribute('data-kind', 'no_task');
      await expect(line).toContainText('Waiting: no task yet — a run needs one to work on.');
      await expect(page.getByTestId('project-scheduler-line').filter({ visible: true })).toHaveCount(0);
      await expect(runNow).toBeDisabled();
      await expect(runNow).toHaveAttribute('title', /^Nothing can start: no task yet/);
      await check(page, w, info, `project-blocker-task-${theme}`);
      await page.unroute(TASKS);
    }
    await empty(NODES);
    await page.goto(`${base()}/projects/shop/milestones`);
    await settle(page);
    await expect(line).toHaveAttribute('data-kind', 'no_node');
    await expect(runNow).toBeDisabled();
    await line.getByRole('button', { name: 'Add node' }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await check(page, w, info, 'project-blocker-node');
    await page.unroute(NODES);
    await empty(ACCOUNTS);
    await page.goto(`${base()}/projects/shop/milestones`);
    await settle(page);
    await expect(line).toHaveAttribute('data-kind', 'no_account');
    await expect(line.getByRole('button', { name: 'Add account' })).toBeVisible();
    await page.unroute(ACCOUNTS);
    // Seeded projects are unchanged: the scheduler line and an enabled Run now.
    await page.goto(`${base()}/projects/shop/milestones`);
    await settle(page);
    await expect(line).toHaveCount(0);
    await expect(page.getByTestId('project-scheduler-line').filter({ visible: true })).toBeVisible();
    await expect(runNow).toBeEnabled();
    await page.evaluate(() => localStorage.removeItem('vm-theme'));
  },
);

test(
  'project header: scheduler line says it once, icons follow a wrapped name, one state pill, full name on phones (VM-423)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const phone = info.project.name === 'phone';
    const LONG = 'Квартирна бухгалтерія — облік комунальних платежів і лічильників';
    const head = page.getByTestId('project-head');
    for (const theme of ['light', 'dark'] as const) {
      // Shop: the scheduler line names the run once ("Running: dev run"), never the banner's words again.
      await page.goto(`${base()}/projects/shop/board`);
      await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
      await page.reload();
      await settle(page);
      const line = page.getByTestId('project-scheduler-line').filter({ visible: true });
      for (const text of await line.allInnerTexts()) {
        expect(text, `${theme}: scheduler line repeats running`).not.toMatch(/running\b.*\brunning/i);
        expect(text, `${theme}: scheduler line repeats the banner`).not.toMatch(/scheduler is off/);
      }
      await expect(page.getByTestId('project-full-name')).toHaveCount(0);
      await check(page, w, info, `vm423-shop-${theme}`);

      // The long name: icons right after the text's last line (desktop); the full name under the cut one (phone).
      await page.goto(`${base()}/projects/kvartyrna-bukhhalteriia/board`);
      await settle(page);
      if (phone) {
        await expect(page.getByTestId('project-full-name')).toHaveText(LONG);
        await expect(page.getByTestId('project-full-name')).toBeVisible();
      } else {
        const h1 = head.getByRole('heading', { level: 1 });
        await expect(h1).toHaveText(LONG);
        const gap = await h1.evaluate((el) => {
          const range = document.createRange();
          range.selectNodeContents(el);
          const rects = [...range.getClientRects()];
          const last = rects[rects.length - 1]!;
          const btn = el.parentElement!.querySelector('button[aria-label="Rename project"]')!.getBoundingClientRect();
          return {
            dx: btn.left - last.right,
            lines: new Set(rects.map((r) => Math.round(r.top))).size,
            dy: Math.abs(btn.top + btn.height / 2 - (last.top + last.height / 2)),
          };
        });
        expect(gap.dx, `${theme}: rename icon distance from the name`).toBeLessThan(24);
        expect(gap.dx).toBeGreaterThanOrEqual(0);
        expect(gap.dy, `${theme}: rename icon not on the name's last line`).toBeLessThan(12);
      }
      await check(page, w, info, `vm423-long-name-${theme}`);

      // Workshop asleep: one state pill, "dormant", not "active" beside it.
      await page.goto(`${base()}/projects/tcl-tv-cleanup`);
      await settle(page);
      const pills = head.locator('span', { hasText: /^(active|dormant)$/ }).filter({ visible: true });
      await expect(pills).toHaveCount(1);
      await expect(pills).toHaveText('dormant');
      await check(page, w, info, `vm423-workshop-${theme}`);
    }
  },
);

test(
  'automations execution log: the whole failure reason is shown, wrapped, and in a title (VM-417)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    for (const theme of ['light', 'dark'] as const) {
      await page.goto(`${base()}/projects/shop/automations`);
      await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
      await page.reload();
      await settle(page);
      const log = page.getByRole('heading', { name: 'Execution log' }).locator('xpath=ancestor::section[1]');
      // The seed's failed execution of "Test after a dev session" (VM-991 replaced the deploy rule and its 502).
      const reason = log.getByText(/the project is paused: start it again/).first();
      await reason.scrollIntoViewIfNeeded();
      await expect(reason).toBeVisible();
      await expect(reason).toHaveAttribute('title', /the project is paused: start it again/);
      // Nothing cut: the text's line boxes stay inside its box.
      const cut = await reason.evaluate((el) => {
        const box = el.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(el);
        return [...range.getClientRects()].some((r) => r.right > box.right + 1 || r.bottom > box.bottom + 1);
      });
      expect(cut).toBe(false);
      await check(page, w, info, `automations-log-reason-${theme}`);
    }
    await page.evaluate(() => localStorage.removeItem('vm-theme'));
  },
);

test(
  'project header: lane and side-slot lines fold into one summary, expand on click, remembered (VM-737)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const design =
      'design run: no node can take the run: master: design runs not allowed (node setting runtime.allowed_modes); ' +
      'steamdeck: design runs not allowed (node setting runtime.allowed_modes)';
    // The owner's screenshot: one running lane, four idle or waiting ones and a waiting design slot.
    await page.route('**/api/v1/scheduler', async (r) => {
      const res = await r.fetch();
      const body = (await res.json()) as { projects: Record<string, unknown>[] };
      for (const p of body.projects) {
        if (p.slug !== 'sync-music') continue;
        p.state = 'running';
        p.reason = 'dev run running; test waits: dev run PWW3SA running (a test session runs alone)';
        p.streams = [
          { stream: 'A', lane_id: null, state: 'running', reason: 'dev run 4KQ9ZX running' },
          { stream: 'B', lane_id: null, state: 'idle', reason: 'no ready dev task in this lane (open: 1 waiting)' },
          {
            stream: 'H',
            lane_id: null,
            state: 'idle',
            reason: 'no actionable dev task in this lane: VM-425 has open subtasks VM-712 (ready)',
          },
          {
            stream: 'I',
            lane_id: null,
            state: 'waiting',
            reason: 'a test is due (15 tasks in review (threshold 15)): dev waits until it ran',
          },
          { stream: 'J', lane_id: null, state: 'idle', reason: 'no ready dev task in this lane (open: 5 review)' },
        ];
        p.side = [{ mode: 'design', state: 'waiting', reason: design, runs: 0 }];
      }
      await r.fulfill({ response: res, json: body });
    });
    for (const theme of ['light', 'dark'] as const) {
      await page.goto(`${base()}/projects/sync-music/board`);
      await page.evaluate((t) => {
        localStorage.setItem('vm-theme', t);
        localStorage.removeItem('vm-scheduler-lines-open');
      }, theme);
      await page.reload();
      await settle(page);
      const toggle = page.getByTestId('project-scheduler-toggle').filter({ visible: true });
      await expect(toggle).toHaveText('1 lane waiting, 3 idle · design waiting');
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      await expect(page.getByTestId('project-stream-line')).toHaveCount(0);
      await check(page, w, info, `project-scheduler-collapsed-${theme}`);
      // Keyboard: Enter expands; the lines are one line each, the full text in the title.
      await toggle.focus();
      await page.keyboard.press('Enter');
      await expect(toggle).toHaveAttribute('aria-expanded', 'true');
      await expect(page.getByTestId('project-stream-line')).toHaveCount(4);
      const designLine = page.locator('[data-testid="project-side-line"][data-mode="design"] button');
      await expect(designLine).toHaveAttribute('title', `Design · waiting: ${design}`);
      const box = await designLine.boundingBox();
      expect(box!.height).toBeLessThan(30);
      await check(page, w, info, `project-scheduler-expanded-${theme}`);
      // A tap wraps the long line to show all of it.
      await designLine.click();
      await expect(designLine).toHaveAttribute('aria-expanded', 'true');
      expect((await designLine.boundingBox())!.height).toBeGreaterThan(box!.height);
      // Remembered per browser: another project's page and a reload keep it open.
      await page.goto(`${base()}/projects/shop/board`);
      await page.goto(`${base()}/projects/sync-music/board`);
      await settle(page);
      await expect(page.getByTestId('project-stream-line')).toHaveCount(4);
      await page.getByTestId('project-scheduler-toggle').filter({ visible: true }).click();
      await expect(page.getByTestId('project-stream-line')).toHaveCount(0);
    }
  },
);

test(
  'workbench files in a project with only a code repo: the tree of the repo the select shows (VM-694)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    // A ready node and one code repo, no workspace repo; the tree answers only when the request names that repo.
    await page.route('**/api/v1/nodes?*', async (r) => {
      const res = await r.fetch();
      const body = (await res.json()) as { items: { status: string }[] };
      await r.fulfill({ response: res, json: { ...body, items: body.items.map((n) => ({ ...n, status: 'ready' })) } });
    });
    await page.route('**/api/v1/projects/*/repos?*', async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      await r.fulfill({
        json: {
          items: [
            {
              id: '01JZZZZZZZZZZZZZZZZZZZZZZZ',
              version: 1,
              project_id: '01JZZZZZZZZZZZZZZZZZZZZZZY',
              name: 'storefront',
              role: 'code',
              remote: 'https://gitea.example.com/shop/storefront.git',
              path: 'storefront',
              default_branch: 'main',
              readonly: false,
              push_allow: [],
              push_deny: [],
              agent_branch_pattern: 'vibem/run-{run}',
              merge_to: 'main',
              credential: null,
              mirrors: [],
              provider_access: false,
            },
          ],
          next_cursor: null,
        },
      });
    });
    const asked: (string | null)[] = [];
    await page.route('**/api/v1/projects/*/files/tree*', (r) => {
      const repo = new URL(r.request().url()).searchParams.get('repo');
      asked.push(repo);
      return repo === 'storefront'
        ? r.fulfill({
            json: {
              commit: 'abcdef0123456789abcdef0123456789abcdef01',
              truncated: false,
              entries: [{ path: 'README.md', type: 'file', size: 10 }],
            },
          })
        : r.fulfill({ status: 404, json: { error: { code: 'not_found', message: 'the project has no repos' } } });
    });
    for (const theme of ['light', 'dark'] as const) {
      await page.goto(`${base()}/`);
      await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
      await page.goto(`${base()}/projects/shop/workbench/files`);
      await settle(page);
      await expect(page.getByLabel('Repository')).toContainText('storefront (code)');
      await expect(page.getByRole('tree').filter({ visible: true })).toContainText('README.md');
      await expect(page.locator('#main')).not.toContainText('The project has no repos');
      await check(page, w, info, `vm694-files-code-repo-${theme}`);
    }
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every((r) => r === 'storefront')).toBe(true);
  },
);

// VM-775 (SPEC §17.13): the Repos tab's integration controls and review card, the task drawer's pull request and the
// run log's merge step. The seeded master's provider is the built-in server (no pull requests): the provider, repos,
// links, comments and the sync are mocked on a Gitea; tasks and the run are the seeded shop's.
test(
  'repos: pull request integration, issue sync and the review card; task and run link the PR (VM-775)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const projects = await api<{ items: (Item & { slug?: string })[] }>(page, '/projects?limit=100');
    const shop = projects.items.find((p) => p.slug === 'shop')!;
    const tasks = (await api<{ items: (Item & { key: string })[] }>(page, `/projects/${shop.id}/tasks?limit=3`)).items;
    expect(tasks.length).toBeGreaterThan(1);
    const run = (await api<{ items: Item[] }>(page, `/runs?project=${shop.id}&limit=1`)).items[0]!;
    const prUrl = 'https://gitea.example.com/vibem/shop-checkout/pulls/12';
    await page.route('**/api/v1/git/provider', (r) =>
      r.fulfill({
        json: {
          kind: 'gitea',
          ok: true,
          url: 'https://gitea.example.com',
          owner: 'vibem',
          version: '1.24.0',
          error: null,
          capabilities: {
            repos: true,
            scoped_tokens: true,
            pull_requests: true,
            branch_protection: true,
            merge: true,
            push_events: true,
          },
          mode: 'admin',
          poll_minutes: 5,
        },
      }),
    );
    await page.route('**/api/v1/git/providers?*', (r) => r.fulfill({ json: { items: [], next_cursor: null } }));
    const repo = <T extends Record<string, unknown>>(over: T) => ({
      version: 1,
      project_id: shop.id,
      readonly: false,
      push_allow: [],
      push_deny: [],
      agent_branch_pattern: 'vibem/run-{run}',
      default_branch: 'main',
      merge_to: 'main',
      credential: null,
      mirrors: [],
      provider_access: true,
      integration: 'direct',
      issue_sync: false,
      ...over,
    });
    let code = repo({
      id: '01JZZZZZZZZZZZZZZZZZZZZZZ1',
      name: 'оформлення-замовлення-checkout-service',
      role: 'code',
      remote: 'https://gitea.example.com/vibem/shop-checkout.git',
      path: 'repos/checkout',
      merge_to: 'develop',
    });
    const repos = () => [
      repo({
        id: '01JZZZZZZZZZZZZZZZZZZZZZZ0',
        name: 'workspace',
        role: 'workspace',
        remote: 'https://gitea.example.com/vibem/shop-workspace.git',
        path: '.',
      }),
      code,
      repo({
        id: '01JZZZZZZZZZZZZZZZZZZZZZZ2',
        name: 'theme',
        role: 'reference',
        remote: 'https://github.com/me/theme.git',
        path: 'repos/theme',
        readonly: true,
      }),
    ];
    const patches: Record<string, unknown>[] = [];
    await page.route('**/api/v1/projects/*/repos?*', (r) =>
      r.request().method() === 'GET' ? r.fulfill({ json: { items: repos(), next_cursor: null } }) : r.fallback(),
    );
    await page.route('**/api/v1/projects/*/repos/*', async (r) => {
      if (r.request().method() !== 'PATCH') return r.fallback();
      const body = r.request().postDataJSON() as Record<string, unknown>;
      patches.push(body);
      code = { ...code, ...body, version: (code.version as number) + 1 };
      await r.fulfill({ json: code });
    });
    const link = <T extends Record<string, unknown>>(over: T) => ({
      version: 1,
      project_id: shop.id,
      repo_id: code.id,
      run_id: null,
      head: null,
      base: null,
      seen: { comment: 0, review: 0 },
      created_at: new Date(Date.now() - 3600_000).toISOString(),
      updated_at: new Date(Date.now() - 600_000).toISOString(),
      ...over,
    });
    const links = [
      link({
        id: '01JLINK0000000000000000001',
        kind: 'pull_request',
        number: 12,
        url: prUrl,
        title: `${tasks[0]!.key}: Оформлення замовлення — apply VAT per country with a very long title that has to wrap`,
        state: 'open',
        run_id: run.id,
        task_ids: [tasks[0]!.id, tasks[1]!.id],
        head: 'vibem/run-01M93CF3RGZ2M4W6X01JDGDBT5',
        base: 'develop',
      }),
      link({
        id: '01JLINK0000000000000000002',
        kind: 'issue',
        number: 31,
        url: 'https://gitea.example.com/vibem/shop-checkout/issues/31',
        title: 'Broken checkout on Safari',
        state: 'open',
        task_ids: [tasks[1]!.id],
      }),
      link({
        id: '01JLINK0000000000000000003',
        kind: 'pull_request',
        number: 9,
        url: 'https://gitea.example.com/vibem/shop-checkout/pulls/9',
        title: 'Older work',
        state: 'merged',
        task_ids: [],
      }),
    ];
    await page.route('**/api/v1/projects/*/git-links?*', (r) => {
      const want = new URL(r.request().url()).searchParams.get('filter[task_ids]');
      return r.fulfill({
        json: { items: want ? links.filter((l) => l.task_ids.includes(want)) : links, next_cursor: null },
      });
    });
    const comment = (id: string, minAgo: number, body: string, extra: Record<string, unknown> = {}) => ({
      id,
      seq: 1,
      ts: new Date(Date.now() - minAgo * 60_000).toISOString(),
      type: 'git.comment',
      project_id: shop.id,
      actor: 'system',
      summary: 'owner commented',
      data: {
        link_id: '01JLINK0000000000000000001',
        repo: 'checkout',
        kind: 'pull_request',
        number: 12,
        url: prUrl,
        author: 'owner',
        body,
        path: null,
        review_state: null,
        task_ids: [],
        ...extra,
      },
    });
    await page.route('**/api/v1/activity?*', (r) =>
      new URL(r.request().url()).searchParams.get('type') === 'git.comment'
        ? r.fulfill({
            json: {
              items: [
                comment('01JEV00000000000000000001', 5, 'Please split the VAT table per country.', {
                  review_state: 'REQUEST_CHANGES',
                }),
                comment('01JEV00000000000000000002', 20, 'Rename this — коментар українською.', {
                  path: 'src/checkout/vat-rates-per-country.ts',
                }),
              ],
              next_cursor: null,
            },
          })
        : r.fallback(),
    );
    let synced = 0;
    await page.route('**/api/v1/projects/*/git/sync', (r) => {
      synced++;
      return r.fulfill({
        json: {
          pull_requests: 2,
          issues: 1,
          comments: 1,
          merged: 0,
          closed: 0,
          tasks_created: 0,
          tasks_done: 0,
          tasks_reopened: 1,
          tasks_cancelled: 0,
          issues_closed: 0,
          errors: [],
        },
      });
    });

    await page.goto(`${base()}/projects/shop/repos`);
    const card = page.locator('[aria-label="Review"]');
    await expect(card.getByText('Open pull requests · 1')).toBeVisible();
    const pr = card.locator('[data-testid="git-link"]').first();
    await expect(pr.getByRole('link', { name: /#12/ })).toHaveAttribute('href', prUrl);
    await expect(pr).toContainText(tasks[0]!.key);
    await expect(pr).toContainText('vibem/run-01M93CF3RGZ2M4W6X01JDGDBT5 → develop');
    await expect(pr).toContainText('Please split the VAT table per country.');
    await expect(pr).toContainText('request changes');
    await expect(card.getByText('Synced issues · 1')).toBeVisible();
    await expect(card.getByText('Merged and closed pull requests · 1')).toBeVisible();
    // The reference repo has no integration; the code repo's is direct and switches to pull request.
    await expect(page.getByRole('radiogroup', { name: 'Integration of theme' })).toHaveCount(0);
    const integration = page.getByRole('radiogroup', { name: `Integration of ${code.name as string}` });
    await expect(integration.getByRole('radio', { name: 'direct' })).toHaveAttribute('aria-checked', 'true');
    await check(page, w, info, 'repos-review');

    await integration.getByRole('radio', { name: 'pull request' }).click();
    await expect(integration.getByRole('radio', { name: 'pull request' })).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByText('Runs open a pull request into develop')).toBeVisible();
    const repoCard = page.locator('[data-testid="repo-integration"]').filter({ has: integration });
    await repoCard.getByRole('checkbox', { name: /Sync issues/ }).click();
    await expect(repoCard.getByRole('checkbox', { name: /Sync issues/ })).toBeChecked();
    expect(patches).toEqual([{ integration: 'pull_request' }, { issue_sync: true }]);

    await page.getByRole('button', { name: 'Sync now' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Synced:' })).toContainText(
      'checked 2 pull requests and 1 issue, 1 new comment, 1 task back to ready',
    );
    expect(synced).toBe(1);
    await check(page, w, info, 'repos-review-synced');

    // The task drawer lists the task's pull request and issue.
    await page.goto(`${base()}/projects/shop/board?task=${tasks[1]!.key}`);
    const links2 = page.locator('[data-testid="task-git-links"]');
    await expect(links2.getByRole('link', { name: /#12/ })).toHaveAttribute('href', prUrl);
    await expect(links2.getByRole('link', { name: /#31/ })).toBeVisible();
    await check(page, w, info, 'task-git-links');

    // The run log's merge step links the pull request.
    await page.route(`**/api/v1/runs/${run.id}/log*`, (r) =>
      r.fulfill({
        json: {
          items: [
            {
              seq: 1,
              step: 'merge',
              state: 'ok',
              at: new Date().toISOString(),
              duration_ms: 900,
              source: 'master',
              detail: `vibem/run-01M93CF3RGZ2M4W6X01JDGDBT5 (checkout) pull request #12 opened into develop: ${prUrl}`,
              output: null,
              hint: null,
            },
          ],
          next_cursor: null,
        },
      }),
    );
    await page.goto(`${base()}/projects/shop/runs/${run.id}?tab=log`);
    const merge = page.locator('[data-step="merge"]');
    await expect(merge).toContainText('pull request #12 opened into develop');
    await expect(merge.getByRole('link', { name: prUrl })).toHaveAttribute('href', prUrl);
    await check(page, w, info, 'run-log-pr-opened');
  },
);

// VM-772: the wake step of a workshop chat as a system tool row (what fetching the attached repos brought) and the
// attached repos' real fetch head and time in the workshop's right column. The `run.repos_fetched` events are mocked
// (the seeded workshop has no chat; a seeded one would change the VM-712 screens), the chat is the seeded Shop one.
test(
  'workshop chat: the wake row and the attached repos show what the fetch brought (VM-772)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const shop = await api<Item>(page, '/projects/shop');
    const tv = await api<Item>(page, '/projects/tcl-tv-cleanup');
    const runs = (
      await api<{ items: (Item & { mode: string; started_at: string })[] }>(page, `/runs?project=${shop.id}&limit=50`)
    ).items;
    const chat = runs.find((r) => r.mode === 'chat' && r.status === 'stopped')!;
    expect(chat, 'seeded stopped Shop chat').toBeTruthy();
    // The wake follows the owner's first message (the seeded chat's start time predates its input event).
    const input = (await api<{ items: { ts: string }[] }>(page, `/activity?type=run.input&run=${chat.id}&limit=1`))
      .items[0]!;
    const head = '4f1a2c9' + 'e'.repeat(33);
    const fetchedEvent = (projectId: string, runId: string, ts: string) => ({
      id: '01JEVWAKE0000000000000001',
      seq: 1,
      ts,
      type: 'run.repos_fetched',
      project_id: projectId,
      actor: 'node:01JNODE',
      summary: 'fetched uad (6 new commits)',
      run_id: runId,
      data: {
        workshop: true,
        repos: [
          { repo: 'uad', branch: 'main', before: 'a'.repeat(40), after: head, new_commits: 6 },
          { repo: 'scripts-довгий-репозиторій', branch: 'main', before: head, after: head, new_commits: 0 },
        ],
      },
    });
    await page.route('**/api/v1/activity?*', (r) => {
      const q = new URL(r.request().url()).searchParams;
      if (q.get('type') !== 'run.repos_fetched') return r.fallback();
      const item = q.get('run')
        ? fetchedEvent(shop.id, chat.id, new Date(Date.parse(input.ts) + 500).toISOString())
        : fetchedEvent(tv.id, '01JRUNTV00000000000000001', new Date(Date.now() - 25 * 60_000).toISOString());
      return r.fulfill({ json: { items: [item], next_cursor: null } });
    });

    await page.goto(`${base()}/projects/shop/chats/${chat.id}`);
    await settle(page);
    const wake = page.getByRole('button', { name: /wake/ }).filter({ hasText: 'workspace restored' }).first();
    await expect(wake).toBeVisible();
    await expect(wake).toContainText('fetched uad (main → 4f1a2c9, 6 new commits)');
    await check(page, w, info, 'workshop-wake-row');
    await wake.click();
    await expect(page.getByText('aaaaaaa..4f1a2c9')).toBeVisible();

    await page.goto(`${base()}/projects/tcl-tv-cleanup`);
    await settle(page);
    const repo = page.getByLabel('Repo uad');
    await expect(repo.locator('[data-testid="repo-fetch"]')).toContainText(/main\s*→ 4f1a2c9/);
    await expect(repo).toContainText('fetched 25 min ago');
    await expect(repo).toContainText('6 new');
    await check(page, w, info, 'workshop-attached-fetched');
  },
);

test(
  'global schedule runs the live smoke tests; project schedules do not offer it (VM-822)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const tag = info.project.name.replace(/\W+/g, '-');
    const name = `Nightly live smoke ${tag}`;
    await page.goto(`${base()}/settings?section=automations`);
    await settle(page);
    const schedules = page.getByRole('region', { name: 'Schedules' });
    await schedules.getByRole('button', { name: 'Add schedule' }).click();
    const dialog = page.getByRole('dialog', { name: 'New schedule' });
    await expect(dialog).toBeVisible();
    await dialog.getByRole('textbox', { name: 'Name' }).fill(name);
    await dialog.getByRole('combobox', { name: 'Then' }).selectOption('integration_smoke');
    await expect(dialog).toContainText('test-account tokens stored as SMOKE_* secrets');
    await expect(dialog).not.toContainText('schedule.fired only');
    await check(page, w, info, 'schedule-live-smoke-dialog');
    await dialog.getByRole('button', { name: 'Add schedule' }).click();
    await expect(dialog).toBeHidden();
    const row = schedules.getByRole('listitem').filter({ hasText: name });
    await expect(row).toContainText('live smoke of every cloud provider');
    // Run now: the master checks every provider; the seeded master has no SMOKE_* tokens, so all are skipped and one
    // owner check lists them.
    await row.getByRole('button', { name: `Run ${name} now` }).click();
    await expect
      .poll(async () => {
        const items = await api<{ items: { dedup_key: string | null; title: string }[] }>(
          page,
          '/inbox?filter[status]=open&filter[type]=owner_task&limit=200',
        );
        return items.items.find((i) => i.dedup_key === 'live-smoke:tokens')?.title ?? null;
      })
      .toMatch(/^Live smoke: \d+ providers need test-account tokens$/);
    await check(page, w, info, 'schedule-live-smoke-row');
    // Clean up (other screens list global schedules).
    await row.getByRole('button', { name: `Delete ${name}` }).click();
    await page
      .getByRole('dialog')
      .getByRole('button', { name: /^Delete/ })
      .click();
    await expect(row).toHaveCount(0);
    // A project schedule cannot pick it: the tokens are global.
    await page.goto(`${base()}/projects/shop/automations`);
    await settle(page);
    await page.getByRole('region', { name: 'Schedules' }).getByRole('button', { name: 'Add schedule' }).click();
    const projectDialog = page.getByRole('dialog', { name: 'New schedule' });
    await expect(
      projectDialog.getByRole('combobox', { name: 'Then' }).locator('option[value="integration_smoke"]'),
    ).toHaveCount(0);
    await projectDialog.getByRole('button', { name: 'Cancel' }).click();
    expect(w.problems).toEqual([]);
  },
);
