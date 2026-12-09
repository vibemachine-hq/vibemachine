/** Split from screens.spec.ts (VM-1428): the nodes area. */
import { expect, loadMs, test, type Page, type Route } from './fixtures.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { NODE_RUN_MODES } from '../packages/shared/src/schemas/node-settings-meta.js';
import { collectSystemInfo } from '../packages/node/src/system-info.js';
import { watch, settle, check, api, LIVE_SHOP_RUN, SHOTS, base, type Item, freshNode } from './helpers.js';

test('screen node detail', { tag: '@both' }, async ({ page }, info) => {
  const w = watch(page);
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

test(
  'node detail: resource history charts CPU, memory and disk over a range (VM-310)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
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
    expect(w.problems).toEqual([]);
  },
);

test("node history: the agent's heap and working set over 24 h (VM-687)", { tag: '@both' }, async ({ page }, info) => {
  const w = watch(page);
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
  expect(w.problems).toEqual([]);
});

test(
  'node resources: allocatable edits round-trip; the GPU expose switch changes schedulability (VM-19)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const nodes = await api<{ items: Item[] }>(page, '/nodes');
    const id = nodes.items[0]!.id;
    await page.goto(`${base()}/nodes/${id}/resources`);
    await settle(page);
    const cpu = page.getByLabel('CPU allocatable (CPU)');
    await cpu.fill('abc');
    await expect(page.getByTestId('resources-save-bar')).toContainText('abc is not a number');
    await expect(page.getByRole('button', { name: 'Save 1' })).toBeDisabled();
    await check(page, w, info, 'node-resources-invalid');
    await cpu.fill('1.5');
    await page.getByLabel('Memory per-run max (MB)').fill('3072');
    await expect(page.getByTestId('resources-save-bar')).toContainText('2 changes');
    await check(page, w, info, 'node-resources-edited');
    await page.getByRole('button', { name: 'Save 2' }).click();
    await expect(page.getByTestId('resources-save-bar')).toHaveCount(0);
    let after = await api<{
      resources: { allocatable?: { cpus?: number }; limits_per_run_max?: { memory_mb?: number } };
      effective_resources: { allocatable: { cpus: number } };
    }>(page, `/nodes/${id}`);
    expect(after.resources.allocatable?.cpus).toBe(1.5);
    expect(after.resources.limits_per_run_max?.memory_mb).toBe(3072);
    expect(after.effective_resources.allocatable.cpus).toBe(1.5);
    await expect(cpu).toHaveValue('1.5');
    // Empty = back to the detected default.
    await cpu.fill('');
    await page.getByLabel('Memory per-run max (MB)').fill('');
    await page.getByRole('button', { name: 'Save 2' }).click();
    await expect(page.getByTestId('resources-save-bar')).toHaveCount(0);
    after = await api(page, `/nodes/${id}`);
    expect(after.resources.allocatable?.cpus).toBeUndefined();
    expect(after.resources.limits_per_run_max?.memory_mb).toBeUndefined();

    // GPUs: the seeded GPU is not exposed; exposing it moves it on to the next blocker (no nvidia runtime here).
    const gpus = page.getByRole('list', { name: 'GPUs' });
    await expect(gpus.getByText('not exposed').first()).toBeVisible();
    await check(page, w, info, 'node-resources-gpus');
    const toggle = gpus.getByRole('switch', { name: 'Expose NVIDIA GeForce RTX 4060 Ti' });
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
    await expect(gpus.getByText('unusable here')).toBeVisible();
    const devices = await api<{ items: { id: string; kind: string; expose: boolean }[] }>(page, `/nodes/${id}/devices`);
    const gpu = devices.items.find((d) => d.kind === 'gpu')!;
    expect(gpu.expose).toBe(true);
    await check(page, w, info, 'node-resources-gpu-exposed');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    const reset = await page.request.patch(`${base()}/api/v1/nodes/${id}/devices/${gpu.id}`, {
      data: { expose: false },
    });
    expect(reset.ok()).toBe(true);
    expect(w.problems).toEqual([]);
  },
);

test(
  'node update packages (VM-489): the button, the steps dialog, the running job and the result card; all nodes',
  { tag: '@both' },
  async ({ page }, info) => {
    // Polls the job list until the result appears: give it room on a busy master.
    test.setTimeout(60_000);
    const w = watch(page);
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
    current = job('succeeded', { result, ended_at: new Date().toISOString(), progress: { percent: 100, message: '' } });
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
    expect(w.problems).toEqual([]);
  },
);

test(
  'nodes: the run slot summary counts like the Dashboard KPI, controller sessions apart (VM-358)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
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
    const pair = `${m![1]}/${m![2]}`;
    await check(page, w, info, 'nodes-run-summary');

    await page.goto(`${base()}/`);
    if (info.project.name === 'phone') {
      const away = running > slots ? ` · ${running - slots} away` : '';
      await expect(page.getByLabel('Today at a glance')).toContainText(`${pair} slots${away} · ${sessions} sess.`);
    } else {
      const kpi = page
        .locator('section')
        .filter({ has: page.locator('div', { hasText: /^Runs$/ }) })
        .first();
      await expect(kpi).toContainText(pair);
      await expect(kpi).toContainText(note);
    }
    await check(page, w, info, 'dashboard-run-kpi');
  },
);

test(
  'nodes: runs on an unreachable node are named apart, never more used than total (VM-609)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    // One ready node with one slot and an unreachable node still holding the other running work runs.
    const runs = await api<{ items: { mode: string; status: string }[] }>(page, '/runs?limit=50');
    const work = new Set(['dev', 'test', 'merge']);
    const running = runs.items.filter((r) => work.has(r.mode) && r.status === 'running').length;
    expect(running).toBeGreaterThan(1);
    const away = running - 1;
    const OFF = '01M8OFF0000000000000000000';
    let readyId = '';
    await page.route(/\/api\/v1\/nodes(\?.*)?$/, async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      const res = await r.fetch();
      const body = (await res.json()) as { items: Record<string, unknown>[] };
      const ready: Record<string, unknown> = {
        ...freshNode(body.items[0]!),
        capacity: { ...(body.items[0]!.capacity as object), max_runs: 1 },
      };
      readyId = ready.id as string;
      const hb = ready.last_heartbeat as Record<string, unknown>;
      const off = {
        ...ready,
        id: OFF,
        name: 'old-deck',
        status: 'unreachable',
        last_heartbeat: { ...hb, at: new Date(Date.now() - 3_600_000).toISOString() },
        problems: [],
      };
      await r.fulfill({ response: res, json: { ...body, items: [ready, off] } });
    });
    await page.route(/\/api\/v1\/runs\?filter(%5B|\[)status(%5D|\])=/, async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      const res = await r.fetch();
      const body = (await res.json()) as { items: { mode: string; status: string; node_id: string | null }[] };
      let first = true;
      const items = body.items.map((x) => {
        if (!(work.has(x.mode) && x.status === 'running')) return x;
        const node_id = first ? readyId || x.node_id : OFF;
        first = false;
        return { ...x, node_id };
      });
      await r.fulfill({ response: res, json: { ...body, items } });
    });
    await page.goto(`${base()}/nodes`);
    const summary = page.getByTestId('nodes-run-summary');
    await expect(summary).toContainText(`1/1 run slots in use · ${away} on unreachable node${away === 1 ? '' : 's'}`);
    await check(page, w, info, 'nodes-run-summary-unreachable');

    await page.goto(`${base()}/`);
    if (info.project.name === 'phone') {
      await expect(page.getByLabel('Today at a glance')).toContainText(`1/1 slots · ${away} away`);
    } else {
      const kpi = page
        .locator('section')
        .filter({ has: page.locator('div', { hasText: /^Runs$/ }) })
        .first();
      await expect(kpi).toContainText('1/1');
      await expect(kpi).toContainText(`${away} on unreachable node`);
    }
    await check(page, w, info, 'dashboard-run-kpi-unreachable');
  },
);

test(
  "nodes: a run's test machine node is hidden by default, shown on request with a test machine pill in the list and the detail (VM-535, VM-667)",
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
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
    expect(w.problems).toEqual([]);
  },
);

test(
  'node detail: Docker unavailable keeps the age of the first failing heartbeat (VM-606)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const nodes = await api<{ items: Item[] }>(page, '/nodes');
    const id = nodes.items[0]!.id;
    // Docker went down 18 min ago; heartbeats kept coming (the latest 5 s ago). The master stamps the first failing
    // heartbeat as `docker_down_since` and the problem's `since` is that, not the latest heartbeat (nodes/problems.ts).
    const down = new Date(Date.now() - 18 * 60_000).toISOString();
    await page.route(`**/api/v1/nodes/${id}`, async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      const res = await r.fetch();
      const n = (await res.json()) as {
        status: string;
        problems?: unknown[];
        last_heartbeat: { at: string; docker_ok?: boolean; docker_down_since?: string };
      };
      n.status = 'ready';
      n.last_heartbeat.at = new Date(Date.now() - 5_000).toISOString();
      n.last_heartbeat.docker_ok = false;
      n.last_heartbeat.docker_down_since = down;
      n.problems = [
        {
          code: 'docker_unavailable',
          severity: 'error',
          title: 'Docker unavailable',
          message: 'The node cannot reach Docker, so container runs cannot start: start Docker on the machine.',
          since: down,
          fix: null,
        },
      ];
      await r.fulfill({ response: res, json: n });
    });
    await page.goto(`${base()}/nodes/${id}`);
    await settle(page);
    const item = page.getByRole('list', { name: 'Problems' }).getByRole('listitem').first();
    await expect(item).toContainText('Docker unavailable');
    const since = item.getByText('since 18 min ago', { exact: true });
    await expect(since).toBeVisible();
    // The absolute time in the title (DESIGN.md §6), never a raw ISO string.
    await expect(since).toHaveAttribute('title', /^\d{1,2} \w{3} \d{4}, \d\d:\d\d$/);
    await item.scrollIntoViewIfNeeded();
    await check(page, w, info, 'node-docker-down-since');
    expect(w.problems).toEqual([]);
  },
);

