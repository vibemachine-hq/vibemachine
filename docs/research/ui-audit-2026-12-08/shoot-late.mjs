// UI audit round 3 (VM-1222), run 01M99RGA: evidence for the three findings the previous run could not file before its
// task guard stopped it (dw-wide-prose, dw-wide-topbar, l-earlier-session-pending). Viewport screenshots (not full
// page) plus measured boxes, written to <out-dir>/<name>.png and <out-dir>/late.json. Not product code.
//
//   node docs/research/ui-audit-2026-12-08/shoot-late.mjs <base-url> <password> <out-dir> <wide|earlier>
/* global document, getComputedStyle -- browser code in page.evaluate callbacks */
import { chromium } from '@playwright/test';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [base, password, out, part] = process.argv.slice(2);
mkdirSync(out, { recursive: true });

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
  for (const root of ['/vibem/tools/.browsers', '/vibem/cache/xdg/ms-playwright']) walk(root, 0);
  return found.sort((a, b) => b.rev - a.rev)[0]?.exe;
}

const VP = {
  wide: { viewport: { width: 1920, height: 1080 } },
  w1440: { viewport: { width: 1440, height: 900 } },
  d: { viewport: { width: 1280, height: 800 } },
  p: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
};
const browser = await chromium.launch({ executablePath: findChromium(), headless: true });
const resultFile = join(out, 'late.json');
const results = existsSync(resultFile) ? JSON.parse(readFileSync(resultFile, 'utf8')) : {};

async function open(theme, vp, path) {
  const ctx = await browser.newContext({ ...VP[vp], colorScheme: theme, locale: 'en-GB', timezoneId: 'UTC' });
  const login = await ctx.request.post(`${base}/api/v1/auth/login`, { data: { password } });
  if (!login.ok()) throw new Error(`login ${login.status()}`);
  await ctx.addInitScript((t) => localStorage.setItem('vm-theme', t), theme);
  const page = await ctx.newPage();
  const errors = [];
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text().slice(0, 200)));
  await page.goto(`${base}${path}`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(600);
  return { ctx, page, errors };
}

// Widths of the paragraphs that hold the given texts, and the left/right edges of the top bar parts vs the column.
const measure = (page, texts) =>
  page.evaluate((needles) => {
    const box = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x), right: Math.round(r.right), w: Math.round(r.width), h: Math.round(r.height) };
    };
    const paras = {};
    for (const n of needles) {
      const el = [...document.querySelectorAll('p, div, span')].find(
        (e) => e.children.length < 4 && e.textContent?.includes(n) && e.getBoundingClientRect().width > 0,
      );
      paras[n] = { ...box(el), chars: el?.textContent?.length };
    }
    const header = document.querySelector('header');
    const h1s = [...document.querySelectorAll('h1')].map((h) => ({ text: h.textContent?.trim().slice(0, 30), ...box(h) }));
    const column = [...document.querySelectorAll('main *')].find((e) => getComputedStyle(e).maxWidth === '1240px');
    const turnOn = [...document.querySelectorAll('button')].find((b) => /turn on/i.test(b.textContent ?? ''));
    return { paras, header: box(header), h1s, column: box(column), turnOn: box(turnOn) };
  }, texts);

if (part === 'wide') {
  const jobs = [
    ['wide-workshop-summary', '/projects/tcl-tv-cleanup/', ['Asked:']],
    ['wide-global-controller', '/controller', ['It sees every project']],
    ['wide-music-controller', '/projects/sync-music/controller', ['It plans milestones']],
    ['wide-integrations-notifications', '/integrations/notifications', ['BotFather', 'Subscribe to the topic']],
    ['wide-integrations-git', '/integrations/git', ['Any other git remote']],
    ['wide-topbar-shop', '/projects/shop/board', []],
    ['wide-topbar-dashboard', '/', []],
  ];
  for (const [name, path, texts] of jobs)
    for (const [theme, vp] of [['light', 'wide'], ['dark', 'w1440'], ['light', 'd']]) {
      const { ctx, page, errors } = await open(theme, vp, path);
      const file = join(out, `${name}-${theme}-${vp}.png`);
      await page.screenshot({ path: file });
      results[`${name}-${theme}-${vp}`] = { path, file, errors, ...(await measure(page, texts)) };
      await ctx.close();
    }
}

if (part === 'earlier') {
  for (const [theme, vp] of [['light', 'd'], ['dark', 'd'], ['light', 'p'], ['dark', 'p']]) {
    const { ctx, page, errors } = await open(theme, vp, '/controller');
    await page.screenshot({ path: join(out, `earlier-collapsed-${theme}-${vp}.png`) });
    const pill = page.getByRole('button', { name: /earlier session/i }).first();
    const pillText = (await pill.count()) ? await pill.innerText() : null;
    if (pillText) {
      await pill.click();
      await page.waitForTimeout(800);
    }
    await page.screenshot({ path: join(out, `earlier-expanded-${theme}-${vp}.png`), fullPage: true });
    const submit = await page.getByRole('button', { name: /^(submit|approve|send|done)/i }).count();
    const enabled = await page.getByRole('button', { name: /^(submit|approve|send|done)/i }).evaluateAll(
      (bs) => bs.filter((b) => !b.disabled).length,
    );
    results[`earlier-${theme}-${vp}`] = { pillText, answerButtons: submit, enabledAnswerButtons: enabled, errors };
    await ctx.close();
  }
}

writeFileSync(resultFile, JSON.stringify(results, null, 1));
await browser.close();
console.log(Object.keys(results).length, 'results');
