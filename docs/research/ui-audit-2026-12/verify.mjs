// UI audit re-verification pass (VM-350, run 01M8TDH4). Not product code: a research tool kept in git.
/* global document, window, getComputedStyle, innerHeight, innerWidth -- browser code in page.evaluate callbacks */
//
//   node docs/research/ui-audit-2026-12/verify.mjs <base-url> <password> <out-dir> <check> [<check> …]
//
// Each check opens the screens of one finding on a throwaway master (scripts/seed-ui.mjs, test port 3101-3119), at
// 1280 (d) and 390 touch (p), light and dark, saves viewport screenshots to <out-dir>/<check>-<theme>-<vp>.png and
// prints the measured facts as JSON lines, so the finding is confirmed on the current tree before it is filed.
import { chromium } from '@playwright/test';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const [base, password, out, ...checks] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const VP = {
  d: { viewport: { width: 1280, height: 800 } },
  p: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
};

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
const log = (check, variant, facts) => console.log(JSON.stringify({ check, variant, ...facts }));

/** Runs fn(page, api) in a fresh logged-in context for every theme × viewport in `variants`. */
async function each(check, variants, fn) {
  for (const v of variants) {
    const [theme, vp] = v.split('-');
    const ctx = await browser.newContext({ ...VP[vp], colorScheme: theme, locale: 'en-GB', timezoneId: 'UTC' });
    const login = await ctx.request.post(`${base}/api/v1/auth/login`, { data: { password } });
    if (!login.ok()) throw new Error(`login ${login.status()}`);
    const api = async (path, init) => {
      const r = init
        ? await ctx.request.fetch(`${base}/api/v1${path}`, init)
        : await ctx.request.get(`${base}/api/v1${path}`);
      return r.json().catch(() => ({}));
    };
    const page = await ctx.newPage();
    const errors = [];
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text().slice(0, 200)));
    page.on('response', (r) => r.status() >= 400 && errors.push(`${r.status()} ${r.url().replace(base, '')}`));
    const shot = (suffix = '') => page.screenshot({ path: join(out, `${check}${suffix}-${v}.png`) });
    try {
      const facts = (await fn({ page, api, shot, vp, theme, go: (p) => go(page, p) })) ?? {};
      log(check, v, { ...facts, errors });
    } catch (e) {
      log(check, v, { error: String(e).slice(0, 300), errors });
    }
    await ctx.close();
  }
}

async function go(page, path) {
  await page.goto(`${base}${path}`, { waitUntil: 'load', timeout: 20000 });
  await page.waitForTimeout(1500);
}

const inView = (page, locator) =>
  locator
    .first()
    .evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { top: Math.round(r.top), bottom: Math.round(r.bottom), visible: r.bottom > 0 && r.top < innerHeight };
    })
    .catch(() => null);

const ALL = ['light-d', 'dark-d', 'light-p', 'dark-p'];
const slugs = async (api) =>
  Object.fromEntries(((await api('/projects?limit=50')).items ?? []).map((p) => [p.id, p.slug]));