test(
  'node detail: a containerised node names its disk by the data dir mount, not docker-init (VM-611)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const nodes = await api<{ items: Item[] }>(page, '/nodes');
    const id = nodes.items[0]!.id;
    // The real collector over a containerised node's /proc/mounts: the root device shows up first at the docker-init
    // file bind mount; the host root is reachable only through it.
    const mountsText = [
      'overlay / overlay rw 0 0',
      '/dev/nvme0n1p2 /usr/sbin/docker-init ext4 ro 0 0',
      '/dev/nvme0n1p6 /nix ext4 ro 0 0',
      '/dev/nvme0n1p6 /etc/resolv.conf ext4 rw 0 0',
      '/dev/nvme0n1p6 /var/lib/vibemachine ext4 rw 0 0',
      '/dev/sda1 /mnt/backup btrfs rw 0 0',
    ].join('\n');
    const GB = 1024 ** 3;
    const collected = await collectSystemInfo({
      probe: {
        readFile: async (p) => (p === '/proc/mounts' ? mountsText : Promise.reject(new Error('ENOENT'))),
        exec: () => Promise.reject(new Error('no exec')),
        disk: async (p) =>
          p === '/mnt/backup' ? { total: 900 * GB, free: 400 * GB } : { total: 456 * GB, free: 250 * GB },
      },
      dockerInfo: async () => null,
      dataDir: '/var/lib/vibemachine',
      isDirectory: async (p) => !['/usr/sbin/docker-init', '/etc/resolv.conf'].includes(p),
    });
    expect(collected.mounts.map((m) => m.path)).toEqual(['/var/lib/vibemachine', '/mnt/backup']);
    await page.route(`**/api/v1/nodes/${id}`, async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      const res = await r.fetch();
      const n = (await res.json()) as {
        last_heartbeat: { system: { mounts: unknown; host: { in_container: boolean } } };
      };
      n.last_heartbeat.system.mounts = collected.mounts;
      n.last_heartbeat.system.host.in_container = true;
      await r.fulfill({ response: res, json: n });
    });
    await page.goto(`${base()}/nodes/${id}/system`);
    await settle(page);
    const disks = page.getByRole('list', { name: 'Mounts' });
    await disks.scrollIntoViewIfNeeded();
    await expect(disks.getByRole('listitem')).toHaveCount(2);
    await expect(disks.getByRole('listitem').first()).toContainText('/var/lib/vibemachine ext4');
    await expect(disks).not.toContainText('docker-init');
    await expect(disks).not.toContainText('/nix');
    await check(page, w, info, 'node-system-container-disks');
    expect(w.problems).toEqual([]);
  },
);

test(
  'node detail: a failed update check and unreadable Docker show the failure, not zeros (VM-607)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const nodes = await api<{ items: Item[] }>(page, '/nodes');
    const id = nodes.items[0]!.id;
    const checked = new Date(Date.now() - 2 * 60_000).toISOString();
    await page.route(`**/api/v1/nodes/${id}`, async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      const res = await r.fetch();
      const n = (await res.json()) as { status: string; last_heartbeat: { at: string; system: { updates?: unknown } } };
      n.status = 'ready';
      n.last_heartbeat.at = new Date().toISOString();
      n.last_heartbeat.system.updates = {
        checked_at: checked,
        manager: null,
        source: 'unavailable',
        count: 0,
        security: 0,
        packages: [],
        reboot_required: null,
        error: 'the check failed: no host access',
      };
      await r.fulfill({ response: res, json: n });
    });
    await page.route(`**/api/v1/nodes/${id}/inventory`, (r) =>
      r.fulfill({
        json: {
          node_id: id,
          node_name: 'pi',
          received_at: new Date(Date.now() - 60_000).toISOString(),
          inventory: {
            collected_at: new Date(Date.now() - 60_000).toISOString(),
            containers: [],
            images: [],
            volumes: [],
            networks: [],
            truncated: false,
            error: 'connect ENOENT /var/run/docker.sock',
          },
        },
      }),
    );
    await page.goto(`${base()}/nodes/${id}`);
    await settle(page);
    const tile = page
      .getByTestId('node-tiles')
      .locator('div')
      .filter({ hasText: /^Updates/ });
    await expect(tile).toContainText('–');
    await expect(tile).toContainText('check failed 2 min ago');
    await expect(tile).not.toContainText('checked 2 min ago');
    await expect(page.getByText('Pending updates', { exact: true })).toHaveCount(0);
    await check(page, w, info, 'node-updates-check-failed');
    await page.goto(`${base()}/nodes/${id}/system`);
    await settle(page);
    const docker = page.getByRole('region', { name: 'Docker' });
    await expect(docker.getByText('The node cannot read Docker: connect ENOENT /var/run/docker.sock')).toBeVisible();
    await expect(docker.getByText(/Start Docker on the machine/)).toBeVisible();
    await expect(docker.getByRole('button', { name: 'Check again' })).toBeVisible();
    await expect(docker).not.toContainText('0 running');
    await expect(docker).not.toContainText('No containers, images or volumes');
    await docker.scrollIntoViewIfNeeded();
    await check(page, w, info, 'node-docker-unreadable');
    expect(w.problems).toEqual([]);
  },
);

test(
  'node detail: System card platforms — QEMU-emulated, none with why (task VM-509)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const nodes = await api<{ items: Item[] }>(page, '/nodes');
    const id = nodes.items[0]!.id;
    let platforms: unknown = null;
    await page.route(`**/api/v1/nodes/${id}`, async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      const res = await r.fetch();
      const n = (await res.json()) as { last_heartbeat: { at: string; system: { platforms?: unknown } } };
      n.last_heartbeat.at = new Date().toISOString();
      if (platforms) n.last_heartbeat.system.platforms = platforms;
      await r.fulfill({ response: res, json: n });
    });
    await page.goto(`${base()}/nodes/${id}/system`);
    await settle(page);
    await expect(page.getByText('linux/arm64 (native), linux/amd64 (QEMU)')).toBeVisible();
    await page.getByText('Platforms', { exact: true }).scrollIntoViewIfNeeded();
    await check(page, w, info, 'node-platforms-qemu');
    // No emulation: says so, with the note (long text wraps on the phone).
    platforms = {
      checked_at: new Date().toISOString(),
      native: 'linux/arm64',
      emulated: [],
      source: 'host-inspect',
      note: 'qemu-x86_64 registered without the F flag: not usable in containers (install qemu-user-static or qemu-user-binfmt)',
    };
    await page.reload();
    await settle(page);
    await expect(page.getByText('linux/arm64 (native) · no emulation')).toBeVisible();
    await expect(page.getByText(/registered without the F flag/)).toBeVisible();
    await page.getByText('Platforms', { exact: true }).scrollIntoViewIfNeeded();
    await check(page, w, info, 'node-platforms-none');
    expect(w.problems).toEqual([]);
  },
);

test(
  "node detail: the node agent's own memory — a problem near its limit and the System card row (VM-551)",
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const nodes = await api<{ items: Item[] }>(page, '/nodes');
    const id = nodes.items[0]!.id;
    const used = 221;
    await page.route(`**/api/v1/nodes/${id}`, async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      const res = await r.fetch();
      const n = (await res.json()) as {
        status: string;
        problems?: { code: string }[];
        last_heartbeat: { at: string; agent_memory?: unknown };
      };
      // A fresh heartbeat (the seeded one goes stale in a long suite) with the agent at 86 % of its 256 MB limit; the
      // problem is what the master derives from it (nodes/problems.ts).
      n.status = 'ready';
      n.last_heartbeat.at = new Date().toISOString();
      n.last_heartbeat.agent_memory = { rss_mb: 142, used_mb: used, peak_mb: 249, limit_mb: 256 };
      n.problems = [
        {
          code: 'agent_memory_high',
          severity: 'warning',
          title: 'Node agent memory high — 86%',
          message:
            `The node agent uses ${used} MB of its 256 MB memory limit, file cache excluded (its process: RSS 142 MB): ` +
            "at the limit the kernel kills it and every run on the node is lost. Raise the node container's memory " +
            'limit (VIBEM_NODE_MEM_LIMIT, the install script and compose file; see INSTALL-NODE.md) and restart the node ' +
            'when no runs are active.',
          since: n.last_heartbeat.at,
          fix: null,
        } as never,
      ];
      await r.fulfill({ response: res, json: n });
    });
    await page.goto(`${base()}/nodes/${id}`);
    await settle(page);
    const card = page.getByRole('list', { name: 'Problems' });
    await expect(card.getByRole('listitem').first()).toContainText('Node agent memory high — 86%');
    await check(page, w, info, 'node-agent-memory-problem');
    await page.goto(`${base()}/nodes/${id}/system`);
    await settle(page);
    await expect(page.getByText('142 MB RSS · 221 of 256 MB limit (86%) · peak 249 MB')).toBeVisible();
    await page.getByText('Node agent', { exact: true }).scrollIntoViewIfNeeded();
    await check(page, w, info, 'node-agent-memory-system');
    expect(w.problems).toEqual([]);
  },
);

