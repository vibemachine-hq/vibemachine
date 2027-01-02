/** Split from screens.spec.ts (VM-1428): the project area. */
import { expect, loadMs, test, type Page } from './fixtures.js';
import { join } from 'node:path';
import { zip } from '../packages/master/test/folder-archives.js';
import { fakeCi, FakeIntegrationAdapter, fakeReviews } from '../packages/shared/src/testing/index.js';
import { watch, openProjectStatus, settle, check, api, SHOTS, base, type Item } from './helpers.js';

/** A former test as one step of its flow; the routes it played back end with it (VM-1436). */
async function step(page: Page, title: string, body: () => Promise<void>): Promise<void> {
  await test.step(title, body);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
}

/** A repo `shop` on a host that answers its operations from `adapter`: the seeded shop has no repo and no such provider. */
async function playHost(page: Page, adapter: FakeIntegrationAdapter, over: object = {}): Promise<void> {
  await page.route('**/api/v1/projects/*/repos?*', (route) =>
    route.fulfill({
      json: {
        items: [
          {
            id: '01JZZZZZZZZZZZZZZZZZZZZZZZ',
            version: 1,
            project_id: '01JZZZZZZZZZZZZZZZZZZZZZZY',
            name: 'shop',
            role: 'workspace',
            remote: 'https://hub.example.com/acme/shop.git',
            ...over,
            path: '.',
            default_branch: 'main',
            merge_to: 'main',
            readonly: false,
            push_allow: ['origin'],
            push_deny: [],
            agent_branch_pattern: 'vibem/run-{run}',
            integration: 'direct',
            issue_sync: false,
            credential: null,
            mirrors: [],
          },
        ],
      },
    }),
  );
  await page.route('**/api/v1/integrations/repo_host/ops?*', (route) =>
    route.fulfill({ json: { items: adapter.ops.map((o) => ({ ...o, allowed: true })) } }),
  );
  await page.route('**/api/v1/integrations/repo_host/ops/*', async (route) => {
    const name = new URL(route.request().url()).pathname.split('/').at(-1)!;
    const { args } = route.request().postDataJSON() as { args: Record<string, string | number | boolean> };
    const op = adapter.ops.find((o) => o.name === name)!;
    const result = await op.run({ auth: { secret: null } } as never, args, { repo: 'shop' });
    await route.fulfill({ json: { integration: 'hub', op: name, untrusted: true, result, ms: 1 } });
  });
}

