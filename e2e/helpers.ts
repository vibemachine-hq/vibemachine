/**
 * Shared helpers of the screen specs (VM-1428): the problem watcher, settle(), check() (overflow, raw placeholders,
 * screenshot, optionally the segmented-switcher assertion of the sweeps (VM-249)), api(), the seeded-run guard and the
 * static screen sweep list.
 */
import { expect, quiet, type Page, type TestInfo } from './fixtures.js';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

/** Empty space (px) inside a radio group that its options do not cover; > this = stretched. */
const SLACK = 4;
/**
 * Groups in compact bars, sized to their row rather than to form controls: the chat status bar's "Show" (VM-76) and
 * the run page's sticky tabs, 40 px buttons on phones (VM-1632, design VM-1598 §5).
 */
const COMPACT = new Set(['Show', 'Run view']);

interface SwitcherGroup {
  label: string;
  empty: number;
  width: number;
  height: number;
  /** Options on one line, each label on one line (the height check applies). */
  oneLine: boolean;
}

/** Every visible radio group with the empty space between its content box and its options. */
export async function groups(page: Page): Promise<SwitcherGroup[]> {
  return page.evaluate(() => {
    const out: { label: string; empty: number; width: number; height: number; oneLine: boolean }[] = [];
    for (const g of document.querySelectorAll<HTMLElement>('[role="radiogroup"]')) {
      if (!g.checkVisibility()) continue;
      const radios = [...g.querySelectorAll<HTMLElement>('[role="radio"]')].filter((r) => r.checkVisibility());
      if (!radios.length) continue;
      const box = g.getBoundingClientRect();
      const cs = getComputedStyle(g);
      const inner = {
        left: box.left + parseFloat(cs.borderLeftWidth) + parseFloat(cs.paddingLeft),
        right: box.right - parseFloat(cs.borderRightWidth) - parseFloat(cs.paddingRight),
      };
      const rects = radios.map((r) => r.getBoundingClientRect());
      // Options wrapped onto several lines: the widest line counts.
      const lines = new Map<number, { left: number; right: number }>();
      for (const r of rects) {
        const key = Math.round(r.top);
        const l = lines.get(key);
        lines.set(key, l ? { left: Math.min(l.left, r.left), right: Math.max(l.right, r.right) } : r);
      }
      const used = Math.max(...[...lines.values()].map((l) => l.right - l.left));
      out.push({
        label: g.getAttribute('aria-label') ?? g.id ?? '?',
        empty: Math.round(inner.right - inner.left - used),
        width: Math.round(box.width),
        height: Math.round(box.height),
        oneLine: lines.size === 1 && radios.every((r) => r.getBoundingClientRect().height <= 44.5),
      });
    }
    return out;
  });
}

/** The switcher assertion (VM-249, the sweeps in screens-shell.spec.ts): at least `min` radio groups, none stretched, one-line ones 32/48 px. */
async function checkSwitchers(page: Page, info: TestInfo, name: string, min: number): Promise<void> {
  // Retried (VM-1126): a group in a section that renders after the page got quiet (a later query) counts too.
  let found: SwitcherGroup[] = [];
  await expect
    .poll(
      async () => {
        found = await groups(page);
        return found.length;
      },
      { message: `${name}: radio groups on screen` },
    )
    .toBeGreaterThanOrEqual(min);
  const stretched = found.filter((g) => g.empty > SLACK).map((g) => `${g.label}: ${g.empty}px empty of ${g.width}px`);
  expect.soft(stretched, `${name}: stretched switchers`).toEqual([]);
  // Same height as the controls beside it (DESIGN §1 sizes): 32 px on desktop, 48 px (44 px targets) on phones.
  const want = info.project.name === 'phone' ? 48 : 32;
  const off = found
    .filter((g) => g.oneLine && !COMPACT.has(g.label) && Math.abs(g.height - want) > 1)
    .map((g) => `${g.label}: ${g.height}px`);
  expect.soft(off, `${name}: switcher height ≠ ${want}px`).toEqual([]);
}