test(
  'node detail: Docker down after an ok self-test — red Health tile, the newer runtime result (VM-605)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const nodes = await api<{ items: { id: string; name: string }[] }>(page, '/nodes');
    const { id, name } = nodes.items[0]!;
    const now = Date.now();
    const at = new Date(now - 5_000).toISOString();
    await page.route(`**/api/v1/nodes/${id}`, async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      const res = await r.fetch();
      const n = (await res.json()) as {
        status: string;
        problems?: unknown[];
        last_heartbeat: { at: string; docker_ok?: boolean };
      };
      // A fresh heartbeat saying Docker is down; the problem is what the master derives from it (nodes/problems.ts).
      n.status = 'ready';
      n.last_heartbeat.at = at;
      n.last_heartbeat.docker_ok = false;
      n.problems = [
        {
          code: 'docker_unavailable',
          severity: 'error',
          title: 'Docker unavailable',
          message: 'The node cannot reach Docker, so container runs cannot start: start Docker on the machine.',
          since: at,
          fix: null,
        },
      ];
      await r.fulfill({ response: res, json: n });
    });
    // The full self-test ran 18 min ago (the master's start) and saw Docker running.
    const node = { scope: 'node', node_id: id, node_name: name, fix: null };
    const started = new Date(now - 18 * 60_000).toISOString();
    const report = (runtime: object) => ({
      trigger: 'upgrade',
      vibem_version: '1.0.0',
      started_at: started,
      finished_at: started,
      status: 'ok',
      counts: { ok: 4, warn: 0, fail: 0 },
      checks: [
        { ...node, id: 'node.connection', title: 'Node connection', status: 'ok', detail: `${name} is ready` },
        { ...node, id: 'node.version', title: 'Node version', status: 'ok', detail: `${name} runs 1.0.0` },
        { ...node, id: 'node.clock', title: 'Node clock', status: 'ok', detail: `${name}'s clock is 0.0 s ahead` },
        runtime,
      ],
    });
    const ok = {
      ...node,
      id: 'node.runtime',
      title: 'Container runtime',
      status: 'ok',
      detail: `Docker on ${name} is running`,
    };
    let doctor: object = { report: report(ok), running: false, watched_at: null };
    await page.route('**/api/v1/doctor', (r) => r.fulfill({ json: doctor }));
    // An older master that serves only the stale report: the tile still follows the node's error problem.
    await page.goto(`${base()}/nodes/${id}`);
    await settle(page);
    const health = page.getByTestId('node-tiles').locator('> div').first();
    await expect(health).toContainText('failing');
    await expect(health).toContainText('Docker unavailable');
    await expect(health).not.toContainText('ok');
    await check(page, w, info, 'node-docker-down-stale-report');
    // This master: the report with the heartbeat's newer runtime result in place, marked as newer than the full run.
    doctor = {
      report: {
        ...report({
          ...ok,
          status: 'fail',
          detail: `Docker on ${name} is not running (runs cannot start there)`,
          fix: 'Start Docker on the machine: `systemctl restart docker`, or Diagnose with controller.',
          checked_at: at,
        }),
        status: 'fail',
        counts: { ok: 3, warn: 0, fail: 1 },
      },
      running: false,
      watched_at: new Date(now - 60_000).toISOString(),
    };
    await page.reload();
    await settle(page);
    await expect(health).toContainText('1 failing');
    const runtime = page.getByRole('listitem').filter({ hasText: 'Container runtime' });
    await expect(runtime).toContainText('fail');
    await expect(runtime).toContainText('not running');
    await expect(runtime.getByTestId('check-newer')).toContainText('after the last full self-test');
    await runtime.scrollIntoViewIfNeeded();
    await check(page, w, info, 'node-docker-down-newer-result');
    expect(w.problems).toEqual([]);
  },
);

test(
  'node detail: the in-process node of master+node — the problem names the master container (VM-600)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const nodes = await api<{ items: Item[] }>(page, '/nodes');
    const id = nodes.items[0]!.id;
    await page.route(`**/api/v1/nodes/${id}`, async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      const res = await r.fetch();
      const n = (await res.json()) as {
        status: string;
        problems?: { code: string }[];
        last_heartbeat: { at: string; agent_memory?: unknown };
      };
      n.status = 'ready';
      n.last_heartbeat.at = new Date().toISOString();
      n.last_heartbeat.agent_memory = {
        rss_mb: 330,
        used_mb: 640,
        peak_mb: 760,
        limit_mb: 768,
        heap_used_mb: 150,
        heap_limit_mb: 576,
        with_master: true,
      };
      // What the master derives from it (nodes/problems.ts agentMemoryMessage with with_master).
      n.problems = [
        {
          code: 'agent_memory_high',
          severity: 'warning',
          title: 'Master + node memory high — 83%',
          message:
            'The master container (master + node agent, VIBEM_ROLE=master+node) uses 640 MB of its 768 MB memory ' +
            'limit, file cache excluded (VibeMachine process: RSS 330 MB · heap 150 of 576 MB): at the limit the kernel ' +
            "kills it, the master restarts and every run on this node is lost. Raise the master container's memory " +
            "limit (VIBEM_MEM_LIMIT in the master's compose file) and recreate it when no runs are active.",
          since: n.last_heartbeat.at,
          fix: null,
        } as never,
      ];
      await r.fulfill({ response: res, json: n });
    });
    await page.goto(`${base()}/nodes/${id}`);
    await settle(page);
    const card = page.getByRole('list', { name: 'Problems' });
    await expect(card.getByRole('listitem').first()).toContainText('Master + node memory high — 83%');
    await expect(card.getByRole('listitem').first()).toContainText('VIBEM_MEM_LIMIT');
    await check(page, w, info, 'node-master-memory-problem');
    await page.goto(`${base()}/nodes/${id}/system`);
    await settle(page);
    await page.getByText('Master + node', { exact: true }).scrollIntoViewIfNeeded();
    await expect(page.getByText('330 MB RSS · 640 of 768 MB limit (83%) · peak 760 MB')).toBeVisible();
    await check(page, w, info, 'node-master-memory-system');
    expect(w.problems).toEqual([]);
  },
);

test(
  'node detail: Node image card — disabled reason, build dialog with the 409, a running build (task VM-278)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const nodes = await api<{ items: Item[] }>(page, '/nodes');
    const id = nodes.items[0]!.id;
    // The seeded heartbeat goes stale during a long suite (the card would say offline): a fresh one, protocol as set.
    let proto = 27;
    await page.route(`**/api/v1/nodes/${id}`, async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      const res = await r.fetch();
      const n = (await res.json()) as {
        status: string;
        last_heartbeat: { at: string; system: { vibem: { protocol: number } } };
      };
      n.status = 'ready';
      n.last_heartbeat.at = new Date().toISOString();
      n.last_heartbeat.system.vibem.protocol = proto;
      await r.fulfill({ response: res, json: n });
    });
    // Protocol 27: the action is disabled with the reason.
    await page.goto(`${base()}/nodes/${id}/system`);
    await settle(page);
    const card = page.locator('section', { hasText: 'Node image' }).filter({ hasText: 'Build node image on' });
    await expect(card.getByRole('button', { name: 'Build node image on pi5-master' })).toBeDisabled();
    await expect(card.getByText(/speaks protocol 27; building needs 30 or newer/)).toBeVisible();
    await expect(card.getByText('No build on this node yet.')).toBeVisible();
    await card.scrollIntoViewIfNeeded();
    await check(page, w, info, 'node-image-disabled');
    await card.screenshot({ path: join(SHOTS, info.project.name, 'node-image-disabled-card.png') });

    // A current node (protocol 30): enabled; the master refuses (not connected, no build context).
    proto = 30;
    await page.reload();
    await settle(page);
    const build = card.getByRole('button', { name: 'Build node image on pi5-master' });
    await expect(build).toBeEnabled();
    await build.click();
    const dialog = page.getByRole('dialog', { name: 'Build node image on pi5-master?' });
    await expect(dialog.getByRole('checkbox')).toBeChecked();
    await dialog.getByRole('button', { name: 'Start build' }).click();
    await expect(dialog.locator('p.text-red')).toBeVisible();
    await check(page, w, info, 'node-image-dialog-error');
    await dialog.screenshot({ path: join(SHOTS, info.project.name, 'node-image-dialog-error-close.png') });
    await dialog.getByRole('button', { name: 'Cancel' }).click();

    // The run image (VM-314): same dialog with the run tag; the master refuses as well.
    await card.getByRole('button', { name: 'Build run image on pi5-master' }).click();
    const runDialog = page.getByRole('dialog', { name: 'Build run image on pi5-master?' });
    await expect(runDialog.getByText(/vibemachine-run:<run tag>-/)).toBeVisible();
    await runDialog.getByRole('button', { name: 'Start build' }).click();
    await expect(runDialog.locator('p.text-red')).toBeVisible();
    await check(page, w, info, 'node-image-run-dialog');
    await runDialog.screenshot({ path: join(SHOTS, info.project.name, 'node-image-run-dialog.png') });
    await runDialog.getByRole('button', { name: 'Cancel' }).click();

    // A running build of this node: progress, link to the job, the action waits.
    const now = new Date().toISOString();
    await page.route('**/api/v1/jobs?*', async (r) => {
      if (!r.request().url().includes('node.image_build')) return r.fallback();
      await r.fulfill({
        json: {
          items: [
            {
              id: '01JOB00000000000000IMGBLD',
              kind: 'node.image_build',
              status: 'running',
              scope: 'node',
              node_id: id,
              progress: {
                percent: 42,
                message: '#9 [build 7/12] RUN pnpm --filter @vibem/web build — a long step name',
              },
              error: null,
              result: null,
              created_at: now,
              started_at: now,
              ended_at: null,
            },
          ],
          next_cursor: null,
        },
      });
    });
    await page.reload();
    await settle(page);
    await expect(card.getByText('A build is running on this node.')).toBeVisible();
    await expect(card.getByRole('link', { name: 'Open job' })).toHaveAttribute(
      'href',
      '/activity/jobs?job=01JOB00000000000000IMGBLD',
    );
    await expect(card.getByRole('button', { name: 'Build node image on pi5-master' })).toBeDisabled();
    await expect(card.getByRole('button', { name: 'Build run image on pi5-master' })).toBeDisabled();
    await check(page, w, info, 'node-image-running');
    await card.screenshot({ path: join(SHOTS, info.project.name, 'node-image-running-card.png') });
  },
);

