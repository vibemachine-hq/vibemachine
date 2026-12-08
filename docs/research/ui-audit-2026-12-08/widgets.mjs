// UI audit round 3 (VM-1222): one screenshot per chat request card (every widget kind from seed-widgets.mjs) in the
// Shop controller, the global controller and a Shop chat, at light/dark × 1280/390, plus the card's checks (overflow
// inside the card, touch targets under 44 px on phones, controls without a name). Not product code.
//
//   node docs/research/ui-audit-2026-12-08/widgets.mjs <base-url> <password> <out-dir> <widgets.json>
/* global document, window, getComputedStyle -- browser code in page.evaluate callbacks */
import { chromium } from '@playwright/test';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [base, password, outRoot, widgetsFile] = process.argv.slice(2);
const sessions = JSON.parse(readFileSync(widgetsFile, 'utf8'));
const VIEWPORTS = {
  d: { viewport: { width: 1280, height: 800 } },
  p: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
};
function findChromium() {
  if (process.env.VIBEM_E2E_CHROMIUM) return process.env.VIBEM_E2E_CHROMIUM;
  const root = '/vibem/tools/.browsers';
  for (const d of readdirSync(root).sort().reverse()) {
    for (const e of existsSync(join(root, d)) ? readdirSync(join(root, d)) : []) {
      const exe = join(root, d, e, 'chrome-headless-shell-linux-arm64', 'chrome-headless-shell');
      if (e.startsWith('chromium_headless_shell') && existsSync(exe)) return exe;
    }
  }
}
const pages = {
  'shop-controller': '/projects/shop/controller',
  'global-controller': '/controller',
  'shop-chat': `/projects/shop/chats/${sessions['shop-chat']?.session}`,
};
const CHECK = (el) => {
  const out = { overflow: [], small: [], unnamed: [] };
  const cr = el.getBoundingClientRect();
  for (const c of el.querySelectorAll('*')) {
    const r = c.getBoundingClientRect();
    if (r.width && r.right > cr.right + 2) out.overflow.push(`${c.tagName} ${(c.innerText || '').slice(0, 40)} +${Math.round(r.right - cr.right)}`);
  }
  for (const c of el.querySelectorAll('button, a, input, select, textarea, [role=tab]')) {
    const r = c.getBoundingClientRect();
    if (!r.width) continue;
    const name = (c.getAttribute('aria-label') || c.innerText || c.getAttribute('title') || c.getAttribute('placeholder') || (c.id && document.querySelector(`label[for="${c.id}"]`)?.innerText) || c.closest('label')?.innerText || c.getAttribute('aria-labelledby') || '').trim();
    if (window.innerWidth < 500 && r.height < 44 && !(c.type === 'checkbox' || c.type === 'radio')) out.small.push(`${name.slice(0, 30) || c.tagName} ${Math.round(r.width)}x${Math.round(r.height)}`);
    if (!name) out.unnamed.push(`${c.tagName}${c.type ? `[${c.type}]` : ''}`);
  }
  out.overflow = out.overflow.slice(0, 8);
  out.small = [...new Set(out.small)].slice(0, 20);
  out.text = el.innerText.match(/\bundefined\b|\bNaN\b|\[object Object\]|Invalid Date/g) ?? [];
  return out;
};
const browser = await chromium.launch({ executablePath: findChromium(), headless: true });
const report = {};
for (const theme of ['light', 'dark'])
  for (const vp of ['d', 'p']) {
    const ctx = await browser.newContext({ ...VIEWPORTS[vp], colorScheme: theme, locale: 'en-GB', timezoneId: 'UTC' });
    await ctx.addInitScript((t) => localStorage.setItem('vm-theme', t), theme);
    await ctx.request.post(`${base}/api/v1/auth/login`, { data: { password } });
    const page = await ctx.newPage();
    const errs = [];
    page.on('console', (m) => m.type() === 'error' && errs.push(m.text().slice(0, 200)));
    page.on('response', (r) => r.status() >= 400 && errs.push(`${r.status()} ${r.url()}`));
    const dir = join(outRoot, `${theme}-${vp}`);
    mkdirSync(dir, { recursive: true });
    for (const [name, path] of Object.entries(pages)) {
      errs.length = 0;
      await page.goto(`${base}${path}`, { waitUntil: 'load' });
      await page.waitForTimeout(2500);
      // The transcript is virtualised: walk its scroller from the top and shoot each card once (by its title id).
      const seen = {};
      const done = new Set();
      const scrollTo = (y) =>
        page.evaluate((top) => {
          const card = document.querySelector('[data-testid=chat-request]');
          let el = card?.parentElement;
          while (el && !['auto', 'scroll'].includes(getComputedStyle(el).overflowY)) el = el.parentElement;
          el = el ?? document.scrollingElement;
          el.scrollTop = top;
          return { top: el.scrollTop, max: el.scrollHeight - el.clientHeight, step: el.clientHeight * 0.6 };
        }, y);
      let pos = await scrollTo(0);
      for (let y = 0, guard = 0; guard < 80; guard++) {
        await page.waitForTimeout(350);
        const cards = page.locator('[data-testid=chat-request]');
        const n = await cards.count();
        for (let i = 0; i < n; i++) {
          const card = cards.nth(i);
          const key = await card.getAttribute('aria-labelledby').catch(() => null);
          if (!key || done.has(key)) continue;
          const box = await card.boundingBox().catch(() => null);
          const vh = VIEWPORTS[vp].viewport.height;
          if (!box || box.y < 0 || box.y + Math.min(box.height, vh * 0.5) > vh) continue;
          done.add(key);
          const kind = (await card.getAttribute('data-kind')) ?? 'x';
          const state = (await card.getAttribute('data-state')) ?? '';
          seen[kind] = (seen[kind] ?? 0) + 1;
          const id = `${name}-${kind}${seen[kind] > 1 ? `-${seen[kind]}` : ''}-${state}`;
          try {
            await card.screenshot({ path: join(dir, `${id}.png`) });
          } catch (e) {
            report[`${theme}-${vp}/${id}`] = { error: String(e).slice(0, 200) };
            continue;
          }
          report[`${theme}-${vp}/${id}`] = await card.evaluate(CHECK);
        }
        if (pos.top >= pos.max - 2) break;
        y += Math.max(200, pos.step);
        pos = await scrollTo(y);
      }
      const n = done.size;
      report[`${theme}-${vp}/${name}`] = { cards: n, kinds: seen, errors: [...new Set(errs)] };
      process.stdout.write(`${theme}-${vp}/${name}:${n} `);
    }
    await ctx.close();
  }
writeFileSync(join(outRoot, 'widgets-report.json'), JSON.stringify(report, null, 1));
await browser.close();
console.log('\ndone');
