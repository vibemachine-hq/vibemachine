/** Split from screens.spec.ts (VM-1428): the inbox area. */
import { expect, test } from './fixtures.js';
import { watch, settle, check, api, base, type Item } from './helpers.js';

test(
  'inbox: a mirror push blocked by the pre-push scan lists the findings and its four actions (VM-869)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const projects = await api<{ items: { id: string; slug: string }[] }>(page, '/projects?limit=100');
    const shop = projects.items.find((p) => p.slug === 'shop')!;
    const id = '01JMSCAN000000000000000001';
    const c = 'c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0a1b2';
    const item = {
      id,
      version: 1,
      project_id: shop.id,
      type: 'approval',
      title: 'Mirror push blocked: workspace main to github',
      context:
        'The pre-push scan stopped the push of `workspace` `main` (`c3d4e5f6a7b8`) to the public mirror `github`: ' +
        '**scan: 3 findings (4 commits, gitleaks v8.30.1, 0.4 s)** (job 01JOBGITHUB0000000000000001).\n\n' +
        'Findings (matches redacted):\n\n' +
        `- **aws-access-token** in \`packages/api/src/config/production-settings-with-a-long-name.ts\` line 12, commit \`${c.slice(0, 12)}\`: AKIA…(20 chars)\n` +
        `- **denied-path** in \`dumps/core.38601\`, commit \`${c.slice(0, 12)}\`: core.[0-9]*\n` +
        `- **max-blob-size** in \`assets/видео-демо.mp4\`, commit \`${c.slice(0, 12)}\`: 73.4 MiB (limit 50 MiB)\n\n` +
        'A real secret must be revoked, and the commits that carry it must leave the history before any push ' +
        '(a new commit that deletes it is not enough). **Fix and retry** files a task for a dev run; **Allow this ' +
        'once** pushes now with exactly these findings accepted; **Mark false positive** adds them to ' +
        '`mirrors.scan_allow` and pushes again.',
      options: [
        { key: 'fix', label: 'Fix and retry', description: 'File a task for a dev run to remove what was found.' },
        { key: 'allow_once', label: 'Allow this once', description: 'Push now with exactly these findings accepted.' },
        {
          key: 'false_positive',
          label: 'Mark false positive',
          description: 'Add these findings to mirrors.scan_allow.',
        },
        { key: 'dismiss', label: 'Leave blocked', description: 'Do nothing; the mirror stays behind.' },
      ],
      default_option: null,
      urgency: 'urgent',
      blocking: false,
      task_ids: [],
      run_id: null,
      gate: 'mirror_scan',
      dedup_key: null,
      status: 'open',
      auto_resolve_after: null,
      auto_resolve_at: null,
      answer: null,
      thread: [],
      created_by: 'system',
      created_at: new Date(Date.now() - 5 * 60_000).toISOString(),
    };
    await page.route('**/api/v1/inbox?*', async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      const res = await r.fetch();
      const body = (await res.json()) as { items: unknown[] };
      await r.fulfill({ response: res, json: { ...body, items: [item, ...body.items] } });
    });
    await page.route(`**/api/v1/inbox/${id}`, (r) => r.fulfill({ json: item }));
    await page.goto(`${base()}/inbox?item=${id}`);
    await settle(page);
    const main = page.locator('#main');
    await expect(main.getByRole('heading', { name: 'Mirror push blocked: workspace main to github' })).toBeVisible();
    for (const label of ['Fix and retry', 'Allow this once', 'Mark false positive', 'Leave blocked']) {
      await expect(main.getByText(label, { exact: false }).filter({ visible: true }).first()).toBeVisible();
    }
    await expect(main).toContainText('AKIA…(20 chars)');
    await check(page, w, info, 'vm869-inbox-mirror-scan');
  },
);

test(
  'live inbox items wait while the pointer is over the list, then fade in (VM-691)',
  { tag: '@both' },
  async ({ page }, info) => {
    test.skip(info.project.name === 'phone', 'touch has no hover: new items come in at once');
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
  },
);

test('interaction: inbox item with a long Cyrillic question', { tag: '@both' }, async ({ page }, info) => {
  const w = watch(page);
  await page.goto(`${base()}/inbox`);
  await settle(page);
  await page.getByText('Як округлювати суми до сплати', { exact: false }).first().click();
  await check(page, w, info, 'inbox-detail');
});

test(
  'inbox: "Tap an option" only on items with option buttons — not health or approvals (VM-376)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    const phone = info.project.name === 'phone';
    const items = (await api<{ items: { id: string; type: string; title: string }[] }>(page, '/inbox?status=open'))
      .items;
    const health = items.find((i) => i.title.startsWith('The master was unreachable'))!;
    const approval = items.find((i) => i.title === 'Deploy v1.4 of Shop to production')!;
    const question = items.find((i) => i.title.startsWith('Як округлювати'))!;
    const hint = page.getByText('Tap an option to answer right away.');
    for (const theme of ['light', 'dark'] as const) {
      for (const [name, item, shown] of [
        ['health', health, false],
        ['approval', approval, false],
        ['question', question, true],
      ] as const) {
        await page.goto(`${base()}/inbox?item=${item.id}`);
        await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
        await page.reload();
        await settle(page);
        await expect(page.getByText(item.title).filter({ visible: true }).first()).toBeVisible();
        // Phone only (md:hidden): desktop says "Click an option…" instead (VM-210).
        if (shown && phone) await expect(hint).toBeVisible();
        else await expect(hint).toBeHidden();
        await check(page, w, info, `inbox-tap-option-${name}-${theme}`);
      }
    }
  },
);