test(
  'node detail: devices — discovered list and the settings dialog (tasks 518, 521)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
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
    const picker = dialog.getByRole('group', { name: 'Projects' });
    await expect(picker.getByText('No run gets it until you pick a project.')).toBeVisible();
    await picker.getByRole('checkbox').nth(1).check();
    await expect(picker.getByText('No run gets it until you pick a project.')).toHaveCount(0);
    // Long (Cyrillic) project names stay inside the dialog.
    expect(await picker.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    const box = (await dialog.boundingBox())!;
    for (const label of await picker.locator('label').all()) {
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
    expect(w.problems).toEqual([]);
  },
);

test(
  'node detail: GPU share in the device dialog; the run shows its GPUs (VM-273)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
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
    expect(w.problems).toEqual([]);
  },
);

test(
  'node detail: Settings — sections, search, staged edits with the save bar, a knob dialog, Reset section (VM-134, VM-363)',
  { tag: '@both' },
  async ({ page }, info) => {
    // Many steps with a screenshot each: about 20 s on a loaded 8-core host, so 30 s was too tight (VM-540).
    test.setTimeout(60_000);
    const w = watch(page);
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
      await expect(card.getByRole('region', { name: s })).toHaveCount(1);
    }
    await check(page, w, info, 'node-settings');
    // No roadmap jargon, and the Cordon / drain row names only actions that exist (UI audit VM-350).
    const text = await card.innerText();
    expect(text).not.toMatch(/VM-\d+/);
    const hint = card.locator('[data-key="status"]');
    await expect(hint).not.toContainText('above');
    if (/in the header/.test(await hint.innerText())) {
      await expect(page.getByRole('button', { name: /^(Cordon|Uncordon)$/ })).toBeVisible();
    }
    // The index jumps to a section.
    await index.getByRole('button', { name: 'Health & thermal' }).click();
    await expect(card.getByRole('region', { name: 'Health & thermal' })).toBeInViewport();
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
    const swap = card.locator('[data-key="runs.swap_mb"]');
    await swap.getByRole('textbox', { name: 'Swap per run' }).fill('-5');
    await expect(swap.getByText('runs.swap_mb must be at least 0')).toBeVisible();
    const bar = page.getByRole('region', { name: 'Unsaved changes' });
    await expect(bar.getByRole('button', { name: /^Save/ })).toBeDisabled();
    await swap.getByRole('textbox', { name: 'Swap per run' }).fill('512');
    await card
      .locator('[data-key="thermal_policy"]')
      .getByRole('combobox', { name: 'Thermal policy' })
      .selectOption('refuse');
    await expect(bar).toContainText('2 changes · Swap per run, Thermal policy');
    await expect(swap).toHaveAttribute('data-changed', '');
    await expect(swap).toContainText('changed');
    await swap.scrollIntoViewIfNeeded();
    await check(page, w, info, 'node-settings-changed');
    await bar.screenshot({ path: join(SHOTS, info.project.name, 'node-settings-savebar.png') });
    await bar.getByRole('button', { name: 'Save 2 changes' }).click();
    await expect(bar).toHaveCount(0);
    await expect(swap.getByText('512 MB', { exact: true })).toBeVisible();
    await expect(swap.getByText('node', { exact: true })).toBeVisible();
    let after = await api<{ settings: Record<string, unknown> }>(page, `/nodes/${id}`);
    expect(after.settings['runs.swap_mb']).toBe(512);
    expect(after.settings['thermal_policy']).toBe('refuse');
    // Discard drops staged edits.
    await swap.getByRole('textbox', { name: 'Swap per run' }).fill('256');
    await bar.getByRole('button', { name: 'Discard' }).click();
    await expect(swap.getByRole('textbox', { name: 'Swap per run' })).toHaveValue('512');
    // A knob dialog keeps its range check and its list controls.
    await swap.getByRole('button', { name: 'Edit Swap per run' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('textbox').fill('-5');
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(dialog.getByText('runs.swap_mb must be at least 0')).toBeVisible();
    await check(page, w, info, 'node-settings-dialog-error');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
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
    const perRun = card.getByRole('region', { name: 'Per-run limits' });
    await perRun.getByRole('button', { name: 'Reset section' }).click();
    await expect(dialog).toContainText('Swap per run');
    await check(page, w, info, 'node-settings-reset-section');
    await dialog.getByRole('button', { name: 'Reset to defaults' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(swap.getByText('0 MB', { exact: true })).toBeVisible();
    after = await api<{ settings: Record<string, unknown> }>(page, `/nodes/${id}`);
    expect(after.settings['runs.swap_mb']).toBeUndefined();
    // The other section's change stays; put it back for the next tests.
    expect(after.settings['thermal_policy']).toBe('refuse');
    await page.request.patch(`${base()}/api/v1/nodes/${id}`, { data: { settings: { thermal_policy: null } } });
    expect(w.problems).toEqual([]);
  },
);

test(
  'node detail: Allowed modes keeps a mode the page does not know; unticking dev/test saves (VM-342)',
  { tag: '@both' },
  async ({ page }, info) => {
    test.setTimeout(150_000);
    const w = watch(page);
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
      await page.goto(`${base()}/nodes/${id}/settings`);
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
      expect(w.problems).toEqual([]);
    } finally {
      // In-flight GETs of the node must not fail the test once it is over (VM-540).
      await page.unrouteAll({ behavior: 'ignoreErrors' });
      await page.request.patch(`${base()}/api/v1/nodes/${id}`, { data: { settings: { [key]: null } } });
    }
  },
);

test(
  'node detail: Settings → Mounts & env — empty, add dialogs with errors, filled, remove (VM-135)',
  { tag: '@both' },
  async ({ page }, info) => {
    // Many steps with a screenshot each: about 20 s on a loaded 8-core host, so 30 s was too tight (VM-540).
    test.setTimeout(60_000);
    const w = watch(page);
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
    await dialog.getByPlaceholder('all').fill('demo');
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
    expect(w.problems).toEqual([]);
  },
);

test(
  'node detail: Mounts & env shows whether the node found each source (VM-226)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const nodes = await api<{ items: Item[] }>(page, '/nodes');
    const id = nodes.items[0]!.id;
    const long = '/mnt/nas/very-long-shared-directory-name-for-datasets/計算結果/2026-11-30/models-and-checkpoints';
    await page.route(`**/api/v1/nodes/${id}`, async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      try {
        const res = await r.fetch();
        const body = (await res.json()) as Record<string, unknown> & { last_heartbeat?: Record<string, unknown> };
        await r.fulfill({
          response: res,
          json: {
            ...body,
            mounts: [
              { id: 'm1', source: '/srv/models', target: '/data/models', mode: 'ro', scope: {}, required: true },
              { id: 'm2', source: long, target: '/data/out', mode: 'rw', scope: { modes: ['dev'] }, required: true },
            ],
            last_heartbeat: {
              ...(body.last_heartbeat ?? {}),
              mount_sources: [
                { source: '/srv/models', present: true, problem: null },
                { source: long, present: false, problem: `source ${long} is missing on this node` },
              ],
            },
          },
        });
      } catch {
        // The poll outlived the test (page closing).
      }
    });
    await page.goto(`${base()}/nodes/${id}/settings`);
    await settle(page);
    const card = page.getByTestId('node-settings');
    await card
      .getByRole('navigation', { name: 'Settings sections' })
      .getByRole('button', { name: 'Mounts & env' })
      .click();
    const panel = page.getByTestId('node-mounts');
    await panel.scrollIntoViewIfNeeded();
    await expect(panel.locator('[data-mount="m1"]').getByText('present', { exact: true })).toBeVisible();
    await expect(panel.locator('[data-mount="m2"]').getByText('missing', { exact: true })).toBeVisible();
    await check(page, w, info, 'node-mounts-presence');
    // The panel alone, readable at a glance (the full page is long).
    await panel.screenshot({ path: join(SHOTS, info.project.name, 'node-mounts-presence-panel.png') });
    expect(w.problems).toEqual([]);
  },
);

