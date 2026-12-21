// VM-2180: annotated screenshots and mockups of the slimmed simple-mode pages (research tooling).
// Reads mockups/<page>.json: [{ "sel": "<css>", "text": "<regex>", "up": <levels>, "kind": "expert|demand", "why": "…" }].
// For every rule it finds the visible elements matching `sel` (default: leaf elements) whose own text matches `text`,
// climbs `up` parents and marks them. Output, in simple mode at 1280 and 390 px:
//   shots/<page>-annotated-<w>.png  expert only = red outline, on demand = amber outline
//   shots/<page>-mockup-<w>.png     both hidden (on demand would sit behind a "Details" toggle)
//   node mockup.mjs [page names…]   (pages.json gives the path and clicks)
import './env.mjs';
import { readFileSync, existsSync } from 'node:fs';
import { launch, context, login, go, quiet, shot, api } from '../bug-hunt-2026-12-15-ui/lib.mjs';
const BASE = process.env.BASE ?? 'http://127.0.0.1:3102';
const only = process.argv.slice(2);
const pages = JSON.parse(readFileSync(new URL('./pages.json', import.meta.url), 'utf8'))
  .filter((p) => (!only.length || only.includes(p.name)) && existsSync(new URL(`./mockups/${p.name}.json`, import.meta.url)));
const cookies = await login(BASE);
// The owner preference wins over localStorage (uiMode.ts): set the master's mode too.
await api(BASE, cookies)('PATCH', '/preferences', { ui_mode: 'simple' });
const b = await launch();
for (const view of ['desktop', 'phone']) {
  const w = view === 'desktop' ? 1280 : 390;
  const ctx = await context(b, BASE, { view, cookies });
  await ctx.addInitScript(() => localStorage.setItem('vm-ui-mode', 'simple'));
  const page = await ctx.newPage();
  for (const p of pages) {
    const rules = JSON.parse(readFileSync(new URL(`./mockups/${p.name}.json`, import.meta.url), 'utf8'));
    for (const out of ['annotated', 'mockup']) {
      try {
        await go(page, p.path, 10000);
        await page.waitForTimeout(1200);
        for (const c of p.click ?? []) {
          await page.getByRole('button', { name: c, exact: true }).first().click({ timeout: 5000 });
          await page.waitForTimeout(800);
        }
        await quiet(page);
        const hits = await page.evaluate(({ rules, out, w }) => {
          const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
          const own = (e) => [...e.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('').trim();
          const counts = [];
          const marked = [];
          for (const r of rules) {
            if (r.width && r.width !== w) { counts.push(-1); continue; }
            const re = r.text ? new RegExp(r.text) : null;
            let els = [...document.querySelectorAll(r.sel ?? '*')].filter(vis);
            if (re) els = els.filter((e) => re.test(r.sel ? e.innerText ?? e.textContent : own(e)));
            if (r.first) els = els.slice(0, 1);
            const targets = new Set(els.map((e) => { let t = e; for (let i = 0; i < (r.up ?? 0) && t.parentElement; i++) t = t.parentElement; return t; }));
            counts.push(targets.size);
            for (const t of targets) marked.push([t, r.kind]);
          }
          for (const [t, kind] of marked) {
            if (out === 'mockup') t.style.setProperty('display', 'none', 'important');
            else { t.style.outline = `3px solid ${kind === 'demand' ? '#E9A23B' : '#E5484D'}`; t.style.outlineOffset = '-2px'; t.style.background = kind === 'demand' ? 'rgba(233,162,59,.15)' : 'rgba(229,72,77,.15)'; }
          }
          return counts;
        }, { rules, out, w });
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
        await shot(page, `${p.name}-${out}-${w}`, { full: true });
        if (out === 'mockup') {
          const m = await page.evaluate(() => {
            const root = document.querySelector('[role=dialog]') ?? document.querySelector('main') ?? document.body;
            const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
            const all = [...root.querySelectorAll('*')].filter(vis);
            return { buttons: all.filter((e) => e.tagName === 'BUTTON').length, links: all.filter((e) => e.tagName === 'A').length, words: root.innerText.split(/\s+/).filter(Boolean).length };
          });
          console.log(w, p.name, 'rule hits', JSON.stringify(hits), 'after', JSON.stringify(m));
        }
      } catch (err) {
        console.log(w, p.name, out, 'ERROR', String(err).slice(0, 400));
      }
    }
  }
  await ctx.close();
}
await b.close();
