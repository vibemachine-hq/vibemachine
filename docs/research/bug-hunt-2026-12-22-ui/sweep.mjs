// UI bug hunt VM-2223: opens every screen of pages.mjs in one interface mode at 1280/390 px, light and dark, and records
// layout heuristics, console and network problems, nested click targets, small touch targets, weak contrast, unnamed
// controls, internal links and the visible text; one screenshot per combination. Research tooling, not product code.
//   node sweep.mjs <port> <simple|expert> [--views desktop,phone] [--themes light,dark] [--only <regex>] [--par 2]
/* global document, getComputedStyle, localStorage -- browser code in page.evaluate callbacks */
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { launch, context, login, api, go, quiet, watch, heuristics, SHOTS } from './lib.mjs';
import { pages } from './pages.mjs';

const [port, mode = 'simple'] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const opt = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
};
const BASE = `http://127.0.0.1:${port}`;
const only = new RegExp(opt('only', '.'));
const views = opt('views', 'desktop,phone').split(',');
const themes = opt('themes', 'light,dark').split(',');
const par = Number(opt('par', '2'));
const OUT = new URL('../../../.playwright-mcp/hunt/sweep', import.meta.url).pathname;
mkdirSync(`${OUT}/text`, { recursive: true });
mkdirSync(`${SHOTS}/sweep`, { recursive: true });

const cookies = await login(BASE);
const call = api(BASE, cookies);
const pref = await call('PATCH', '/preferences', { ui_mode: mode });
if (pref.status >= 300) throw new Error(`mode switch ${pref.status}: ${JSON.stringify(pref.body).slice(0, 200)}`);
const list = (await pages(call)).filter((p) => only.test(p.name));
const file = `${OUT}/${mode}.json`;
const results = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};

/** Phone touch targets under 44 x 44 px, as e2e/helpers.ts smallTargets() measures them. */
const smallTargets = () => {
    const px = (v) => (v.endsWith('px') ? parseFloat(v) : 0);
    const out = [];
    const root = document.querySelector('main') ?? document.body;
    const els = root.querySelectorAll(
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
      const own = getComputedStyle(el);
      // An element that clips its overflow clips its ::after too, except within an `overflow: clip` margin.
      const margin =
        own.overflowX === 'visible' && own.overflowY === 'visible'
          ? Infinity
          : own.overflowX === 'clip' && own.overflowY === 'clip'
            ? px(own.overflowClipMargin)
            : 0;
      if (after.content !== 'none' && after.position === 'absolute') {
        l = Math.min(l, r.left + Math.max(px(after.left), -margin));
        t = Math.min(t, r.top + Math.max(px(after.top), -margin));
        rr = Math.max(rr, r.right - Math.max(px(after.right), -margin));
        b = Math.max(b, r.bottom - Math.max(px(after.bottom), -margin));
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
        const x0 = pr.left + p.clientLeft - p.scrollLeft;
        [l, rr] = [Math.max(l, x0), Math.min(rr, x0 + p.scrollWidth)];
        [t, b] = [Math.max(t, pr.top + p.clientTop), Math.min(b, pr.top + p.clientTop + p.clientHeight)];
      }
      if (rr - l >= 43.5 && b - t >= 43.5) continue;
      const name = (el.getAttribute('aria-label') || el.textContent || el.getAttribute('title') || el.tagName)
        .trim()
        .replace(/\s+/g, ' ')
        .slice(0, 40);
      out.push(`${el.tagName.toLowerCase()} "${name}" ${Math.round(rr - l)}x${Math.round(b - t)}`);
    }
    return out;
};