export const SHOTS = process.env.VIBEM_E2E_SHOTS ?? '/var/tmp/VibeMachine-shots/e2e';

export const base = () => process.env.VIBEM_E2E_BASE!;

// Tests that need the seeded running shop run name it, so a lost seed fails here and not on a later locator (VM-491;
// the node-lost grace that ended it mid-suite is lifted in fixtures.ts, VM-518).
export const LIVE_SHOP_RUN = 'the seeded running shop run is still running (not lost)';

export interface Watch {
  problems: string[];
}

/** Collects page errors, 5xx responses and console errors other than expected failed-resource lines. */
export function watch(page: Page): Watch {
  const w: Watch = { problems: [] };
  page.on('pageerror', (e) => w.problems.push(`pageerror: ${e.message}`));
  page.on('response', (r) => {
    if (r.status() >= 500) w.problems.push(`HTTP ${r.status()} ${r.request().method()} ${r.url()}`);
  });
  page.on('console', (m) => {
    // 4xx answers the UI handles (e.g. the monitor of a seeded run whose node is not connected) log a
    // "Failed to load resource" line; those are covered by the response check above (5xx only).
    if (m.type() === 'error' && !m.text().startsWith('Failed to load resource'))
      w.problems.push(`console: ${m.text()}`);
  });
  return w;
}

/**
 * Waits until the screen settled: the shell is up, the requests it made have answered and rendered, transitions are
 * over (quiet(), no fixed sleep: VM-560) and no "Loading…" placeholder is left.
 */
/** Opens the desktop project header's status details (VM-2756); phones show them in the Status sheet. */
export async function openProjectStatus(page: Page): Promise<void> {
  const line = page.getByTestId('project-headline');
  await expect(line).toBeVisible();
  if ((await line.getAttribute('aria-expanded')) !== 'true') await line.click();
  await expect(page.getByTestId('project-status-details')).toBeVisible();
}

export async function settle(page: Page): Promise<void> {
  await page.waitForLoadState('domcontentloaded');
  await expect(page.locator('#main, main').first()).toBeVisible();
  await quiet(page);
  await expect(page.getByText('Loading…', { exact: true })).toHaveCount(0);
}

/**
 * `keepLayout` (VM-769): screenshot the viewport as it is, without the full-page override. The override and the
 * full-page capture change the layout under a stationary pointer, so Chromium re-hit-tests it and fires
 * pointerleave/pointerenter: a test that holds hover state (a live list holding items) must not lose it to the check.
 */
export async function check(
  page: Page,
  w: Watch,
  info: TestInfo,
  name: string,
  { keepLayout = false, switchers }: { keepLayout?: boolean; switchers?: { min: number } } = {},
): Promise<void> {
  await settle(page);
  if (switchers) await checkSwitchers(page, info, name, switchers.min);
  const overflow = await page.evaluate(() => {
    const els = [document.documentElement, document.getElementById('main')].filter(Boolean) as HTMLElement[];
    return els.some((e) => e.scrollWidth > e.clientWidth + 1);
  });
  expect(overflow, `${name}: horizontal scrolling`).toBe(false);
  // The built-in UI-check prompt (Prompt builder) itself mentions "raw keys or `undefined`".
  const text = (await page.locator('body').innerText()).replace(/raw keys\s+or `undefined`/g, '');
  expect(text, `${name}: raw placeholder in the page`).not.toMatch(/\bundefined\b|\bNaN\b|\[object Object\]/);
  const dir = join(SHOTS, info.project.name);
  mkdirSync(dir, { recursive: true });
  // The shell scrolls inside #main; when the screen is taller than the viewport, let it grow so the full-page
  // screenshot shows all of it (short screens keep the real layout: the override would shorten the sidebar).
  const tall = keepLayout
    ? false
    : await page.evaluate(() => {
        const m = document.getElementById('main');
        return !!m && m.scrollHeight > m.clientHeight + 1;
      });
  const grow = tall
    ? await page.addStyleTag({
        content: 'html,body,#root{height:auto!important;overflow:visible!important} #main{overflow:visible!important}',
      })
    : null;
  await page.screenshot({ path: join(dir, `${name}.png`), fullPage: !keepLayout });
  // Back to the real layout: with the override left in, the window scrolls instead of #main and the phone's sticky
  // Save bars (offset onto the tab bar inside #main) end up under the tab bar for the clicks that follow (VM-518).
  if (grow) await grow.evaluate((el) => (el as Element).remove());
  expect(w.problems, `${name}: errors`).toEqual([]);
}

