/**
 * Click-through QA (task 373): on every screen at the project's viewport, every visible button, link, tab, chip and
 * toggle is clicked once from a freshly loaded page, and the effect is recorded — navigation, a dialog/drawer, an API
 * request, a DOM change, or nothing (a dead control) — plus console errors and 5xx answers. Controls that act at once
 * and would change the seeded data for later clicks (sign out, delete, stop, …) are listed but not clicked.
 *
 *   pnpm build && pnpm exec playwright test -c e2e/qa.config.ts            (light)
 *   VIBEM_E2E_SCHEME=dark pnpm exec playwright test -c e2e/qa.config.ts    (dark)
 *
 * One test per screen, spread over the workers (VIBEM_TEST_WORKERS, task VM-530), each worker with its own seeded master.
 * Results: $VIBEM_QA_OUT (default /var/tmp/VibeMachine-shots/click-qa)/<project>.json; not part of the gate.
 */
import { test, type Page } from './fixtures.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { OUT, PARTS } from './qa-merge.js';

const base = () => process.env.VIBEM_E2E_BASE!;

/** Labels never clicked: they act immediately on shared state (or end the session). */
const SKIP =
  /collapse sidebar|expand sidebar|theme$|run now|sign out|log ?out|delete|remove|revoke|^stop|kill|prune|cancel run|turn off|wipe|reset|^restart|start again|discard|archive|dismiss|resolve|approve|reject|send$|^answer/i;

interface Result {
  screen: string;
  control: string;
  role: string;
  effect: string;
  errors: string[];
}

async function controls(page: Page): Promise<{ role: string; label: string; index: number }[]> {
  return page.evaluate(() => {
    const els = [
      ...document.querySelectorAll<HTMLElement>(
        '#main button, #main a[href], #main [role="tab"], #main [role="radio"], #main [role="switch"], #main input[type="checkbox"], #main select, nav[aria-label="Main"] button, header button, [role="dialog"] button',
      ),
    ];
    return els
      .map((el, index) => {
        const r = el.getBoundingClientRect();
        const visible = r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
        const label = (
          el.getAttribute('aria-label') ||
          el.textContent ||
          el.getAttribute('title') ||
          el.getAttribute('name') ||
          ''
        )
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 80);
        const role =
          el.getAttribute('role') ||
          el.tagName.toLowerCase() + (el.getAttribute('type') ? `:${el.getAttribute('type')}` : '');
        const disabled = (el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true';
        return { role, label: disabled ? `${label} (disabled)` : label, index, visible, disabled };
      })
      .filter((c) => c.visible && !c.disabled);
  });
}

type Lookup = (page: Page) => Promise<string>;

const get = async <T>(page: Page, p: string) => (await (await page.request.get(`${base()}/api/v1${p}`)).json()) as T;
const liveRun = async (page: Page) => {
  const shop = await get<{ id: string }>(page, '/projects/shop');
  const runs = (await get<{ items: { id: string; status: string }[] }>(page, `/runs?project=${shop.id}&limit=50`))
    .items;
  return (runs.find((r) => r.status === 'running') ?? runs[0]!).id;
};

/** Every screen with its path; one test each (task VM-530), so the screens spread over the workers. */
const SCREENS: [string, string | Lookup][] = [
  ['dashboard', '/'],
  ['inbox', '/inbox'],
  ['activity', '/activity'],
  ['projects', '/projects'],
  ['global-controller', '/controller'],
  ['nodes', '/nodes'],
  ['node-detail', async (page) => `/nodes/${(await get<{ items: { id: string }[] }>(page, '/nodes')).items[0]!.id}`],
  ['accounts', '/accounts'],
  ['jobs', '/jobs'],
  ['search', '/search?q=cart'],
  ...[
    'controller',
    'board',
    'milestones',
    'runs',
    'chats',
    'workbench',
    'containers',
    'memory',
    'repos',
    'automations',
    'settings',
  ].map((tab): [string, string] => [`project-${tab}`, `/projects/shop/${tab}`]),
  ['run-transcript', async (page) => `/projects/shop/runs/${await liveRun(page)}`],
  ['run-live', async (page) => `/projects/shop/runs/${await liveRun(page)}?tab=live`],
  ...[
    '',
    'account',
    'git',
    'tools',
    'mcp',
    'skills',
    'prompts',
    'templates',
    'notifications',
    'preview',
    'secrets',
    'tokens',
    'updates',
    'about',
    'advanced',
  ].map((s): [string, string] => [`settings-${s || 'general'}`, `/settings${s ? `?section=${s}` : ''}`]),
];

async function settle(page: Page) {
  await page.waitForLoadState('domcontentloaded');
  await page.waitForTimeout(400);
}

/** Screens with many controls, split into this many tests (every part clicks every n-th distinct control). */
const PARTS_OF: Record<string, number> = { 'settings-advanced': 8 };

