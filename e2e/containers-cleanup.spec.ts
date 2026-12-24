/**
 * Task VM-1019: the project's Containers page cleans up old containers and images with a preview first. A fake node
 * inventory (the project's containers answered by the test) and a fake prune job: the options (kinds, age) go to a
 * dry run, the preview lists each object with its size, all selected; the owner unticks one and "Remove n selected"
 * applies only the selected objects (`only`). Never-removed objects (running runs, `vibem.keep`) are the planner's
 * unit test (packages/master/src/nodes/prune.test.ts). At 1280 px and 390 px.
 */
import { expect, quiet, test, type Page, type TestInfo } from './fixtures.js';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { check, settle, watch } from './helpers.js';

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

/** The seeded node answered as just seen (it never connects in e2e and turns unreachable after a minute). */
const freshNode = (n: Record<string, unknown>): Record<string, unknown> => {
  const hb = n.last_heartbeat as Record<string, unknown> | null | undefined;
  const status = n.status === 'unreachable' ? (n.cordon_reason ? 'cordoned' : 'ready') : n.status;
  const problems = (n.problems as { code: string }[] | undefined)?.filter((p) => p.code !== 'unreachable');
  return { ...n, status, problems, last_heartbeat: hb ? { ...hb, at: new Date().toISOString() } : hb };
};

type Item = { kind: string; target: string; name: string; reason: string };

/** A former test as one step of its flow; the routes it played back end with it (VM-1436). */
async function step(page: Page, title: string, body: () => Promise<void>): Promise<void> {
  await test.step(title, body);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
}