/** Checks inside the page: nested targets, unnamed controls, contrast, clipped text, links. */
const inspect = () => {
  const vis = (e) => e.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) && e.getBoundingClientRect().width > 0;
  const desc = (e) => `<${e.tagName.toLowerCase()}> "${(e.getAttribute('aria-label') || e.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 60)}"`;
  const INTER = 'a[href], button, [role=button], [role=link], [role=menuitem], [role=tab], input:not([type=hidden]), select, textarea, summary';
  const nested = [];
  const unnamed = [];
  for (const e of document.querySelectorAll(INTER)) {
    if (!vis(e)) continue;
    const up = e.parentElement?.closest('a[href], button, [role=button], [role=link], summary');
    if (up) nested.push(`${desc(e)} in ${desc(up)}`);
    const name = e.getAttribute('aria-label') || e.getAttribute('title') || e.textContent.trim() || e.labels?.[0]?.textContent || e.getAttribute('placeholder') || (e.getAttribute('aria-labelledby') && document.getElementById(e.getAttribute('aria-labelledby').split(' ')[0])?.textContent) || e.querySelector('img[alt]')?.alt;
    if (!name) unnamed.push(e.outerHTML.slice(0, 160));
  }
  // Text cut off without an ellipsis: a leaf box wider inside than outside that hides the overflow.
  const cut = [];
  for (const e of document.querySelectorAll('body *')) {
    if (!vis(e) || !e.textContent.trim() || e.closest('pre, code, [data-term], textarea, select')) continue;
    const own = [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
    if (!own) continue;
    const s = getComputedStyle(e);
    if (/(hidden|clip)/.test(s.overflowX) && s.textOverflow !== 'ellipsis' && !s.webkitLineClamp.match(/\d/) && e.scrollWidth > e.clientWidth + 2 && e.clientWidth > 4) cut.push(`${desc(e)} ${e.scrollWidth}>${e.clientWidth}`);
  }
  // Contrast of text on its nearest opaque background (plain colours only).
  const cv = document.createElement('canvas'); cv.width = cv.height = 1; const cx = cv.getContext('2d', { willReadFrequently: true });
  const rgba = (c) => { cx.clearRect(0, 0, 1, 1); cx.fillStyle = '#000'; cx.fillStyle = c; cx.fillRect(0, 0, 1, 1); const d = cx.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], d[3] / 255]; };
  const over = (t, b) => [0, 1, 2].map((i) => t[i] * t[3] + b[i] * (1 - t[3])).concat(1);
  const lum = (c) => { const f = c.slice(0, 3).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * f[0] + 0.7152 * f[1] + 0.0722 * f[2]; };
  const weak = new Map();
  for (const e of document.querySelectorAll('body *')) {
    if (!vis(e)) continue;
    if (![...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())) continue;
    if (e.closest('[disabled], [aria-disabled=true], .sr-only, svg')) continue;
    const s = getComputedStyle(e);
    const chain = []; let op = 1; let img = false;
    for (let p = e; p; p = p.parentElement) { const ps = getComputedStyle(p); op *= parseFloat(ps.opacity); if (ps.backgroundImage !== 'none') { img = true; break; } const c = rgba(ps.backgroundColor); if (c[3] > 0) chain.push(c); if (c[3] >= 0.999) break; }
    if (img) continue;
    let bg = [255, 255, 255, 1]; for (const c of chain.reverse()) bg = over(c, bg);
    const fg = rgba(s.color); fg[3] *= op; const t = over(fg, bg);
    const a = lum(t), b = lum(bg); const r = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    const size = parseFloat(s.fontSize); const large = size >= 24 || (size >= 18.66 && Number(s.fontWeight) >= 700);
    if (r < (large ? 3 : 4.5) - 0.02) { const k = `${r.toFixed(2)}:1 ${size}px ${String(e.className).slice(0, 60)}`; if (!weak.has(k)) weak.set(k, desc(e)); }
  }
  const ids = {}; for (const e of document.querySelectorAll('[id]')) ids[e.id] = (ids[e.id] ?? 0) + 1;
  const links = [...new Set([...document.querySelectorAll('a[href]')].map((a) => a.getAttribute('href')))];
  return {
    nested: [...new Set(nested)], unnamed: [...new Set(unnamed)], cut: [...new Set(cut)],
    weak: [...weak].map(([k, v]) => `${k} ${v}`), dupIds: Object.keys(ids).filter((k) => ids[k] > 1), links,
    broken: [...document.images].filter((i) => i.complete && !i.naturalWidth && vis(i)).map((i) => i.src),
    h1: [...document.querySelectorAll('h1')].filter(vis).map((h) => h.textContent.trim().slice(0, 80)), title: document.title,
  };
};

const b = await launch();
const jobs = [];
for (const view of views) for (const theme of themes) jobs.push({ view, theme });
for (const { view, theme } of jobs) {
  const queue = [...list];
  await Promise.all(
    Array.from({ length: par }, async () => {
      const ctx = await context(b, BASE, { view, theme, cookies });
      await ctx.addInitScript((m) => localStorage.setItem('vm-ui-mode', m), mode);
      let page = await ctx.newPage();
      let log = watch(page);
      let n = 0;
      for (let p = queue.shift(); p; p = queue.shift()) {
        // A fresh page every 10 screens: a renderer that opened 100 of them holds over 400 MB.
        if (n++ && n % 10 === 0) {
          await page.close();
          page = await ctx.newPage();
          log = watch(page);
        }
        const id = `${p.name}-${mode}-${view === 'desktop' ? 1280 : 390}-${theme}`;
        log.length = 0;
        const t0 = Date.now();
        try {
          await go(page, p.path);
          await page.waitForTimeout(400);
          const calm = await quiet(page);
          const ms = Date.now() - t0;
          const h = await heuristics(page);
          const i = await page.evaluate(inspect);
          const text = await page.evaluate(() => document.body.innerText);
          if (theme === 'light') writeFileSync(`${OUT}/text/${p.name}-${mode}-${view === 'desktop' ? 1280 : 390}.txt`, text);
          results[id] = { path: p.path, end: page.url().replace(BASE, ''), ms, calm, heur: h, log: [...log], ...i, small: view === 'phone' ? await page.evaluate(smallTargets) : [] };
          // Unroll the shell's inner scroller so the screenshot holds the whole page (at most 5000 px).
          await page.evaluate(() => {
            for (const e of [document.getElementById('main') ?? document.querySelector('main')].filter(Boolean)) {
              if (e.scrollHeight <= e.clientHeight + 4) continue;
              e.style.overflow = 'visible'; e.style.height = 'auto'; e.style.maxHeight = 'none';
              for (let a = e.parentElement; a; a = a.parentElement) { a.style.height = 'auto'; a.style.maxHeight = 'none'; a.style.overflow = 'visible'; }
            }
          });
          await page.waitForTimeout(150);
          const height = Math.min(5000, await page.evaluate(() => document.documentElement.scrollHeight));
          await page.screenshot({ path: `${SHOTS}/sweep/${id}.png`, fullPage: true, clip: { x: 0, y: 0, width: view === 'desktop' ? 1280 : 390, height } });
        } catch (err) {
          results[id] = { path: p.path, error: String(err).slice(0, 400), log: [...log] };
          console.log('ERR', id, String(err).slice(0, 200));
        }
      }
      await ctx.close();
    }),
  );
  writeFileSync(file, JSON.stringify(results, null, 1));
  console.log('done', mode, view, theme, Object.keys(results).length);
}
await b.close();