test(
  'inbox: system health — shell badge, recovered and muted in the archive, mute from the item (VM-145)',
  { tag: '@both' },
  async ({ page }, info) => {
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
    const section = page.locator('section:has(> h3:text-is("Mute this check"))');
    await expect(section).toContainText('master-down');
    await check(page, w, info, 'inbox-health-detail');
    await section.getByRole('combobox').selectOption({ label: '4 hours' });
    await section.getByRole('button', { name: 'Mute' }).click();
    await expect(section.getByRole('button', { name: 'Unmute' })).toBeVisible();
    await check(page, w, info, 'inbox-health-muted');
  },
);

test(
  'inbox: Got it on health items — one, all like this, the archive pill and the Dashboard (VM-447)',
  { tag: '@both' },
  async ({ page }, info) => {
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
    const section = page.locator('section:has(> h3:text-is("Got it"))');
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

test(
  'inbox cosmetics: urgent rows carry their option buttons, Got it is secondary, stall time is human (VM-624)',
  { tag: '@both' },
  async ({ page }, info) => {
    const w = watch(page);
    // A stall item as the master writes it (stubbed: a real one needs three empty runs).
    const seeded = await api<{ items: Record<string, unknown>[] }>(page, '/inbox?status=open&type=health&limit=1');
    const at = new Date().toISOString();
    const stall = {
      ...seeded.items[0],
      id: '01KSTALLITEM0000000000000A',
      type: 'blocked',
      status: 'open',
      urgency: 'urgent',
      blocking: false,
      project_id: null,
      run_id: null,
      node_id: null,
      account_id: null,
      options: [
        { key: 'resume', label: 'Resume now' },
        { key: 'wait', label: 'Keep the cooldown' },
      ],
      default_option: null,
      answer: null,
      muted_until: null,
      dedup_key: null,
      title: 'Shop: 3 runs without progress',
      context:
        'The last 3 runs made no commits and changed no tasks or memory. The scheduler pauses this project for 60 min ' +
        '(until 13:07 UTC; config stall.cooldown_minutes); answering resumes it now.\n\n- run 01KRUN (dev, failed)',
      thread: [],
      created_at: at,
      updated_at: at,
    };
    await page.route('**/api/v1/inbox?**', async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      const url = new URL(r.request().url());
      const res = await r.fetch();
      const body = (await res.json()) as { items: Record<string, unknown>[] };
      const type = url.searchParams.get('type');
      const extra = url.searchParams.get('status') === 'open' && (!type || type === 'blocked') ? [stall] : [];
      return r.fulfill({ response: res, json: { ...body, items: [...extra, ...body.items] } });
    });
    await page.route(`**/api/v1/inbox/${stall.id}`, (r) => r.fulfill({ json: stall }));

    await page.goto(`${base()}/inbox`);
    await settle(page);
    const row = page.locator('article').filter({ hasText: 'Shop: 3 runs without progress' });
    await expect(row).toBeVisible();
    // One-click option buttons on the card at both widths (VM-930 replaced the option line and the phone buttons).
    const answer = row.getByRole('group', { name: 'Answer' });
    await expect(answer.getByRole('button', { name: /Resume now/ })).toBeVisible();
    await expect(answer.getByRole('button', { name: /Keep the cooldown/ })).toBeVisible();
    await expect(row.getByTestId('option-line')).toHaveCount(0);
    // Got it on health rows is a secondary button: no accent fill.
    const got = page.getByTestId('got-it').first().getByRole('button', { name: 'Got it', exact: true });
    await expect(got).toBeVisible();
    const [bg, accent] = await got.evaluate((el) => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--ac)';
      document.body.append(probe);
      const ac = getComputedStyle(probe).color;
      probe.remove();
      return [getComputedStyle(el).backgroundColor, ac];
    });
    expect(bg).not.toBe(accent);
    await check(page, w, info, 'vm624-inbox-list');
    // The item: a human time, no ISO stamp.
    await page.goto(`${base()}/inbox?item=${stall.id}`);
    await settle(page);
    await expect(page.getByText(/pauses this project for 60 min \(until 13:07 UTC/).first()).toBeVisible();
    expect(await page.locator('main, #main').first().innerText()).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
    await check(page, w, info, 'vm624-inbox-stall');
  },
);