test('node detail: Docker table with long names (tasks 365, 390)', { tag: '@both' }, async ({ page }, info) => {
  const w = watch(page);
  const nodes = await api<{ items: (Item & { name?: string })[] }>(page, '/nodes');
  const node = nodes.items[0]!;
  const at = new Date().toISOString();
  const ctr = (id: string, name: string, managed: boolean) => ({
    id,
    name,
    image: 'vibemachine-run:latest',
    state: 'running',
    status: 'Up 3 minutes',
    created_at: at,
    ports: [{ private: 3000, public: 3000, ip: '0.0.0.0', type: 'tcp' }],
    labels: managed ? { 'vibem.created_by': 'agent' } : {},
    managed,
    project_id: null,
    kind: managed ? 'test_stack' : null,
    run_id: null,
  });
  const containers = [
    ctr('a1', 'test-container-with-a-long-name-1', false),
    ctr('a2', 'vibem-run-sandbox-01jrun0000000000abcdef', false),
    ctr('a3', 'syncmusic-it-c5260f0c1d2e-db-1', false),
    ctr('a4', 'syncmusic-it-c5260f0c1d2e-web-1', false),
    // Managed test-stack rows carry four actions; names differ only at the end (task 396).
    ctr('m1', 'syncmusic-it-c526a1b2-very-long-container-name-01', true),
    ctr('m2', 'syncmusic-it-c526a1b2-very-long-container-name-02', true),
  ];
  await page.route(`**/api/v1/nodes/${node.id}/inventory`, (r) =>
    r.fulfill({
      json: {
        node_id: node.id,
        node_name: node.name ?? 'node',
        received_at: at,
        inventory: {
          collected_at: at,
          containers,
          images: [],
          volumes: [],
          networks: [],
          truncated: false,
          error: null,
        },
      },
    }),
  );
  await page.goto(`${base()}/nodes/${node.id}/system`);
  await settle(page);
  await page.getByText('syncmusic-it-c5260f0c1d2e-web-1').filter({ visible: true }).first().scrollIntoViewIfNeeded();
  // Only #main scrolls: the document never grows past the viewport (the sr-only header escaped, task 390).
  const doc = await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight);
  expect(doc, 'document taller than the viewport').toBeLessThanOrEqual(1);
  if (info.project.name === 'desktop') {
    const nameTh = page.getByRole('columnheader', { name: 'Name' }).first();
    const box = (await nameTh.boundingBox())!;
    expect(box.width, 'Name column width').toBeGreaterThanOrEqual(180);
    // Every pill stays inside its Name cell.
    const escapes = await page.evaluate(() =>
      [...document.querySelectorAll('tbody tr td:first-child')].some((td) => {
        const r = td.getBoundingClientRect();
        return [...td.querySelectorAll('span')].some((s) => s.getBoundingClientRect().right > r.right + 1);
      }),
    );
    expect(escapes, 'pill or name past the Name cell').toBe(false);
    // Row actions stay inside their cell: no button overlaps the State cell (task 396).
    const overlap = await page.evaluate(() =>
      [...document.querySelectorAll('tbody tr')].some((tr) => {
        const cells = [...tr.querySelectorAll('td')];
        const last = cells.at(-1);
        if (!last || cells.length < 3) return false;
        const left = last.getBoundingClientRect().left;
        return [...last.querySelectorAll('button')].some((b) => b.getBoundingClientRect().left < left - 0.5);
      }),
    );
    expect(overlap, 'action button outside its cell').toBe(false);
    // Names that differ only at the end render differently (middle truncation keeps the tail).
    const shown = await page.evaluate(() =>
      [...document.querySelectorAll('tbody tr td:first-child [title^="syncmusic-it-c526a1b2"]')].map((el) =>
        [...el.children].map((c) => (c.getBoundingClientRect().width > 0 ? c.textContent : '')).join('|'),
      ),
    );
    expect(shown.length).toBe(2);
    expect(shown[0]).not.toBe(shown[1]);
    // The narrow node table keeps managed rows one line high: Logs + a More-actions menu (task 401).
    const heights = await page.evaluate(() =>
      [...document.querySelectorAll('tbody tr')]
        .filter((tr) => tr.querySelector('td'))
        .map((tr) => tr.getBoundingClientRect().height),
    );
    expect(Math.max(...heights), 'row height').toBeLessThan(70);
    await page.getByRole('button', { name: /More actions for .*-01$/ }).click();
    const menu = page.getByRole('menu', { name: /More actions for .*-01$/ });
    await expect(menu.getByRole('menuitem')).toHaveText(['Stop', 'Restart', 'Remove']);
    await check(page, w, info, 'node-detail-docker-menu');
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
  }
  await check(page, w, info, 'node-detail-docker');
});

test(
  'screen provisioning: machines being added and a plan waiting for approval (task 512)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    await page.goto(`${base()}/nodes`);
    await settle(page);
    const card = page.locator('section', { hasText: 'Machines being added' });
    await expect(card).toBeVisible();
    await expect(card.getByText('gpu box', { exact: true })).toBeVisible();
    // The whole name shows on the phone too (task 516: it was cut to "g…").
    const name = card.getByText('gpu box', { exact: true });
    expect(await name.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await check(page, w, info, 'nodes-provisioning');
    const sessions = await api<{ items: { id: string; probe_name: string }[] }>(page, '/provisions');
    const gpu = sessions.items.find((s) => s.probe_name === 'gpu box')!;
    await page.goto(`${base()}/nodes/provisions/${gpu.id}`);
    await settle(page);
    await expect(page.getByRole('heading', { name: 'Provisioning gpu box' })).toBeVisible();
    await expect(page.getByText('kernel / drivers').first()).toBeVisible();
    await expect(page.getByText('GeForce RTX 4070')).toBeVisible();
    await check(page, w, info, 'provision-session');
    expect(w.problems).toEqual([]);
  },
);

test(
  'provisioning: the owner answers the agent from the session page (VM-202)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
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
    // Enter sends on the desktop; phones (Enter = new line) use the send button.
    if (info.project.name === 'phone') await page.getByRole('button', { name: 'Send to the agent' }).click();
    else await box.press('Enter');
    await expect.poll(() => sent.length).toBe(1);
    expect(sent[0]).toEqual({ text: 'Use Docker CE from docker.com — не из пакетов Debian, please.' });
    await expect(box).toHaveValue('');
    expect(w.problems).toEqual([]);
  },
);

test(
  'provisioning: Retry a failed step and Reopen a done one, with their dialogs (VM-294)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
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
    expect(w.problems).toEqual([]);
  },
);

test(
  'provisioning: a revised plan shows kept steps dimmed and the new steps to approve (VM-228)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const sessions = await api<{ items: { id: string; probe_name: string }[] }>(page, '/provisions');
    const gpu = sessions.items.find((s) => s.probe_name === 'gpu box')!;
    // The seeded plan waits for approval: make it a revision that keeps s1 (done) and s2 (skipped).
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
              ? { ...st, status: 'skipped', note: 'already present — пропущено' }
              : st,
        );
        await r.fulfill({
          response: res,
          json: { ...body, status: 'awaiting_approval', plan: { ...body.plan, steps } },
        });
      } catch {
        // The poll outlived the test (page closing).
      }
    });
    await page.goto(`${base()}/nodes/provisions/${gpu.id}`);
    await settle(page);
    await expect(page.getByText('New steps to approve')).toBeVisible();
    const kept = page.getByRole('list', { name: 'Kept steps' }).getByRole('listitem');
    await expect(kept).toHaveCount(2);
    await expect(kept.first()).toContainText('kept');
    expect(Number(await kept.first().evaluate((el) => getComputedStyle(el).opacity))).toBeLessThan(1);
    await expect(page.getByRole('list', { name: 'New steps' }).getByRole('listitem').first()).toBeVisible();
    await check(page, w, info, 'provision-revised');
    await page.getByRole('button', { name: 'Approve revised plan…' }).click();
    await expect(page.getByRole('dialog')).toContainText('Approve the revised plan');
    await check(page, w, info, 'provision-revised-approve');
    expect(w.problems).toEqual([]);
  },
);

test(
  'add node: bootstrap line, the machine shows up, manual join command (task 422)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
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
    if (new URL(base()).hostname === '127.0.0.1' || loopback)
      await expect(dialog.getByText(/You reached the master over loopback|Only a loopback address/)).toBeVisible();
    await check(page, w, info, 'add-node-manual');
    await dialog.getByRole('button', { name: 'Close', exact: true }).last().click();
    await expect(dialog).toHaveCount(0);
    expect(w.problems).toEqual([]);
  },
);

test(
  'nodes list, Add node and Remove node dialogs: cosmetics at every width and theme (VM-703)',
  { tag: '@both' },
  async ({ page }, info) => {
    test.setTimeout(180_000);
    const w = watch(page);
    const phone = info.project.name === 'phone';
    let empty = false;
    await page.route('**/api/v1/nodes?*', async (r) => {
      if (!empty || r.request().method() !== 'GET') return r.fallback();
      const res = await r.fetch();
      const body = (await res.json()) as { items: unknown[] };
      await r.fulfill({ response: res, json: { ...body, items: [] } });
    });
    const nodes = await api<{ items: { id: string; name: string }[] }>(page, '/nodes');
    const widths = phone ? [390] : [1280, 1920];
    for (const theme of ['light', 'dark'] as const) {
      for (const width of widths) {
        const tag = `vm703-${theme}${width === 1920 ? '-1920' : ''}`;
        if (!phone) await page.setViewportSize({ width, height: 900 });
        empty = false;
        await page.goto(`${base()}/nodes`);
        await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
        await page.reload();
        await settle(page);
        // Machines being added: "Open" is a link colour (--blue), the pills sit next to the name, not ~550 px away.
        const card = page.locator('section', { hasText: 'Machines being added' });
        const open = card.getByText('Open', { exact: true }).first();
        await expect(open).toBeVisible();
        const [openColor, blue] = await open.evaluate((el) => {
          const probe = document.createElement('span');
          probe.style.color = 'var(--blue)';
          el.parentElement!.appendChild(probe);
          const c = getComputedStyle(probe).color;
          probe.remove();
          return [getComputedStyle(el).color, c];
        });
        expect(openColor, `${tag}: Open link colour`).toBe(blue);
        const row = card.locator('li').filter({ has: page.getByRole('link', { name: /Provisioning session of/ }) });
        const nameBox = (await row.first().locator('div').first().boundingBox())!;
        const linkBox = (await row.first().getByRole('link').boundingBox())!;
        if (!phone) expect(linkBox.x - nameBox.x, `${tag}: pills far from the name`).toBeLessThanOrEqual(24 * 16 + 16);
        // Phone: the cluster summary takes the whole row; the buttons go below it.
        const summary = page.getByLabel('Cluster summary');
        const main = (await page.locator('#main').boundingBox())!;
        const sBox = (await summary.boundingBox())!;
        if (phone) expect(sBox.width, `${tag}: summary squeezed`).toBeGreaterThan(main.width - 64);
        await check(page, w, info, `${tag}-nodes`);

        // Add node: plain bullets, a mono docs path, no jump between the methods.
        await page.getByRole('button', { name: 'Add node' }).first().click();
        const dialog = page.getByRole('dialog');
        await expect(dialog.getByRole('list', { name: 'Owner steps' })).toBeVisible();
        await expect(dialog).not.toContainText('☐');
        expect(
          await dialog.getByRole('list', { name: 'Owner steps' }).evaluate((el) => getComputedStyle(el).listStyleType),
        ).toBe('disc');
        const top = (await dialog.boundingBox())!.y;
        await check(page, w, info, `${tag}-add-node`);
        await dialog.getByRole('radio', { name: 'Manual' }).click();
        await expect(dialog.getByRole('button', { name: 'Create join token' })).toBeVisible();
        expect(Math.abs((await dialog.boundingBox())!.y - top), `${tag}: dialog jumped`).toBeLessThanOrEqual(1);
        const docs = dialog.getByText('docs/INSTALL-NODE.md', { exact: true }).first();
        expect(await docs.evaluate((el) => getComputedStyle(el).fontFamily)).toMatch(/mono/i);
        await dialog.getByRole('radio', { name: 'Autonomous (recommended)' }).click();
        expect(Math.abs((await dialog.boundingBox())!.y - top), `${tag}: dialog jumped back`).toBeLessThanOrEqual(1);
        await dialog.getByRole('radio', { name: 'Manual' }).click();
        await dialog.getByRole('button', { name: 'Create join token' }).click();
        const cmd = dialog.getByLabel('join command', { exact: true });
        await expect(cmd).toContainText('VIBEM_JOIN_TOKEN=');
        // One variable per line, never split inside a name.
        for (const name of [
          'VIBEM_MASTER_URL',
          'VIBEM_JOIN_TOKEN',
          'VIBEM_JOIN_CA_SHA256',
          'docker compose -p vibem-node',
        ])
          if ((await cmd.innerText()).includes(name))
            expect(await onOneLine(page, '[role=dialog] pre[aria-label="join command"]', name), `${tag}: ${name}`).toBe(
              true,
            );
        // Sentence case: a loopback note starts with a capital letter.
        const note = dialog.getByText(/reached the master over loopback|loopback address of the master/i);
        if ((await note.count()) > 0) expect(await note.first().innerText()).toMatch(/^[A-Z]/);
        await check(page, w, info, `${tag}-add-node-manual`);
        await dialog.getByRole('button', { name: 'Close', exact: true }).last().click();
        await expect(dialog).toHaveCount(0);

        // Empty Nodes: a full-width empty state with Add node inside it.
        empty = true;
        await page.reload();
        await settle(page);
        const box = page.locator('section', { hasText: 'No node has joined yet' }).last();
        await expect(box.getByRole('button', { name: 'Add node' })).toBeVisible();
        await expect(page.getByRole('button', { name: 'Add node' })).toHaveCount(1);
        const tokens = page.locator('section', { hasText: 'Join tokens' }).last();
        const eBox = (await box.boundingBox())!;
        const tBox = (await tokens.boundingBox())!;
        expect(Math.abs(eBox.width - tBox.width), `${tag}: empty state narrower than the cards`).toBeLessThanOrEqual(2);
        await check(page, w, info, `${tag}-nodes-empty`);
        empty = false;

        // Remove node: the compose project name is not split.
        await page.goto(`${base()}/nodes/${nodes.items[0]!.id}`);
        await settle(page);
        await page.getByRole('button', { name: 'Remove node…' }).click();
        await expect(dialog).toContainText('The machine keeps its data');
        expect(
          await onOneLine(page, '[role=dialog]', 'docker compose -p vibem-node down'),
          `${tag}: compose command split`,
        ).toBe(true);
        await check(page, w, info, `${tag}-node-remove`);
        await dialog.getByRole('button', { name: 'Cancel' }).click();
      }
    }
    expect(w.problems).toEqual([]);
  },
);

