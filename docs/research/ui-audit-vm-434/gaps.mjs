// UI audit VM-434: scenario screenshots of the states the VM-350 / VM-597 passes could not cover. Research tool, not
// product code.
/* global document, window, getComputedStyle, Event, Notification -- browser code in page.evaluate callbacks */
//
//   node docs/research/ui-audit-vm-434/gaps.mjs <scenario> <base-url> <out-dir> [variants=light-d,dark-d,light-p,dark-p]
//
// Scenarios: files (Workbench Files on a master whose live node has a repo mirror, make-repo.sh), live (running run on
// the replay node: Live, Take over, Terminal, Browser, Containers, node meters), lockout (5 wrong passwords on a
// fresh master), pwa (install prompt and notification permission states), lists (bulk-seeded master, seed-bulk.mjs:
// long lists and long texts, list ends), liveupdates (items arriving over WS while the page is open: fade-in,
// reordering under the pointer). PNGs go to <out-dir>/<scenario>/<variant>/<name>.png, notes to notes.json there.
import { chromium } from '@playwright/test';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [scenario, base, outRoot, variantArg] = process.argv.slice(2);
const PASSWORD = process.env.AUDIT_PASSWORD ?? 'audit-owner-password';
const VP = {
  d: { viewport: { width: 1280, height: 800 } },
  p: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
  w: { viewport: { width: 1440, height: 900 } },
};
const variants = (variantArg ?? 'light-d,dark-d,light-p,dark-p').split(',');

function findChromium() {
  if (process.env.VIBEM_E2E_CHROMIUM) return process.env.VIBEM_E2E_CHROMIUM;
  const found = [];
  const walk = (dir, depth) => {
    if (depth > 4 || !existsSync(dir)) return;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (!e.isDirectory() && !e.isSymbolicLink()) continue;
      const m = /^chromium_headless_shell-(\d+)$/.exec(e.name);
      if (m) {
        for (const arch of ['linux-arm64', 'linux64', 'linux']) {
          const exe = join(dir, e.name, `chrome-headless-shell-${arch}`, 'chrome-headless-shell');
          if (existsSync(exe)) found.push({ rev: Number(m[1]), exe });
        }
      } else walk(join(dir, e.name), depth + 1);
    }
  };
  walk('/vibem/tools/.browsers', 0);
  return found.sort((a, b) => b.rev - a.rev)[0]?.exe;
}

const browser = await chromium.launch({ executablePath: findChromium(), headless: true });

async function newCtx(theme, vp, { login = true, init } = {}) {
  const ctx = await browser.newContext({ ...VP[vp], colorScheme: theme, locale: 'en-GB', timezoneId: 'UTC' });
  if (init) await ctx.addInitScript(init);
  if (login) {
    const r = await ctx.request.post(`${base}/api/v1/auth/login`, { data: { password: PASSWORD } });
    if (!r.ok()) throw new Error(`login ${r.status()}`);
  }
  return ctx;
}

/** Full-height shot: grows the viewport by the largest inner scroller overflow (capped), like shoot.mjs. */
async function shot(page, dir, name, notes, { full = true } = {}) {
  const size = page.viewportSize();
  let extra = 0;
  if (full) {
    extra = await page.evaluate(() => {
      let max = 0;
      for (const el of document.querySelectorAll('body *')) {
        const oy = getComputedStyle(el).overflowY;
        if ((oy === 'auto' || oy === 'scroll') && el.clientHeight > 200) max = Math.max(max, el.scrollHeight - el.clientHeight);
      }
      return max;
    });
    if (extra > 0) {
      await page.setViewportSize({ width: size.width, height: Math.min(size.height + extra, 7000) });
      await page.waitForTimeout(400);
    }
  }
  const checks = await page.evaluate(() => {
    const out = { overflowX: document.documentElement.scrollWidth - window.innerWidth, offscreen: [], clipped: [] };
    for (const el of document.querySelectorAll('body *')) {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      if (!r.width || !r.height || s.visibility === 'hidden') continue;
      const t = (el.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 60);
      if (!t || el.children.length > 3) continue;
      if (el.children.length === 0 && (r.right > window.innerWidth + 1 || r.left < -1)) out.offscreen.push(t);
      if ((s.overflowX === 'hidden' || s.overflow === 'hidden') && el.scrollWidth > el.clientWidth + 2 && s.textOverflow !== 'ellipsis')
        out.clipped.push(t);
    }
    out.offscreen = [...new Set(out.offscreen)].slice(0, 15);
    out.clipped = [...new Set(out.clipped)].slice(0, 15);
    return out;
  });
  await page.screenshot({ path: join(dir, `${name}.png`), fullPage: full, timeout: 30000 });
  if (extra > 0) await page.setViewportSize(size);
  notes[name] = { ...(notes[name] ?? {}), url: page.url().replace(base, ''), extra, ...checks };
  process.stdout.write(`${name} `);
}