export async function api<T>(page: Page, path: string): Promise<T> {
  const res = await page.request.get(`${base()}/api/v1${path}`);
  expect(res.ok(), `GET ${path}`).toBe(true);
  return (await res.json()) as T;
}

export type Item = { id: string; status?: string; project_id?: string };

/** A full `TaskBoard` answer holding `tasks`. */
export function boardAnswer(tasks: Record<string, unknown>[]) {
  const count = (status: string) => tasks.filter((t) => t.status === status).length;
  const [done, cancelled] = [count('done'), count('cancelled')];
  return {
    delta: false,
    items: tasks,
    deleted: [],
    counts: { open: tasks.length - done - cancelled, done, cancelled },
    complete: true,
    closed_since: null,
    as_of: new Date().toISOString(),
  };
}

/**
 * Changes the tasks a project's board loads (`/task-board`, VM-3078). The board soon asks again, only for what changed
 * since (`since=`): the master is always asked for every task, or `change` would get an empty list (VM-3091).
 */
export async function changeBoard(
  page: Page,
  projectId: string,
  change: (tasks: Record<string, unknown>[]) => Record<string, unknown>[],
): Promise<void> {
  await page.route(`**/api/v1/projects/${projectId}/task-board*`, async (r) => {
    const url = new URL(r.request().url());
    url.search = '?closed=all';
    const res = await r.fetch({ url: url.href });
    const { items } = (await res.json()) as { items: Record<string, unknown>[] };
    await r.fulfill({ response: res, json: boardAnswer(change(items)) });
  });
}

