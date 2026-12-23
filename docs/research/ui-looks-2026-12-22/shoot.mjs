// UI looks audit VM-2224: full-page screenshots and layout measurements of every screen at any width. Research tooling, not product code.
//   node shoot.mjs <master-port> <simple|expert> <light|dark> <width,width…> [--only <regex>] [--skip <regex>] [--bulk] [--noshot] [--tall] [--tabs n] [--shard i/n]
// Screenshots: .playwright-mcp/looks/<width>-<mode>-<theme>/<screen>.png (git-ignored). Prints one line per measured problem, each once per
// width with the screens that have it: cut (text cut without an ellipsis), squeezed (an ellipsis leaves < 45 % or < 48 px of a longer text), tower
// (text in a column under 90 px that wraps to 4+ lines), out (a control sticks out of its card), over (texts printed over each other), small
// (touch target under 40 px high on a phone), faint (contrast under 4.5:1), wide (page scrolls sideways), inner (a box scrolls sideways).
/* global document, getComputedStyle -- browser code in page.evaluate callbacks */
import { mkdirSync } from 'node:fs';
import * as lib from '../bug-hunt-2026-12-22-ui/lib.mjs';
import { pages } from '../bug-hunt-2026-12-22-ui/pages.mjs';

const args = process.argv.slice(2);
const opt = (n, d) => (args.includes(n) ? args[args.indexOf(n) + 1] : d);
const [port, mode, theme, widths] = args;
const only = opt('--only') && new RegExp(opt('--only'));
const skip = opt('--skip') && new RegExp(opt('--skip'));
const tabs = Number(opt('--tabs', 8));
const noshot = args.includes('--noshot');
const base = `http://127.0.0.1:${port}`;
export const ROOT = new URL('../../../.playwright-mcp/looks', import.meta.url).pathname;

const cookies = await lib.login(base);
const call = lib.api(base, cookies);
await call('PATCH', '/preferences', { ui_mode: mode });
let list = await pages(call);
if (args.includes('--bulk')) {
  const S = (name, path) => ({ name, path });
  for (const t of ['controller', 'board', 'board?view=list', 'board?view=lanes', 'board?view=milestones', 'runs', 'workbench', 'memory', 'automation', 'settings', 'board?task=BUL-1', 'board?task=BUL-2', 'tasks/BUL-1', 'tasks/BUL-2'])
    list.push(S(`bulk-${t.replace(/[^a-zA-Z0-9]+/g, '-')}`, `/projects/bulk/${t}`));
  list.push(S('bulk-usage-task', '/usage?project=bulk&by=task'), S('bulk-inbox', '/inbox?project=bulk'), S('bulk-needs', '/needs-me?project=bulk'), S('bulk-search', '/search?q=voucher'));
}
const rows = async (path) => ((b) => (Array.isArray(b) ? b : (b?.items ?? [])))((await call('GET', path)).body);
const slugs = new Map((await rows('/projects')).map((p) => [p.id, p.slug]));
for (const p of (await rows('/pipelines')).filter((x) => slugs.has(x.project_id))) {
  const at = `/projects/${slugs.get(p.project_id)}/automation/pipelines/${encodeURIComponent(p.name)}`;
  list.push({ name: `ppipe-${p.name}`, path: at }, { name: `ppipe-${p.name}-runs`, path: `${at}/runs` });
}
if (only) list = list.filter((s) => only.test(s.name));
if (skip) list = list.filter((s) => !skip.test(s.name));
const [sh, of] = opt('--shard', '0/1').split('/').map(Number);
list = list.filter((_, i) => i % of === sh);