test(
  'nodes: join tokens — empty, a long non-Latin name, revoke with a confirmation (VM-186)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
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

test(
  'provisioning: the agent state pill on the session page and in Machines being added (VM-185)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const sessions = await api<{ items: { id: string; probe_name: string }[] }>(page, '/provisions');
    const target = sessions.items.find((x) => x.probe_name === 'gpu box')!;
    // The seed has no agent runs: the master's answer gets one waiting for the owner (list) and working (detail).
    const withAgent = (state: string) => async (r: Route) => {
      if (r.request().method() !== 'GET') return r.fallback();
      try {
        const res = await r.fetch();
        const body = (await res.json()) as { items?: Record<string, unknown>[] } & Record<string, unknown>;
        const set = (x: Record<string, unknown>) =>
          x.id === target.id ? { ...x, agent: { state, run_status: 'running' } } : x;
        await r.fulfill({ response: res, json: body.items ? { ...body, items: body.items.map(set) } : set(body) });
      } catch {
        // The poll outlived the test (page closing).
      }
    };
    await page.route('**/api/v1/provisions?**', withAgent('waiting'));
    await page.route('**/api/v1/provisions', withAgent('waiting'));
    await page.route(`**/api/v1/provisions/${target.id}`, withAgent('working'));
    await page.goto(`${base()}/nodes`);
    await settle(page);
    const row = page.getByRole('link', { name: 'Provisioning session of gpu box' });
    await expect(row.getByText('Agent waiting', { exact: true })).toBeVisible();
    await row.scrollIntoViewIfNeeded();
    await check(page, w, info, 'provision-agent-waiting');
    await page.goto(`${base()}/nodes/provisions/${target.id}`);
    await settle(page);
    await expect(page.getByTestId('agent-state')).toHaveText('Agent working');
    await check(page, w, info, 'provision-agent-working');
  },
);

test(
  'node detail: Remove node… — confirmed by name, a refusal shows its reason (VM-274)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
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
    await page.getByRole('button', { name: 'Remove node…' }).click();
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
  },
);

test(
  'node detail: Remove node… on an online node with active runs names them and stays disabled (VM-610)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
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
      const n = freshNode((await res.json()) as Record<string, unknown>) as { runs_resources: Record<string, unknown> };
      await r.fulfill({
        response: res,
        json: { ...n, status: 'ready', runs_resources: { ...n.runs_resources, active_runs: 2, work_runs: 2 } },
      });
    });
    await page.goto(`${base()}/nodes/${node.id}`);
    await settle(page);
    await page.getByRole('button', { name: 'Remove node…' }).click();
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

test(
  'node detail: a removed node is not asked for again (no 404 after Remove node, VM-281)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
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
    await page.getByRole('button', { name: 'Remove node…' }).click();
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

/**
 * The node page's GET of the seeded node answered as an idle node (no active runs): Remove is offered then (VM-610:
 * an online node with active runs gets a disabled Remove), for the dialog tests that stub the removal itself.
 */
test(
  'node header, Overview and Runs tab: cosmetics online, unreachable, long name, active runs (VM-704)',
  { tag: '@both' },
  async ({ page }, info) => {
    test.setTimeout(240_000);
    const w = watch(page);
    const phone = info.project.name === 'phone';
    const node = (await api<{ items: { id: string; name: string }[] }>(page, '/nodes')).items[0]!;
    const LONG = 'build-server-in-the-basement-next-to-the-washing-machine-0123';
    let variant: 'online' | 'unreachable' | 'long' = 'online';
    await page.route(`**/api/v1/nodes/${node.id}`, async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      const res = await r.fetch();
      const n = (await res.json()) as { last_heartbeat: { at: string } | null; status: string; name: string };
      const hb = n.last_heartbeat ? { ...n.last_heartbeat, at: new Date().toISOString() } : null;
      await r.fulfill({
        response: res,
        json:
          variant === 'unreachable'
            ? { ...n, status: 'unreachable' }
            : {
                ...n,
                status: 'ready',
                cordon_reason: null,
                last_heartbeat: hb,
                ...(variant === 'long' ? { name: LONG } : {}),
              },
      });
    });
    const widths = phone ? [390] : [1280, 1920];
    for (const theme of ['light', 'dark'] as const) {
      for (const width of widths) {
        const tag = `vm704-${theme}${width === 1920 ? '-1920' : ''}`;
        if (!phone) await page.setViewportSize({ width, height: 900 });
        variant = 'online';
        await page.goto(`${base()}/nodes/${node.id}`);
        await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
        await page.reload();
        await settle(page);
        // One track length for the bars of the Live card.
        const live = page.locator('section', { has: page.getByRole('heading', { name: 'Live', exact: true }) });
        const bars = await live
          .getByRole('meter')
          .evaluateAll((els) => els.map((e) => e.getBoundingClientRect().width));
        expect(bars.length, `${tag}: meters`).toBe(3);
        expect(Math.max(...bars) - Math.min(...bars), `${tag}: bar lengths ${bars.join(', ')}`).toBeLessThanOrEqual(1);
        // Tile sub lines are never cut.
        const tiles = page.getByTestId('node-tiles');
        const cut = await tiles
          .locator('span.text-tx2')
          .evaluateAll((els) =>
            els
              .filter((e) => e.scrollHeight > e.clientHeight + 1 || e.scrollWidth > e.clientWidth + 1)
              .map((e) => e.textContent),
          );
        expect(cut, `${tag}: cut tile lines`).toEqual([]);
        // RAM: the header chip's total is the Live card's total.
        const liveRam = (
          await live.getByRole('meter', { name: 'RAM' }).locator('xpath=following-sibling::span').innerText()
        ).trim();
        const total = /\/(.+)$/.exec(liveRam)?.[1];
        if (total)
          await expect(
            page.locator('h1').locator('xpath=ancestor::section[1]').getByText(total, { exact: true }).first(),
          ).toBeVisible();
        // Phone header: name, facts, then the actions — the facts are not split by the buttons.
        const facts = (await page.getByTestId('node-facts').boundingBox())!;
        const remove = (await page.getByRole('button', { name: 'Remove node…' }).boundingBox())!;
        if (phone)
          expect(remove.y, `${tag}: actions inside the facts`).toBeGreaterThanOrEqual(facts.y + facts.height - 1);
        // Active runs: mode pill, short id like the runs list, one dash.
        const runs = page.locator('section', { has: page.getByRole('heading', { name: 'Active runs' }) });
        const rows = runs.locator('li');
        if ((await rows.count()) > 0) {
          const text = await rows.first().innerText();
          expect(text, `${tag}: run row`).toMatch(/\b(dev|test|merge|controller|chat|terminal|research|design)\b/);
          expect(text).toMatch(/run [0-9a-z]{8}/);
          // The usage line (cpu / mem / disk) uses one dash for "no value".
          const usage = await rows.locator('div.font-mono').allInnerTexts();
          expect(usage.join('\n'), `${tag}: mixed dashes`).not.toContain('—');
        }
        // Pending updates: a version never breaks inside itself (when it fits a line).
        const updates = page.locator('section', { has: page.getByRole('heading', { name: 'Pending updates' }) });
        if ((await updates.count()) > 0) {
          const split = await updates.locator('li span.font-mono span').evaluateAll((els) =>
            els
              .filter((e) => {
                const r = document.createRange();
                r.selectNodeContents(e);
                const tops = new Set([...r.getClientRects()].map((x) => Math.round(x.top)));
                return tops.size > 1 && e.scrollWidth <= (e.parentElement?.clientWidth ?? 0);
              })
              .map((e) => e.textContent),
          );
          expect(split, `${tag}: versions broken`).toEqual([]);
        }
        await check(page, w, info, `${tag}-overview`);
        await page.goto(`${base()}/nodes/${node.id}/runs`);
        await settle(page);
        await check(page, w, info, `${tag}-runs`);

        // Unreachable: one word for the state on the page.
        variant = 'unreachable';
        await page.goto(`${base()}/nodes/${node.id}`);
        await settle(page);
        await expect(tiles.getByText('unreachable', { exact: true })).toBeVisible();
        await expect(tiles.getByText('offline', { exact: true })).toHaveCount(0);
        await check(page, w, info, `${tag}-unreachable`);

        // A long name wraps on the phone (no cut) and has a title.
        variant = 'long';
        await page.reload();
        await settle(page);
        const h1 = page.locator('h1', { hasText: LONG });
        await expect(h1).toHaveAttribute('title', LONG);
        if (phone) expect(await h1.evaluate((e) => e.scrollWidth <= e.clientWidth + 1)).toBe(true);
        await check(page, w, info, `${tag}-long-name`);
      }
    }
    expect(w.problems).toEqual([]);
  },
);