export const STATIC: [string, string][] = [
  ['dashboard', '/'],
  ['inbox', '/inbox'],
  ['needs-me', '/needs-me'],
  ['activity', '/activity'],
  ['projects', '/projects'],
  ['project-controller', '/projects/shop/controller'],
  ['project-board', '/projects/shop/board'],
  ['project-chats', '/projects/shop/chats'],
  ['project-automations', '/projects/shop/automations'],
  ['global-controller', '/controller'],
  ['project-milestones', '/projects/shop/milestones'],
  ['project-runs', '/projects/shop/runs'],
  ['project-gallery', '/projects/sync-music/gallery'],
  ['project-builds', '/projects/sync-music/builds'],
  ['project-builds-empty', '/projects/shop/builds'],
  ['gallery', '/gallery'],
  ['project-workbench', '/projects/shop/workbench'],
  ['project-containers-empty', '/projects/shop/containers'],
  ['project-memory', '/projects/shop/memory'],
  ['project-repos', '/projects/shop/repos'],
  ['project-settings', '/projects/shop/settings'],
  ['project-settings-secrets', '/projects/shop/settings?section=secrets'],
  ['project-settings-files', '/projects/shop/settings?section=files'],
  ['project-settings-tools', '/projects/shop/settings?section=tools'],
  ['project-settings-registry', '/projects/shop/settings?section=registry'],
  ['project-settings-permissions', '/projects/shop/settings?section=permissions'],
  ['project-settings-rules', '/projects/shop/settings?section=rules'],
  ['workshop-chat', '/projects/tcl-tv-cleanup'],
  ['workshop-runbooks', '/projects/tcl-tv-cleanup/runbooks'],
  ['long-name-board', '/projects/kvartyrna-bukhhalteriia/board'],
  ['lanes-board', '/projects/sync-music/board'],
  ['lanes-swimlanes', '/projects/sync-music/board?view=lanes'],
  ['long-name-memory', '/projects/kvartyrna-bukhhalteriia/memory'],
  ['nodes', '/nodes'],
  ['node-detail', '/nodes/pi5-master'],
  ['accounts', '/accounts'],
  ['jobs', '/jobs'],
  ['usage', '/usage'],
  ['glossary', '/glossary'],
  ['usage-tokens-30d-models', '/usage?range=30d&metric=tokens&by=model'],
  ['usage-tasks-24h', '/usage?range=24h&by=task'],
  ['usage-accounts', '/usage?by=account'],
  ['usage-workshop-project', '/usage?project=tcl-tv-cleanup'],
  ['more', '/more'],
  ['settings-general', '/settings'],
  ['settings-limits', '/settings?section=limits'],
  ['settings-secrets', '/settings?section=secrets'],
  ['settings-git', '/settings?section=git'],
  ['settings-registry', '/settings?section=registry'],
  ['settings-security', '/settings?section=security'],
  ['settings-permissions', '/settings/permissions'],
  ['settings-about', '/settings?section=about'],
  ['settings-mcp', '/settings?section=mcp'],
  ['settings-automations', '/settings?section=automations'],
  ['settings-prompts', '/settings?section=prompts'],
  ['settings-rules', '/settings/rules'],
  ['settings-packages', '/settings?section=packages'],
  ['settings-tools-projects', '/settings/tools?view=projects'],
  ['settings-tools-nix', '/settings/tools?view=nix'],
  ['settings-tokens', '/settings?section=tokens'],
  ['settings-notifications', '/settings?section=notifications'],
  ['settings-tools', '/settings?section=tools'],
  ['settings-preview-dns', '/settings?section=preview'],
  ['settings-all-keys', '/settings?section=advanced'],
  ['settings-skills', '/settings?section=skills'],
  ['history-config', '/history'],
  ['history-project', '/history?entity=project&project=shop'],
  ['history-task', '/history?entity=task&project=shop'],
  ['search-cyrillic', '/search?q=%D0%BB%D1%96%D1%87%D0%B8%D0%BB%D1%8C%D0%BD%D0%B8%D0%BA'],
  ['search-empty', '/search?q=zzzz-no-such-thing'],
  ['search-files-no-project', '/search?q=readme&in=files'],
  ['search-date', '/search?q=checkout&since=7d'],
  ['not-found', '/no-such-page'],
  ['project-not-found', '/projects/no-such-project/board'],
];

/**
 * Touch targets on a phone (VM-367, DESIGN §6): the hit box of every visible button, link, checkbox, chip and select in
 * the page content — its own box, grown by an absolutely positioned `::after` (the `hit` utility) and by a wrapping
 * `<label>` — must be at least 44 × 44 px. Returns the ones below, described.
 */