test('repos: mirrors, remotes, pull requests and workbench files', async ({ page }, info) => {
  test.setTimeout(240_000);
  await step(
    page,
    'repos mirrors managed on the page: add, edit, auto, private, push now, remove; project settings gates as checkboxes (VM-870, VM-1365)',
    async () => {
      // Many steps (VM-870 + the private mirror of VM-1365): ~28 s alone, over the default budget under load.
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
        // Settings › Repos & Git (VM-1446): repo rows open in place; `?repo=` opens this one (kept across reloads).
        const reposPage = `${base()}/projects/shop/settings?section=repos&repo=${repo}`;
        await page.goto(reposPage);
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
        await expect(row.getByRole('switch', { name: `Auto push to ${mirror}` })).toHaveAttribute(
          'aria-checked',
          'true',
        );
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
        // One theme since VM-1436: the screen sweeps render both.
        {
          const theme = 'light';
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
        await expect(gates.locator('[data-provenance]')).toHaveCount(0);
        await check(page, w, info, 'vm870-settings-gates-light');
        await page
          .locator('[data-setting="gates"]')
          .screenshot({ path: join(SHOTS, info.project.name, 'vm870-gates-row-light.png') });
        const pushPublic = gates.getByRole('checkbox', { name: /Push to public remotes/ });
        await expect(pushPublic).toBeChecked();
        await pushPublic.uncheck();
        await gates.getByLabel('Add a custom value to Gated actions').fill('send_email');
        // Not added with its button: Save takes the typed entry along (VM-2714).
        await page.getByTestId('save-bar').getByRole('button', { name: 'Save' }).click();
        await expect(page.getByTestId('save-bar')).toHaveCount(0);
        expect(await gatesOf()).toEqual(['publish', 'delete_data', 'hardware_write', 'send_email']);
        await expect(gates.getByText('this project', { exact: true }).first()).toBeVisible();
        await page.evaluate(() => localStorage.setItem('vm-theme', 'dark'));
        await page.reload();
        await settle(page);
        await check(page, w, info, 'vm870-settings-gates-dark');
        await page
          .locator('[data-setting="gates"]')
          .screenshot({ path: join(SHOTS, info.project.name, 'vm870-gates-row-dark.png') });
        // Without push_public the repo's mirrors show no approval note.
        await page.goto(reposPage);
        await settle(page);
        await expect(card).toBeVisible();
        await expect(page.getByTestId('mirror-gate-note')).toHaveCount(0);
      } finally {
        await page.evaluate(() => localStorage.removeItem('vm-theme')).catch(() => undefined);
        await page.request.delete(`${base()}/api/v1/projects/shop/repos/${repo}?delete_secret=true`);
        await page.request.patch(`${base()}/api/v1/projects/shop/config`, { data: { gates: null } });
        await page.request.delete(`${base()}/api/v1/secrets/${secret}`);
      }
    },
  );

  await step(page, 'repos: the push rules of a repo are edited and kept (VM-2831)', async () => {
    const w = watch(page);
    const repo = `ruled-${info.project.name}`;
    const created = await page.request.post(`${base()}/api/v1/projects/shop/repos`, {
      data: { name: repo, remote: `https://git.example.test/team/${repo}.git` },
    });
    expect(created.ok(), await created.text()).toBe(true);
    try {
      await page.goto(`${base()}/projects/shop/settings?section=repos`);
      await settle(page);
      const dialog = page.getByRole('dialog');
      await page.getByRole('button', { name: `Edit ${repo}` }).click();
      await dialog.getByLabel('Example branch').fill('main');
      await expect(dialog.getByRole('status')).toContainText('No. Runs push only their own branch');
      // A branch is no remote: refused at the field, nothing to save.
      await dialog.getByLabel('Denied remotes').fill('release/*');
      await expect(dialog.getByRole('alert')).toContainText('not branches');
      await expect(dialog.getByRole('button', { name: 'Save' })).toBeDisabled();
      await dialog.getByLabel('Denied remotes').fill('');
      await dialog.getByLabel('Allowed remotes').fill('origin');
      await expect(dialog.getByRole('status')).toContainText('The git server decides');
      await check(page, w, info, 'vm2831-push-rules');
      await dialog.getByRole('button', { name: 'Save' }).click();
      await expect(dialog).toHaveCount(0);
      await page.reload();
      await settle(page);
      await page.getByRole('button', { name: `Edit ${repo}` }).click();
      await expect(dialog.getByLabel('Allowed remotes')).toHaveValue('origin');
    } finally {
      await page.request.delete(`${base()}/api/v1/projects/shop/repos/${repo}`);
    }
  });

  await step(page, 'repos: the check of a move names a repo the new provider does not host (VM-2832)', async () => {
    const w = watch(page);
    // Played back: the seed has no second provider with repos.
    const provider = {
      kind: 'gitea',
      name: 'office',
      url: 'https://git.example.test',
      owner: 'team',
      is_default: false,
    };
    await page.route('**/api/v1/git/providers*', async (route) => {
      const res = await route.fetch();
      const list = (await res.json()) as { items: object[] };
      await route.fulfill({
        response: res,
        json: { ...list, items: [...list.items, { ...list.items[0], ...provider }] },
      });
    });
    // Connect sends the address the repo already has (VM-3021).
    let connected = false;
    await page.route('**/api/v1/projects/*/repos/*', (route) => {
      const remote = 'https://git.example.test/team/shop-lib.git';
      if (route.request().method() === 'PATCH') {
        expect(route.request().postDataJSON()).toEqual({ remote });
        connected = true;
      }
      return route.fulfill({ json: { id: '01JZZZZZZZZZZZZZZZZZZZZZZZ', name: 'shop-lib', version: 1, remote } });
    });
    await page.route('**/api/v1/projects/*/git-provider', (route) => {
      expect(route.request().postDataJSON()).toEqual({ provider: 'office', dry_run: true });
      const repo = (name: string, hosted: boolean) => ({
        name,
        remote: `https://git.example.test/team/${name}.git`,
        hosted,
        provider_access_before: true,
        provider_access: hosted,
      });
      const lib = { ...repo('shop-lib', true), provider_access_before: false, provider_access: connected };
      return route.fulfill({
        json: {
          dry_run: true,
          from: 'builtin',
          to: 'office',
          repos: [repo('shop', true), repo('shop-infra', false), { ...lib, remote_trusted: connected }],
          blocking: ['shop-infra'],
          links_removed: 0,
          project: {},
        },
      });
    });
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 860 });
      await page.goto(`${base()}/projects/shop/settings?section=repos`);
      await settle(page);
      await page.getByRole('button', { name: 'Move to another provider…' }).click();
      const dialog = page.getByRole('dialog', { name: /to another provider$/ });
      await dialog.getByLabel('New provider').selectOption('office');
      await dialog.getByRole('button', { name: 'Check', exact: true }).click();
      await expect(dialog.getByRole('alert')).toContainText('shop-infra is not on office');
      await expect(dialog.getByRole('button', { name: 'Move project' })).toHaveCount(0);
      const connect = dialog.getByRole('button', { name: 'Connect shop-lib' });
      await expect(connect).toBeVisible();
      await check(page, w, info, `vm2832-move-check-${width}`);
      await connect.click();
      await expect(connect).toHaveCount(0);
      await expect(dialog.getByRole('alert')).toContainText('shop-infra is not on office');
      connected = false;
    }
    await page.unroute('**/api/v1/git/providers*');
    await page.unroute('**/api/v1/projects/*/git-provider');
    await page.unroute('**/api/v1/projects/*/repos/*');
    await page.setViewportSize({ width: 1280, height: 860 });
  });
  await step(page, 'repos: the CI card lists a failed run and opens its log at the first error (VM-2838)', async () => {
    const w = watch(page);
    const adapter = new FakeIntegrationAdapter().withCi(fakeCi());
    await playHost(page, adapter);
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 860 });
      await page.goto(`${base()}/projects/shop/settings?section=repos`);
      await settle(page);
      const card = page.getByRole('group', { name: 'CI of shop' });
      await card.getByRole('button', { name: /Cart: <i>tax<\/i>.*failure/ }).click();
      await card.getByRole('button', { name: 'Show the log of test' }).click();
      const log = card.getByRole('log', { name: 'Log of test' });
      await expect(log.getByText('FAIL src/cart.test.ts > <b>total</b> adds the tax')).toBeInViewport();
      await expect(card.getByRole('button', { name: 'Download the log of test' })).toBeVisible();
      await check(page, w, info, `vm2838-ci-log-${width}`);
    }
    await page.setViewportSize({ width: 1280, height: 860 });
  });
  await step(page, 'repos: the reviews switch to All and open a pull request of the team (VM-2839)', async () => {
    const w = watch(page);
    const adapter = new FakeIntegrationAdapter().withReviews(fakeReviews());
    await playHost(page, adapter);
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 860 });
      await page.goto(`${base()}/projects/shop/settings?section=repos&repo=shop`);
      await settle(page);
      await expect(page.getByTestId('blocking-rule')).toContainText('Reviewed main');
      await page.getByRole('radiogroup', { name: 'Which pull requests and issues' }).getByText('All').click();
      const list = page.getByRole('group', { name: 'All pull requests of shop' });
      await list.getByRole('button', { name: /#72 Cart: <b>round<\/b> the tax per line/ }).click();
      await expect(list.getByText('Does it cover <i>refunds</i>?')).toBeVisible();
      await expect(list.getByRole('region', { name: 'Checks' }).getByText('1 failed')).toBeVisible();
      await expect(list.getByRole('button', { name: 'Make a task of it…' })).toBeVisible();
      await check(page, w, info, `vm2839-review-all-${width}`);
    }
    await page.setViewportSize({ width: 1280, height: 860 });
  });
  await step(page, 'repos: the host settings show the difference first, then each result (VM-3192)', async () => {
    const w = watch(page);
    await playHost(page, new FakeIntegrationAdapter(), { provider_access: true });
    const on = (setting: string, value: unknown) => ({ setting, state: 'ok', value, reason: null });
    const settings = [
      on('description', 'A shop'),
      on('visibility', 'private'),
      on('wiki', true),
      on('variables', { REGION: 'eu' }),
      on('secrets', ['DEPLOY_KEY']),
      { setting: 'discussions', state: 'unsupported', value: null, reason: 'this host has none' },
    ];
    const sent: { dry_run: boolean; settings: Record<string, unknown> }[] = [];
    await page.route('**/api/v1/projects/*/repos/*/settings', (route) => {
      const head = { repo: 'shop', provider: 'github', remote_name: 'shop' };
      if (route.request().method() !== 'PATCH') return route.fulfill({ json: { ...head, settings } });
      const body = route.request().postDataJSON() as (typeof sent)[number];
      sent.push(body);
      const item = (setting: string, name: string | null, from: unknown, to: unknown) => {
        const refused = !body.dry_run && setting === 'wiki';
        return {
          setting,
          name,
          from,
          to,
          outcome: body.dry_run ? 'would_change' : refused ? 'refused' : 'applied',
          reason: refused ? 'the plan does not allow it' : null,
        };
      };
      const { variables, secrets, ...flat } = body.settings as {
        variables?: Record<string, string>;
        secrets?: Record<string, unknown>;
      };
      const items = [
        ...Object.entries(flat).map(([k, to]) => item(k, null, settings.find((s) => s.setting === k)!.value, to)),
        ...Object.entries(variables ?? {}).map(([name, to]) => item('variables', name, 'eu', to)),
        // As the master: never where a secret comes from.
        ...Object.keys(secrets ?? {}).map((name) => item('secrets', name, 'set', 'replaced')),
      ];
      return route.fulfill({ json: { ...head, dry_run: body.dry_run, items } });
    });
    for (const width of [1280, 390]) {
      sent.length = 0;
      await page.setViewportSize({ width, height: 860 });
      await page.goto(`${base()}/projects/shop/settings?section=repos&repo=shop`);
      await settle(page);
      const section = page.getByRole('region', { name: 'Repository settings of shop' });
      await expect(section).toContainText('this host has none');
      await section.getByRole('button', { name: 'Edit settings…' }).click();
      const dialog = page.getByRole('dialog');
      await dialog.getByLabel('Description').fill('The shop');
      await dialog.getByLabel('Wiki').uncheck();
      await dialog.locator('summary', { hasText: 'CI variables' }).click();
      await dialog.getByLabel('Value of REGION').fill('us');
      await dialog.locator('summary', { hasText: 'CI secrets' }).click();
      await dialog.getByLabel('Vault secret for DEPLOY_KEY').selectOption('CLAUDE_SETUP_TOKEN');
      await dialog.getByRole('button', { name: 'Review changes' }).click();
      await expect(dialog.getByRole('list', { name: 'Settings' })).toContainText('The shop');
      const change = {
        description: 'The shop',
        wiki: false,
        variables: { REGION: 'us' },
        secrets: { DEPLOY_KEY: { secret: 'CLAUDE_SETUP_TOKEN' } },
      };
      expect(sent).toEqual([{ dry_run: true, settings: change }]);
      await check(page, w, info, `vm3192-review-${width}`);
      await dialog.getByRole('button', { name: 'Apply', exact: true }).click();
      await expect(dialog.getByText('the plan does not allow it')).toBeVisible();
      expect(sent[1]).toEqual({ dry_run: false, settings: change });
      await check(page, w, info, `vm3192-result-${width}`);
      await dialog.getByRole('button', { name: 'Done' }).click();
    }
    await page.unroute('**/api/v1/projects/*/repos/*/settings');
    await playHost(page, new FakeIntegrationAdapter());
    await page.setViewportSize({ width: 1280, height: 860 });
  });
  await step(page, 'repos: adding an empty remote shows its warning', async () => {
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

  await step(
    page,
    'repos: an ssh remote asks for an SSH key — generate shows the public key, empty warns; Test access runs after save; New project too (VM-2176)',
    async () => {
      const w = watch(page);
      const name = `ssh-${info.project.name}`;
      await page.goto(`${base()}/projects/shop/settings?section=repos`);
      await settle(page);
      await page.getByRole('button', { name: 'Add repo' }).click();
      const dialog = page.getByRole('dialog');
      await dialog.getByLabel('Repo name').fill(name);
      // http(s): the credential field; ssh: the SSH key field at once, with its warning while no key is chosen.
      await dialog.getByLabel('Remote').fill(`https://git.example.invalid/acme/${name}.git`);
      await expect(dialog.getByTestId('ssh-key-field')).toHaveCount(0);
      await dialog.getByLabel('Remote').fill(`git@github.com:acme/${name}.git`);
      const field = dialog.getByTestId('ssh-key-field');
      await expect(field).toBeVisible();
      for (const mode of ['Paste or upload', 'Generate key pair', 'Use existing secret']) {
        await expect(field.getByText(mode, { exact: true })).toBeVisible();
      }
      await expect(dialog.getByTestId('ssh-key-missing')).toContainText('project deploy key');
      await field.getByRole('button', { name: 'Generate', exact: true }).click();
      const pub = dialog.getByTestId('ssh-public-key');
      await expect(pub.getByLabel('Public key', { exact: true })).toHaveValue(/^ssh-ed25519 \S+ /);
      await expect(pub.getByRole('link', { name: 'GitHub deploy keys' })).toHaveAttribute(
        'href',
        `https://github.com/acme/${name}/settings/keys`,
      );
      await expect(dialog.getByTestId('ssh-key-missing')).toHaveCount(0);
      await check(page, w, info, 'vm2176-repo-ssh-key-generated');
      // The repo's remote on an unreachable host: saving binds the key and the access test runs by itself.
      await dialog.getByLabel('Remote').fill(`ssh://git@git.example.invalid/acme/${name}.git`);
      await dialog.getByRole('button', { name: 'Add', exact: true }).click();
      await expect(dialog).toHaveCount(0);
      const access = page.getByTestId('repo-access');
      await expect(access).toBeVisible();
      await expect(access.getByRole('status')).toContainText(/cannot reach|not trusted|failed/i, {
        timeout: loadMs(30_000),
      });
      await check(page, w, info, 'vm2176-repo-test-access');
      // Repo settings: the key is shown as stored; removing it brings the warning back.
      await page.getByRole('button', { name: `Edit ${name}` }).click();
      const edit = page.getByRole('dialog');
      await expect(edit.getByTestId('secret-stored-in')).toContainText('_SSH');
      await edit.getByRole('button', { name: 'Remove key' }).click();
      await expect(edit.getByTestId('ssh-key-missing')).toBeVisible();
      await edit.getByRole('button', { name: 'Cancel' }).click();
      // New project from an existing ssh repository: the same field.
      await page.goto(`${base()}/projects?new=1`);
      const np = page.getByRole('dialog');
      await np.getByText('Existing repository').click();
      await np.getByPlaceholder('https://git.example.com/me/app.git').fill('git@gitlab.com:acme/app.git');
      await expect(np.getByTestId('ssh-key-field')).toBeVisible();
      await expect(np.getByTestId('ssh-key-missing')).toBeVisible();
      await check(page, w, info, 'vm2176-new-project-ssh-key');
      await np.getByRole('button', { name: 'Cancel' }).click();
    },
  );
  await step(
    page,
    'new project: an existing repository is tested before creating; a failure shows the fix and Create anyway (VM-2185)',
    async () => {
      const w = watch(page);
      const name = `remote-${info.project.name}`;
      await page.goto(`${base()}/projects?new=1`);
      const np = page.getByRole('dialog');
      await np.getByLabel('Name').fill(name);
      await np.getByText('Existing repository').click();
      const url = np.getByPlaceholder('https://git.example.com/me/app.git');
      await url.fill(`https://git.example.invalid/acme/${name}.git`);
      await np.getByRole('button', { name: 'Create project' }).click();
      // The master cannot reach the host: the answer and its fix under the URL, the project not created yet.
      const result = np.getByTestId('remote-check');
      await expect(result).toContainText(/cannot reach|failed/i, { timeout: loadMs(30_000) });
      await expect(result).toContainText('Fix:');
      await expect(np.getByRole('button', { name: 'Create anyway' })).toBeVisible();
      await check(page, w, info, 'vm2185-new-project-remote-check');
      // Another URL is not tested yet: the answer goes, the button is Create project again.
      await url.fill(`https://git.example.invalid/acme/${name}-2.git`);
      await expect(result).toHaveCount(0);
      await np.getByRole('button', { name: 'Create project' }).click();
      await np.getByRole('button', { name: 'Create anyway' }).click({ timeout: loadMs(30_000) });
      await expect(page).toHaveURL(new RegExp(`/projects/${name}`));
    },
  );
  await step(
    page,
    'workbench files: binary and too-large files offer Download of the raw file, the hint says so (VM-692)',
    async () => {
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
        await r.fulfill({
          response: res,
          json: { ...body, items: body.items.map((n) => ({ ...n, status: 'ready' })) },
        });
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
      // One theme since VM-1436: the screen sweeps render both.
      {
        const theme = 'light';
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

  await step(
    page,
    'repos: pull request integration, issue sync and the review card; task and run link the PR (VM-775)',
    async () => {
      const w = watch(page);
      const projects = await api<{ items: (Item & { slug?: string })[] }>(page, '/projects?limit=100');
      const shop = projects.items.find((p) => p.slug === 'shop')!;
      const tasks = (await api<{ items: (Item & { key: string })[] }>(page, `/projects/${shop.id}/tasks?limit=3`))
        .items;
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

      // Both repo rows open (VM-1446: the integration sits in a row's details).
      await page.goto(`${base()}/projects/shop/settings?section=repos&repo=theme,${code.name as string}`);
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
      await page.locator('[aria-label="Task details"] details[data-fold="All fields"] > summary').click();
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

  await step(page, 'project header: the work cycle phase in direct mode, none in parallel mode (VM-1787)', async () => {
    // Shop keeps the default workflow.mode direct; the seeded Sync Music project runs in parallel mode.
    const w = watch(page);
    await page.goto(`${base()}/projects/shop/board`);
    await openProjectStatus(page);
    const line = page.getByTestId('project-phase-line');
    await expect(line).toHaveAttribute('data-phase', /^(dev|merge|test|idle)$/);
    await expect(line).toContainText(/^(Dev|Merge|Test) phase( · \d+ (min|h)[^:]* of \d+ h)?: \S|^Idle: \S/);
    await check(page, w, info, 'vm1787-project-phase');
    await page.goto(`${base()}/projects/sync-music/board`);
    await openProjectStatus(page);
    await expect(page.getByTestId('project-scheduler-line').or(page.getByTestId('project-cannot-start'))).toBeVisible();
    await expect(line).toHaveCount(0);
  });

  await step(page, 'project settings: description and definition of done are saved and kept (VM-2819)', async () => {
    const w = watch(page);
    // Runs at 1280 and 390 px (one project each): their own text.
    const text = `Для ${info.project.name}\n同期 every night`;
    await page.goto(`${base()}/projects/sync-music/settings`);
    await settle(page);
    const form = page.getByRole('form', { name: 'Project details' });
    await form.getByRole('textbox', { name: 'Description' }).fill(text);
    await form.getByRole('textbox', { name: 'Definition of done' }).fill(`${text}\ndone`);
    await form.getByRole('button', { name: 'Save details' }).click();
    await expect(form.getByRole('button', { name: 'Save details' })).toBeHidden();
    await page.reload();
    await settle(page);
    await expect(form.getByRole('textbox', { name: 'Description' })).toHaveValue(text);
    await expect(form.getByRole('textbox', { name: 'Definition of done' })).toHaveValue(`${text}\ndone`);
    await check(page, w, info, 'project-details');
  });

  await step(page, 'memory: an entry is marked as replaced by another, links lead both ways (VM-2837)', async () => {
    const w = watch(page);
    // Runs at 1280 and 390 px: entries of their own.
    const add = async (title: string) => {
      const data = { kind: 'note', title: `${title} ${info.project.name}`, body: 'zephyr' };
      const r = await page.request.post(`${base()}/api/v1/projects/sync-music/memory`, { data });
      expect(r.ok(), await r.text()).toBe(true);
      return (await r.json()) as { id: string; title: string };
    };
    const old = await add('Sync every hour');
    const kept = await add('Sync every night');
    await page.goto(`${base()}/projects/sync-music/memory?entry=${kept.id}`);
    await settle(page);
    const entry = page.getByRole('region', { name: 'Entry', exact: true });
    await entry.getByRole('button', { name: 'Replaces…' }).click();
    const dialog = page.getByRole('dialog', { name: 'Replaces…' });
    await dialog.getByRole('searchbox', { name: 'Search entries to replace' }).fill(old.title);
    await dialog.getByRole('checkbox', { name: `Replace ${old.title}` }).check();
    await check(page, w, info, 'memory-replaces');
    await dialog.getByRole('button', { name: 'Replace 1 entry' }).click();
    await expect(dialog).toBeHidden();
    await entry.getByTestId('memory-supersedes').getByRole('button', { name: old.title }).click();
    await expect(entry.getByRole('heading', { name: old.title })).toBeVisible();
    await expect(entry).toContainText(`Replaced by ${kept.title}`);
    await check(page, w, info, 'memory-replaced-by');
    await entry.getByRole('button', { name: kept.title }).click();
    await expect(entry.getByRole('heading', { name: kept.title })).toBeVisible();
    // Notes are not in the default list, so the entry is open by its link only: deleting it closes it (VM-2610).
    await entry.getByRole('button', { name: 'Delete entry' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(page).not.toHaveURL(/entry=/);
    await expect(page.getByText('Entry not found')).toHaveCount(0);
  });
  await step(
    page,
    'project header at 1280 and 390 px: one row, the name only in the top bar; simple mode has no phase line in its details (VM-2198, VM-2756)',
    async () => {
      const w = watch(page);
      const head = page.getByTestId('project-head');
      const setMode = async (mode: 'simple' | 'expert') => {
        const r = await page.request.patch(`${base()}/api/v1/preferences`, { data: { ui_mode: mode } });
        expect(r.ok()).toBe(true);
      };
      try {
        await page.setViewportSize({ width: 1280, height: 860 });
        await page.goto(`${base()}/projects/shop/board`);
        await settle(page);
        // One row under the top bar, which has the name with pencil and pin beside it.
        const top = page.getByRole('banner');
        await expect(top.getByRole('heading', { level: 1, name: 'Shop' })).toBeVisible();
        await expect(top.getByRole('button', { name: 'Rename project' })).toBeVisible();
        await expect(head.getByRole('heading', { name: 'Shop' })).toHaveCount(0);
        await expect(head.getByText('active', { exact: true })).toHaveCount(0);
        expect((await head.boundingBox())!.height, 'one row and the tabs').toBeLessThanOrEqual(110);
        // Expert (the e2e master's mode): the direct-mode phase line in the details.
        await openProjectStatus(page);
        await expect(page.getByTestId('project-phase-line')).toBeVisible();

        await setMode('simple');
        await page.reload();
        await settle(page);
        await expect(head.getByText('active', { exact: true })).toHaveCount(0);
        await openProjectStatus(page);
        await expect(page.getByTestId('project-phase-line')).toHaveCount(0);
        await check(page, w, info, 'vm2198-simple-header-1280');

        // Phones: the status strip has no phase item.
        await page.setViewportSize({ width: 390, height: 844 });
        await page.reload();
        await settle(page);
        const strip = page.getByTestId('status-strip');
        if (await strip.count()) await expect(strip).not.toContainText(/\b(dev|merge|test) phase\b/i);
        await check(page, w, info, 'vm2198-simple-header-390');
      } finally {
        await setMode('expert');
        await page.setViewportSize({ width: 1280, height: 860 });
      }
    },
  );
});

test('gallery: filter, open and compare pictures', { tag: '@both' }, async ({ page }, info) => {
  const w = watch(page);
  await page.goto(`${base()}/projects/sync-music/gallery`);
  const tiles = page.getByRole('list', { name: 'Gallery' }).getByRole('listitem');
  await expect(tiles.first()).toBeVisible();
  await page.getByRole('searchbox', { name: 'Name', exact: true }).fill('LIBRARY-1280');
  await expect(tiles).toHaveCount(2);
  await tiles
    .first()
    .getByRole('button', { name: /^View / })
    .click();
  await expect(page.getByRole('dialog', { name: 'Image library-1280.png' })).toBeVisible();
  await page.keyboard.press('Escape');
  for (const i of [0, 1])
    await tiles
      .nth(i)
      .getByRole('button', { name: /^Compare / })
      .click();
  await page.getByRole('region', { name: 'Compare' }).getByRole('button', { name: 'Compare', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Compare pictures' });
  await expect(dialog.getByRole('img')).toHaveCount(2);
  await dialog.getByRole('radio', { name: 'Slider' }).click();
  await dialog.getByRole('slider').press('Home');
  await expect(dialog.getByRole('slider')).toHaveAttribute('aria-valuenow', '0');
  await check(page, w, info, 'gallery-compare');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await tiles.first().getByRole('link', { name: /run/ }).click();
  await expect(page).toHaveURL(/\/runs\/\w+\?tab=artifacts/);
});

test('workshop: automations and schedules', async ({ page }, info) => {
  test.setTimeout(180_000);
  await step(page, 'automations: a webhook signing secret is pasted into the vault, never echoed (VM-82)', async () => {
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
    await expect(dialog.getByRole('combobox', { name: 'When', exact: true })).toHaveValue('run.ended');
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
  });

  await step(page, 'interaction: run a runbook asks for its inputs (task 331)', async () => {
    const w = watch(page);
    await page.goto(`${base()}/projects/tcl-tv-cleanup/runbooks`);
    await settle(page);
    await page
      .getByRole('listitem', { name: 'Runbook Re-apply debloat' })
      .getByRole('button', { name: 'Run Re-apply debloat now' })
      .click();
    const dialog = page.getByRole('dialog');
    // What is missing shows after the first try (VM-2768).
    await expect(dialog.getByText('Fill ip.')).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Run now' }).click();
    await expect(dialog.getByText('Fill ip.')).toBeVisible();
    await dialog.getByLabel('Input ip').fill('10.0.1.61');
    await expect(dialog.getByText('Fill ip.')).toHaveCount(0);
    await check(page, w, info, 'runbook-run-dialog');
  });

  await step(
    page,
    'workshop pages show no scheduler banner; product pages and the dashboard keep it (VM-707)',
    async () => {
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

  await step(
    page,
    'workshop runbooks: one row each, the policy switch only with a schedule or trigger (VM-429, VM-1445)',
    async () => {
      const w = watch(page);
      // One theme since VM-1436: the screen sweeps render both.
      {
        const theme = 'light';
        await page.goto(`${base()}/projects/tcl-tv-cleanup/runbooks`);
        await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
        await page.reload();
        await settle(page);
        // VM-1445: AutomationRow rows (listitems); Edit/Schedule/Delete in the row's ⋮ menu.
        const debloat = page.getByRole('listitem', { name: 'Runbook Re-apply debloat' });
        const firmware = page.getByRole('listitem', { name: 'Runbook Firmware check' });
        await expect(firmware).toContainText('on demand only');
        await expect(firmware.getByRole('radiogroup')).toHaveCount(0);
        await expect(firmware).not.toContainText('When scheduled');
        await expect(debloat).toContainText('When scheduled');
        // A device trigger (VM-31): shown on the row, and its runs follow the ask | auto switch.
        const reconnect = page.getByRole('listitem', { name: 'Runbook Check ads after reconnect' });
        await expect(reconnect).toContainText('when TCL TV comes online');
        await expect(reconnect).toContainText('When triggered');
        await expect(reconnect.getByRole('radiogroup')).toBeVisible();
        if (theme === 'light') {
          await reconnect.getByRole('button', { name: 'Check ads after reconnect: edit, schedule, delete' }).click();
          await reconnect.getByRole('menuitem', { name: 'Edit Check ads after reconnect' }).click();
          const dialog = page.getByRole('dialog');
          const device = dialog.getByRole('textbox', { name: /Run when this device comes online/ });
          await expect(device).toHaveValue('TCL TV');
          // A required input with a trigger: nobody could give its value.
          await dialog.getByRole('button', { name: 'Input' }).click();
          await dialog.getByRole('textbox', { name: 'Input 1 name' }).fill('ip');
          // Named after the first try, the dialog stays open (VM-2768).
          await dialog.getByRole('button', { name: 'Save' }).click();
          await expect(dialog).toContainText('A device trigger needs a default for every input (ip).');
          await settle(page);
          await check(page, w, info, 'workshop-runbook-trigger-dialog');
          await dialog.getByRole('button', { name: 'Cancel' }).click();
        }
        await check(page, w, info, `workshop-runbooks-${theme}`);
      }
      // A product's empty Runbooks section (Automation tab, VM-1445) uses product copy (the example of the TV workshop
      // belongs there only).
      await page.goto(`${base()}/projects/shop/runbooks`);
      await settle(page);
      const empty = page.getByRole('region', { name: 'Runbooks', exact: true });
      await expect(empty).toContainText('No runbooks yet.');
      await expect(empty).toContainText('Ask the controller');
      await expect(empty).not.toContainText(/TV|in a chat/);
    },
  );

  await step(
    page,
    'workshop chat: the wake row and the attached repos show what the fetch brought (VM-772)',
    async () => {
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

  await step(
    page,
    'workshop overview in simple mode at 1280 and 390 px: no repo URL or fetch line; Promote, runbook switch, last run and summaries on demand; expert keeps them (VM-2204)',
    async () => {
      const w = watch(page);
      const setMode = async (mode: 'simple' | 'expert') => {
        const r = await page.request.patch(`${base()}/api/v1/preferences`, { data: { ui_mode: mode } });
        expect(r.ok(), `PATCH /preferences ${mode}`).toBe(true);
      };
      const side = page.getByRole('complementary', { name: 'Workshop' });
      const repo = side.getByLabel('Repo uad');
      const reconnect = side.getByRole('listitem', { name: 'Runbook Check ads after reconnect' });
      const summaries = page.getByRole('region', { name: 'Memory · chat summaries' });
      const SUMMARY = 'the ads are back after the update';
      try {
        for (const [width, height] of [
          [1280, 860],
          [390, 844],
        ] as const) {
          await page.setViewportSize({ width, height });
          for (const mode of ['simple', 'expert'] as const) {
            await setMode(mode);
            await page.goto(`${base()}/projects/tcl-tv-cleanup`);
            await settle(page);
            await expect(repo).toBeVisible();
            await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeVisible();
            if (mode === 'simple') {
              await expect(repo).toContainText('tools/uad');
              await expect(repo).toContainText('read-only');
              await expect(repo).not.toContainText('github.com');
              await expect(repo.getByTestId('repo-fetch')).toHaveCount(0);
              // The ask-first / auto switch and the last run live on the Runbooks page (Manage).
              await expect(reconnect.getByRole('radiogroup')).toHaveCount(0);
              await expect(side.getByRole('listitem', { name: /^Runbook / }).first()).not.toContainText('last run');
              await expect(side.getByRole('link', { name: 'Manage' }).first()).toBeVisible();
              // No git wording under the box: it is the Send tooltip.
              await expect(page.locator('#main')).not.toContainText('files auto-committed');
              await expect(page.getByRole('button', { name: 'Send', exact: true })).toHaveAttribute(
                'title',
                /Your files are saved after every reply/,
              );
              // The summaries repeat the "Where we left off" strip: one click away.
              expect(await summaries.innerText()).not.toContain(SUMMARY);
              await summaries.getByText('Show the recent summaries').click();
              await expect(summaries.getByText(SUMMARY)).toBeVisible();
              if (width === 1280) {
                const head = page.getByTestId('project-head');
                await expect(head.getByText('asleep', { exact: true })).toBeVisible();
                await expect(head.getByRole('button', { name: 'Promote to product…' })).toHaveCount(0);
                await head.getByRole('button', { name: 'More actions' }).click();
                await expect(head.getByRole('menuitem', { name: 'Turn into a software project…' })).toBeVisible();
                await check(page, w, info, `vm2204-workshop-simple-menu-${width}`);
                // A click beside it closes it (VM-2713).
                await page.locator('#main').click({ position: { x: 4, y: 4 } });
                await expect(head.getByRole('menu')).toHaveCount(0);
              }
            } else {
              if (width === 1280) {
                const head = page.getByTestId('project-head');
                await expect(head.getByText('dormant', { exact: true })).toBeVisible();
                await expect(head.getByRole('button', { name: 'Promote to product…' })).toBeVisible();
                await expect(head.getByRole('button', { name: 'More actions' })).toHaveCount(0);
              }
              await expect(repo).toContainText('github.com/');
              await expect(repo.getByTestId('repo-fetch')).toBeVisible();
              await expect(reconnect.getByRole('radiogroup')).toBeVisible();
              // No last run line until it ran; Send is the only main button (VM-2763).
              await expect(side).not.toContainText('last run');
              await expect(side.getByRole('button', { name: 'Run Firmware check now' })).not.toHaveClass(/bg-ac/);
              await expect(page.locator('#main')).toContainText('files auto-committed after each turn');
              await expect(summaries.getByText(SUMMARY)).toBeVisible();
              await expect(summaries.locator('details[data-on-demand]')).toHaveCount(0);
            }
            await check(page, w, info, `vm2204-workshop-${mode}-${width}`);
          }
        }
      } finally {
        await setMode('expert');
        await page.setViewportSize({ width: 1280, height: 860 });
      }
    },
  );

  await step(
    page,
    'global schedule runs the live smoke tests; project schedules do not offer it (VM-822)',
    async () => {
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
      await row.getByRole('button', { name: `${name}: edit, delete` }).click();
      await row.getByRole('menuitem', { name: `Delete ${name}` }).click();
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

  await step(page, 'New: a zip is checked, imported and opens as a workshop (VM-2834)', async () => {
    const w = watch(page);
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 860 });
      await page.goto(`${base()}/projects`);
      await settle(page);
      await page.getByRole('button', { name: /^New/ }).first().click();
      await page.getByRole('menuitem', { name: /^Import a folder/ }).click();
      const dialog = page.getByRole('dialog', { name: 'Import a folder' });
      await expect(dialog.getByRole('button', { name: 'Choose a folder' })).toBeVisible({ visible: width > 768 });
      await dialog.getByLabel('Archive file').setInputFiles({
        name: 'tv.zip',
        mimeType: 'application/zip',
        buffer: zip([
          { path: 'TV/README.md', data: '# TV' },
          { path: 'TV/.env', data: 'TOKEN=x' },
        ]),
      });
      const preview = dialog.getByTestId('folder-preview');
      await expect(preview).toContainText('1 file, 4 B will be imported.');
      await expect(preview.getByRole('listitem')).toHaveText(['.envlooks like a secret']);
      await expect(dialog.getByLabel('Name')).toHaveValue('TV');
      await check(page, w, info, `import-folder-${width}`);
      const slug = `imported-folder-${width}`;
      await dialog.getByLabel('Name').fill(`Imported folder ${width}`);
      // VM-3092: a failure names its cause: no request (the click was lost), no answer, a refusal, or no navigation.
      const isImport = (url: string) => url.includes('/projects/import-folder?') && !url.includes('dry_run=');
      const [, answer] = await Promise.all([
        page.waitForRequest((r) => isImport(r.url())),
        page.waitForResponse((r) => isImport(r.url())),
        dialog.getByRole('button', { name: 'Import', exact: true }).click(),
      ]);
      if (!answer.ok()) throw new Error(`the import answered ${answer.status()}: ${await answer.text()}`);
      await expect(page).toHaveURL(new RegExp(`/projects/${slug}`));
      await settle(page);
      await expect(page.getByText(`Imported folder ${width}`).first()).toBeVisible();
      // The other tests of this worker count the seeded projects.
      await page.goto(`${base()}/projects`);
      const gone = await page.request.delete(`${base()}/api/v1/projects/${slug}`, { data: { confirm: slug } });
      expect(gone.ok()).toBe(true);
    }
    expect(w.problems).toEqual([]);
  });
});

// VM-69: adding a repo whose remote is empty shows the master's warnings until dismissed; the form never autofills
// the default branch. The answer is mocked (the seeded master cannot reach a real remote).

// VM-117: runs that cannot start for a reason the owner must fix show a banner under the project header.

// VM-411: the master refuses to remove the workspace repo, so its card offers no Remove; other repos keep theirs.

// VM-775 (SPEC §17.13): the Repos tab's integration controls and review card, the task drawer's pull request and the
// run log's merge step. The seeded master's provider is the built-in server (no pull requests): the provider, repos,
// links, comments and the sync are mocked on a Gitea; tasks and the run are the seeded shop's.

// VM-772: the wake step of a workshop chat as a system tool row (what fetching the attached repos brought) and the
// attached repos' real fetch head and time in the workshop's right column. The `run.repos_fetched` events are mocked
// (the seeded workshop has no chat; a seeded one would change the VM-712 screens), the chat is the seeded Shop one.