test('containers: clean up', async ({ page }, info) => {
  test.setTimeout(60_000);
  await step(
    page,
    'containers: Clean up previews with sizes and removes only the selected objects (VM-1019)',
    async () => {
      const problems: string[] = [];
      page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
      const shop = (await (await page.request.get(`${base()}/api/v1/projects/shop`)).json()) as { id: string };
      const nodes = (await (await page.request.get(`${base()}/api/v1/nodes`)).json()) as {
        items: { id: string; name: string }[];
      };
      const node = nodes.items[0]!;
      const at = new Date(Date.now() - 30 * 86_400_000).toISOString();
      const on = { node_id: node.id, node_name: node.name, managed: true, project_id: shop.id, labels: {} };
      await page.route(/\/api\/v1\/nodes(\?.*)?$/, async (r) => {
        if (r.request().method() !== 'GET') return r.fallback();
        const res = await r.fetch();
        const body = (await res.json()) as { items: Record<string, unknown>[] };
        await r.fulfill({ response: res, json: { ...body, items: body.items.map(freshNode) } });
      });
      await page.route(`**/api/v1/projects/${shop.id}/containers`, (r) =>
        r.fulfill({
          json: {
            containers: [
              {
                ...on,
                id: 'c-live',
                name: 'vibem-run-live',
                image: 'vibem-project-shop:k2',
                state: 'running',
                status: 'Up 2 minutes',
                created_at: at,
                ports: [],
                kind: 'run',
                run_id: '01JRUNLIVE0000000000000001',
                orphan: null,
              },
              {
                ...on,
                id: 'c-old',
                name: 'vibem-run-old',
                image: 'vibem-project-shop:k1',
                state: 'exited',
                status: 'Exited (0) 3 weeks ago',
                created_at: at,
                ports: [],
                kind: 'run',
                run_id: '01JRUNOLD00000000000000001',
                orphan: null,
              },
            ],
            images: [
              {
                ...on,
                id: 'sha256:k1',
                tags: ['vibem-project-shop:k1'],
                size_bytes: 1.2 * 1024 ** 3,
                created_at: at,
                containers: 1,
                kind: 'image_build',
              },
              {
                ...on,
                id: 'sha256:k2',
                tags: ['vibem-project-shop:k2'],
                size_bytes: 1.3 * 1024 ** 3,
                created_at: new Date().toISOString(),
                containers: 1,
                kind: 'image_build',
              },
              {
                ...on,
                id: 'sha256:kp',
                tags: ['app:keep'],
                size_bytes: 300 * 1024 ** 2,
                created_at: at,
                containers: 0,
                kind: 'test_stack',
                labels: { 'vibem.keep': 'true' },
              },
            ],
            volumes: [{ ...on, name: 'vibem-test-shop-db', driver: 'local', created_at: at, kind: 'test_stack' }],
          },
        }),
      );
      // The fake prune job: a dry run lists the plan; the real one removes what `only` names.
      const plan: Item[] = [
        { kind: 'container', target: 'c-old', name: 'vibem-run-old', reason: 'run exited' },
        {
          kind: 'image',
          target: 'sha256:k1',
          name: 'vibem-project-shop:k1',
          reason: 'unused, not the newest of its project',
        },
        { kind: 'volume', target: 'vibem-test-shop-db', name: 'vibem-test-shop-db', reason: 'test_stack volume' },
      ];
      const bodies: Record<string, unknown>[] = [];
      const results = new Map<string, Record<string, unknown>>();
      await page.route(`**/api/v1/projects/${shop.id}/prune`, async (r) => {
        const body = r.request().postDataJSON() as { dry_run: boolean; only?: string[] };
        bodies.push(body);
        const id = `JOBVM1019${bodies.length}`;
        const head = { node_id: node.id, node_name: node.name, dry_run: body.dry_run };
        results.set(
          id,
          body.dry_run
            ? { ...head, would_remove: plan }
            : { ...head, removed: plan.filter((i) => body.only?.includes(i.target)), failed: [] },
        );
        await r.fulfill({ status: 202, json: { job_id: id, job: { id } } });
      });
      await page.route(/\/api\/v1\/jobs\/JOBVM1019\d$/, (r) => {
        const id = r.request().url().split('/').pop()!;
        return r.fulfill({
          json: {
            id,
            kind: 'docker.prune',
            status: 'succeeded',
            progress: { percent: 100, message: 'done' },
            result: results.get(id),
            error: null,
          },
        });
      });

      await page.goto(`${base()}/projects/shop/containers`);
      await page.getByRole('button', { name: 'Clean up…' }).click();
      const dialog = page.getByRole('dialog', { name: `Clean up on ${node.name}` });
      await expect(dialog).toContainText('images a run keeps stay');
      await dialog.getByRole('checkbox', { name: 'Throwaway volumes' }).check();
      await dialog.getByRole('combobox', { name: 'Age' }).selectOption('7');
      await dialog.getByRole('button', { name: 'Preview' }).click();
      await expect(dialog.getByTestId('prune-summary')).toHaveText('3 of 3 items selected, frees ≈ 1.2 GB');
      expect(bodies[0]).toMatchObject({ dry_run: true, older_than_days: 7, volumes: true, node: node.id });
      expect(bodies[0]).not.toHaveProperty('only');
      const items = dialog.getByRole('list', { name: 'Clean up items' });
      await expect(items.getByRole('listitem')).toHaveCount(3);
      await expect(items.getByRole('listitem').filter({ hasText: 'vibem-project-shop:k1' })).toContainText('1.2 GB');
      // Another age drops the list and offers Preview again (VM-2641).
      await dialog.getByRole('combobox', { name: 'Age' }).selectOption('');
      await expect(items).toHaveCount(0);
      await dialog.getByRole('combobox', { name: 'Age' }).selectOption('7');
      await dialog.getByRole('button', { name: 'Preview' }).click();
      await expect(items.getByRole('listitem')).toHaveCount(3);
      // The owner keeps the volume.
      await items.getByRole('checkbox', { name: 'Remove volume vibem-test-shop-db' }).uncheck();
      await expect(dialog.getByTestId('prune-summary')).toHaveText('2 of 3 items selected, frees ≈ 1.2 GB');
      await shot(page, info, 'containers1019-preview');
      await dialog.getByRole('button', { name: 'Remove 2 selected items' }).click();
      await expect(dialog).toContainText('Removed 2 items.');
      expect(bodies[2]).toMatchObject({ dry_run: false, older_than_days: 7, only: ['c-old', 'sha256:k1'] });
      await expect(items.getByRole('listitem')).toHaveCount(2);
      await shot(page, info, 'containers1019-removed');
      await dialog.getByRole('button', { name: 'Close', exact: true }).last().click();
      await expect(dialog).toHaveCount(0);
      expect(problems).toEqual([]);
    },
  );

  await step(
    page,
    'containers tab (docker): an unreachable node means unknown containers, no node means Add node (VM-412)',
    async () => {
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
      // One theme since VM-1436: the screen sweeps render both.
      {
        const theme = 'light';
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
});