test(
  'node System, Devices and Resources tabs: cosmetics at every width and theme (VM-705)',
  { tag: '@both' },
  async ({ page }, info) => {
    test.setTimeout(240_000);
    const w = watch(page);
    const phone = info.project.name === 'phone';
    const node = (await api<{ items: { id: string }[] }>(page, '/nodes')).items[0]!;
    const widths = phone ? [390] : [1280, 1920];
    for (const theme of ['light', 'dark'] as const) {
      for (const width of widths) {
        const tag = `vm705-${theme}${width === 1920 ? '-1920' : ''}`;
        if (!phone) await page.setViewportSize({ width, height: 900 });
        await page.goto(`${base()}/nodes/${node.id}/system`);
        await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
        await page.reload();
        await settle(page);
        // Docker is a card with a header like System, not a bare heading over a dashed box.
        const docker = page.getByRole('region', { name: 'Docker' });
        await expect(docker.getByRole('heading', { name: 'Docker', level: 2 })).toBeVisible();
        await expect(docker.getByLabel('Containers summary')).toBeVisible();
        expect(await docker.locator('.border-dashed').count(), `${tag}: dashed empty box`).toBe(0);
        // Disks: the long path is cut, its filesystem stays visible; TB-sized disks in TB, one precision.
        const disks = page.getByRole('list', { name: 'Mounts' });
        const long = disks.getByRole('listitem').filter({ hasText: '/mnt/very/long' });
        const fs = long.getByText('btrfs', { exact: true });
        await expect(fs).toBeVisible();
        const [fsBox, rowBox] = [(await fs.boundingBox())!, (await long.boundingBox())!];
        expect(fsBox.x + fsBox.width, `${tag}: fs cut`).toBeLessThanOrEqual(rowBox.x + rowBox.width + 1);
        await expect(long).toContainText('2.0 TB free of 3.6 TB');
        await expect(disks).toContainText('293 GB free of 469 GB');
        await check(page, w, info, `${tag}-system`);

        // Devices: one row layout — name and facts first, then pills and Edit…; the GPU's Edit dialog uses its model.
        await page.goto(`${base()}/nodes/${node.id}/devices`);
        await settle(page);
        const rows = page.getByRole('list', { name: 'Devices' }).getByRole('listitem');
        const n = await rows.count();
        for (let i = 0; i < n; i++) {
          const row = rows.nth(i);
          const name = (await row.locator('span.font-\\[600\\]').first().boundingBox())!;
          const edit = (await row.getByRole('button', { name: /^Edit / }).boundingBox())!;
          expect(
            await row
              .locator('span.font-\\[600\\]')
              .first()
              .evaluate((e) => e.scrollWidth <= e.clientWidth + 1),
          ).toBe(true);
          if (phone) expect(edit.y, `${tag}: row ${i} Edit beside the name`).toBeGreaterThan(name.y + name.height - 1);
          const unplugged = row.getByText('unplugged', { exact: true });
          if (phone && (await unplugged.count()))
            expect((await unplugged.boundingBox())!.y, `${tag}: unplugged in the name line`).toBeGreaterThan(
              name.y + 4,
            );
        }
        await check(page, w, info, `${tag}-devices`);
        await page.getByRole('button', { name: 'Edit NVIDIA GeForce RTX 4060 Ti' }).click();
        const dialog = page.getByRole('dialog');
        await expect(dialog.getByRole('heading', { name: 'Device: NVIDIA GeForce RTX 4060 Ti' })).toBeVisible();
        await expect(dialog.getByRole('textbox').first()).toHaveAttribute('placeholder', 'NVIDIA GeForce RTX 4060 Ti');
        await check(page, w, info, `${tag}-device-dialog`);
        await dialog.getByRole('button', { name: 'Cancel' }).click();

        // Resources: the GPU name is not cut, the controls row sits under it at every width; 24 h starts "yesterday".
        await page.goto(`${base()}/nodes/${node.id}/resources`);
        await settle(page);
        const gpu = page.getByRole('list', { name: 'GPUs' }).getByRole('listitem').first();
        const title = gpu.getByText('NVIDIA GeForce RTX 4060 Ti', { exact: true });
        expect(await title.evaluate((e) => e.scrollWidth <= e.clientWidth + 1), `${tag}: GPU name cut`).toBe(true);
        const tBox = (await title.boundingBox())!;
        const controls = (await gpu.getByTestId('gpu-controls').boundingBox())!;
        expect(controls.y, `${tag}: controls beside the name`).toBeGreaterThan(tBox.y + tBox.height - 1);
        await expect(page.getByText(/^yesterday \d{2}:\d{2} – now$/)).toBeVisible();
        await check(page, w, info, `${tag}-resources`);
      }
    }
    expect(w.problems).toEqual([]);
  },
);

test(
  'node Logs and Settings tabs: cosmetics at every width and theme (VM-706)',
  { tag: '@both' },
  async ({ page }, info) => {
    test.setTimeout(240_000);
    const w = watch(page);
    const phone = info.project.name === 'phone';
    const node = (await api<{ items: { id: string }[] }>(page, '/nodes')).items[0]!;
    const widths = phone ? [390] : [1280, 1920];
    for (const theme of ['light', 'dark'] as const) {
      for (const width of widths) {
        const tag = `vm706-${theme}${width === 1920 ? '-1920' : ''}`;
        if (!phone) await page.setViewportSize({ width, height: 900 });
        await page.goto(`${base()}/nodes/${node.id}/logs`);
        await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
        await page.reload();
        await settle(page);
        // Logs: the dark terminal surface in both themes, local times, the cursor on the latest line.
        const log = page.getByRole('log', { name: 'Node log' });
        await expect(log.getByRole('listitem').first()).toBeVisible();
        expect(await log.evaluate((e) => getComputedStyle(e).backgroundColor), `${tag}: log surface`).toBe(
          'rgb(11, 13, 16)',
        );
        const times = await log.locator('time').allInnerTexts();
        for (const t of times) expect(t, `${tag}: log time`).toMatch(/^(\d{1,2} [A-Z][a-z]{2} )?\d{2}:\d{2}:\d{2}$/);
        await expect(log.locator('[data-log-cursor]')).toHaveCount(1);
        await expect(log.getByRole('listitem').last().locator('[data-log-cursor]')).toHaveCount(1);
        await check(page, w, info, `${tag}-logs`);

        // Settings: 'Max terminals', named defaults in the Effective column, the index follows scrolling.
        await page.goto(`${base()}/nodes/${node.id}/settings`);
        await settle(page);
        const card = page.getByTestId('node-settings');
        await expect(card.getByText('Max terminals', { exact: true })).toBeVisible();
        await expect(card.getByText('Max terminal terminals')).toHaveCount(0);
        const dev = card.locator('[data-key="max_runs_per_mode.dev"]');
        await expect(dev.locator('span.font-mono').first()).toHaveText('no limit');
        const index = card.getByRole('navigation', { name: 'Settings sections' });
        await expect(index.getByRole('button', { name: 'Capacity & reserve' })).toHaveAttribute('aria-current', 'page');
        await check(page, w, info, `${tag}-settings`);
        // Scroll (not click) to Runtime & isolation: the index marks it.
        await card
          .getByRole('region', { name: 'Runtime & isolation' })
          .evaluate((e) => e.scrollIntoView({ block: 'start' }));
        await expect(index.getByRole('button', { name: 'Runtime & isolation' })).toHaveAttribute(
          'aria-current',
          'page',
        );
        await expect(index.getByRole('button', { name: 'Capacity & reserve' })).not.toHaveAttribute(
          'aria-current',
          'page',
        );
        await check(page, w, info, `${tag}-settings-scrolled`);
      }
    }
    expect(w.problems).toEqual([]);
  },
);