const TESTS = SCREENS.flatMap(([screen, where], n) =>
  Array.from({ length: PARTS_OF[screen] ?? 1 }, (_, part) => ({ n, screen, where, part, of: PARTS_OF[screen] ?? 1 })),
);

for (const { n, screen, where, part, of } of TESTS) {
  test(`click every control: ${screen}${of > 1 ? ` (part ${part + 1}/${of})` : ''}`, async ({ page }, info) => {
    test.setTimeout(20 * 60_000);
    const results: Result[] = [];
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
    page.on('console', (m) => {
      if (m.type() === 'error' && !m.text().startsWith('Failed to load resource')) errors.push(`console: ${m.text()}`);
    });
    page.on('response', (r) => {
      if (r.status() >= 500) errors.push(`HTTP ${r.status()} ${r.request().method()} ${r.url()}`);
    });
    {
      const path = typeof where === 'string' ? where : await where(page);
      await page.goto(`${base()}${path}`);
      await settle(page);
      const list = await controls(page);
      const seen = new Set<string>();
      for (const c of list) {
        const key = `${c.role}|${c.label}`;
        if (seen.has(key)) continue; // repeated rows (one per list item) — the first one stands for all
        seen.add(key);
        if ((seen.size - 1) % of !== part) continue; // another part of this screen clicks it
        if (SKIP.test(c.label)) {
          results.push({ screen, control: c.label, role: c.role, effect: 'skipped (acts at once)', errors: [] });
          continue;
        }
        await page.goto(`${base()}${path}`);
        await settle(page);
        const fresh = await controls(page);
        const target = fresh.find((f) => f.role === c.role && f.label === c.label);
        if (!target) {
          results.push({ screen, control: c.label, role: c.role, effect: 'not found after reload', errors: [] });
          continue;
        }
        errors.length = 0;
        const before = page.url();
        let requests = 0;
        const onReq = (r: { url(): string; method(): string }) => {
          if (r.url().includes('/api/') && r.method() !== 'GET') requests += 10;
          else if (r.url().includes('/api/')) requests += 1;
        };
        page.on('request', onReq);
        await page.evaluate(() => {
          (window as unknown as { __mut: number }).__mut = 0;
          new MutationObserver((m) => ((window as unknown as { __mut: number }).__mut += m.length)).observe(
            document.body,
            {
              subtree: true,
              childList: true,
              attributes: true,
              characterData: true,
            },
          );
        });
        const handle = (
          await page.$$(
            '#main button, #main a[href], #main [role="tab"], #main [role="radio"], #main [role="switch"], #main input[type="checkbox"], #main select, nav[aria-label="Main"] button, header button, [role="dialog"] button',
          )
        )[target.index];
        let effect = '';
        try {
          if (c.role === 'select') {
            const opts = await handle!.evaluate((el) => [...(el as HTMLSelectElement).options].map((o) => o.value));
            if (opts.length > 1) await handle!.selectOption(opts[1]!);
          } else {
            // Links that open a new tab: record the href only.
            const href = await handle!.evaluate((el) =>
              (el as HTMLAnchorElement).target === '_blank' ? (el as HTMLAnchorElement).href : null,
            );
            if (href) effect = `opens ${href} in a new tab`;
            // A probe, not a wait: an element that cannot be clicked within 3 s is reported as such (VM-1215).
            // eslint-disable-next-line no-restricted-syntax -- deliberate upper bound of the click probe
            else await handle!.click({ timeout: 3000 });
          }
          await page.waitForTimeout(500);
        } catch (e) {
          effect = `click failed: ${(e as Error).message.split('\n')[0]}`;
        }
        page.off('request', onReq);
        if (!effect) {
          const dialog = await page.locator('[role="dialog"], [aria-modal="true"]').count();
          const mut = await page.evaluate(() => (window as unknown as { __mut: number }).__mut ?? 0).catch(() => -1);
          const url = page.url();
          effect =
            url !== before
              ? `navigates to ${url.replace(base(), '')}`
              : dialog
                ? 'opens a dialog/drawer'
                : requests >= 10
                  ? 'sends a change request'
                  : requests > 0
                    ? `loads data (${mut} DOM changes)`
                    : mut > 0
                      ? `changes the page (${mut} DOM changes)`
                      : 'NOTHING HAPPENS';
        }
        results.push({ screen, control: c.label, role: c.role, effect, errors: [...errors] });
      }
    }
    // One part per screen; qa-merge.ts joins them into <project>[-dark].json after the run.
    const parts = join(OUT, PARTS, `${info.project.name}${process.env.VIBEM_E2E_SCHEME === 'dark' ? '-dark' : ''}`);
    mkdirSync(parts, { recursive: true });
    writeFileSync(
      join(parts, `${String(n).padStart(2, '0')}-${screen}-${part}.json`),
      JSON.stringify(results, null, 2),
    );
  });
}
