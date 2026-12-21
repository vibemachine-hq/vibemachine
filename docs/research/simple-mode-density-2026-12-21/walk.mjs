// VM-2180: simple-mode density walk (research tooling). A seeded throwaway master (bug-hunt start-master.sh seed, port
// 3102). For each page in pages.json: full-page screenshots in the current UI mode at 1280 and 390 px, the visible
// text (text/<name>-<mode>.txt) and counts of what is on screen (metrics-<mode>.json).
//   node walk.mjs <simple|expert> [page names…]
import './env.mjs';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { launch, context, login, go, quiet, shot, api } from '../bug-hunt-2026-12-15-ui/lib.mjs';
const BASE = process.env.BASE ?? 'http://127.0.0.1:3102';
const mode = process.argv[2] ?? 'simple';
const only = process.argv.slice(3);
const pages = JSON.parse(readFileSync(new URL('./pages.json', import.meta.url), 'utf8')).filter((p) => !only.length || only.includes(p.name));
const cookies = await login(BASE);
const call = api(BASE, cookies);
// The mode is an owner preference on the master (VM-1779) plus a local copy: set both.
const pref = await call('PATCH', '/preferences', { ui_mode: mode });
if (pref.status >= 300) console.error('mode switch', pref.status, JSON.stringify(pref.body).slice(0, 200));
const b = await launch();
const metricsFile = new URL(`./metrics-${mode}.json`, import.meta.url).pathname;
const metrics = existsSync(metricsFile) ? JSON.parse(readFileSync(metricsFile, 'utf8')) : {};
const widths = mode === 'expert' && !process.env.BOTH ? ['desktop'] : ['desktop', 'phone'];
for (const view of widths) {
  const ctx = await context(b, BASE, { view, cookies });
  await ctx.addInitScript((m) => localStorage.setItem('vm-ui-mode', m), mode);
  const page = await ctx.newPage();
  for (const p of pages) {
    const w = view === 'desktop' ? 1280 : 390;
    try {
      await go(page, p.path, 10000);
      await page.waitForTimeout(1200);
      for (const c of p.click ?? []) {
        await page.getByRole('button', { name: c, exact: true }).first().click({ timeout: 5000 });
        await page.waitForTimeout(800);
        await quiet(page);
      }
      await quiet(page);
      const m = await page.evaluate(() => {
        const root = document.querySelector('[role=dialog]') ?? document.querySelector('main') ?? document.body;
        const vis = (e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
        const all = [...root.querySelectorAll('*')].filter(vis);
        const leaf = all.filter((e) => e.children.length === 0 && e.textContent.trim());
        const text = root.innerText;
        const count = (re) => (text.match(re) ?? []).length;
        return {
          buttons: all.filter((e) => e.tagName === 'BUTTON' || e.getAttribute('role') === 'button').length,
          links: all.filter((e) => e.tagName === 'A').length,
          inputs: all.filter((e) => ['INPUT', 'SELECT', 'TEXTAREA'].includes(e.tagName)).length,
          columns: all.filter((e) => e.tagName === 'TH' || e.getAttribute('role') === 'columnheader').length,
          badges: leaf.filter((e) => /rounded-full|rounded-sm|pill/i.test(String(e.className) + String(e.parentElement?.className)) && e.textContent.trim().length < 32).length,
          mono: leaf.filter((e) => /font-mono/.test(String(e.className) + String(e.parentElement?.className))).length,
          ids: count(/\b[0-9A-HJKMNP-TV-Z]{26}\b|\brun [a-z0-9]{8}\b|\b[0-9a-f]{7,40}\b(?![-\w])/g),
          tokens: count(/\b\d+(?:[.,]\d+)?\s?[kM]?\s?(?:tok|tokens|in|out)\b/g),
          words: text.split(/\s+/).filter(Boolean).length,
          height: document.documentElement.scrollHeight,
        };
      });
      metrics[`${p.name}@${w}`] = m;
      writeFileSync(new URL(`./text/${p.name}-${mode}-${w}.txt`, import.meta.url).pathname, await page.evaluate(() => (document.querySelector('[role=dialog]') ?? document.querySelector('main') ?? document.body).innerText));
      // Unroll inner scroll areas (the shell scrolls inside main) so the full-page shot holds the whole page.
      await page.evaluate(() => {
        for (const e of document.querySelectorAll('*')) {
          const s = getComputedStyle(e);
          if (/(auto|scroll)/.test(s.overflowY) && e.scrollHeight > e.clientHeight + 4 && !e.closest('[role=dialog]')) {
            e.style.overflow = 'visible'; e.style.height = 'auto'; e.style.maxHeight = 'none';
            for (let a = e.parentElement; a; a = a.parentElement) { a.style.height = 'auto'; a.style.maxHeight = 'none'; a.style.overflow = 'visible'; }
          }
        }
      });
      await page.waitForTimeout(300);
      await shot(page, `${p.name}-${mode}-${w}`, { full: true });
      console.log(view, p.name, JSON.stringify(m));
    } catch (err) {
      console.log(view, p.name, 'ERROR', String(err).slice(0, 1500));
    }
  }
  await ctx.close();
}
writeFileSync(metricsFile, JSON.stringify(metrics, null, 1));
await b.close();