test(
  'node detail: a cordoned node says why and Uncordon brings it back; Drain drains it until uncordoned (VM-450, VM-5)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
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
        stubDraining && body.cordon_reason === 'drain' ? { ...fresh, status: 'draining', cordon_reason: null } : fresh;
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
    // stays cordoned) — Drain is disabled meanwhile and Uncordon ends the drain. The real drain is sent; the page sees
    // the node with an active run (stubDraining above), so the test does not depend on the seeded runs still running.
    await page.getByRole('button', { name: 'Drain', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: `Drain ${node.name}?` });
    await expect(dialog).toContainText('Then it stays cordoned until you uncordon it.');
    await check(page, w, info, 'node-drain-dialog');
    await dialog.getByRole('button', { name: 'Drain node' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole('status').filter({ hasText: 'Draining' })).toContainText(
      'Draining — no new runs; active runs finish, then it stays cordoned',
    );
    await expect(page.getByRole('button', { name: 'Drain', exact: true })).toBeDisabled();
    await check(page, w, info, 'node-draining');
    // The real node has the drain (draining, drained or held while offline).
    const drained = await api<{ status: string; cordon_reason: string | null }>(page, `/nodes/${node.id}`);
    expect(drained.status === 'draining' || drained.cordon_reason === 'drain').toBe(true);
    stubDraining = false;
    await page.getByRole('button', { name: 'Uncordon' }).first().click();
    await expect(page.getByRole('button', { name: 'Drain', exact: true })).toBeEnabled();
    await expect(page.getByRole('status').filter({ hasText: 'Draining' })).toHaveCount(0);
    expect((await api<{ cordon_reason: string | null }>(page, `/nodes/${node.id}`)).cordon_reason).toBeNull();
    expect(w.problems).toEqual([]);
  },
);

test(
  'nodes: the main problem in the list, every problem on the node page (VM-469)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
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
    expect(w.problems).toEqual([]);
  },
);

test(
  'node logs: the last lines a disconnected node sent, level filter, download, live follow (VM-470)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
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
    expect(w.problems).toEqual([]);
  },
);

test(
  'node detail: Remove node… — Wipe the machine, then what stays (VM-275)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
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
    await page.getByRole('button', { name: 'Remove node…' }).click();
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
    expect(w.problems).toEqual([]);
  },
);

test(
  'node detail: auto-update state in the header — channel, available, updating (VM-440)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const nodes = await api<{ items: { id: string }[] }>(page, '/nodes');
    const nodeId = nodes.items[0]!.id;
    const set = (value: string | null) =>
      page.request.patch(`${base()}/api/v1/nodes/${nodeId}`, {
        data: { settings: { 'maintenance.auto_update': value } },
      });
    try {
      await page.goto(`${base()}/nodes/${nodeId}`);
      await settle(page);
      // Off (the default): nothing in the header.
      await expect(page.getByTestId('auto-update')).toHaveCount(0);
      expect((await set('latest')).ok()).toBe(true);
      await page.reload();
      await settle(page);
      const state = page.getByTestId('auto-update');
      // This seeded master has no node image of its build in the registry: no target, the tooltip says why.
      await expect(state).toContainText('auto-update latest · no target yet');
      expect(await state.getAttribute('title')).toMatch(/nothing to update to|no node image|without a build stamp/);
      // What the node answers once a target exists (stubbed: the seeded master builds no node images).
      const target = {
        version: '0.4.1',
        commit: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        image: 'reg/vibemachine:0.4.1-arm64',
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
      expect(w.problems).toEqual([]);
    } finally {
      await set(null);
    }
  },
);

test(
  'node update: list pill, banner, dialog and the update job with its log (VM-464)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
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
        'updating deck from 0.3.9 (aaaaaaaa, protocol 30) to 0.4.0 (bbbbbbbb, protocol 33): 192.0.2.10:3100/vibemachine/vibemachine:0.4.0-amd64 and run image 192.0.2.10:3100/vibemachine/vibemachine-run:prod-bbbbbbbbbbbb-amd64',
        'node image 192.0.2.10:3100/vibemachine/vibemachine:0.4.0-amd64 is in the registry',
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
    expect(w.problems).toEqual([]);
  },
);

test(
  'add node: an agent that cannot start keeps the dialog with the reason, retry and Start anyway (VM-179)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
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
    const alert = dialog.getByRole('alert');
    await expect(alert).toContainText(refused);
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
    expect(w.problems).toEqual([]);
  },
);

test(
  'remove a machine being added: confirm by name, undo only when online, nothing left (VM-182)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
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
    await expect(dialog.getByRole('status')).toContainText(`${name} removed: 0 provisioning sessions deleted.`);
    await dialog.getByRole('button', { name: 'Close', exact: true }).last().click();
    await expect(page.getByRole('button', { name: `Remove ${name}` })).toHaveCount(0);
    const probes = await api<{ items: { name: string }[] }>(page, '/probes');
    expect(probes.items.map((p) => p.name)).not.toContain(name);
    expect(w.problems).toEqual([]);
  },
);

test(
  'screen provisioning: after the join — smoke test, node recipe, probe removed (task 511)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const sessions = await api<{ items: { id: string; probe_name: string }[] }>(page, '/provisions');
    const old = sessions.items.find((s) => s.probe_name === 'old-box')!;
    await page.goto(`${base()}/nodes/provisions/${old.id}`);
    await settle(page);
    await expect(page.getByText('After the join')).toBeVisible();
    await expect(page.getByText('smoke test failed')).toBeVisible();
    await expect(page.getByText('no usable /dev/kvm')).toBeVisible();
    await expect(page.getByText('probe removed', { exact: true })).toBeVisible();
    await check(page, w, info, 'provision-after-join');
    expect(w.problems).toEqual([]);
  },
);

test(
  'provisioning: approve the plan, then the dangerous step on its own (task 512)',
  { tag: '@both' },
  async ({ page }, info) => {
    test.skip(info.project.name === 'phone', 'one approval flow is enough (the screen test covers the phone layout)');
    const w = watch(page);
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
    expect(w.problems).toEqual([]);
  },
);

test(
  'provisioning: the agent refused for taken resources offers Start anyway with the overcommit (VM-177)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const sessions = await api<{ items: { id: string; probe_name: string }[] }>(page, '/provisions');
    const gpu = sessions.items.find((s) => s.probe_name === 'gpu box')!;
    // The session's stored error, as a refused agent start leaves it (the seeded master has no node to refuse it).
    const error =
      'the agent could not start: no node can take the run: master: not enough allocatable resources ' +
      '(memory: 4096 MB requested by 2 active runs + 2048 MB > 6014 MB)';
    await page.route(`**/api/v1/provisions/${gpu.id}`, async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      const res = await r.fetch();
      await r.fulfill({ response: res, json: { ...(await res.json()), run_id: null, error } });
    });
    const sent: unknown[] = [];
    await page.route(`**/api/v1/provisions/${gpu.id}/agent`, async (r) => {
      sent.push(r.request().postDataJSON());
      await r.fulfill({ status: 409, json: { error: { code: 'conflict', message: 'stop here', details: {} } } });
    });
    await page.goto(`${base()}/nodes/provisions/${gpu.id}`);
    await settle(page);
    const anyway = page.getByTestId('start-anyway');
    await expect(anyway).toContainText('Starting anyway overcommits the node by 130 MB; runs may be OOM-killed.');
    await check(page, w, info, 'provision-start-anyway');
    await anyway.getByRole('button', { name: 'Start anyway' }).click();
    await expect.poll(() => sent).toEqual([{ force: true }]);
    // The plain retry sends no force.
    await page.getByRole('button', { name: 'Start the agent' }).click();
    await expect.poll(() => sent.length).toBe(2);
    expect(sent[1]).toEqual({});
    expect(w.problems).toEqual([]);
  },
);

test(
  'node detail: rename from the header; the old name still opens it (VM-102)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const nodes = await api<{ items: (Item & { name: string })[] }>(page, '/nodes');
    const node = nodes.items[0]!;
    const renamed = `${node.name}-${info.project.name}`;
    await page.goto(`${base()}/nodes/${node.id}`);
    await settle(page);
    await page.getByRole('button', { name: `Rename ${node.name}` }).click();
    const dialog = page.getByRole('dialog');
    const input = dialog.getByRole('textbox', { name: 'New name' });
    await input.fill(renamed);
    await check(page, w, info, 'node-rename');
    await dialog.getByRole('button', { name: 'Rename' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole('heading', { level: 1, name: renamed })).toBeVisible();
    const old = await api<{ id: string; name: string }>(page, `/nodes/${node.name}`);
    expect(old).toMatchObject({ id: node.id, name: renamed });
    // Back to the seeded name (other screens use it).
    await page.getByRole('button', { name: `Rename ${renamed}` }).click();
    await page.getByRole('dialog').getByRole('textbox', { name: 'New name' }).fill(node.name);
    await page.getByRole('dialog').getByRole('button', { name: 'Rename' }).click();
    await expect(page.getByRole('heading', { level: 1, name: node.name })).toBeVisible();
    expect(w.problems, 'node rename: errors').toEqual([]);
  },
);

/** True when the text `needle` inside `el` renders on one line (not split by a wrap). */
async function onOneLine(page: Page, selector: string, needle: string): Promise<boolean> {
  return page
    .locator(selector)
    .first()
    .evaluate((el, n) => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let t = walker.nextNode(); t; t = walker.nextNode()) {
        const at = (t.textContent ?? '').indexOf(n);
        if (at < 0) continue;
        const range = document.createRange();
        range.setStart(t, at);
        range.setEnd(t, at + n.length);
        const tops = new Set([...range.getClientRects()].map((r) => Math.round(r.top)));
        return tops.size === 1;
      }
      return false;
    }, needle);
}

async function idleNodeGet(r: Route): Promise<void> {
  const res = await r.fetch();
  const n = (await res.json()) as { runs_resources?: Record<string, unknown> };
  const runs_resources = n.runs_resources ? { ...n.runs_resources, active_runs: 0, work_runs: 0, runs: [] } : undefined;
  await r.fulfill({ response: res, json: { ...n, runs_resources } });
}
