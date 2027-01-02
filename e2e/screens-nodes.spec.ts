/**
 * The nodes area (split from screens.spec.ts, VM-1428): one test per user flow, its former checks as steps (VM-1432).
 * Desktop only: the nodes and node detail screens at both widths are the screen sweep's (helpers STATIC list).
 */
import { expect, loadMs, test, type Page, type Route } from './fixtures.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { NODE_RUN_MODES } from '../packages/shared/src/schemas/node-settings-meta.js';
import { watch, settle, check, api, LIVE_SHOP_RUN, SHOTS, base, type Item, freshNode } from './helpers.js';

/** One step of a flow: the routes it stubs end with it, so the next step sees the master's own answers. */
async function step(page: Page, title: string, body: () => Promise<void>): Promise<void> {
  await test.step(title, body);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
}

test('nodes: add a machine, provision it and remove one being added', { tag: '@smoke' }, async ({ page }, info) => {
  test.setTimeout(180_000);
  const w = watch(page);
  await step(page, 'add node: keyboard focus stays in the dialog and returns to the opener (VM-2052)', async () => {
    await page.goto(`${base()}/nodes`);
    await settle(page);
    const opener = page.getByRole('button', { name: 'Add node' });
    await opener.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    const inDialog = () => dialog.evaluate((d) => d.contains(document.activeElement));
    expect(await inDialog()).toBe(true);
    for (let i = 0; i < 12; i++) {
      await page.keyboard.press(i % 4 === 3 ? 'Shift+Tab' : 'Tab');
      expect(await inDialog(), `Tab ${i + 1} left the dialog`).toBe(true);
    }
    // The page behind is inert while the dialog is open.
    expect(await page.locator('[inert]').count()).toBeGreaterThan(0);
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(opener).toBeFocused();
    expect(await page.locator('[inert]').count()).toBe(0);
  });
  await step(page, 'add node: bootstrap line, the machine shows up, manual join command (task 422)', async () => {
    await page.goto(`${base()}/nodes`);
    await settle(page);
    await page.getByRole('button', { name: 'Add node' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('radio', { name: 'Autonomous (recommended)' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await expect(dialog.getByText('Virtualisation (VT-x / AMD-V)', { exact: false })).toBeVisible();
    await check(page, w, info, 'add-node');
    // Task 522: the name placeholder is not cut at any width.
    const input = dialog.getByLabel('Machine name');
    expect(await input.evaluate((el: HTMLInputElement) => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(await input.evaluate((el: HTMLInputElement) => el.getBoundingClientRect().width)).toBeGreaterThan(150);
    const name = `nuc ${info.project.name}`;
    await dialog.getByLabel('Machine name').fill(name);
    await dialog.getByRole('button', { name: 'Create bootstrap line' }).click();
    const line = dialog.getByLabel('bootstrap line', { exact: true });
    await expect(line).toContainText('| sudo sh');
    const text = (await line.innerText()).trim();
    expect(text).toMatch(/^curl -fsSL http:\/\/\S+:\d+\/bootstrap\/\S+ \| sudo sh$/);
    // Opened over loopback (VM-201): the master picks another address when it knows one, and says so either way.
    await expect(dialog.getByText(/You reached the master over loopback|Only a loopback address/)).toBeVisible();
    await expect(dialog.getByText('Waiting for the machine to run the line…')).toBeVisible();
    // The machine runs the line: its probe registers with the token (it never connects here, so it shows offline).
    const token = /\/bootstrap\/(\S+) /.exec(text)![1]!;
    const reg = await page.request.post(`${base()}/api/v1/probes/register`, {
      data: { token, hello: { proto: 1, version: '0.4.0', hostname: 'nuc', arch: 'amd64', os: 'Debian GNU/Linux 12' } },
    });
    expect(reg.status()).toBe(201);
    await expect(dialog.getByText(name, { exact: true })).toBeVisible({ timeout: loadMs(10_000) });
    await expect(dialog.getByRole('button', { name: 'Start provisioning' })).toBeDisabled();
    await check(page, w, info, 'add-node-machine');
    // Manual: a join token and the Docker command.
    await dialog.getByRole('radio', { name: 'Manual' }).click();
    await dialog.getByRole('button', { name: 'Create join token' }).click();
    const cmd = dialog.getByLabel('join command', { exact: true });
    await expect(cmd).toContainText('docker compose -p vibem-node --profile node up -d --build');
    await expect(cmd).toContainText('VIBEM_JOIN_TOKEN=');
    // VM-408: opened over loopback, the command uses an address the master picked, or says the loopback one cannot work.
    const url = /VIBEM_MASTER_URL=(\S+)/.exec(await cmd.innerText())![1]!;
    const loopback = /^https?:\/\/(localhost|127\.|\[::1\])/.test(url);
    // The bootstrap line's note is still there, hidden with its method.
    if (new URL(base()).hostname === '127.0.0.1' || loopback)
      await expect(
        dialog.getByText(/You reached the master over loopback|Only a loopback address/).filter({ visible: true }),
      ).toBeVisible();
    await check(page, w, info, 'add-node-manual');
    // The one-time command survives a look at the other method (VM-2569).
    await dialog.getByRole('radio', { name: /^Autonomous/ }).click();
    await expect(cmd).toBeHidden();
    await dialog.getByRole('radio', { name: 'Manual' }).click();
    await expect(cmd).toBeVisible();
    await dialog.getByRole('button', { name: 'Close', exact: true }).last().click();
    await expect(dialog).toHaveCount(0);
  });
  await step(page, 'add node: a join line that is valid for 1 hour, at 1280 and 390 px (VM-2830)', async () => {
    const viewport = page.viewportSize()!;
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(`${base()}/nodes`);
      await settle(page);
      await page.getByRole('button', { name: 'Add node' }).click();
      const dialog = page.getByRole('dialog');
      await dialog.getByRole('radio', { name: 'Manual' }).click();
      const valid = dialog.getByRole('radiogroup', { name: 'Valid for' });
      await valid.getByRole('radio', { name: '7 days' }).click();
      await valid.getByRole('radio', { name: '1 hour' }).click();
      const created = page.waitForResponse((r) => r.url().endsWith('/api/v1/nodes/tokens'));
      await dialog.getByRole('button', { name: 'Create join token' }).click();
      expect((await created).request().postDataJSON()).toEqual({ expires_in_s: 3600 });
      await expect(dialog.getByText(/Valid until .+ \(in (1 h|\d+ min)\)/)).toBeVisible();
      await expect(dialog.getByLabel('join command', { exact: true })).toContainText('VIBEM_JOIN_TOKEN=');
      await check(page, w, info, `add-node-valid-1h-${width}`);
      await dialog.getByRole('button', { name: 'Close', exact: true }).last().click();
    }
    await page.setViewportSize(viewport);
  });
  await step(
    page,
    'add node: an agent that cannot start keeps the dialog with the reason, retry and Start anyway (VM-179)',
    async () => {
      const sessions = await api<{ items: { id: string; probe_name: string }[] }>(page, '/provisions');
      // Navigation after a successful retry lands on a real session page.
      const target = sessions.items.find((x) => x.probe_name === 'gpu box')!;
      await page.goto(`${base()}/nodes`);
      await settle(page);
      await page.getByRole('button', { name: 'Add node' }).click();
      const dialog = page.getByRole('dialog');
      const name = `deck ${info.project.name}`;
      await dialog.getByLabel('Machine name').fill(name);
      await dialog.getByRole('button', { name: 'Create bootstrap line' }).click();
      const text = (await dialog.getByLabel('bootstrap line', { exact: true }).innerText()).trim();
      const token = /\/bootstrap\/(\S+) /.exec(text)![1]!;
      const reg = await page.request.post(`${base()}/api/v1/probes/register`, {
        data: { token, hello: { proto: 1, version: '0.4.0', hostname: 'deck', arch: 'amd64', os: 'SteamOS' } },
      });
      expect(reg.status()).toBe(201);
      // The seeded master has no connected probe or node: the probe shows connected, the session start is answered here.
      await page.route('**/api/v1/probes?**', async (r) => {
        try {
          const res = await r.fetch();
          const body = (await res.json()) as { items: { name: string; status: string }[] };
          for (const p of body.items) if (p.name === name) p.status = 'connected';
          await r.fulfill({ response: res, json: body });
        } catch {
          // The poll outlived the test (page closing).
        }
      });
      const short = 'not enough allocatable resources (memory: 4096 MB requested by 2 active runs + 2048 MB > 6014 MB)';
      const refused = `the agent could not start: no node can take the run: master: ${short}`;
      await page.route('**/api/v1/provisions', async (r) => {
        if (r.request().method() !== 'POST') return r.fallback();
        await r.fulfill({ status: 201, json: { id: target.id, status: 'inspecting', run_id: null, error: refused } });
      });
      const sent: unknown[] = [];
      await page.route(`**/api/v1/provisions/${target.id}/agent`, async (r) => {
        const body = r.request().postDataJSON() as { force?: boolean };
        sent.push(body);
        if (!body.force) {
          return r.fulfill({
            status: 409,
            json: {
              error: {
                code: 'conflict',
                message: `no node can take the run: master: ${short}`,
                details: { reason: 'no_placement', forceable: true, force_node: 'master', overcommit: short },
              },
            },
          });
        }
        return r.fulfill({
          status: 200,
          json: { id: target.id, status: 'inspecting', run_id: '01M8PZZZZZZZZZZZZZZZZZZZZZ', error: null },
        });
      });
      await dialog.getByRole('button', { name: 'Start provisioning' }).click({ timeout: loadMs(10_000) });
      const alert = dialog.getByTestId('agent-refused');
      await expect(alert.getByRole('alert')).toContainText(refused);
      await expect(alert.getByTestId('start-anyway')).toContainText('overcommits the node by 130 MB');
      await check(page, w, info, 'add-node-agent-refused');
      // A plain retry is refused again (the reason stays), Start anyway goes through and opens the session.
      await alert.getByRole('button', { name: 'Start the agent' }).click();
      await expect.poll(() => sent.length).toBe(1);
      await expect(alert.getByTestId('start-anyway')).toContainText('overcommits master by 130 MB');
      await alert.getByRole('button', { name: 'Start anyway' }).click();
      await expect(page).toHaveURL(new RegExp(`/nodes/provisions/${target.id}$`));
      expect(sent).toEqual([{}, { force: true }]);
      await page.unrouteAll({ behavior: 'ignoreErrors' });
    },
  );
  await step(page, 'provisioning: the owner answers the agent from the session page (VM-202)', async () => {
    const sessions = await api<{ items: { id: string; probe_name: string }[] }>(page, '/provisions');
    const gpu = sessions.items.find((s) => s.probe_name === 'gpu box')!;
    // The seeded session has no agent: give it a seeded run (its transcript loads for real) and catch the message.
    const runs = await api<{ items: { id: string }[] }>(page, '/runs?limit=1');
    const runId = runs.items[0]!.id;
    await page.route(`**/api/v1/provisions/${gpu.id}`, async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      try {
        const res = await r.fetch();
        const body = (await res.json()) as Record<string, unknown>;
        await r.fulfill({ response: res, json: { ...body, status: 'inspecting', run_id: runId } });
      } catch {
        // The poll outlived the test (page closing).
      }
    });
    const sent: unknown[] = [];
    await page.route(`**/api/v1/runs/${runId}/input`, async (r) => {
      sent.push(r.request().postDataJSON());
      await r.fulfill({ status: 200, json: { id: runId } });
    });
    await page.goto(`${base()}/nodes/provisions/${gpu.id}`);
    await settle(page);
    const box = page.getByRole('textbox', { name: 'Message the provisioning agent' });
    await expect(box).toBeVisible();
    await box.fill('Use Docker CE from docker.com — не из пакетов Debian, please.');
    await check(page, w, info, 'provision-message');
    // Enter sends on the desktop (phones, where Enter is a new line, use the send button).
    await box.press('Enter');
    await expect.poll(() => sent.length).toBe(1);
    expect(sent[0]).toEqual({ text: 'Use Docker CE from docker.com — не из пакетов Debian, please.' });
    await expect(box).toHaveValue('');
  });
  await step(page, 'provisioning: Retry a failed step and Reopen a done one, with their dialogs (VM-294)', async () => {
    const sessions = await api<{ items: { id: string; probe_name: string }[] }>(page, '/provisions');
    const gpu = sessions.items.find((s) => s.probe_name === 'gpu box')!;
    // The seeded plan waits for approval: show it executing, s1 done, s2 failed with a long note.
    await page.route(`**/api/v1/provisions/${gpu.id}`, async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      try {
        const res = await r.fetch();
        const body = (await res.json()) as { plan: { steps: Record<string, unknown>[] } & Record<string, unknown> };
        const at = new Date().toISOString();
        const steps = body.plan.steps.map((st, i) =>
          i === 0
            ? { ...st, status: 'done', note: 'node container started', finished_at: at }
            : i === 1
              ? {
                  ...st,
                  status: 'failed',
                  approved_at: at,
                  note: 'EACCES: permission denied, mkdir /data/runtime — the node container restarts every 10 s (журнал узла)',
                  finished_at: at,
                }
              : st,
        );
        await r.fulfill({
          response: res,
          json: { ...body, status: 'executing', plan: { ...body.plan, approved_at: at, approved_by: 'owner', steps } },
        });
      } catch {
        // The poll outlived the test (page closing).
      }
    });
    const retried: string[] = [];
    await page.route(`**/api/v1/provisions/${gpu.id}/steps/*/retry`, async (r) => {
      retried.push(r.request().url().split('/steps/')[1]!.split('/')[0]!);
      await r.fulfill({ status: 200, json: {} });
    });
    await page.goto(`${base()}/nodes/provisions/${gpu.id}`);
    await settle(page);
    await expect(page.getByRole('button', { name: 'Retry step s2' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Reopen step s1' })).toBeVisible();
    await check(page, w, info, 'provision-retry');
    await page.getByRole('button', { name: 'Retry step s2' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('EACCES');
    await check(page, w, info, 'provision-retry-dialog');
    await dialog.getByRole('button', { name: 'Retry step' }).click();
    await expect(dialog).toHaveCount(0);
    await page.getByRole('button', { name: 'Reopen step s1' }).click();
    await expect(page.getByRole('dialog')).toContainText('goes back to approved');
    await check(page, w, info, 'provision-reopen-dialog');
    await page.getByRole('dialog').getByRole('button', { name: 'Reopen step' }).click();
    await expect.poll(() => retried).toEqual(['s2', 's1']);
  });
  await step(page, 'provisioning: approve the plan, then the dangerous step on its own (task 512)', async () => {
    const sessions = await api<{ items: { id: string; probe_name: string }[] }>(page, '/provisions');
    const lab = sessions.items.find((s) => s.probe_name === 'lab pc')!;
    await page.goto(`${base()}/nodes/provisions/${lab.id}`);
    await settle(page);
    await page.getByRole('button', { name: 'Approve plan…' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText('Also approve these dangerous steps')).toBeVisible();
    await expect(dialog.getByText('Allow the node port')).toBeVisible();
    await check(page, w, info, 'provision-approve-dialog');
    await dialog.getByRole('button', { name: 'Approve plan', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    // The plan runs; the network step still waits for its own approval.
    await expect(page.getByText('approved by owner', { exact: false })).toBeVisible({ timeout: loadMs(5000) });
    const approveStep = page.getByRole('button', { name: 'Approve step s3' });
    await expect(approveStep).toBeVisible();
    await check(page, w, info, 'provision-executing');
    // A dangerous step gets a second look (task 516): Back leaves it pending, the dialog's button approves it.
    await approveStep.click();
    const stepDialog = page.getByRole('dialog');
    await expect(stepDialog.getByText('Rollback')).toBeVisible();
    await check(page, w, info, 'provision-step-dialog');
    await stepDialog.getByRole('button', { name: 'Back' }).click();
    await expect(stepDialog).toHaveCount(0);
    await expect(approveStep).toBeVisible();
    await approveStep.click();
    await stepDialog.getByRole('button', { name: 'Approve step', exact: true }).click();
    await expect(approveStep).toHaveCount(0, { timeout: loadMs(5000) });
    const detail = await api<{ status: string; plan: { steps: { id: string; status: string }[] } }>(
      page,
      `/provisions/${lab.id}`,
    );
    expect(detail.status).toBe('executing');
    expect(detail.plan.steps.map((s) => s.status)).toEqual(['approved', 'approved', 'approved', 'approved']);
  });
  await step(
    page,
    'remove a machine being added: confirm by name, undo only when online, nothing left (VM-182)',
    async () => {
      // A machine of its own (the seeded ones serve other tests): a provisioning token, its probe registers (offline).
      const name = `scrap ${info.project.name}`;
      const created = await page.request.post(`${base()}/api/v1/nodes/provision-tokens`, { data: { name } });
      expect(created.status()).toBe(201);
      const { token } = (await created.json()) as { token: string };
      const reg = await page.request.post(`${base()}/api/v1/probes/register`, {
        data: {
          token,
          hello: { proto: 1, version: '0.4.0', hostname: 'scrap', arch: 'amd64', os: 'Debian GNU/Linux 12' },
        },
      });
      expect(reg.status()).toBe(201);
      // The only machine on the list, the usual case: the answer stays when its removal empties the card (VM-2719).
      await page.route('**/api/v1/probes?**', async (r) => {
        const res = await r.fetch();
        const body = (await res.json()) as { items: { name: string }[] };
        await r.fulfill({ response: res, json: { ...body, items: body.items.filter((p) => p.name === name) } });
      });
      await page.goto(`${base()}/nodes`);
      await settle(page);
      await page.getByRole('button', { name: `Remove ${name}` }).click();
      const dialog = page.getByRole('dialog');
      // Offline: undoing on the machine is not possible; the button waits for the typed name.
      await expect(dialog.getByRole('checkbox')).toBeDisabled();
      await expect(dialog.getByText('The probe is offline, so this is not possible now.')).toBeVisible();
      const remove = dialog.getByRole('button', { name: 'Remove', exact: true });
      await expect(remove).toBeDisabled();
      await dialog.getByLabel('Machine name to confirm').fill(name);
      await check(page, w, info, 'remove-machine');
      await remove.click();
      await expect(page.getByText('Machines being added', { exact: true })).toHaveCount(0);
      await expect(dialog.getByRole('status')).toContainText(`${name} removed: 0 provisioning sessions deleted.`);
      await dialog.getByRole('button', { name: 'Close', exact: true }).last().click();
      await expect(page.getByRole('button', { name: `Remove ${name}` })).toHaveCount(0);
      // A poll still in the handler would be answered twice after a plain unroute.
      await page.unrouteAll({ behavior: 'wait' });
      const probes = await api<{ items: { name: string }[] }>(page, '/probes');
      expect(probes.items.map((p) => p.name)).not.toContain(name);
    },
  );
  expect(w.problems).toEqual([]);
});

test('nodes: list, join tokens, problems, node update and packages', async ({ page }, info) => {
  test.setTimeout(180_000);
  const w = watch(page);
  await step(
    page,
    'nodes: the run slot summary counts like the Dashboard KPI, controller sessions apart (VM-358)',
    async () => {
      // The seed runs the global controller beside the work runs: it must not take a work-run slot.
      const runs = await api<{ items: { mode: string; status: string }[] }>(page, '/runs?limit=50');
      const work = new Set(['dev', 'test', 'merge']);
      const running = runs.items.filter((r) => work.has(r.mode) && r.status === 'running').length;
      const sessions = runs.items.filter((r) => !work.has(r.mode) && r.status === 'running').length;
      expect(sessions).toBeGreaterThan(0);
      const note = ` · ${sessions} session${sessions === 1 ? '' : 's'}`;
      // The seeded node gets no heartbeats: late in a long run it is offline and the summary says "no run slots while no
      // node is ready". The list is kept fresh, as the other node tests do.
      await page.route(/\/api\/v1\/nodes(\?.*)?$/, async (r) => {
        if (r.request().method() !== 'GET') return r.fallback();
        const res = await r.fetch();
        const body = (await res.json()) as { items: Record<string, unknown>[] };
        await r.fulfill({ response: res, json: { ...body, items: body.items.map(freshNode) } });
      });

      await page.goto(`${base()}/nodes`);
      const summary = page.getByTestId('nodes-run-summary');
      await expect(summary).toContainText(note);
      // Until the config has loaded the slots read "–" (VM-518: under load the summary was read that early, and the
      // Dashboard, loaded later, showed the real count).
      await expect(summary).toHaveText(/^\s*\d+\/\d+ run slots in use/);
      const m = /^(\d+)\/(\S+) run slots in use/.exec((await summary.innerText()).trim());
      expect(m, 'summary reads "<running>/<slots> run slots in use"').not.toBeNull();
      // Never more used than total (VM-609): runs beyond the slots are named apart.
      const slots = Number(m![2]);
      expect(Number(m![1])).toBe(Math.min(running, slots));
      if (running > slots) await expect(summary).toContainText(` · ${running - slots} over the limit`);
      // The Dashboard words it "N of M slots" (VM-2748).
      const pair = `${m![1]} of ${m![2]} slots`;
      await check(page, w, info, 'nodes-run-summary');

      await page.goto(`${base()}/`);
      const kpi = page
        .locator('section')
        .filter({ has: page.locator('div', { hasText: /^Runs$/ }) })
        .first();
      await expect(kpi).toContainText(pair.replace('/', ' of ')); // the tile's wording (VM-2748)
      await expect(kpi).toContainText(note);
      await check(page, w, info, 'dashboard-run-kpi');
    },
  );
  await step(
    page,
    "nodes: a run's test machine node is hidden by default, shown on request with a test machine pill in the list and the detail (VM-535, VM-667)",
    async () => {
      const nodes = await api<{ items: Item[] }>(page, '/nodes');
      const id = nodes.items[0]!.id;
      const asTestNode = (n: Record<string, unknown>) => ({
        ...freshNode(n),
        labels: { ...(n.labels as Record<string, string>), 'vibem.test-machine': 'abcd1234-1', 'vibem.test-run': id },
        taints: ['vibem.test-machine:NoSchedule'],
      });
      await page.route(/\/api\/v1\/nodes(\?.*)?$/, async (r) => {
        if (r.request().method() !== 'GET') return r.fallback();
        const res = await r.fetch();
        const body = (await res.json()) as { items: Record<string, unknown>[] };
        await r.fulfill({ response: res, json: { ...body, items: body.items.map(asTestNode) } });
      });
      await page.route(`**/api/v1/nodes/${id}`, async (r) => {
        if (r.request().method() !== 'GET') return r.fallback();
        const res = await r.fetch();
        await r.fulfill({ response: res, json: asTestNode((await res.json()) as Record<string, unknown>) });
      });
      await page.goto(`${base()}/nodes`);
      await settle(page);
      // Hidden by default (VM-667): the list offers to show them.
      const toggle = page.getByRole('button', { name: /^Show test machines \(\d+\)$/ }).filter({ visible: true });
      await expect(toggle).toBeVisible();
      await expect(page.getByText('test machine', { exact: true }).filter({ visible: true })).toHaveCount(0);
      await check(page, w, info, 'nodes-test-machine-hidden');
      await toggle.click();
      await expect(page).toHaveURL(/[?&]test=1/);
      const pill = page.getByText('test machine', { exact: true }).filter({ visible: true }).first();
      await expect(pill).toBeVisible();
      await expect(pill).toHaveAttribute('title', /^Test machine abcd1234-1 of run .*takes no runs/);
      await check(page, w, info, 'nodes-test-machine');
      await page.goto(`${base()}/nodes/${id}`);
      await settle(page);
      await expect(page.getByText('test machine', { exact: true }).filter({ visible: true }).first()).toBeVisible();
      await check(page, w, info, 'node-detail-test-machine');
    },
  );
  await step(page, 'nodes: the main problem in the list, every problem on the node page (VM-469)', async () => {
    const real = freshNode((await api<{ items: Record<string, unknown>[] }>(page, '/nodes')).items[0]!);
    const mismatch = {
      code: 'protocol_mismatch',
      severity: 'error',
      title: 'Protocol mismatch — update needed',
      message:
        "steamdeck-бухгалтерія-з-дуже-довгою-назвою runs VibeMachine 0.3.9, which does not speak this master's node protocol (33–34): update the node. It is uncordoned by itself once it reconnects with a compatible version.",
      since: new Date(Date.now() - 3 * 3600_000).toISOString(),
      fix: { action: 'uncordon', label: 'Uncordon' },
    };
    const update = {
      code: 'node_image_outdated',
      severity: 'info',
      title: 'Update available',
      message: '0.4.1 (a1b2c3d4) is available on the stable channel',
      since: null,
      fix: null,
    };
    const offline = {
      code: 'unreachable',
      severity: 'error',
      title: 'Offline — no heartbeat',
      message: 'It stopped sending heartbeats: new runs go to other nodes; check the machine and the node service.',
      since: '2026-12-01T22:10:00.000Z',
      fix: null,
    };
    const deck = {
      ...real,
      id: '01NDECK0000000000000000000',
      name: 'steamdeck-бухгалтерія-з-дуже-довгою-назвою',
      status: 'cordoned',
      cordon_reason: 'protocol_mismatch',
      vibem_version: '0.3.9',
      problems: [mismatch, update],
    };
    const vps = {
      ...real,
      id: '01NVPS00000000000000000000',
      name: 'vps-offline',
      status: 'unreachable',
      problems: [offline],
    };
    await page.route(/\/api\/v1\/nodes(\?.*)?$/, async (r) => {
      const res = await r.fetch();
      const body = (await res.json()) as { items: unknown[] };
      const items = (body.items as Record<string, unknown>[]).map(freshNode);
      await r.fulfill({ response: res, json: { ...body, items: [...items, deck, vps] } });
    });
    await page.route(/\/api\/v1\/nodes\/01NDECK0000000000000000000$/, (r) => r.fulfill({ json: deck }));
    await page.goto(`${base()}/nodes`);
    await settle(page);
    await expect(page.getByText('Protocol mismatch — update needed').filter({ visible: true })).toHaveCount(1);
    await expect(page.getByText('Offline — no heartbeat').filter({ visible: true })).toHaveCount(1);
    // The main problem's fix on the list (VM-5): Uncordon on the cordoned node's row, none on the offline one.
    await expect(
      page
        .getByRole('button', { name: 'Uncordon steamdeck-бухгалтерія-з-дуже-довгою-назвою' })
        .filter({ visible: true }),
    ).toHaveCount(1);
    await expect(page.getByRole('button', { name: 'Uncordon vps-offline' })).toHaveCount(0);
    await check(page, w, info, 'nodes-problems');
    await page.goto(`${base()}/nodes/01NDECK0000000000000000000`);
    await settle(page);
    const card = page.getByRole('list', { name: 'Problems' });
    await expect(card.getByRole('listitem')).toHaveCount(2);
    await expect(card.getByRole('listitem').first()).toContainText('since 3 h ago');
    await expect(card.getByRole('button', { name: 'Uncordon' })).toBeVisible();
    await check(page, w, info, 'node-problems');
  });
  await step(
    page,
    'nodes: join tokens — empty, a long non-Latin name, revoke with a confirmation (VM-186)',
    async () => {
      // Start from none (other tests create some); the secret never shows on the page.
      const before = await api<{ items: { id: string }[] }>(page, '/tokens?filter[scope][eq]=join&limit=500');
      for (const t of before.items)
        expect((await page.request.delete(`${base()}/api/v1/tokens/${t.id}`)).ok()).toBe(true);
      await page.goto(`${base()}/nodes`);
      await settle(page);
      await expect(page.getByText('No unused join tokens.', { exact: false })).toBeVisible();
      await check(page, w, info, 'nodes-join-tokens-empty');
      const name = `garage nuc ${info.project.name} — запасной узел в мастерской на втором этаже`;
      const created = await page.request.post(`${base()}/api/v1/nodes/tokens`, { data: { name } });
      expect(created.ok()).toBe(true);
      const secret = ((await created.json()) as { secret: string }).secret;
      await page.reload();
      await settle(page);
      const list = page.getByRole('list', { name: 'Join tokens' });
      await expect(list.getByText(name)).toBeVisible();
      await expect(list).toContainText('expires in');
      expect(await page.locator('body').innerText()).not.toContain(secret);
      await list.scrollIntoViewIfNeeded();
      await check(page, w, info, 'nodes-join-tokens');
      await list.getByRole('button', { name: `Revoke ${name}` }).click();
      const dialog = page.getByRole('dialog');
      await expect(dialog).toContainText('cannot join with this token any more');
      await check(page, w, info, 'nodes-join-tokens-revoke');
      await dialog.getByRole('button', { name: 'Revoke', exact: true }).click();
      await expect(dialog).toHaveCount(0);
      await expect(page.getByText('No unused join tokens.', { exact: false })).toBeVisible();
      expect((await api<{ items: unknown[] }>(page, '/tokens?filter[scope][eq]=join&limit=500')).items).toEqual([]);
    },
  );
  await step(
    page,
    'node update packages (VM-489): the button, the steps dialog, the running job and the result card; all nodes',
    async () => {
      // Polls the job list until the result appears: give it room on a busy master.
      const nodes = await api<{ items: Item[] }>(page, '/nodes');
      const id = nodes.items[0]!.id;
      // The seeded node has no live agent: the job API is played back here, the request is checked.
      const result = {
        node_id: id,
        node_name: 'pi5-master',
        tools: {
          ran: true,
          updated: [{ name: 'claude', from: '2.1.333', to: '2.1.334' }],
          failed: [{ name: 'codex', latest: '0.180.0', error: 'smoke test failed: «вихід» не збігся' }],
          up_to_date: ['playwright', 'lighthouse'],
          skipped: [],
          error: null,
        },
        nix: {
          ran: true,
          revision: 'a'.repeat(40),
          installed: ['jq', 'ripgrep'],
          removed: [],
          failed: [],
          nothing: false,
          error: null,
        },
        os: { pending: 12, security: 3, packages: [], reboot_required: true },
      };
      const now = new Date().toISOString();
      const job = (status: string, extra: object = {}) => ({
        id: '01JJ0B00000000000000000001',
        version: 1,
        kind: 'packages_update',
        scope: 'node',
        project_id: null,
        node_id: id,
        runs_on: 'master',
        key: null,
        params: { node_id: id, tools: true, nix: false },
        status,
        progress: { percent: 40, message: 'tools: codex' },
        attempts: 1,
        max_attempts: 1,
        next_attempt_at: null,
        result: null,
        error: null,
        created_by: 'owner',
        created_at: now,
        updated_at: now,
        started_at: now,
        ended_at: null,
        ...extra,
      });
      let current: object | null = null;
      let posted: unknown = null;
      await page.route(/\/api\/v1\/jobs(\?.*)?$/, async (r) => {
        if (!r.request().url().includes('packages_update')) return r.fallback();
        await r.fulfill({ json: { items: current ? [current] : [], next_cursor: null } });
      });
      await page.route(`**/api/v1/nodes/${id}/packages/update`, async (r) => {
        posted = r.request().postDataJSON();
        current = job('running');
        await r.fulfill({ status: 202, json: { job_id: '01JJ0B00000000000000000001', job: current } });
      });
      // The seeded heartbeat ages (and the health test stops it): the button needs a ready node, so report one with a
      // heartbeat of now — the Nodes list counts a node whose heartbeat is over 2 min old as unreachable, and a worker's
      // master is older than that late in a loaded suite (VM-560).
      await page.route(/\/api\/v1\/nodes(\/[^/?]+)?(\?.*)?$/, async (r) => {
        if (r.request().method() !== 'GET') return r.fallback();
        const res = await r.fetch();
        const body = (await res.json()) as { items?: Record<string, unknown>[]; status?: string };
        const ready = (n: Record<string, unknown>) => ({ ...freshNode(n), status: 'ready' });
        await r.fulfill({ response: res, json: body.items ? { ...body, items: body.items.map(ready) } : ready(body) });
      });
      // The Packages card lives on the node's Tools tab (VM-875).
      await page.goto(`${base()}/nodes/${id}/tools`);
      await settle(page);
      const card = page.locator('section', { has: page.getByRole('heading', { name: 'Packages', exact: true }) });
      await expect(card.getByText('in one go')).toBeVisible();
      await card.getByRole('button', { name: 'Update packages…' }).click();
      const dialog = page.getByRole('dialog');
      await expect(dialog.getByText('OS packages are not touched')).toBeVisible();
      await dialog.getByLabel(/Nix packages/).uncheck();
      await check(page, w, info, 'node-packages-dialog');
      await dialog.getByRole('button', { name: 'Update', exact: true }).click();
      await expect(dialog).toHaveCount(0);
      expect(posted).toEqual({ tools: true, nix: false });
      await expect(card.getByTestId('packages-running')).toContainText('Updating… 40%');
      await expect(card.getByRole('button', { name: 'Update packages…' })).toBeDisabled();
      await check(page, w, info, 'node-packages-running');
      current = job('succeeded', {
        result,
        ended_at: new Date().toISOString(),
        progress: { percent: 100, message: '' },
      });
      await expect(card.getByTestId('packages-result')).toBeVisible({ timeout: loadMs(10_000) });
      await expect(card.getByText('claude 2.1.333 → 2.1.334')).toBeVisible();
      await expect(card.getByText(/codex 0.180.0: smoke test failed/)).toBeVisible();
      await expect(card.getByText('done with failures')).toBeVisible();
      await expect(card.getByText(/12 OS updates pending \(3 security\), reboot required/)).toBeVisible();
      await check(page, w, info, 'node-packages-result');

      // Nodes list: all nodes at once.
      let all: unknown = null;
      await page.route('**/api/v1/nodes/packages/update', async (r) => {
        all = r.request().postDataJSON();
        await r.fulfill({ status: 202, json: { jobs: [job('queued')] } });
      });
      await page.goto(`${base()}/nodes`);
      await settle(page);
      await page.getByRole('button', { name: 'Update packages…' }).click();
      await expect(page.getByRole('dialog').getByText('Every connected ready node')).toBeVisible();
      await page.getByRole('dialog').getByRole('button', { name: 'Update', exact: true }).click();
      // The routed POST lands after the click returns (VM-564).
      await expect.poll(() => all).toEqual({ tools: true, nix: true });
      await expect(page.getByRole('status').filter({ hasText: 'Updating packages on 1 node' })).toBeVisible();
      await check(page, w, info, 'nodes-update-packages-queued');
    },
  );
  await step(page, 'node detail: auto-update state in the header — channel, available, updating (VM-440)', async () => {
    const nodes = await api<{ items: { id: string }[] }>(page, '/nodes');
    const nodeId = nodes.items[0]!.id;
    const set = (value: string | null) =>
      page.request.patch(`${base()}/api/v1/nodes/${nodeId}`, {
        data: { settings: { 'maintenance.auto_update': value } },
      });
    try {
      // The default is follow_master (VM-1593); off shows nothing in the header.
      expect((await set('off')).ok()).toBe(true);
      await page.goto(`${base()}/nodes/${nodeId}`);
      await settle(page);
      await expect(page.getByTestId('auto-update')).toHaveCount(0);
      expect((await set('latest')).ok()).toBe(true);
      await page.reload();
      await settle(page);
      const state = page.getByTestId('auto-update');
      // This seeded master runs no published image (VM-1581): no target, the tooltip says why.
      await expect(state).toContainText('auto-update latest · no target yet');
      expect(await state.getAttribute('title')).toMatch(/nothing to update to|local build|without a build stamp/);
      // What the node answers once a target exists (stubbed: the seeded master runs a local build).
      const target = {
        version: '0.4.1',
        commit: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        image: 'ghcr.io/vibemachine-hq/vibemachine:v0.4.1',
      };
      let extra: Record<string, unknown> = {
        update_available: true,
        reason: 'runs 0.4.0 (aaaaaaaa); 0.4.1 (bbbbbbbb) is available',
      };
      await page.route(`**/api/v1/nodes/${nodeId}`, async (r) => {
        if (r.request().method() !== 'GET') return r.fallback();
        const res = await r.fetch();
        const body = (await res.json()) as { auto_update: Record<string, unknown> };
        await r.fulfill({ response: res, json: { ...body, auto_update: { ...body.auto_update, target, ...extra } } });
      });
      await page.reload();
      await settle(page);
      await expect(state).toContainText('auto-update latest · 0.4.1 (bbbbbbbb) available');
      await check(page, w, info, 'node-auto-update-available');
      extra = {
        update_available: true,
        reason: 'runs 0.4.0 (aaaaaaaa); 0.4.1 (bbbbbbbb) is available',
        in_progress: { version: '0.4.1', commit: target.commit, since: new Date().toISOString() },
      };
      await page.reload();
      await settle(page);
      await expect(state).toContainText('updating to 0.4.1 (bbbbbbbb)');
      await check(page, w, info, 'node-auto-update-updating');
    } finally {
      await set(null);
    }
  });
  await step(page, 'node update: list pill, banner, dialog and the update job with its log (VM-464)', async () => {
    const nodes = await api<{ items: { id: string; name: string }[] }>(page, '/nodes');
    const nodeId = nodes.items[0]!.id;
    const jobId = '01KUPDATEJ0B0000000000000A';
    // The seeded master has no node refused for its protocol: the update state is stubbed on the node views.
    let update: Record<string, unknown> = {
      available: true,
      reason: 'cordoned: protocol 30 ≠ 33',
      node: { from: '0.3.9 (aaaaaaaa, protocol 30)', to: '0.4.0 (bbbbbbbb, protocol 33)' },
      run_image: { from: null, to: 'prod-bbbbbbbbbbbb' },
      protocol_mismatch: { proto: 30, master_proto: 33, at: new Date().toISOString() },
      in_process: false,
      job: null,
    };
    await page.route('**/api/v1/nodes**', async (r) => {
      const url = new URL(r.request().url());
      if (r.request().method() !== 'GET') return r.fallback();
      const list = url.pathname.endsWith('/api/v1/nodes');
      const one = url.pathname.endsWith(`/api/v1/nodes/${nodeId}`);
      if (!list && !one) return r.fallback();
      const res = await r.fetch();
      const body = (await res.json()) as { items?: { id: string }[] } & Record<string, unknown>;
      if (one) return r.fulfill({ response: res, json: { ...body, update } });
      return r.fulfill({
        response: res,
        json: { ...body, items: body.items!.map((n) => (n.id === nodeId ? { ...n, update } : n)) },
      });
    });
    const posted: unknown[] = [];
    await page.route(`**/api/v1/nodes/${nodeId}/image-update`, async (r) => {
      posted.push(r.request().postDataJSON());
      const job = {
        id: jobId,
        version: 1,
        kind: 'node.update',
        scope: 'node',
        project_id: null,
        node_id: nodeId,
        runs_on: 'master',
        status: 'queued',
        params: {},
        progress: { percent: 0, message: null },
        result: null,
        error: null,
        attempt: 0,
        max_attempts: 1,
        key: null,
        created_by: 'owner',
        cancel_requested: false,
        next_attempt_at: null,
        created_at: new Date().toISOString(),
        started_at: null,
        ended_at: null,
      };
      await r.fulfill({ status: 202, json: { job_id: jobId, job } });
    });
    await page.goto(`${base()}/nodes`);
    await settle(page);
    await expect(page.getByTestId('update-pill').first()).toHaveText('update available');
    await check(page, w, info, 'nodes-update-available');
    await page.goto(`${base()}/nodes/${nodeId}`);
    await settle(page);
    const banner = page.getByTestId('update-banner');
    await expect(banner).toContainText('Update available');
    await expect(banner).toContainText('node 0.3.9 (aaaaaaaa, protocol 30) → 0.4.0 (bbbbbbbb, protocol 33)');
    await check(page, w, info, 'node-update-banner');
    await banner.getByRole('button', { name: 'Update node' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('The master refused this node (protocol 30 ≠ 33)');
    await check(page, w, info, 'node-update-dialog');
    await dialog.getByRole('button', { name: 'Update node' }).click();
    await expect(dialog).toHaveCount(0);
    expect(posted).toEqual([{}]);
    // Running: the banner links the job; the System tab shows its log.
    update = {
      ...update,
      available: false,
      reason: 'an update is in progress',
      job: { id: jobId, status: 'running', created_at: new Date().toISOString(), ended_at: null },
    };
    await page.route(`**/api/v1/jobs/${jobId}`, async (r) => {
      await r.fulfill({
        json: {
          id: jobId,
          version: 2,
          kind: 'node.update',
          scope: 'node',
          project_id: null,
          node_id: nodeId,
          runs_on: 'master',
          status: 'running',
          params: {},
          progress: { percent: 60, message: 'waiting for the node to come back' },
          result: null,
          error: null,
          attempt: 1,
          max_attempts: 1,
          key: null,
          created_by: 'owner',
          cancel_requested: false,
          next_attempt_at: null,
          created_at: new Date().toISOString(),
          started_at: new Date().toISOString(),
          ended_at: null,
        },
      });
    });
    await page.route(`**/api/v1/jobs/${jobId}/logs**`, async (r) => {
      const lines = [
        'updating deck from 0.3.9 (aaaaaaaa, protocol 30) to 0.4.0 (bbbbbbbb, protocol 33): ghcr.io/vibemachine-hq/vibemachine:v0.4.0 and run image ghcr.io/vibemachine-hq/vibemachine-run:v0.4.0',
        'published images: the node pulls them from ghcr.io',
        'deck was refused for protocol 30: the update offer goes out when it connects again (its restart policy brings it back within a minute)',
        'the update offer went out: the node pulls the images and replaces its container',
      ];
      await r.fulfill({
        json: {
          items: lines.map((line, i) => ({ seq: i + 1, at: new Date().toISOString(), attempt: 1, line })),
          next_cursor: null,
        },
      });
    });
    await page.goto(`${base()}/nodes/${nodeId}/system`);
    await settle(page);
    await expect(page.getByTestId('update-banner')).toContainText('Updating');
    await expect(page.getByTestId('update-log')).toContainText('the update offer went out');
    await expect(page.getByText('60% · waiting for the node to come back')).toBeVisible();
    await check(page, w, info, 'node-update-running');
  });
  expect(w.problems).toEqual([]);
});

/** An action in the ⋮ menu of the node page's header (VM-2786). */
async function nodeMenu(page: Page, item: 'Rename…' | 'Remove node…') {
  await page.getByRole('button', { name: /^More for .*: rename, .*remove$/ }).click();
  await page.getByRole('menuitem', { name: item }).click();
}

test('nodes: node detail actions (rename, cordon, drain, remove)', { tag: '@smoke' }, async ({ page }, info) => {
  test.setTimeout(150_000);
  const w = watch(page);
  await step(page, 'node detail: rename from the header; the old name still opens it (VM-102)', async () => {
    const nodes = await api<{ items: (Item & { name: string })[] }>(page, '/nodes');
    const node = nodes.items[0]!;
    const renamed = `${node.name}-${info.project.name}`;
    await page.goto(`${base()}/nodes/${node.id}`);
    await settle(page);
    await nodeMenu(page, 'Rename…');
    const dialog = page.getByRole('dialog');
    const input = dialog.getByRole('textbox', { name: 'New name' });
    await input.fill(renamed);
    await check(page, w, info, 'node-rename');
    await dialog.getByRole('button', { name: 'Rename' }).click();
    await expect(dialog).toHaveCount(0);
    // exact (VM-2109): the Rename dialog's title holds the name too while it closes.
    await expect(page.getByRole('heading', { level: 2, name: renamed, exact: true })).toBeVisible();
    const old = await api<{ id: string; name: string }>(page, `/nodes/${node.name}`);
    expect(old).toMatchObject({ id: node.id, name: renamed });
    // Back to the seeded name (other screens use it).
    await nodeMenu(page, 'Rename…');
    await page.getByRole('dialog').getByRole('textbox', { name: 'New name' }).fill(node.name);
    await page.getByRole('dialog').getByRole('button', { name: 'Rename' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByRole('heading', { level: 2, name: node.name, exact: true })).toBeVisible();
  });
  await step(
    page,
    'node detail: a cordoned node says why and Uncordon brings it back; Drain drains it until uncordoned (VM-450, VM-5)',
    async () => {
      const nodes = await api<{ items: { id: string; name: string }[] }>(page, '/nodes');
      const node = nodes.items[0]!;
      // A failed earlier attempt may have left it cordoned.
      await page.request.post(`${base()}/api/v1/nodes/${node.id}/uncordon`, { data: {} });
      // The seeded node gets no heartbeats: late in the full suite it is offline, whose banner and problem would hide
      // the cordon. Its answers are kept fresh for the whole test (as the other node tests do).
      let stubCordon = true;
      let stubDraining = true;
      await page.route(new RegExp(`/api/v1/nodes/${node.id}$`), async (r) => {
        if (r.request().method() !== 'GET') return r.fallback();
        const res = await r.fetch();
        const body = (await res.json()) as Record<string, unknown>;
        const fresh = freshNode(body);
        // The drain (VM-5, VM-676): whether the master answers it with `draining` depends on what earlier tests in this
        // worker left — the seeded runs may have ended (drained at once: cordoned with `drain`), or the node is offline
        // (the drain is held: unreachable with `drain`). Until the test's Uncordon the node is answered as one that still
        // has an active run, so it is draining whatever ran before.
        const drainingNow =
          stubDraining && body.cordon_reason === 'drain'
            ? { ...fresh, status: 'draining', cordon_reason: null }
            : fresh;
        // The master's own protocol cordon (its longest reason text): the node's answer is stubbed with that reason.
        await r.fulfill({
          response: res,
          json: stubCordon ? { ...fresh, status: 'cordoned', cordon_reason: 'protocol_mismatch' } : drainingNow,
        });
      });
      await page.goto(`${base()}/nodes/${node.id}`);
      await settle(page);
      await expect(page.getByRole('status').filter({ hasText: 'Cordoned — no new runs' })).toContainText(
        'Its protocol does not match this master: update the node',
      );
      await check(page, w, info, 'node-cordoned-protocol');
      stubCordon = false;
      // The owner's cordon, for real: Cordon, then Uncordon.
      await page.reload();
      await settle(page);
      await page.getByRole('button', { name: 'Cordon', exact: true }).click();
      await expect(page.getByRole('status').filter({ hasText: 'Cordoned' })).toContainText(
        'Cordoned by the owner: it stays cordoned until uncordoned.',
      );
      await check(page, w, info, 'node-cordoned-owner');
      // The header's button (the Problems card offers the same fix).
      await page.getByRole('button', { name: 'Uncordon' }).first().click();
      await expect(page.getByRole('button', { name: 'Cordon', exact: true })).toBeVisible();
      await expect(page.getByRole('status').filter({ hasText: 'Cordoned' })).toHaveCount(0);
      expect((await api<{ status: string }>(page, `/nodes/${node.id}`)).status).not.toBe('cordoned');
      // Drain (VM-5): a confirmation naming the node; with active runs it is draining (no new runs, they finish, then it
      // stays cordoned) — Drain is disabled meanwhile and Cancel drain ends it. The real drain is sent; the page sees
      // the node with an active run (stubDraining above), so the test does not depend on the seeded runs still running.
      await page.getByRole('button', { name: 'Drain…', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: `Drain ${node.name}?` });
      await expect(dialog).toContainText('Then it stays cordoned until you uncordon it.');
      await check(page, w, info, 'node-drain-dialog');
      await dialog.getByRole('button', { name: 'Drain node' }).click();
      await expect(dialog).toHaveCount(0);
      await expect(page.getByRole('status').filter({ hasText: 'Draining' })).toContainText(
        'Draining — no new runs; active runs finish, then it stays cordoned',
      );
      await expect(page.getByRole('button', { name: 'Drain…', exact: true })).toBeDisabled();
      await check(page, w, info, 'node-draining');
      // The real node has the drain (draining, drained or held while offline).
      const drained = await api<{ status: string; cordon_reason: string | null }>(page, `/nodes/${node.id}`);
      expect(drained.status === 'draining' || drained.cordon_reason === 'drain').toBe(true);
      stubDraining = false;
      // "Uncordon" once the page has read the real node (held or drained) again.
      await page
        .getByRole('button', { name: /^(Cancel drain|Uncordon)$/ })
        .first()
        .click();
      await expect(page.getByRole('button', { name: 'Drain…', exact: true })).toBeEnabled();
      await expect(page.getByRole('status').filter({ hasText: 'Draining' })).toHaveCount(0);
      expect((await api<{ cordon_reason: string | null }>(page, `/nodes/${node.id}`)).cordon_reason).toBeNull();
    },
  );
  await step(page, 'node detail: Remove node… — confirmed by name, a refusal shows its reason (VM-274)', async () => {
    const nodes = await api<{ items: { id: string; name: string }[] }>(page, '/nodes');
    const node = nodes.items[0]!;
    // The seeded node stays: the master answers the removal with the busy refusal here (the CLI e2e removes for real).
    await page.route(`**/api/v1/nodes/${node.id}`, async (r) => {
      // Idle as the page last saw it; a run started since makes the master refuse (the race this test shows).
      if (r.request().method() === 'GET') return idleNodeGet(r);
      if (r.request().method() !== 'DELETE') return r.fallback();
      await r.fulfill({
        status: 409,
        json: {
          error: {
            code: 'conflict',
            message: `node ${node.name} has 1 active run(s): 01M8RUN0000000000000000001 — stop them or drain the node first`,
            details: { reason: 'node_busy' },
          },
        },
      });
    });
    await page.goto(`${base()}/nodes/${node.id}`);
    await settle(page);
    await nodeMenu(page, 'Remove node…');
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('The machine keeps its data');
    const confirm = dialog.getByRole('button', { name: 'Remove node', exact: true });
    await expect(confirm).toBeDisabled();
    await dialog.getByLabel('Node name to confirm').fill('not-it');
    await expect(confirm).toBeDisabled();
    await dialog.getByLabel('Node name to confirm').fill(node.name);
    await expect(confirm).toBeEnabled();
    await check(page, w, info, 'node-remove-dialog');
    await confirm.click();
    await expect(dialog).toContainText('stop them or drain the node first');
    await check(page, w, info, 'node-remove-refused');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toHaveCount(0);
  });
  await step(
    page,
    'node detail: Remove node… on an online node with active runs names them and stays disabled (VM-610)',
    async () => {
      const nodes = await api<{ items: { id: string; name: string }[] }>(page, '/nodes');
      const node = nodes.items[0]!;
      const deletes: string[] = [];
      await page.route(`**/api/v1/nodes/${node.id}`, async (r) => {
        if (r.request().method() === 'DELETE') {
          deletes.push(r.request().url());
          return r.fulfill({ status: 500, json: { error: { code: 'internal', message: 'must not be asked' } } });
        }
        if (r.request().method() !== 'GET') return r.fallback();
        const res = await r.fetch();
        const n = freshNode((await res.json()) as Record<string, unknown>) as {
          runs_resources: Record<string, unknown>;
        };
        await r.fulfill({
          response: res,
          json: { ...n, status: 'ready', runs_resources: { ...n.runs_resources, active_runs: 2, work_runs: 2 } },
        });
      });
      await page.goto(`${base()}/nodes/${node.id}`);
      await settle(page);
      await nodeMenu(page, 'Remove node…');
      const dialog = page.getByRole('dialog');
      const reason = dialog.getByRole('alert');
      await expect(reason).toContainText(`${node.name} has 2 runs active`);
      await expect(reason).toContainText('Drain it');
      await dialog.getByLabel('Node name to confirm').fill(node.name);
      const confirm = dialog.getByRole('button', { name: 'Remove node', exact: true });
      await expect(confirm).toBeDisabled();
      await check(page, w, info, 'node-remove-busy');
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      await expect(dialog).toHaveCount(0);
      expect(deletes).toEqual([]);
    },
  );
  await step(page, 'node detail: Remove node… — Wipe the machine, then what stays (VM-275)', async () => {
    const nodes = await api<{ items: { id: string; name: string }[] }>(page, '/nodes');
    const node = nodes.items[0]!;
    // The seeded node stays: the master's answer is stubbed (the CLI e2e and master tests remove for real).
    const asked: string[] = [];
    await page.route(new RegExp(`/api/v1/nodes/${node.id}(\\?.*)?$`), async (r) => {
      if (r.request().method() === 'GET') return idleNodeGet(r);
      if (r.request().method() !== 'DELETE') return r.fallback();
      asked.push(new URL(r.request().url()).search);
      await r.fulfill({
        status: 200,
        json: {
          id: node.id,
          name: node.name,
          removed: true,
          wiped: true,
          wipe: {
            container: 'vibem-node',
            volumes: ['vibem-node-data'],
            data_dir: '/var/lib/vibemachine/node',
            notes: [],
          },
          notes: [
            'its compose project vibem-node stays defined (docker compose -p vibem-node down there tidies it)',
            'Docker images stay on the machine (docker image prune -a there frees them)',
          ],
        },
      });
    });
    await page.goto(`${base()}/nodes/${node.id}`);
    await settle(page);
    await nodeMenu(page, 'Remove node…');
    const dialog = page.getByRole('dialog');
    const choice = dialog.getByRole('radiogroup', { name: 'On the machine' });
    await expect(choice.getByRole('radio', { name: 'Keep data' })).toHaveAttribute('aria-checked', 'true');
    await choice.getByRole('radio', { name: 'Wipe the machine' }).click();
    await expect(dialog).toContainText('deletes everything it keeps on the machine');
    await expect(dialog).not.toContainText('The machine keeps its data');
    const confirm = dialog.getByRole('button', { name: 'Remove and wipe' });
    await expect(confirm).toBeDisabled();
    await dialog.getByLabel('Node name to confirm').fill(node.name);
    await check(page, w, info, 'node-remove-wipe');
    await confirm.click();
    await expect(dialog.getByTestId('node-removed')).toContainText(
      'The machine is wiping /var/lib/vibemachine/node and removing container vibem-node.',
    );
    await expect(dialog.getByRole('list', { name: 'What stays' }).getByRole('listitem')).toHaveCount(2);
    expect(asked).toEqual(['?wipe=true']);
    await check(page, w, info, 'node-remove-wiped');
    await dialog.getByRole('button', { name: 'Done' }).click();
    await expect(page).toHaveURL(/\/nodes$/);
  });
  await step(
    page,
    'node detail: a removed node is not asked for again (no 404 after Remove node, VM-281)',
    async () => {
      const nodes = await api<{ items: { id: string; name: string }[] }>(page, '/nodes');
      const node = nodes.items[0]!;
      // The seeded node stays: the removal is stubbed, and from then on the master would answer 404 for it.
      let removed = false;
      const after: string[] = [];
      await page.route(new RegExp(`/api/v1/nodes/${node.id}(/[^?]*)?(\\?.*)?$`), async (r) => {
        const method = r.request().method();
        if (method === 'DELETE') {
          removed = true;
          return r.fulfill({
            status: 200,
            json: { id: node.id, name: node.name, removed: true, wiped: false, notes: [] },
          });
        }
        if (!removed) {
          const path = new URL(r.request().url()).pathname;
          return method === 'GET' && path.endsWith(`/nodes/${node.id}`) ? idleNodeGet(r) : r.fallback();
        }
        after.push(`${method} ${new URL(r.request().url()).pathname}`);
        return r.fulfill({ status: 404, json: { error: { code: 'not_found', message: `node ${node.id} not found` } } });
      });
      const notFound: string[] = [];
      page.on('console', (m) => {
        if (m.type() === 'error' && m.text().includes('404')) notFound.push(m.text());
      });
      await page.goto(`${base()}/nodes/${node.id}`);
      await settle(page);
      await nodeMenu(page, 'Remove node…');
      const dialog = page.getByRole('dialog');
      await dialog.getByLabel('Node name to confirm').fill(node.name);
      await dialog.getByRole('button', { name: 'Remove node', exact: true }).click();
      await expect(page).toHaveURL(new RegExp(`${base()}/nodes/?$`));
      await settle(page);
      // The list refresh and the node.removed live event come and go: still nothing asked about the removed node.
      await page.waitForTimeout(1500);
      expect(after).toEqual([]);
      expect(notFound).toEqual([]);
      await check(page, w, info, 'node-removed-list');
    },
  );
  expect(w.problems).toEqual([]);
});

test('nodes: node detail tabs, resource history, devices and logs', { tag: '@smoke' }, async ({ page }, info) => {
  test.setTimeout(150_000);
  const w = watch(page);
  await step(page, 'every node tab by its own URL (VM-221)', async () => {
    const nodes = await api<{ items: Item[] }>(page, '/nodes');
    await page.goto(`${base()}/nodes/${nodes.items[0]!.id}`);
    await check(page, w, info, 'node-detail');
    // Every tab by its own URL (VM-221); the tab row marks the current one.
    for (const tab of ['resources', 'runs', 'devices', 'settings', 'system']) {
      await page.goto(`${base()}/nodes/${nodes.items[0]!.id}/${tab}`);
      await expect(
        page.getByRole('navigation', { name: 'Node sections' }).locator('[aria-current="page"]'),
      ).toHaveAttribute('href', new RegExp(`/${tab}$`));
      await check(page, w, info, `node-detail-${tab}`);
    }
  });
  await step(page, 'node detail: resource history charts CPU, memory and disk over a range (VM-310)', async () => {
    const nodes = await api<{ items: Item[] }>(page, '/nodes');
    await page.goto(`${base()}/nodes/${nodes.items[0]!.id}/resources`);
    for (const m of ['CPU', 'Memory', 'Disk']) {
      await expect(page.getByRole('img', { name: new RegExp(`^${m} use, 24h: latest \\d+%`) })).toBeVisible();
    }
    // The seeded node was offline 100–120 minutes ago: the CPU line is drawn in more than one piece.
    const cpu = page.getByRole('img', { name: /^CPU use, 24h/ });
    expect(await cpu.locator('path').count()).toBeGreaterThan(1);
    await expect(page.getByTestId('history-memory')).toHaveText(/^\d+% · [\d.]+ GB of 7\.9 GB$/);
    // Hover shows the bucket's time and values.
    await expect(page.getByTestId('history-at')).toHaveText('Averages per minute');
    await cpu.scrollIntoViewIfNeeded();
    const box = (await cpu.boundingBox())!;
    await cpu.hover({ position: { x: box.width * 0.5, y: box.height / 2 } });
    await expect(page.getByTestId('history-at')).toHaveText(/^(yesterday )?\d{1,2}:\d{2}/);
    await expect(page.getByTestId('history-cpu')).toHaveText(/^\d+% · peak \d+%$/);
    await page.screenshot({ path: join(SHOTS, info.project.name, 'node-history-hover.png') });
    await check(page, w, info, 'node-history-24h');
    await page.getByRole('radio', { name: '30d' }).click();
    await expect(page.getByRole('img', { name: /^Disk use, 30d: latest \d+%/ })).toBeVisible();
    await check(page, w, info, 'node-history-30d');
  });
  await step(page, 'node detail: free disk space shows what can go before it deletes (VM-2822)', async () => {
    const node = (await api<{ items: Item[] }>(page, '/nodes')).items[0]!;
    // The seeded node never connects: it is shown online and its dry run is answered here.
    await page.route(new RegExp(`/api/v1/nodes/${node.id}(\\?.*)?$`), async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      const res = await r.fetch();
      const n = (await res.json()) as { last_heartbeat: object };
      const at = new Date().toISOString();
      await r.fulfill({
        response: res,
        json: { ...n, status: 'ready', last_heartbeat: { ...n.last_heartbeat, at } },
      });
    });
    const sent: unknown[] = [];
    await page.route(`**/api/v1/nodes/${node.id}/gc`, async (r) => {
      sent.push(r.request().postDataJSON());
      await r.fulfill({
        status: 200,
        json: {
          node_id: node.id,
          node_name: 'pi5-master',
          dry_run: true,
          before_mb: 92 * 1024,
          after_mb: 89 * 1024,
          target_mb: 80 * 1024,
          over_target: true,
          items: [
            { step: 'old_run_image', target: 'sha256:a', label: 'vibem-project-shop:2026-12-01', freed_mb: 2048 },
            { step: 'inactive_cache', target: '/cache/1', label: 'квартирна-бухгалтерія', freed_mb: 1024 },
          ],
        },
      });
    });
    const viewport = page.viewportSize()!;
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(`${base()}/nodes/${node.id}/resources`);
      await page.getByRole('button', { name: 'Free disk space…' }).click();
      const dialog = page.getByRole('dialog');
      await expect(dialog.getByTestId('free-disk-items')).toContainText('vibem-project-shop:2026-12-01');
      await expect(dialog.getByTestId('free-disk-still-used')).toContainText('89 GB would stay in use');
      await expect(dialog.getByRole('button', { name: 'Delete 2 items, about 3.0 GB' })).toBeVisible();
      await check(page, w, info, `node-free-disk-${width}`);
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      await expect(dialog).toHaveCount(0);
    }
    await page.setViewportSize(viewport);
    // Looking deletes nothing.
    expect(sent).toEqual([{ dry_run: true }, { dry_run: true }]);
  });
  await step(
    page,
    'machine console: inspect asks first, then shows the output, at 1280 and 390 px (VM-2841)',
    async () => {
      const node = (await api<{ items: { id: string; name: string }[] }>(page, '/nodes')).items[0]!;
      // The seeded node has no agent: the machine's answer is a stand-in, the page and the question are real.
      const at = new Date().toISOString();
      const job = {
        id: '01JQ0000000000000000000001',
        version: 1,
        kind: 'machine.inspect',
        scope: 'node',
        project_id: null,
        node_id: node.id,
        runs_on: 'master',
        status: 'succeeded',
        progress: { percent: 100, message: '' },
        params: {},
        result: {},
        error: null,
        attempts: 1,
        max_attempts: 1,
        next_attempt_at: null,
        key: null,
        cancel_requested: false,
        created_by: 'owner',
        created_at: at,
        updated_at: at,
        started_at: at,
        ended_at: at,
      };
      const sent: unknown[] = [];
      await page.route('**/api/v1/diagnostics/inspect', async (r) => {
        sent.push(r.request().postDataJSON());
        await r.fulfill({ json: { job_id: job.id, job } });
      });
      await page.route(`**/api/v1/jobs/${job.id}`, (r) => r.fulfill({ json: job }));
      await page.route(`**/api/v1/jobs/${job.id}/logs**`, (r) => {
        const lines = ['$ uptime', 'out|  09:30:00 up 3 days,  2:11', 'exit 0'];
        const items = lines.map((line, i) => ({ seq: i + 1, at: job.created_at, attempt: 1, line }));
        return r.fulfill({ json: { items, next_cursor: null } });
      });
      const viewport = page.viewportSize()!;
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 844 });
        await page.goto(`${base()}/nodes/${node.id}/system`);
        await settle(page);
        await expect(page.getByRole('radio', { name: 'Fix plan' })).toHaveCount(width === 1280 ? 1 : 0);
        await expect(page.getByText('Fix plans and commands need a wider window.')).toHaveCount(width === 1280 ? 0 : 1);
        const before = sent.length;
        await page.getByLabel('Command that only reads').fill('uptime');
        await page.getByRole('button', { name: 'Inspect…' }).click();
        const dialog = page.getByRole('dialog');
        await expect(dialog).toContainText('read only through the node');
        await expect(dialog.getByRole('list', { name: 'Commands' })).toContainText('uptime');
        expect(sent).toHaveLength(before);
        await check(page, w, info, `node-console-confirm-${width}`);
        await dialog.getByRole('button', { name: 'Run', exact: true }).click();
        const output = page.getByRole('region', { name: 'Command output' });
        await expect(output).toContainText('up 3 days');
        await expect(output).toContainText('exit 0');
        await output.scrollIntoViewIfNeeded();
        await check(page, w, info, `node-console-${width}`);
      }
      await page.setViewportSize(viewport);
      const body = { node: node.id, via: 'node', command: { script: 'uptime' }, wait: false };
      expect(sent).toEqual([body, body]);
    },
  );
  await step(page, "node history: the agent's heap and working set over 24 h (VM-687)", async () => {
    const nodes = await api<{ items: Item[] }>(page, '/nodes');
    await page.goto(`${base()}/nodes/${nodes.items[0]!.id}/resources`);
    const heap = page.getByRole('img', {
      name: /^Agent heap use, 24h: latest \d+% · \d+ MB of 576 MB · \d+ MB live · RSS \d+ MB$/,
    });
    const mem = page.getByRole('img', {
      name: /^Agent memory use, 24h: latest \d+% · \d+ MB \+ \d+ MB cache of 768 MB$/,
    });
    await expect(heap).toBeVisible();
    await expect(mem).toBeVisible();
    // The 20-minute offline gap breaks these lines too.
    expect(await heap.locator('path').count()).toBeGreaterThan(1);
    // The live heap after the last major GC is a second, dashed line with a legend (VM-726), broken by the gap as well.
    await expect(page.getByTestId('history-heap-legend')).toHaveText(/in use.*live/);
    expect(await heap.getByTestId('history-heap-live').count()).toBeGreaterThan(1);
    await expect(page.getByTestId('history-heap')).toHaveText(/^\d+% · \d+ MB of 576 MB · \d+ MB live · RSS \d+ MB$/);
    await expect(page.getByTestId('history-agent')).toBeVisible();
    // Hover shows the bucket's values; the value line stays inside the card on a phone.
    await mem.scrollIntoViewIfNeeded();
    const box = (await mem.boundingBox())!;
    await mem.hover({ position: { x: box.width * 0.3, y: box.height / 2 } });
    await expect(page.getByTestId('history-at')).toHaveText(/^(yesterday )?\d{1,2}:\d{2}/);
    await expect(page.getByTestId('history-agent')).toHaveText(/^\d+% · \d+ MB \+ \d+ MB cache of 768 MB$/);
    const value = (await page.getByTestId('history-agent').boundingBox())!;
    expect(value.x + value.width).toBeLessThanOrEqual(box.x + box.width + 1);
    await page.getByRole('region', { name: 'Agent memory history' }).screenshot({
      path: join(SHOTS, info.project.name, 'node-history-agent.png'),
    });
    await check(page, w, info, 'node-history-agent');
  });
  await step(page, 'node detail: devices — discovered list and the settings dialog (tasks 518, 521)', async () => {
    const nodes = await api<{ items: Item[] }>(page, '/nodes');
    await page.goto(`${base()}/nodes/${nodes.items[0]!.id}/devices`);
    await settle(page);
    const card = page.locator('section', { hasText: 'Devices' }).filter({ hasText: 'backup stick' });
    await expect(card.getByText('unplugged', { exact: true })).toBeVisible();
    // Task VM-191: the GPU's live use from the node's last heartbeat.
    await expect(card.getByTestId('gpu-usage')).toHaveText('in use 64% · 6.0 GB / 16.0 GB VRAM');
    await card.screenshot({ path: join(SHOTS, info.project.name, 'node-devices-gpu-usage.png') });
    await card.getByRole('button', { name: 'Edit FTDI FT232R USB UART' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText('serial · unplugged · 0403:6001 @1-2')).toBeVisible();
    await dialog.getByPlaceholder('FTDI FT232R USB UART').fill('esp32 board');
    await dialog.getByLabel('Expose — runs may use it', { exact: false }).check();
    // Task 521: no run gets it until a project is picked; pick the first one.
    const picker = dialog.getByRole('group', { name: 'Projects whose runs may use it' });
    await expect(picker.getByText('No project chosen: no run gets it.')).toBeVisible();
    await picker.getByRole('combobox', { name: 'Add a project' }).click();
    await picker.getByRole('option').first().click();
    await expect(picker.getByText('No project chosen: no run gets it.')).toHaveCount(0);
    // Long (Cyrillic) project names stay inside the dialog.
    expect(await picker.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    const box = (await dialog.boundingBox())!;
    for (const label of await picker.getByRole('listitem').all()) {
      const b = (await label.boundingBox())!;
      expect(b.x + b.width).toBeLessThanOrEqual(box.x + box.width + 1);
    }
    await check(page, w, info, 'node-device-dialog');
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(card.getByText('esp32 board')).toBeVisible();
    const devices = await api<{ items: { label: string; expose: boolean; allowed_projects: string[] }[] }>(
      page,
      `/nodes/${nodes.items[0]!.id}/devices`,
    );
    expect(devices.items.find((d) => d.label === 'esp32 board')?.expose).toBe(true);
    expect(devices.items.find((d) => d.label === 'esp32 board')?.allowed_projects).toHaveLength(1);
    // Back to the seeded state for the other screens (both projects share the master).
    const id = (devices.items as unknown as { id: string; label: string }[]).find((d) => d.label === 'esp32 board')!.id;
    const reset = await page.request.patch(`${base()}/api/v1/nodes/${nodes.items[0]!.id}/devices/${id}`, {
      data: { label: '', expose: false, allowed_projects: [], all_projects: false },
    });
    expect(reset.ok()).toBe(true);
  });
  await step(page, 'node detail: GPU share in the device dialog; the run shows its GPUs (VM-273)', async () => {
    const nodes = await api<{ items: Item[] }>(page, '/nodes');
    const nodeId = nodes.items[0]!.id;
    await page.goto(`${base()}/nodes/${nodeId}/devices`);
    await settle(page);
    const card = page.locator('section', { hasText: 'Devices' }).filter({ hasText: 'backup stick' });
    await card.getByRole('button', { name: 'Edit NVIDIA GeForce RTX 4060 Ti' }).click();
    const dialog = page.getByRole('dialog');
    const share = dialog.getByRole('radiogroup', { name: 'GPU share' });
    await expect(share.getByRole('radio', { name: 'exclusive' })).toHaveAttribute('aria-checked', 'true');
    // GPUs have Share instead of the Exclusive checkbox.
    await expect(dialog.getByText('Exclusive — one run at a time')).toHaveCount(0);
    await expect(dialog.getByText('One run at a time: the run holding it locks it until it ends.')).toBeVisible();
    await expect(dialog.getByLabel(/Max shared runs/)).toHaveCount(0);
    await share.getByRole('radio', { name: 'shared' }).click();
    const max = dialog.getByLabel(/Max shared runs/);
    await max.fill('65');
    await expect(dialog.getByText('A whole number from 1 to 64.')).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Save' })).toBeDisabled();
    await check(page, w, info, 'node-gpu-share-error');
    await max.fill('3');
    await expect(dialog.getByText('A whole number from 1 to 64.')).toHaveCount(0);
    await check(page, w, info, 'node-gpu-share-dialog');
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(card.getByText('shared · up to 3 runs')).toBeVisible();
    await check(page, w, info, 'node-gpu-shared');
    const devices = await api<{ items: { id: string; kind: string; share: string; max_shared_runs: number | null }[] }>(
      page,
      `/nodes/${nodeId}/devices`,
    );
    const gpu = devices.items.find((d) => d.kind === 'gpu')!;
    expect(gpu).toMatchObject({ share: 'shared', max_shared_runs: 3 });
    // Back to the seeded state for the other screens.
    const reset = await page.request.patch(`${base()}/api/v1/nodes/${nodeId}/devices/${gpu.id}`, {
      data: { share: 'exclusive', max_shared_runs: null },
    });
    expect(reset.ok()).toBe(true);

    // The seeded running shop run got gpu0: its header and details say so.
    const shop = await api<Item>(page, '/projects/shop');
    const runs = (await api<{ items: Item[] }>(page, `/runs?project=${shop.id}&limit=50`)).items;
    const live = runs.find((r) => r.status === 'running')!;
    expect(live, LIVE_SHOP_RUN).toBeTruthy();
    await page.goto(`${base()}/projects/shop/runs/${live.id}`);
    await settle(page);
    const facts = page.getByRole('definition').filter({ hasText: 'gpu0 (nvidia #0)' }).first();
    await expect(facts).toBeVisible();
    await page.goto(`${base()}/projects/shop/runs/${live.id}?tab=details`);
    await settle(page);
    // The Versions card has a GPUs row besides the header fact.
    await expect(page.locator('dl > div', { hasText: 'GPUs' }).getByText('gpu0 (nvidia #0)')).toBeVisible();
    await check(page, w, info, 'run-details-gpus');
  });
  await step(
    page,
    'node logs: the last lines a disconnected node sent, level filter, download, live follow (VM-470)',
    async () => {
      const node = (await api<{ items: { id: string; name: string }[] }>(page, '/nodes')).items[0]!;
      await page.goto(`${base()}/nodes/${node.id}/logs`);
      await settle(page);
      await expect(page.getByRole('link', { name: 'Logs' })).toHaveAttribute('aria-current', 'page');
      const log = page.getByRole('log', { name: 'Node log' });
      // The seeded node never connected to this master: the lines it sent last, and no Live.
      await expect(log.getByRole('listitem')).toHaveCount(10);
      await expect(page.getByText(`${node.name} is not connected`)).toBeVisible();
      await expect(log).toContainText('деплой у «бухгалтерія»: ціль prod-pi готова');
      await expect(page.getByRole('switch', { name: 'Live' })).toBeDisabled();
      await check(page, w, info, 'node-logs');
      await page.getByRole('radio', { name: 'Errors' }).click();
      await expect(log.getByRole('listitem')).toHaveCount(1);
      await expect(log.getByRole('listitem')).toContainText('image pull failed');
      await page.getByRole('radio', { name: 'Warnings' }).click();
      await expect(log.getByRole('listitem')).toHaveCount(3);
      const [download] = await Promise.all([
        page.waitForEvent('download'),
        page.getByRole('button', { name: 'Download the shown lines' }).click(),
      ]);
      expect(download.suggestedFilename()).toMatch(new RegExp(`^${node.name}-node-\\d{8}-\\d{6}\\.log$`));
      const text = readFileSync(await download.path(), 'utf8')
        .split('\n')
        .filter(Boolean);
      expect(text).toHaveLength(3);
      expect(text[0]).toMatch(/^\S+Z {2}WARN {3}disconnected \(1006\)/);

      // A connected node of protocol 36 (stubbed): Live follows its NDJSON stream.
      const live = (seq: number, level: string, text: string) =>
        JSON.stringify({ seq, at: new Date(Date.now() - (3 - seq) * 1000).toISOString(), level, text });
      await page.route(/\/api\/v1\/nodes\/[^/]+\/logs\?/, async (r) => {
        if (r.request().url().includes('follow=true')) {
          return r.fulfill({
            contentType: 'application/x-ndjson',
            body: `${live(1, 'info', 'state connected')}\n${live(2, 'error', 'heartbeat failed: socket hang up')}\n`,
          });
        }
        const res = await r.fetch();
        const body = (await res.json()) as Record<string, unknown>;
        return r.fulfill({ response: res, json: { ...body, connected: true, live: true, live_reason: null } });
      });
      await page.reload();
      await settle(page);
      await page.getByRole('radio', { name: 'All' }).click();
      await expect(page.getByText(`${node.name} is not connected`)).toHaveCount(0);
      await page.getByRole('switch', { name: 'Live' }).click();
      await expect(log.getByRole('listitem')).toHaveCount(2);
      await expect(log).toContainText('heartbeat failed: socket hang up');
      // The stub's stream ends at once, as when the node disconnects.
      await expect(page.getByText('The live follow ended: the node disconnected.')).toBeVisible();
      await check(page, w, info, 'node-logs-live');
    },
  );
  expect(w.problems).toEqual([]);
});

test('nodes: node detail settings and resources', async ({ page }, info) => {
  test.setTimeout(240_000);
  const w = watch(page);
  await step(
    page,
    'node resources: the table links to Settings; the GPU expose switch changes schedulability (VM-19, VM-2799)',
    async () => {
      const nodes = await api<{ items: Item[] }>(page, '/nodes');
      const id = nodes.items[0]!.id;
      await page.goto(`${base()}/nodes/${id}/resources`);
      await settle(page);
      // The numbers are text; they are changed on the Settings tab only (VM-2799).
      const table = page.getByRole('table', { name: 'Resources' });
      await expect(table).toContainText('7.9');
      await expect(table.getByRole('textbox')).toHaveCount(0);
      expect(await table.evaluate((e) => e.scrollWidth <= e.parentElement!.clientWidth + 1)).toBe(true);
      await page.getByRole('link', { name: 'Edit in Settings' }).click();
      await expect(page).toHaveURL(/\/settings\?section=capacity$/);
      await expect(page.locator('[data-key="allocatable.cpus"]')).toBeVisible();
      await page.goBack();

      // GPUs: the seeded GPU is not exposed; exposing it moves it on to the next blocker (no nvidia runtime here).
      const gpus = page.getByRole('list', { name: 'GPUs' });
      await expect(gpus.getByText('not exposed').first()).toBeVisible();
      await check(page, w, info, 'node-resources-gpus');
      const toggle = gpus.getByRole('switch', { name: 'Expose NVIDIA GeForce RTX 4060 Ti' });
      await toggle.click();
      await expect(toggle).toHaveAttribute('aria-checked', 'true');
      await expect(gpus.getByText('unusable here')).toBeVisible();
      const devices = await api<{ items: { id: string; kind: string; expose: boolean }[] }>(
        page,
        `/nodes/${id}/devices`,
      );
      const gpu = devices.items.find((d) => d.kind === 'gpu')!;
      expect(gpu.expose).toBe(true);
      await check(page, w, info, 'node-resources-gpu-exposed');
      await toggle.click();
      await expect(toggle).toHaveAttribute('aria-checked', 'false');
      const reset = await page.request.patch(`${base()}/api/v1/nodes/${id}/devices/${gpu.id}`, {
        data: { expose: false },
      });
      expect(reset.ok()).toBe(true);
    },
  );
  await step(
    page,
    'node detail: Settings — sections, search, staged edits with the save bar, a knob dialog, Reset section (VM-134, VM-363)',
    async () => {
      // Many steps with a screenshot each: about 20 s on a loaded 8-core host, so 30 s was too tight (VM-540).
      const nodes = await api<{ items: Item[] }>(page, '/nodes');
      const id = nodes.items[0]!.id;
      await page.goto(`${base()}/nodes/${id}/settings`);
      await settle(page);
      const card = page.getByTestId('node-settings');
      const index = card.getByRole('navigation', { name: 'Settings sections' });
      for (const s of [
        'Capacity & reserve',
        'Per-run limits',
        'Concurrency',
        'Placement',
        'Runtime & isolation',
        'Disk & cleanup',
        'Health & thermal',
        'Maintenance',
        'Mounts & env',
      ]) {
        await expect(index.getByRole('button', { name: s })).toBeVisible();
      }
      // One section at a time (VM-2787), the first one to start with.
      await expect(card.getByRole('region')).toHaveCount(1);
      await expect(card.getByRole('region', { name: 'Capacity & reserve' })).toBeVisible();
      await check(page, w, info, 'node-settings');
      await index.getByRole('button', { name: 'Placement' }).click();
      // No roadmap jargon, and the Cordon / drain row names only actions that exist (UI audit VM-350).
      const text = await card.innerText();
      expect(text).not.toMatch(/VM-\d+/);
      const hint = card.locator('[data-key="status"]');
      await expect(hint).not.toContainText('above');
      if (/in the header/.test(await hint.innerText())) {
        await expect(page.getByRole('button', { name: /^(Cordon|Uncordon)$/ })).toBeVisible();
      }
      // The menu chooses the section.
      await index.getByRole('button', { name: 'Health & thermal' }).click();
      await expect(card.getByRole('region', { name: 'Health & thermal' })).toBeVisible();
      await expect(page).toHaveURL(/section=health/);
      // Search over label, key and description.
      const search = card.getByRole('searchbox', { name: 'Find a setting' });
      await search.fill('oom');
      await expect(card.locator('[data-key="runs.oom_score_adj"]')).toBeVisible();
      await expect(card.locator('[data-key="runs.swap_mb"]')).toBeVisible(); // "OOM-killed" in its description
      await expect(card.locator('[data-key="max_runs"]')).toHaveCount(0);
      await check(page, w, info, 'node-settings-search');
      await search.fill('no such knob at all');
      await expect(card.getByText('No setting matches “no such knob at all”.')).toBeVisible();
      await search.fill('');
      // Staged edits: a wrong value is marked in the row and blocks Save; two good ones are named by the save bar.
      await index.getByRole('button', { name: 'Per-run limits' }).click();
      const swap = card.locator('[data-key="runs.swap_mb"]');
      await swap.getByRole('textbox', { name: 'Swap per run' }).fill('-5');
      await expect(swap.getByText('runs.swap_mb must be at least 0')).toBeVisible();
      const bar = page.getByRole('region', { name: 'Unsaved changes' });
      await expect(bar.getByRole('button', { name: /^Save/ })).toBeDisabled();
      await swap.getByRole('textbox', { name: 'Swap per run' }).fill('512');
      // A staged edit survives choosing another section.
      await index.getByRole('button', { name: 'Health & thermal' }).click();
      await card
        .locator('[data-key="thermal_policy"]')
        .getByRole('combobox', { name: 'Thermal policy' })
        .selectOption('refuse');
      await expect(bar).toContainText('2 changes · Swap per run, Thermal policy');
      await index.getByRole('button', { name: 'Per-run limits' }).click();
      await expect(swap).toHaveAttribute('data-changed', '');
      await expect(swap).toContainText('changed');
      await swap.scrollIntoViewIfNeeded();
      await check(page, w, info, 'node-settings-changed');
      await bar.screenshot({ path: join(SHOTS, info.project.name, 'node-settings-savebar.png') });
      await bar.getByRole('button', { name: 'Save 2 changes' }).click();
      await expect(bar).toHaveCount(0);
      await expect(swap.getByRole('textbox', { name: 'Swap per run' })).toHaveValue('512');
      await expect(swap.getByText('set here', { exact: true })).toBeVisible();
      let after = await api<{ settings: Record<string, unknown> }>(page, `/nodes/${id}`);
      expect(after.settings['runs.swap_mb']).toBe(512);
      expect(after.settings['thermal_policy']).toBe('refuse');
      // Discard drops staged edits.
      await swap.getByRole('textbox', { name: 'Swap per run' }).fill('256');
      await bar.getByRole('button', { name: 'Discard' }).click();
      await expect(swap.getByRole('textbox', { name: 'Swap per run' })).toHaveValue('512');
      // Range, key and description are behind the help button; lists keep their dialog.
      await swap.getByRole('button', { name: 'Help: Swap per run' }).click();
      await expect(swap).toContainText('runs.swap_mb');
      const dialog = page.getByRole('dialog');
      await index.getByRole('button', { name: 'Runtime & isolation' }).click();
      await card
        .locator('[data-key="runtime.allowed_modes"]')
        .getByRole('button', { name: 'Edit Allowed modes' })
        .click();
      // One checkbox per mode the shared list knows (VM-540: a new mode no longer breaks the count).
      await expect(dialog.getByRole('group', { name: 'Allowed modes' }).getByRole('checkbox')).toHaveCount(
        NODE_RUN_MODES.length,
      );
      await check(page, w, info, 'node-settings-dialog-modes');
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      // Reset section: names what returns to its default, then everything of the section is back to default.
      await index.getByRole('button', { name: 'Per-run limits' }).click();
      const perRun = card.getByRole('region', { name: 'Per-run limits' });
      await perRun.getByRole('button', { name: 'Reset section' }).click();
      await expect(dialog).toContainText('Swap per run');
      await check(page, w, info, 'node-settings-reset-section');
      await dialog.getByRole('button', { name: 'Reset to defaults' }).click();
      await expect(dialog).toHaveCount(0);
      await expect(swap.getByRole('textbox', { name: 'Swap per run' })).toHaveValue('');
      await expect(swap.getByText('set here', { exact: true })).toHaveCount(0);
      after = await api<{ settings: Record<string, unknown> }>(page, `/nodes/${id}`);
      expect(after.settings['runs.swap_mb']).toBeUndefined();
      // The other section's change stays; put it back for the next tests.
      expect(after.settings['thermal_policy']).toBe('refuse');
      await page.request.patch(`${base()}/api/v1/nodes/${id}`, { data: { settings: { thermal_policy: null } } });
    },
  );
  await step(
    page,
    'node detail: Settings → Mounts & env — empty, add dialogs with errors, filled, remove (VM-135)',
    async () => {
      // Many steps with a screenshot each: about 20 s on a loaded 8-core host, so 30 s was too tight (VM-540).
      const nodes = await api<{ items: Item[] }>(page, '/nodes');
      const id = nodes.items[0]!.id;
      await page.goto(`${base()}/nodes/${id}/settings`);
      await settle(page);
      const card = page.getByTestId('node-settings');
      await card
        .getByRole('navigation', { name: 'Settings sections' })
        .getByRole('button', { name: 'Mounts & env' })
        .click();
      const panel = page.getByTestId('node-mounts');
      await panel.scrollIntoViewIfNeeded();
      await expect(panel.getByText('No mounts of your own yet.')).toBeVisible();
      await expect(panel.getByText('/vibem/cache')).toBeVisible();
      await check(page, w, info, 'node-mounts-empty');
      // A forbidden source is refused in the dialog (shared rules), then a valid rw mount with a long path and scope.
      await panel.getByRole('button', { name: 'Add mount' }).click();
      const dialog = page.getByRole('dialog');
      await dialog.getByPlaceholder('/srv/models').fill('/home/pi/.claude');
      await dialog.getByRole('button', { name: 'Add' }).click();
      await expect(dialog.getByText(/hard rule 5/)).toBeVisible();
      await check(page, w, info, 'node-mounts-dialog-error');
      const long = '/mnt/nas/very-long-shared-directory-name-for-datasets/計算結果/2026-11-30/models-and-checkpoints';
      await dialog.getByPlaceholder('/srv/models').fill(long);
      await dialog.getByRole('radio', { name: 'Read-write' }).click();
      await dialog.getByRole('checkbox', { name: 'Required' }).check();
      await dialog.getByRole('checkbox', { name: 'dev' }).check();
      await dialog.getByRole('checkbox', { name: 'test' }).check();
      await expect(dialog.getByText(/Runs can change and delete files there/)).toBeVisible();
      await check(page, w, info, 'node-mounts-dialog-rw');
      await dialog.getByRole('button', { name: 'Add' }).click();
      await expect(dialog).toHaveCount(0);
      await expect(panel.locator('[data-mount="m1"]')).toContainText('modes dev, test');
      // Env: a reserved name is refused, a value and a secret ref are added.
      await panel.getByRole('button', { name: 'Add env var' }).click();
      await dialog.getByPlaceholder('HF_HOME').fill('PATH');
      await dialog.getByRole('button', { name: 'Add' }).click();
      await expect(dialog.getByText(/env name PATH is reserved/)).toBeVisible();
      await dialog.getByPlaceholder('HF_HOME').fill('HF_HOME');
      await dialog.getByPlaceholder('/srv/models').fill('/data/models');
      await dialog.getByRole('button', { name: 'Add' }).click();
      await expect(dialog).toHaveCount(0);
      await panel.getByRole('button', { name: 'Add env var' }).click();
      await dialog.getByPlaceholder('HF_HOME').fill('HF_TOKEN');
      await dialog.getByRole('radio', { name: 'Vault secret' }).click();
      await dialog.getByPlaceholder('HF_TOKEN').fill('HUB_TOKEN');
      await dialog.getByRole('radio', { name: 'Selected' }).click();
      await dialog.getByRole('combobox', { name: 'Add a project' }).fill('shop');
      await dialog.getByRole('option', { name: 'Shop', exact: true }).click();
      await dialog.getByRole('button', { name: 'Add' }).click();
      await expect(dialog).toHaveCount(0);
      await expect(panel.locator('[data-env="HF_TOKEN"]')).toContainText('secret HUB_TOKEN');
      await panel.scrollIntoViewIfNeeded();
      await check(page, w, info, 'node-mounts-filled');
      // Remove asks first.
      await panel.getByRole('button', { name: 'Remove env var HF_HOME' }).click();
      await check(page, w, info, 'node-mounts-remove');
      await dialog.getByRole('button', { name: 'Remove' }).click();
      await expect(dialog).toHaveCount(0);
      await expect(panel.locator('[data-env="HF_HOME"]')).toHaveCount(0);
      // Clean up for the other screens.
      for (const path of [`/nodes/${id}/mounts/m1`, `/nodes/${id}/env/HF_TOKEN`]) {
        expect((await page.request.delete(`${base()}/api/v1${path}`)).ok(), `DELETE ${path}`).toBe(true);
      }
    },
  );
  await step(
    page,
    'node detail: Allowed modes keeps a mode the page does not know; unticking dev/test saves (VM-342)',
    async () => {
      const nodes = await api<{ items: Item[] }>(page, '/nodes');
      const id = nodes.items[0]!.id;
      // The seeded node never connects: about a minute after the master starts, its sweep marks the node unreachable,
      // which bumps the node's version. Landing on that moment with the dialog open made Save stale ('Stale version:
      // expected 2, current is 3', VM-662). Wait until the sweep has nothing left to change (it only flips ready/draining).
      await expect
        .poll(async () => (await api<{ status: string }>(page, `/nodes/${id}`)).status, { timeout: loadMs(120_000) })
        .not.toMatch(/^(ready|draining)$/);
      const key = 'runtime.allowed_modes';
      const sent: { settings?: Record<string, unknown> }[] = [];
      // A newer master: the node's value holds a mode this page's bundle has never heard of ('warp').
      await page.route(new RegExp(`/api/v1/nodes/${id}(\\?.*)?$`), async (route) => {
        const request = route.request();
        if (request.method() === 'PATCH') {
          // The master of this build does not know 'warp' either: record what the page sent, store the rest.
          const body = request.postDataJSON() as { settings?: Record<string, unknown> };
          sent.push(structuredClone(body));
          const modes = body.settings?.[key];
          if (Array.isArray(modes)) body.settings![key] = modes.filter((m) => m !== 'warp');
          return route.continue({ postData: JSON.stringify(body) });
        }
        if (request.method() !== 'GET') return route.continue();
        const response = await route.fetch();
        const node = (await response.json()) as {
          settings: Record<string, unknown>;
          effective_settings: Record<string, unknown>;
        };
        const modes = [...((node.effective_settings[key] as string[]) ?? []), 'warp'];
        node.settings[key] = modes;
        node.effective_settings[key] = modes;
        // A background refetch the page dropped meanwhile (navigation, a newer query) is already handled (VM-540).
        return route.fulfill({ response, json: node }).catch((err: Error) => {
          if (!/already handled/.test(err.message)) throw err;
        });
      });
      try {
        await page.goto(`${base()}/nodes/${id}/settings?section=runtime`);
        await settle(page);
        const card = page.getByTestId('node-settings');
        await card.locator(`[data-key="${key}"]`).getByRole('button', { name: 'Edit Allowed modes' }).click();
        const dialog = page.getByRole('dialog');
        const group = dialog.getByRole('group', { name: 'Allowed modes' });
        // Every known mode plus 'warp'.
        await expect(group.getByRole('checkbox')).toHaveCount(NODE_RUN_MODES.length + 1);
        const warp = group.locator('[data-unknown-option]');
        await expect(warp).toContainText('warp');
        await expect(warp).toContainText('unknown to this page');
        await expect(warp.getByRole('checkbox')).toBeChecked();
        await check(page, w, info, 'node-settings-modes-unknown');
        await dialog.screenshot({ path: join(SHOTS, info.project.name, 'node-settings-modes-unknown-dialog.png') });
        // Removable: unticked it stays in the list, ticked again it is kept.
        await warp.getByRole('checkbox').uncheck();
        await expect(warp).toBeVisible();
        await warp.getByRole('checkbox').check();
        await group.getByRole('checkbox', { name: 'dev', exact: true }).uncheck();
        await group.getByRole('checkbox', { name: 'test', exact: true }).uncheck();
        await dialog.getByRole('button', { name: 'Save' }).click();
        await expect(dialog).toHaveCount(0);
        expect(sent).toHaveLength(1);
        const saved = sent[0]!.settings![key] as string[];
        expect(saved).toContain('warp');
        expect(saved).not.toContain('dev');
        expect(saved).not.toContain('test');
        const after = await api<{ settings: Record<string, unknown> }>(page, `/nodes/${id}`);
        expect(after.settings[key]).toEqual(saved.filter((m) => m !== 'warp'));
      } finally {
        // In-flight GETs of the node must not fail the test once it is over (VM-540).
        await page.unrouteAll({ behavior: 'ignoreErrors' });
        await page.request.patch(`${base()}/api/v1/nodes/${id}`, { data: { settings: { [key]: null } } });
      }
    },
  );
  expect(w.problems).toEqual([]);
});

/**
 * The node page's GET of the seeded node answered as an idle node (no active runs): Remove is offered then (VM-610:
 * an online node with active runs gets a disabled Remove), for the dialog steps that stub the removal itself.
 */
async function idleNodeGet(r: Route): Promise<void> {
  const res = await r.fetch();
  const n = (await res.json()) as { runs_resources?: Record<string, unknown> };
  const runs_resources = n.runs_resources ? { ...n.runs_resources, active_runs: 0, work_runs: 0, runs: [] } : undefined;
  await r.fulfill({ response: res, json: { ...n, runs_resources } });
}