export async function smallTargets(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const px = (v: string) => (v.endsWith('px') ? parseFloat(v) : 0);
    const out: string[] = [];
    const root = document.querySelector('main') ?? document.body;
    const els = root.querySelectorAll<HTMLElement>(
      'button, a[href], input[type="checkbox"], input[type="radio"], select, [role="button"], [role="switch"]',
    );
    for (const el of els) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0 || getComputedStyle(el).visibility === 'hidden') continue;
      // The body of a closed <details> keeps a layout box but is not rendered (content-visibility: hidden).
      if (!el.checkVisibility({ visibilityProperty: true })) continue;
      if (el.closest('[aria-hidden="true"], [inert], [aria-readonly="true"]')) continue;
      let [l, t, rr, b] = [r.left, r.top, r.right, r.bottom];
      const after = getComputedStyle(el, '::after');
      // An element that clips its overflow clips its ::after too, except within an `overflow: clip` margin and in an
      // axis it leaves visible beside a clipped one (`overflow-x: clip` on cut lines, VM-2708).
      const own = getComputedStyle(el);
      const reach = (axis: string, other: string) =>
        axis === 'visible' ? Infinity : axis === 'clip' && other === 'clip' ? px(own.overflowClipMargin) : 0;
      const [mx, my] = [reach(own.overflowX, own.overflowY), reach(own.overflowY, own.overflowX)];
      if (after.content !== 'none' && after.position === 'absolute') {
        l = Math.min(l, r.left + Math.max(px(after.left), -mx));
        t = Math.min(t, r.top + Math.max(px(after.top), -my));
        rr = Math.max(rr, r.right - Math.max(px(after.right), -mx));
        b = Math.max(b, r.bottom - Math.max(px(after.bottom), -my));
      }
      const label = el.closest('label');
      if (label) {
        const lr = label.getBoundingClientRect();
        [l, t, rr, b] = [Math.min(l, lr.left), Math.min(t, lr.top), Math.max(rr, lr.right), Math.max(b, lr.bottom)];
      }
      // A scrolling or clipping ancestor (chip rows, tab rows) cuts the hit area at its edges.
      // The page scroller itself does not count; a row scrolled sideways is reachable along its whole scroll width, but
      // not beyond its visible height (an extension that only makes the row scroll vertically is no hit area).
      for (let p = el.parentElement; p && p !== root && p.id !== 'main'; p = p.parentElement) {
        const cs = getComputedStyle(p);
        if (cs.overflowX === 'visible' && cs.overflowY === 'visible') continue;
        const pr = p.getBoundingClientRect();
        if (cs.overflowX === 'clip' && cs.overflowY === 'clip') {
          const m = px(cs.overflowClipMargin);
          [l, t, rr, b] = [
            Math.max(l, pr.left - m),
            Math.max(t, pr.top - m),
            Math.min(rr, pr.right + m),
            Math.min(b, pr.bottom + m),
          ];
          continue;
        }
        if (cs.overflowX !== 'visible') {
          const x0 = pr.left + p.clientLeft - p.scrollLeft;
          [l, rr] = [Math.max(l, x0), Math.min(rr, x0 + p.scrollWidth)];
        }
        if (cs.overflowY !== 'visible') {
          [t, b] = [Math.max(t, pr.top + p.clientTop), Math.min(b, pr.top + p.clientTop + p.clientHeight)];
        }
      }
      if (rr - l >= 43.5 && b - t >= 43.5) continue;
      const name = (el.getAttribute('aria-label') || el.textContent || el.getAttribute('title') || el.tagName)
        .trim()
        .replace(/\s+/g, ' ')
        .slice(0, 40);
      out.push(`${el.tagName.toLowerCase()} "${name}" ${Math.round(rr - l)}x${Math.round(b - t)}`);
    }
    return out;
  });
}

export const LONG = 'Квартирна бухгалтерія — облік комунальних платежів і лічильників';

/** The seeded node with a heartbeat of now and without the offline problem (it gets no real heartbeats). */
export const freshNode = (n: Record<string, unknown>): Record<string, unknown> => {
  const hb = n.last_heartbeat as Record<string, unknown> | null | undefined;
  // A stale node keeps an owner cordon as unreachable + cordon_reason (VM-557): fresh, it is cordoned again.
  const status = n.status === 'unreachable' ? (n.cordon_reason ? 'cordoned' : 'ready') : n.status;
  const problems = (n.problems as { code: string }[] | undefined)?.filter((p) => p.code !== 'unreachable');
  return { ...n, status, problems, last_heartbeat: hb ? { ...hb, at: new Date().toISOString() } : hb };
};

/** Opens an account's ⋮ menu on the AI accounts page (table row or card, VM-2781) and picks an entry by its full name. */
export async function accountAction(page: Page, account: string, entry: string): Promise<void> {
  await page
    .getByRole('button', { name: `Actions of ${account}`, exact: true })
    .filter({ visible: true })
    .click();
  await page.getByRole('menuitem', { name: entry, exact: true }).click();
}