const CHECKS = {
  // C3 + D0: following the end of a live transcript scrolls the shell, so the run header / chat list leave the view.
  async 'follow-scroll'() {
    await each('follow-scroll', ALL, async ({ page, api, shot, go }) => {
      const s = await slugs(api);
      const runs = (await api('/runs?limit=100')).items ?? [];
      const run = runs.find((r) => r.status === 'running' && r.mode === 'dev' && s[r.project_id] === 'shop');
      if (!run) return { skipped: 'no running shop dev run' };
      await go(`/projects/shop/runs/${run.id}`);
      await page.waitForTimeout(1500);
      const stop = await inView(page, page.getByRole('button', { name: /^Stop/ }));
      const h1 = await inView(page, page.locator('h1'));
      const scrolled = await page.evaluate(() => document.querySelector('main')?.scrollTop ?? window.scrollY);
      await shot('-run');
      const chats = runs.filter((r) => r.mode === 'chat' && s[r.project_id] === 'shop');
      let chat = null;
      if (chats[0]) {
        await go(`/projects/shop/chats/${chats[0].id}`);
        await page.waitForTimeout(1500);
        chat = {
          id: chats[0].id,
          scrollTop: await page.evaluate(() => document.querySelector('main')?.scrollTop ?? window.scrollY),
          h1: await inView(page, page.locator('h1')),
        };
        await shot('-chat');
      }
      return { run: run.id, stop, h1, scrolled, chat };
    });
  },

  // C1: a lost run is grey, without "Why it failed", and opens on Transcript.
  async lost() {
    await each('lost', ALL, async ({ page, api, shot, go }) => {
      const s = await slugs(api);
      const runs = (await api('/runs?limit=100')).items ?? [];
      const lost = runs.find((r) => r.status === 'lost');
      if (!lost) return { skipped: 'no lost run yet', statuses: runs.map((r) => r.status) };
      const slug = s[lost.project_id];
      await go(`/projects/${slug}/runs?status=failed`);
      const pill = page.getByText(/^lost$/).first();
      const tone = await pill.evaluate((el) => getComputedStyle(el).color).catch(() => null);
      const failedTone = await page
        .getByText(/^failed$/)
        .first()
        .evaluate((el) => getComputedStyle(el).color)
        .catch(() => null);
      await shot('-list');
      await go(`/projects/${slug}/runs/${lost.id}`);
      const activeTab = await page
        .locator('[role=tab][aria-selected=true]')
        .first()
        .innerText()
        .catch(() => null);
      const diagnose = await page.getByRole('button', { name: /Diagnose/ }).count();
      await shot('-page');
      return { run: lost.id, slug, reason: lost.reason, lostColour: tone, failedColour: failedTone, activeTab, diagnose };
    });
  },

  // B1: the composer hint says "Enter sends" on touch phones, where Enter inserts a new line.
  async 'composer-hint'() {
    await each('composer-hint', ['light-p', 'dark-p', 'light-d'], async ({ page, shot, go }) => {
      await go('/projects/sync-music/controller');
      const hint = await page
        .getByText(/sends ·/)
        .first()
        .innerText()
        .catch(() => null);
      const box = page.locator('textarea').first();
      await box.click();
      await box.fill('hello');
      await box.press('Enter');
      const value = await box.inputValue();
      await shot();
      return { hint, valueAfterEnter: JSON.stringify(value) };
    });
  },

  // G3: an unknown chat id renders a live chat with a composer.
  async 'chat-unknown'() {
    await each('chat-unknown', ALL, async ({ page, shot, go }) => {
      await go('/projects/shop/chats/01XXXXXXXXXXXXXXXXXXXXXXXX');
      const notFound = await page.getByText(/could not be found|not found/i).count();
      const composer = await page.locator('textarea').count();
      await shot();
      return { notFound, composer };
    });
  },

  // E1/D1: MCP × mode matrix — no research column; chat column off-screen at 390.
  async 'mcp-matrix'() {
    await each('mcp-matrix', ALL, async ({ page, shot, go }) => {
      await go('/projects/shop/settings?section=mcp');
      const heads = await page.locator('table thead th, [role=columnheader]').allInnerTexts();
      const chat = await page
        .locator('table thead th')
        .filter({ hasText: /^chat$/i })
        .first()
        .evaluate((el) => {
          const r = el.getBoundingClientRect();
          return { left: Math.round(r.left), right: Math.round(r.right), vw: innerWidth };
        })
        .catch(() => null);
      const t = page.locator('table').first();
      if (await t.count()) await t.scrollIntoViewIfNeeded();
      await shot();
      await go('/projects/shop/settings?section=skills');
      const skillModes = await page
        .getByText(/Enabled for/i)
        .first()
        .evaluate((el) => el.closest('div')?.parentElement?.innerText?.slice(0, 200))
        .catch(() => null);
      return { heads: heads.map((h) => h.trim()).filter(Boolean), chat, skillModes };
    });
  },

  // E0: setting labels in the grouped sections look like buttons but do nothing.
  async 'label-button'() {
    await each('label-button', ['light-d', 'dark-p'], async ({ page, shot, go }) => {
      await go('/settings?section=general');
      const label = page.locator('span[role=button][title*="where the value comes from"]').first();
      const text = await label.innerText();
      const cursor = await label.evaluate((el) => getComputedStyle(el).cursor);
      const before = await page.evaluate(() => document.body.innerText.length);
      await label.hover();
      await label.click();
      await page.waitForTimeout(500);
      const expanded = await label.getAttribute('aria-expanded');
      const after = await page.evaluate(() => document.body.innerText.length);
      await shot();
      const count = await page.locator('span[role=button][title*="where the value comes from"]').count();
      await go('/projects/shop/settings');
      const projCount = await page.locator('span[role=button][title*="where the value comes from"]').count();
      return { text, cursor, expanded, textLenBefore: before, textLenAfter: after, labelsOnGeneral: count, projCount };
    });
  },

  // F1: a nullable switch (null = follow the general setting) shows off.
  async 'nullable-switch'() {
    await each('nullable-switch', ['light-d', 'dark-p'], async ({ page, api, shot, go }) => {
      const eff = await api('/config/effective');
      const n = (eff.config ?? eff).notifications ?? {};
      await go('/settings?section=advanced&setting=notifications.allow_approvals_channels.webpush');
      await page.waitForTimeout(800);
      const row = page.getByText(/Approve from webpush/i).first();
      await row.scrollIntoViewIfNeeded().catch(() => undefined);
      const sw = await page
        .getByRole('switch', { name: /webpush/i })
        .first()
        .getAttribute('aria-checked')
        .catch(() => null);
      await shot('-allkeys');
      await go('/settings?section=notifications');
      const def = await page
        .getByText(/Default \(on\)|Default \(off\)/)
        .allInnerTexts()
        .catch(() => []);
      await shot('-notifications');
      return {
        allow_approvals: n.allow_approvals,
        channels: n.allow_approvals_channels,
        allKeysSwitch: sw,
        notificationsPage: def.slice(0, 4),
      };
    });
  },

  // E3 + G1 + G2: phone Settings layout — save bar gap, long token name, danger switch time over key.
  async 'phone-settings'() {
    await each('phone-settings', ['light-p', 'dark-p'], async ({ page, api, shot, go, theme }) => {
      // Save bar: stage an edit on General.
      await go('/settings?section=general');
      const input = page.locator('main input[type=number], main input[type=text]').first();
      await input.scrollIntoViewIfNeeded();
      await input.fill('7');
      await page.waitForTimeout(500);
      const bar = await page
        .getByRole('button', { name: /^Save/ })
        .first()
        .evaluate((el) => {
          const b = el.closest('div.sticky') ?? el.parentElement;
          const r = b.getBoundingClientRect();
          const nav = document.querySelector('nav[aria-label*="Primary" i], nav.fixed, footer nav') ?? null;
          return { barBottom: Math.round(r.bottom), navTop: nav ? Math.round(nav.getBoundingClientRect().top) : null, vh: innerHeight };
        })
        .catch((e) => String(e));
      await shot('-savebar');
      // Long API token name (created once, in the light pass).
      if (theme === 'light')
        await api('/tokens', {
          method: 'POST',
          data: { name: 'ci-deploy-token-for-the-kvartyrna-bukhhalteriia-nightly-export-pipeline' },
        });
      await go('/settings?section=tokens');
      const row = page.getByText(/ci-deploy-token-for-the/).first();
      await row.scrollIntoViewIfNeeded().catch(() => undefined);
      const revoke = await page
        .getByRole('button', { name: /Revoke/ })
        .last()
        .evaluate((el) => {
          const r = el.getBoundingClientRect();
          return { right: Math.round(r.right), vw: innerWidth, docW: document.documentElement.scrollWidth };
        })
        .catch(() => null);
      await shot('-tokens');
      return { bar, revoke };
    });
  },

  // G1 + G2 (group G): a long token name and a danger switch that is on, at 390. Needs (once, on the throwaway
  // master): POST /tokens {name: <70 chars>, scope: owner} and POST /config/danger {switch: allow_approvals, on, password}.
  async 'phone-overflow'() {
    await each('phone-overflow', ['light-p', 'dark-p'], async ({ page, shot, go }) => {
      await go('/settings?section=tokens');
      const tokens = await page.evaluate(() => ({
        buttons: [...document.querySelectorAll('button')]
          .filter((x) => /Revoke|Rename/.test(x.innerText || x.getAttribute('aria-label') || ''))
          .map((x) => Math.round(x.getBoundingClientRect().right)),
        vw: innerWidth,
      }));
      await shot('-tokens');
      await go('/settings?section=security');
      await page
        .getByText('controllers.allow_approvals')
        .first()
        .scrollIntoViewIfNeeded()
        .catch(() => undefined);
      const danger = await page.evaluate(() => {
        const leaf = (re) =>
          [...document.querySelectorAll('body *')].find((e) => e.children.length === 0 && re.test(e.textContent.trim()));
        const r = (e) => {
          if (!e) return null;
          const b = e.getBoundingClientRect();
          return { left: Math.round(b.left), right: Math.round(b.right), top: Math.round(b.top), bottom: Math.round(b.bottom), text: e.textContent.trim().slice(0, 60) };
        };
        return { key: r(leaf(/^controllers\.allow_approvals$/)), time: r(leaf(/min left/)) };
      });
      await shot('-danger');
      return { tokens, danger };
    });
  },

  // Screenshots for the findings handed to the controller (batch): plain navigations plus a few interactions.
  async batch() {
    const nav = (path, act) => async ({ page, go }) => {
      await go(path);
      if (act) await act(page);
      return { url: page.url().replace(base, '') };
    };
    const shots = [
      ['containers-run', ['light-d'], nav('/projects/shop/containers')],
      ['git-providers', ['light-d'], nav('/settings?section=git')],
      ['settings-bogus', ['light-d'], nav('/settings?section=nope')],
      ['run-not-found', ['light-d'], nav('/projects/shop/runs/01XXXXXXXXXXXXXXXXXXXXXXXX')],
      ['task-not-found', ['light-d'], nav('/projects/shop/board?task=SHO-999')],
      ['milestones', ['light-d', 'dark-p'], nav('/projects/sync-music/milestones')],
      ['security', ['light-d'], nav('/settings?section=security')],
      ['workshop-chat', ['light-d'], nav('/projects/tcl-tv-cleanup/chats')],
      ['usage', ['light-d'], nav('/usage')],
      ['diagnostics', ['light-d'], nav('/settings?section=diagnostics')],
      [
        'newtask-empty',
        ['light-d', 'light-p'],
        nav('/projects/shop/board', async (page) => {
          await page.getByRole('button', { name: /Task/ }).first().click();
          await page.waitForTimeout(600);
          await page.getByRole('button', { name: /^Create/ }).last().click().catch(() => undefined);
          await page.waitForTimeout(600);
        }),
      ],
      [
        'slash-menu',
        ['light-d', 'light-p'],
        nav('/projects/shop/chats', async (page) => {
          const first = page.locator('a[href*="/chats/"]').first();
          if (await first.count()) await first.click();
          await page.waitForTimeout(1000);
          await page.locator('textarea').first().fill('/');
          await page.waitForTimeout(600);
        }),
      ],
      [
        'add-account',
        ['light-d'],
        nav('/accounts', async (page) => {
          await page.getByRole('button', { name: /Account/ }).first().click();
          await page.waitForTimeout(600);
        }),
      ],
    ];
    for (const [name, variants, fn] of shots)
      await each(`batch-${name}`, variants, async (args) => {
        const r = await fn(args);
        await args.shot();
        return r;
      });
  },

  // Empty master (one blank project `shop`, no node): empty-state shots for the batch.
  async 'batch-empty'() {
    for (const [name, path] of [
      ['repos', '/projects/shop/repos'],
      ['dashboard', '/'],
      ['header', '/projects/shop/board'],
      ['containers', '/projects/shop/containers'],
    ])
      await each(`batch-empty-${name}`, ['light-d'], async ({ go, shot }) => {
        await go(path);
        await shot();
      });
  },

  // F1 (group F): Add node › Manual join command uses the browser's origin.
  async 'addnode-origin'() {
    await each('addnode-origin', ['light-d', 'dark-p'], async ({ page, shot, go }) => {
      await go('/nodes');
      await page.getByRole('button', { name: /Add node/ }).first().click();
      await page.waitForTimeout(800);
      const manual = page.getByRole('button', { name: /Manual/ }).or(page.getByRole('radio', { name: /Manual/ }));
      if (await manual.count()) await manual.first().click();
      await page.waitForTimeout(800);
      const create = page.getByRole('button', { name: /token|Create|Generate/i });
      if (await create.count()) await create.first().click().catch(() => undefined);
      await page.waitForTimeout(1200);
      const code = await page.locator('pre, code').allInnerTexts();
      await shot();
      return { code: code.filter((c) => /http|join/.test(c)).map((c) => c.slice(0, 200)) };
    });
  },

  // G1 + G2 (empty master): node-based actions enabled with no ready node.
  async 'no-node'() {
    await each('no-node', ALL, async ({ page, shot, go }) => {
      await go('/projects/shop/workbench/terminal');
      const term = page.getByRole('button', { name: /Open terminal/ });
      const termDisabled = (await term.count()) ? await term.first().isDisabled() : null;
      await shot('-terminal');
      await go('/projects/shop/workbench/browser');
      const br = page.getByRole('button', { name: /Open browser/ });
      const brDisabled = (await br.count()) ? await br.first().isDisabled() : null;
      await shot('-browser');
      await go('/accounts');
      await page.getByRole('button', { name: /Account/ }).first().click();
      await page.waitForTimeout(600);
      await page.getByText(/Log in here/).first().click();
      await page.waitForTimeout(600);
      const start = page.getByRole('button', { name: /^Start/ });
      const startDisabled = (await start.count()) ? await start.first().isDisabled() : null;
      await shot('-claude-login');
      return { termDisabled, brDisabled, startDisabled };
    });
  },
};

for (const c of checks) {
  if (!CHECKS[c]) throw new Error(`unknown check ${c}`);
  await CHECKS[c]();
}
await browser.close();