test(
  'inbox: Got it for all like this only groups items of the same self-test check (VM-604)',
  { tag: '@both' },
  async ({ page }, info) => {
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
    const section = page.locator('section:has(> h3:text-is("Got it"))');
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

test(
  'inbox: design review — screenshots, Approve / Request changes with the text it needs (VM-218)',
  { tag: '@both' },
  async ({ page }, info) => {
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
    await expect.poll(() => answers).toEqual([{ option: 'changes', text: 'Show bytes, not GB; add the error state.' }]);
    expect(w.problems).toEqual([]);
  },
);

test(
  'inbox: design variants side by side — screenshots per variant, Pick one, Request changes to one (VM-504)',
  { tag: '@both' },
  async ({ page }, info) => {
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

test(
  'inbox: a Re-login account item offers Re-login with the credential dialog (task 555)',
  { tag: '@both' },
  async ({ page }, info) => {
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
  },
);

test(
  'inbox: an owner check shows its steps as a checklist; Failed needs a note, Done answers (VM-139)',
  { tag: '@both' },
  async ({ page }, info) => {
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
          context: `## Steps for the owner\n${steps}\n\n## Already verified by run:01JDEMO\nUnit tests and the fixtures e2e.\n\n${build}\n\nAnswer **Done** when it works, or **Failed** with what you saw: the task is verified or goes back to ready with your note.`,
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
    await expect(page.getByText('Already verified by')).toBeVisible();
    await expect(page.getByText('Answer **Done**')).toHaveCount(0);
    const buildBlock = page.getByTestId('owner-check-build');
    await expect(buildBlock).toContainText('Not merged yet: the work is on the run branch');
    await expect(buildBlock.locator('pre')).toContainText('git worktree add --detach /tmp/sh-14-workspace FETCH_HEAD');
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

test(
  'inbox: in danger mode an owner check offers Take this check, which hands it to the global controller (VM-460)',
  { tag: '@both' },
  async ({ page }, info) => {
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
              banner: 'Danger mode: the global controller acts as you on the host',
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

test(
  'provisioning: the plan approval in the inbox links its session and messages the agent (VM-205)',
  { tag: '@both' },
  async ({ page }, info) => {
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

test(
  'inbox: agent decisions — filter, low urgency last, OK / Change / Discuss, states in the task drawer (VM-97)',
  { tag: '@both' },
  async ({ page }, info) => {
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
      const first = cards.findIndex((c) => /agent decision/.test(c));
      if (first < 0) continue;
      decisions++;
      expect(cards.slice(first).every((c) => /agent decision/.test(c))).toBe(true);
    }
    expect(decisions).toBeGreaterThan(0);
    // The Agent decisions type chip (VM-929: one chip row at every width).
    const chip = page.getByRole('group', { name: 'Types' }).getByRole('button', { name: /^agent decisions/i });
    await chip.click();
    await expect(page).toHaveURL(/type=assumption/);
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

test('inbox context renders Markdown: code, bold, no backticks (VM-572)', { tag: '@both' }, async ({ page }, info) => {
  const w = watch(page);
  const items = (await api<{ items: { id: string; context: string }[] }>(page, '/inbox?status=open&limit=200')).items;
  const withCode = items.find((i) => /`[^`\n]+`/.test(i.context))!;
  expect(withCode, 'a seeded open item with inline code in its context').toBeTruthy();
  for (const theme of ['light', 'dark'] as const) {
    await page.goto(`${base()}/`);
    await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
    await page.goto(`${base()}/inbox?item=${withCode.id}`);
    await settle(page);
    const context = page.locator('section:has(> h3:text-is("Context"))').filter({ visible: true }).first();
    await expect(context.locator('code').first()).toBeVisible();
    await expect(context).not.toContainText('`');
    await check(page, w, info, `vm572-inbox-context-${theme}`);
  }
});

test(
  'inbox: updates are one calm digest with Update all and a resolved daily summary, not red health (VM-486)',
  { tag: '@both' },
  async ({ page }, info) => {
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

test(
  'inbox: open node info items are gray — their options and Resolve in the row, no Got it (VM-488)',
  { tag: '@both' },
  async ({ page }, info) => {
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
    await expect(page.getByText(new RegExp(`^default applies ${day}, \\d\\d:\\d\\d$`)).first()).toBeVisible();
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

test(
  'inbox: the morning digest is one calm item with sections and links into the app; Read closes it (VM-200)',
  { tag: '@both' },
  async ({ page }, info) => {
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
    expect(digest.title).toBe('Morning digest: 1 merge · 1 milestone done · 3 waiting for you');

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
    await expect(body.getByText('### ')).toHaveCount(0); // rendered, not raw markdown
    await check(page, w, info, 'inbox-digest-detail');
    // A link opens its page in place (client-side), not a new tab.
    await body.getByRole('link', { name: 'Sync Music', exact: true }).click();
    await expect(page).toHaveURL(`${base()}/projects/sync-music`);
    await page.goBack();
    await settle(page);
    // Read: answered, out of the open list.
    await page
      .getByRole('button', { name: /^A Read/ })
      .locator('visible=true')
      .first()
      .click();
    await expect
      .poll(async () => (await api<{ items: unknown[] }>(page, '/inbox?status=open&type=digest')).items.length)
      .toBe(0);
  },
);

test(
  'inbox: an approval answers with one click on Approve or Reject, with the note typed before; no Answer button (VM-210)',
  { tag: '@both' },
  async ({ page }, info) => {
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