export const measure = (page, phone) =>
  page.evaluate((phone) => {
    const out = [];
    const add = (k, t) => out.push(`${k}: ${t}`);
    const vis = (e) => e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden' && !e.closest('.sr-only,[inert],[aria-hidden=true]') && +getComputedStyle(e).opacity > 0.05;
    const own = (e) => [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
    const T = (e) => (e.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 45);
    const doc = document.documentElement;
    if (doc.scrollWidth > doc.clientWidth + 1) add('wide', `page ${doc.scrollWidth} > ${doc.clientWidth}`);
    const all = [...document.querySelectorAll('body *')];
    const texts = all.filter((e) => own(e) && vis(e) && !e.closest('pre,code,.xterm,textarea,option,select,script,style'));
    for (const e of all) {
      const s = getComputedStyle(e);
      if (/(auto|scroll)/.test(s.overflowX) && e.scrollWidth > e.clientWidth + 3 && vis(e)) add('inner', `<${e.tagName.toLowerCase()} ${String(e.className).slice(0, 40)}> ${e.scrollWidth} > ${e.clientWidth} "${T(e)}"`);
    }
    for (const e of texts) {
      const s = getComputedStyle(e);
      const r = e.getBoundingClientRect();
      const clip = /(hidden|clip)/.test(s.overflowX);
      if (clip && e.scrollWidth > e.clientWidth + 2) {
        if (s.textOverflow !== 'ellipsis' && s.webkitLineClamp === 'none') add('cut', `"${T(e)}" ${e.scrollWidth} > ${e.clientWidth}`);
        else if (e.clientWidth < 48 || (e.clientWidth < 160 && e.clientWidth < e.scrollWidth * 0.45)) add('squeezed', `"${T(e)}" ${e.clientWidth} of ${e.scrollWidth}`);
      }
      const lh = parseFloat(s.lineHeight) || parseFloat(s.fontSize) * 1.4;
      const rg = document.createRange();
      rg.selectNodeContents(e);
      const rr = rg.getBoundingClientRect();
      if (rr.width < 90 && rr.height > lh * 3.5 && T(e).length > 8) add('tower', `"${T(e)}" ${Math.round(rr.width)} px wide, ${Math.round(rr.height / lh)} lines`);
      void r;
    }
    const boxes = texts.map((e) => {
      const r = document.createRange();
      r.selectNodeContents(e);
      return [e, r.getBoundingClientRect()];
    });
    for (let i = 0; i < boxes.length; i++)
      for (let j = i + 1; j < Math.min(boxes.length, i + 14); j++) {
        const [a, x] = boxes[i];
        const [b, y] = boxes[j];
        if (a.contains(b) || b.contains(a)) continue;
        const w = Math.min(x.right, y.right) - Math.max(x.left, y.left);
        const h = Math.min(x.bottom, y.bottom) - Math.max(x.top, y.top);
        if (w > 4 && h > 5) {
          const hid = (e) => { let p = e; while (p && p !== document.body) { const s = getComputedStyle(p); if (/(hidden|clip)/.test(s.overflowX) && p.scrollWidth > p.clientWidth + 1) return true; p = p.parentElement; } return false; };
          if (hid(a) || hid(b)) continue;
          const m = document.elementFromPoint((Math.max(x.left, y.left) + Math.min(x.right, y.right)) / 2, (Math.max(x.top, y.top) + Math.min(x.bottom, y.bottom)) / 2);
          if (m && (a.contains(m) || b.contains(m))) add('over', `"${T(a)}" x "${T(b)}" ${Math.round(w)}x${Math.round(h)}`);
        }
      }
    for (const e of all) {
      if (!e.matches('button,a[href],input:not([type=hidden]),select,[role=button],[role=switch],[role=tab]') || !vis(e)) continue;
      const r = e.getBoundingClientRect();
      if (r.width < 2) continue;
      const name = e.getAttribute('aria-label') ?? (T(e) || e.getAttribute('placeholder') || e.tagName);
      if (phone && r.height < 40 && !(e.tagName === 'INPUT' && /checkbox|radio/.test(e.type) && e.closest('label')) && !(e.tagName === 'A' && getComputedStyle(e).display === 'inline')) add('small', `${e.tagName.toLowerCase()} "${name.slice(0, 30)}" ${Math.round(r.width)}x${Math.round(r.height)}`);
      let p = e.parentElement;
      while (p && p !== document.body) {
        const s = getComputedStyle(p);
        if (/(auto|scroll|hidden|clip)/.test(s.overflowX)) break;
        if (s.borderLeftWidth !== '0px' && s.borderRightWidth !== '0px' && p.getBoundingClientRect().width > 120) {
          const c = p.getBoundingClientRect();
          if (r.right > c.right + 1) add('out', `"${name.slice(0, 40)}" ${Math.round(r.right - c.right)} px outside its card`);
          break;
        }
        p = p.parentElement;
      }
    }
    // contrast of plain text on the nearest opaque background
    const rgb = (c) => { const m = c.match(/[\d.]+/g); return m ? m.map(Number) : [0, 0, 0, 0]; };
    const lum = ([r, g, b]) => { const f = (v) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4); return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
    for (const e of texts) {
      if (e.closest('[disabled],[aria-disabled=true]')) continue;
      const s = getComputedStyle(e);
      if (s.color.startsWith('color(') || s.color.startsWith('okl')) continue;
      const layers = [];
      let op = 1;
      for (let p = e; p; p = p.parentElement) {
        const q = getComputedStyle(p);
        op *= +q.opacity;
        if (q.backgroundImage !== 'none') { layers.length = 0; break; }
        const c = rgb(q.backgroundColor);
        const al = c.length > 3 ? c[3] : 1;
        if (q.backgroundColor.startsWith('color(') || q.backgroundColor.startsWith('okl')) { layers.length = 0; break; }
        if (al > 0) layers.push([c, al]);
        if (al === 1) break;
      }
      if (!layers.length) continue;
      let bg = layers.pop()[0];
      while (layers.length) { const [c, al] = layers.pop(); bg = bg.slice(0, 3).map((v, i) => c[i] * al + v * (1 - al)); }
      const fg = rgb(s.color);
      const al = (fg[3] ?? 1) * op;
      const mix = fg.slice(0, 3).map((v, i) => v * al + bg[i] * (1 - al));
      const [a, b] = [lum(mix), lum(bg)].sort((m, n) => n - m);
      const ratio = (a + 0.05) / (b + 0.05);
      if (ratio < 4.4) add('faint', `"${T(e)}" ${ratio.toFixed(1)}`);
    }
    return [...new Set(out)];
  }, phone);

const browser = await lib.launch();
const seen = new Map();
for (const w of widths.split(',').map(Number)) {
  const dir = `${ROOT}/${w}-${mode}-${theme}`;
  mkdirSync(dir, { recursive: true });
  mkdirSync(`${dir}-tall`, { recursive: true });
  await Promise.all(
    [...Array(tabs).keys()].map(async (n) => {
      let ctx;
      let page;
      let used = 0;
      const size = { width: w, height: w < 768 ? 844 : w === 1920 ? 1080 : w === 768 ? 1024 : 860 };
      const fresh = async () => {
        await ctx?.close().catch(() => {});
        ctx = await lib.context(browser, base, { view: w < 768 ? 'phone' : 'desktop', theme, cookies });
        page = await ctx.newPage();
        await page.setViewportSize(size);
        used = 0;
      };
      for (let i = n; i < list.length; i += tabs) {
        const s = list[i];
        try {
          if (!page || used++ >= 6) await fresh(); // a page kept over many screens grows until the container kills it
          await page.setViewportSize(size);
          await lib.go(page, s.path, 3000);
          await page.waitForFunction(() => !/Loading|^…$|^connecting$/m.test(document.body.innerText), null, { timeout: 4000 }).catch(() => {});
          for (const f of await measure(page, w < 768)) {
            const id = `${w} ${f}`;
            if (!seen.has(id)) seen.set(id, []);
            seen.get(id).push(s.name);
          }
          const css = w < 768 ? { scale: 'css' } : {};
          if (!noshot) await page.screenshot({ path: `${dir}/${s.name}.png`, ...css });
          if (args.includes('--tall')) {
            const h = await page.evaluate(() => Math.max(0, ...[...document.querySelectorAll('main, main *, #root > *, #root > * > *')].map((e) => (/(auto|scroll)/.test(getComputedStyle(e).overflowY) && e.clientHeight > innerHeight * 0.5 ? e.scrollHeight - e.clientHeight : 0))));
            await page.setViewportSize({ ...size, height: Math.min(size.height + h, 6000) });
            await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
            await page.screenshot({ path: `${dir}-tall/${s.name}.png`, ...css });
            await page.setViewportSize(size);
          }
        } catch (err) {
          console.log(`FAIL ${w} ${s.name}: ${String(err.message).split('\n')[0].slice(0, 120)}`);
          page = undefined;
        }
      }
      await ctx?.close().catch(() => {});
    }),
  );
}
await browser.close();
for (const [id, names] of [...seen].sort((a, b) => (a[0] < b[0] ? -1 : 1))) console.log(`${id}   <${names.slice(0, 4).join(' ')}${names.length > 4 ? ` +${names.length - 4}` : ''}>`);
console.log(`done ${list.length} screens`);