/** Scrolls every inner scroller and the page to the end and shoots the viewport (the end of long lists). */
async function shotEnd(page, dir, name, notes) {
  await page.evaluate(() => {
    for (const el of document.querySelectorAll('*')) {
      const s = getComputedStyle(el);
      if ((s.overflowY === 'auto' || s.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 10) el.scrollTop = el.scrollHeight;
    }
    window.scrollTo(0, document.documentElement.scrollHeight);
  });
  await page.waitForTimeout(1500);
  await shot(page, dir, name, notes, { full: false });
}

async function visit(page, path, wait = 1800) {
  await page.goto(`${base}${path}`, { waitUntil: 'load', timeout: 30000 });
  await page.waitForTimeout(wait);
}

function watch(page, notes) {
  let cur = { console: [], http: [] };
  page.on('console', (m) => m.type() === 'error' && cur.console.push(m.text().slice(0, 240)));
  page.on('pageerror', (e) => cur.console.push(`pageerror: ${String(e).slice(0, 240)}`));
  page.on('response', (r) => r.status() >= 400 && cur.http.push(`${r.status()} ${r.request().method()} ${r.url().replace(base, '')}`));
  return (name) => {
    notes[name] = { ...(notes[name] ?? {}), console: cur.console, http: cur.http };
    cur = { console: [], http: [] };
  };
}

const api = async (ctx, method, path, data) => {
  const r = await ctx.request.fetch(`${base}/api/v1${path}`, { method, data });
  const text = await r.text();
  try {
    return { status: r.status(), body: JSON.parse(text) };
  } catch {
    return { status: r.status(), body: text };
  }
};

// ---------------------------------------------------------------------------------------------------------------
const SCENARIOS = {
  async files(ctx, page, dir, notes, flush) {
    const BR = 'vibem/run-01M8AUDITRUN000000000000';
    const f = (q) => `/projects/shop/workbench/files?repo=storefront${q ? `&${q}` : ''}`;
    const enc = encodeURIComponent;
    const runs = (await api(ctx, 'GET', '/runs?limit=50&status=running')).body.items ?? [];
    const live = runs.find((r) => r.node_id && r.status === 'running');
    const list = [
      ['files-tree', f('')],
      ['files-readme', f('path=README.md')],
      ['files-long-line', f('path=src/checkout/very-long-line.ts')],
      ['files-long-file', f('path=docs/long-file.txt')],
      ['files-long-file-line', f('path=docs/long-file.txt&line=2500')],
      ['files-too-large', f('path=assets/big-video.bin')],
      ['files-binary', f('path=assets/fonts/inter.woff2')],
      ['files-svg', f('path=public/logo.svg')],
      ['files-symlink', f('path=docs/readme-link.md')],
      ['files-deep-path', f(`path=${enc('src/a/very/deeply/nested/directory/structure/that/goes/on/for/a/while/and/then/some/more/file-with-a-very-long-name-for-the-layout-check-of-the-tree-and-the-viewer-header.ts')}`)],
      ['files-dir-180', f('path=src/components/cart/Item99.tsx')],
      ['files-image', f('path=docs/screenshots/cart-desktop.png')],
      ['files-image-compare', f('path=docs/screenshots/cart-desktop.png&compare=docs/screenshots/cart-phone.png')],
      ['files-branch-tree', f(`ref=${enc(BR)}`)],
      ['files-diff', f(`ref=${enc(BR)}&diff=1`)],
      ['files-diff-file', f(`ref=${enc(BR)}&diff=1&path=src/checkout/vat/index.ts`)],
      ['files-diff-image', f(`ref=${enc(BR)}&diff=1&path=docs/screenshots/cart-desktop.png`)],
      ['files-diff-deleted', f(`ref=${enc(BR)}&diff=1&path=src/components/cart/Item1.tsx`)],
      ['files-missing-file', f('path=no/such/file.ts')],
      ['files-bad-ref', f('ref=no-such-branch')],
      ['files-default-repo', '/projects/shop/workbench/files'],
    ];
    if (live) list.push(['files-live-run', f(`run=${live.id}`)], ['files-live-run-diff', f(`run=${live.id}&diff=1`)]);
    for (const [name, path] of list) {
      await visit(page, path, 2500);
      flush(name);
      await shot(page, dir, name, notes);
    }
    // Content search through the pane's search box.
    await visit(page, f(''), 2500);
    const box = page.getByPlaceholder(/filter names/i).first();
    if (await box.count()) {
      await box.fill('vat');
      await box.press('Enter');
      await page.waitForTimeout(2500);
      flush('files-search');
      await shot(page, dir, 'files-search', notes);
    } else notes['files-search'] = { missing: 'no search box found' };
  },

  async filesearch(_ctx, page, dir, notes, flush) {
    await visit(page, '/projects/shop/workbench/files?repo=storefront', 2500);
    const box = page.getByPlaceholder(/filter names/i).first();
    await box.fill('Item1');
    await page.waitForTimeout(1200);
    flush('files-filter-names');
    await shot(page, dir, 'files-filter-names', notes);
    await box.fill('vat');
    await box.press('Enter');
    await page.waitForTimeout(2500);
    flush('files-search-contents');
    await shot(page, dir, 'files-search-contents', notes);
  },

  async takeover(ctx, page, dir, notes, flush) {
    // The seeded shop run has a provider session (seed-ui.mjs, task 436), so it offers Take over.
    const runs = (await api(ctx, 'GET', '/runs?limit=100')).body.items ?? [];
    const run = runs.find((r) => r.session_ref && ['running', 'starting'].includes(r.status)) ?? runs.find((r) => r.session_ref);
    notes.run = { id: run?.id, status: run?.status };
    for (const tab of ['', '?tab=live']) {
      await visit(page, `/projects/shop/runs/${run?.id}${tab}`, 3000);
      const take = page.getByRole('button', { name: /take over/i }).first();
      const name = `takeover${tab ? '-live' : ''}`;
      if (!(await take.count())) {
        notes[name] = { missing: 'no Take over button' };
        await shot(page, dir, `${name}-nobutton`, notes, { full: false });
        continue;
      }
      await take.click();
      await page.waitForTimeout(1500);
      flush(name);
      await shot(page, dir, name, notes, { full: false });
      await page.keyboard.press('Escape');
    }
  },

  async live(ctx, page, dir, notes, flush) {
    const runs = (await api(ctx, 'GET', '/runs?limit=50&status=running')).body.items ?? [];
    const run = runs.find((r) => r.status === 'running');
    const nodes = (await api(ctx, 'GET', '/nodes?limit=20')).body.items ?? [];
    const liveNode = nodes.find((n) => n.name === 'audit-live');
    const list = [
      ['run-live', `/projects/shop/runs/${run?.id}?tab=live`],
      ['run-overview', `/projects/shop/runs/${run?.id}`],
      ['workbench-terminal', '/projects/shop/workbench/terminal'],
      ['workbench-browser', '/projects/shop/workbench/browser'],
      ['containers', '/projects/shop/containers'],
      ['node-overview', `/nodes/${liveNode?.id}/overview`],
      ['node-resources', `/nodes/${liveNode?.id}/resources`],
      ['dashboard', '/'],
    ];
    for (const [name, path] of list) {
      await visit(page, path, 3000);
      flush(name);
      await shot(page, dir, name, notes);
    }
    // Take over (task 436): open its dialog and cancel.
    await visit(page, `/projects/shop/runs/${run?.id}`, 3000);
    const take = page.getByRole('button', { name: /take over/i }).first();
    if (await take.count()) {
      await take.click();
      await page.waitForTimeout(1200);
      flush('run-takeover-dialog');
      await shot(page, dir, 'run-takeover-dialog', notes, { full: false });
      await page.keyboard.press('Escape');
    } else notes['run-takeover-dialog'] = { missing: 'no Take over button' };
    // New terminal on the live node (Docker unreachable on it).
    await visit(page, '/projects/shop/workbench/terminal', 2500);
    const nt = page.getByRole('button', { name: /new terminal|open terminal/i }).first();
    if (await nt.count()) {
      await nt.click();
      await page.waitForTimeout(4000);
      flush('workbench-terminal-new');
      await shot(page, dir, 'workbench-terminal-new', notes, { full: false });
    }
    await visit(page, '/projects/shop/workbench/browser', 2500);
    const nb = page.getByRole('button', { name: /open browser|new browser/i }).first();
    if (await nb.count()) {
      await nb.click();
      await page.waitForTimeout(4000);
      flush('workbench-browser-new');
      await shot(page, dir, 'workbench-browser-new', notes, { full: false });
    }
  },

  async lockout(ctx, page, dir, notes, flush, v) {
    await visit(page, '/', 2000);
    flush('login');
    await shot(page, dir, 'login', notes);
    if (v === variants[0]) {
      for (let i = 0; i < 6; i++) {
        const pw = page.locator('input[type=password]').first();
        await pw.fill(`wrong-password-${i}`);
        await pw.press('Enter');
        await page.waitForTimeout(900);
        if (i === 0) await shot(page, dir, 'login-wrong-1', notes, { full: false });
        if (i === 4) await shot(page, dir, 'login-wrong-5', notes, { full: false });
      }
    } else {
      const pw = page.locator('input[type=password]').first();
      await pw.fill('wrong-password-x');
      await pw.press('Enter');
      await page.waitForTimeout(1200);
    }
    flush('login-locked');
    await shot(page, dir, 'login-locked', notes, { full: false });
    // The right password while locked.
    const pw = page.locator('input[type=password]').first();
    await pw.fill(PASSWORD);
    await pw.press('Enter');
    await page.waitForTimeout(1500);
    flush('login-locked-right-password');
    await shot(page, dir, 'login-locked-right-password', notes, { full: false });
  },

  async pwa(_ctx, page, dir, notes, flush, v) {
    // Install offered: a fake beforeinstallprompt (Chromium fires it only for installable https origins).
    const [theme, vp] = v.split('-');
    const fake = async (outcome) => {
      const c = await newCtx(theme, vp, {
        init: `window.__auditOutcome = ${JSON.stringify(outcome)};
          window.addEventListener('load', () => setTimeout(() => {
            const e = new Event('beforeinstallprompt', { cancelable: true });
            e.prompt = async () => { window.__auditPrompted = true; };
            e.userChoice = Promise.resolve({ outcome: window.__auditOutcome, platform: 'web' });
            window.dispatchEvent(e);
          }, 300));`,
      });
      const p = await c.newPage();
      return { c, p };
    };
    {
      const { c, p } = await fake('accepted');
      const fl = watch(p, notes);
      await visit(p, '/', 2000);
      fl('pwa-shell-install-offered');
      await shot(p, dir, 'pwa-shell-install-offered', notes, { full: false });
      await visit(p, '/settings/about', 2000);
      fl('pwa-about-install-offered');
      await shot(p, dir, 'pwa-about-install-offered', notes);
      const btn = p.getByRole('button', { name: /install/i }).first();
      if (await btn.count()) {
        await btn.click();
        await p.waitForTimeout(1200);
        fl('pwa-about-after-accept');
        await shot(p, dir, 'pwa-about-after-accept', notes);
      }
      await c.close();
    }
    {
      const { c, p } = await fake('dismissed');
      const fl = watch(p, notes);
      await visit(p, '/settings/about', 2000);
      const btn = p.getByRole('button', { name: /install/i }).first();
      if (await btn.count()) {
        await btn.click();
        await p.waitForTimeout(1200);
        fl('pwa-about-after-dismiss');
        await shot(p, dir, 'pwa-about-after-dismiss', notes);
      }
      await c.close();
    }
    // Not offered (the default headless state).
    await visit(page, '/settings/about', 2000);
    flush('pwa-about-not-offered');
    await shot(page, dir, 'pwa-about-not-offered', notes);
    // Notification permission: default (page as is), granted, denied.
    await visit(page, '/settings/notifications', 2500);
    flush('push-default');
    await shot(page, dir, 'push-default', notes, { full: false });
    const en = page.getByRole('button', { name: /enable on this device/i }).first();
    if (await en.count()) {
      await en.click();
      await page.waitForTimeout(6000);
      flush('push-default-after-enable');
      await shot(page, dir, 'push-default-after-enable', notes, { full: false });
    } else notes['push-default'].missing = 'no Enable on this device button';
    for (const perm of ['granted', 'denied']) {
      const c = await newCtx(theme, vp, {
        init: `try {
          Object.defineProperty(Notification, 'permission', { get: () => ${JSON.stringify(perm)} });
          Notification.requestPermission = async () => ${JSON.stringify(perm)};
        } catch {}`,
      });
      if (perm === 'granted') await c.grantPermissions(['notifications'], { origin: base });
      const p = await c.newPage();
      const fl = watch(p, notes);
      await visit(p, '/settings/notifications', 2500);
      const b = p.getByRole('button', { name: /enable on this device/i }).first();
      if (await b.count()) {
        await b.click();
        await p.waitForTimeout(6000);
      }
      fl(`push-${perm}-after-enable`);
      await shot(p, dir, `push-${perm}-after-enable`, notes, { full: false });
      await c.close();
    }
  },

  async lists(ctx, page, dir, notes, flush) {
    const tasks = (await api(ctx, 'GET', '/projects/shop/tasks?limit=5&q=Checkout%3A%20when')).body.items ?? [];
    const longTask = tasks[0];
    const inbox = (await api(ctx, 'GET', '/inbox?limit=300')).body.items ?? [];
    const longInbox = inbox.find((i) => i.title.startsWith('Checkout: when'));
    const memory = (await api(ctx, 'GET', '/projects/shop/memory?limit=400')).body.items ?? [];
    const longMem = memory.find((m) => m.title.startsWith('Checkout: when'));
    const nodes = (await api(ctx, 'GET', '/nodes?limit=20')).body.items ?? [];
    const longNode = nodes.find((n) => n.name.startsWith('build-server'));
    const list = [
      ['inbox', '/inbox', true],
      ['activity', '/activity', true],
      ['projects', '/projects', false],
      ['dashboard', '/', false],
      ['board', '/projects/shop/board', false],
      ['board-list', '/projects/shop/board?view=list', true],
      ['board-lanes', '/projects/shop/board?view=lanes', true],
      ['milestones', '/projects/shop/milestones', true],
      ['runs', '/projects/shop/runs', true],
      ['memory', '/projects/shop/memory', true],
      ['repos', '/projects/shop/repos', false],
      ['nodes', '/nodes', false],
      ['accounts', '/accounts', false],
      ['usage', '/usage', false],
      ['search', '/search?q=bulk', true],
      ['unbroken-project', '/projects/unbroken-name/board', false],
      ['unbroken-project-settings', '/projects/unbroken-name/settings', false],
    ];
    if (longTask) list.push(['task-drawer-long', `/projects/shop/board?task=${longTask.key}`, false]);
    if (longTask) list.push(['task-drawer-long-list', `/projects/shop/board?view=list&task=${longTask.key}`, false]);
    if (longInbox) list.push(['inbox-detail-long', `/inbox?item=${longInbox.id}`, false]);
    if (longMem) list.push(['memory-detail-long', `/projects/shop/memory?entry=${longMem.id}`, false]);
    if (longNode) list.push(['node-long-name', `/nodes/${longNode.id}/overview`, false], ['node-long-name-settings', `/nodes/${longNode.id}/settings`, false]);
    for (const [name, path, end] of list) {
      await visit(page, path, 2500);
      flush(name);
      await shot(page, dir, name, notes);
      if (end) {
        await visit(page, path, 2500);
        await shotEnd(page, dir, `${name}-end`, notes);
        // A "Load more"/"Load older" button at the end of the list, once.
        const more = page.getByRole('button', { name: /load (more|older)|show more/i }).first();
        if (await more.count()) {
          await more.click();
          await page.waitForTimeout(2000);
          await shotEnd(page, dir, `${name}-end-more`, notes);
        }
        flush(`${name}-end`);
      }
    }
  },

  async liveupdates(ctx, page, dir, notes, flush) {
    // Inbox: hover a row, add items through the API, watch where the hovered row goes and whether new rows animate.
    await visit(page, '/inbox', 2500);
    const rows = page.locator('main a[href^="/inbox/"]');
    const n = await rows.count();
    const target = rows.nth(Math.min(4, Math.max(0, n - 1)));
    const before = n ? { text: (await target.innerText()).slice(0, 60), box: await target.boundingBox() } : null;
    if (n) await target.hover();
    await shot(page, dir, 'inbox-t0', notes, { full: false });
    for (let i = 0; i < 3; i++) {
      await api(ctx, 'POST', '/inbox', {
        type: 'question',
        title: `Live item ${i + 1} at ${new Date().toISOString().slice(11, 19)}`,
        context: 'Arrived while the page was open.',
        options: [
          { key: 'a', label: 'Yes' },
          { key: 'b', label: 'No' },
        ],
        default: 'a',
        urgency: i === 1 ? 'urgent' : 'normal',
      });
      await page.waitForTimeout(250);
      if (i === 0) {
        const anim = await page.evaluate(() => document.getAnimations().map((a) => a.animationName ?? a.constructor.name));
        notes['inbox-t0.25'] = { animations: anim };
        await shot(page, dir, 'inbox-t0.25', notes, { full: false });
      }
      await page.waitForTimeout(750);
    }
    await page.waitForTimeout(1500);
    const after = before
      ? await page.evaluate(
          ({ x, y }) => document.elementFromPoint(x, y)?.closest('a')?.innerText?.slice(0, 60) ?? null,
          { x: before.box.x + 20, y: before.box.y + before.box.height / 2 },
        )
      : null;
    notes['inbox-t4'] = { hoveredBefore: before?.text, underPointerAfter: after };
    await shot(page, dir, 'inbox-t4', notes, { full: false });
    flush('inbox-t4');

    // Board: hover a card, move another task to the top of its column through the API.
    await visit(page, '/projects/shop/board', 2500);
    const cards = page.locator('[data-task-key], main a[href*="task="]');
    const cn = await cards.count();
    notes['board-cards'] = { count: cn };
    if (cn > 4) {
      const card = cards.nth(3);
      const box = await card.boundingBox();
      const txt = (await card.innerText()).slice(0, 60);
      await card.hover();
      await shot(page, dir, 'board-t0', notes, { full: false });
      const all = (await api(ctx, 'GET', '/projects/shop/tasks?limit=200&status=ready')).body.items ?? [];
      const last = all[all.length - 1];
      if (last) await api(ctx, 'PATCH', `/tasks/${last.id}`, { priority: 1, title: `${last.title} (moved live)` });
      const created = await api(ctx, 'POST', '/projects/shop/tasks', { title: 'Task created while the board is open', status: 'ready', priority: 1 });
      await page.waitForTimeout(2500);
      const under = await page.evaluate(
        ({ x, y }) => document.elementFromPoint(x, y)?.closest('a,[data-task-key],li,article')?.innerText?.slice(0, 60) ?? null,
        { x: box.x + 20, y: box.y + box.height / 2 },
      );
      notes['board-t3'] = { hoveredBefore: txt, underPointerAfter: under, patched: last?.key, created: created.status };
      await shot(page, dir, 'board-t3', notes, { full: false });
      flush('board-t3');
    }

    // Runs list while a run starts (the live node takes it), and the Start run note on the board.
    await visit(page, '/projects/shop/runs', 2500);
    await shot(page, dir, 'runs-t0', notes, { full: false });
    const started = await api(ctx, 'POST', '/projects/shop/runs', { mode: 'research', node: 'audit-live' });
    notes['runs-start'] = { status: started.status, id: started.body?.id };
    await page.waitForTimeout(400);
    await shot(page, dir, 'runs-t0.4', notes, { full: false });
    await page.waitForTimeout(4000);
    await shot(page, dir, 'runs-t4', notes, { full: false });
    flush('runs-t4');
    if (started.body?.id) await api(ctx, 'POST', `/runs/${started.body.id}/stop`, { reason: 'audit' });

    // Activity feed while events arrive.
    await visit(page, '/activity', 2500);
    await shot(page, dir, 'activity-t0', notes, { full: false });
    await api(ctx, 'POST', '/projects/shop/tasks', { title: 'Another live task for the activity feed', status: 'backlog' });
    await page.waitForTimeout(400);
    await shot(page, dir, 'activity-t0.4', notes, { full: false });
    await page.waitForTimeout(3000);
    await shot(page, dir, 'activity-t3', notes, { full: false });
    flush('activity-t3');
  },
};

for (const v of variants) {
  const [theme, vp] = v.split('-');
  const dir = join(outRoot, scenario, v);
  mkdirSync(dir, { recursive: true });
  const notes = {};
  const ctx = await newCtx(theme, vp, { login: scenario !== 'lockout' });
  const page = await ctx.newPage();
  const flush = watch(page, notes);
  try {
    await SCENARIOS[scenario](ctx, page, dir, notes, flush, v);
  } catch (e) {
    notes.error = String(e).slice(0, 400);
    console.error(`\n${v}: ${notes.error}`);
  }
  writeFileSync(join(dir, 'notes.json'), JSON.stringify(notes, null, 1));
  await ctx.close();
  console.log(`\n${v} -> ${dir}`);
}
await browser.close();
