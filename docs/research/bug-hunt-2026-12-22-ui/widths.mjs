// UI bug hunt VM-2223: layout heuristics of every screen at widths the sweep does not use (360, 768, 1024, 1920).
//   node widths.mjs <master-port> <simple|expert> <width,width…> [light|dark]
/* global document, getComputedStyle -- browser code in page.evaluate callbacks */
import * as lib from './lib.mjs';
import { pages } from './pages.mjs';

const [port, mode, widths, theme = 'light'] = process.argv.slice(2);
const LANES = 4;
const base = `http://127.0.0.1:${port}`;
const cookies = await lib.login(base);
const call = lib.api(base, cookies);
await call('PATCH', '/preferences', { ui_mode: mode });
const list = await pages(call);
const browser = await lib.launch();
const seen = new Map();
/** Text that is cut without an ellipsis, and text boxes of siblings that overlap. */
const extra = (page) =>
  page.evaluate(() => {
    const out = [];
    const vis = (e) => e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden' && !e.closest('.sr-only,[aria-hidden=true]');
    const own = (e) => [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
    const texts = [...document.querySelectorAll('main *, [role=dialog] *, header *')].filter((e) => own(e) && vis(e) && !e.closest('pre,code,.xterm,textarea'));
    for (const e of texts) {
      const s = getComputedStyle(e);
      if (/(hidden|clip)/.test(s.overflowX) && s.textOverflow !== 'ellipsis' && e.scrollWidth > e.clientWidth + 2 && e.clientWidth > 4)
        out.push(`cut: "${e.textContent.trim().slice(0, 50)}" ${e.scrollWidth}>${e.clientWidth}`);
    }
    const boxes = texts.map((e) => {
      const r = document.createRange();
      r.selectNodeContents(e);
      return [e, r.getBoundingClientRect()];
    });
    for (let i = 0; i < boxes.length; i++)
      for (let j = i + 1; j < Math.min(boxes.length, i + 12); j++) {
        const [a, x] = boxes[i];
        const [b, y] = boxes[j];
        if (a.contains(b) || b.contains(a)) continue;
        const w = Math.min(x.right, y.right) - Math.max(x.left, y.left);
        const h = Math.min(x.bottom, y.bottom) - Math.max(x.top, y.top);
        if (w > 4 && h > 5 && a.closest('[role=dialog]') === b.closest('[role=dialog]')) {
          const m = document.elementFromPoint((Math.max(x.left, y.left) + Math.min(x.right, y.right)) / 2, (Math.max(x.top, y.top) + Math.min(x.bottom, y.bottom)) / 2);
          if (m && (m === a || m === b || a.contains(m) || b.contains(m))) out.push(`overlap: "${a.textContent.trim().slice(0, 30)}" x "${b.textContent.trim().slice(0, 30)}" ${Math.round(w)}x${Math.round(h)}`);
        }
      }
    return out.slice(0, 8);
  });
await Promise.all(
  widths.split(',').flatMap((w) =>
    [...Array(LANES).keys()].map(async (n) => {
      const ctx = await lib.context(browser, base, { view: Number(w) < 768 ? 'phone' : 'desktop', theme, cookies });
      const page = await ctx.newPage();
      await page.setViewportSize({ width: Number(w), height: 860 });
      for (let i = n; i < list.length; i += LANES) {
        try {
          await lib.go(page, list[i].path);
          const found = [...(await lib.heuristics(page)), ...(await extra(page))];
          for (const f of found) {
            const id = `${w} ${typeof f === 'string' ? f : JSON.stringify(f)}`.slice(0, 260);
            if (!seen.has(id)) console.log(`${id}   <${list[i].name}>`);
            if (!seen.has(id)) seen.set(id, []);
            seen.get(id).push(list[i].name);
          }
        } catch (err) {
          console.log(`FAIL ${w} ${list[i].name}: ${String(err.message).slice(0, 90)}`);
        }
      }
      await ctx.close();
    }),
  ),
);
await browser.close();
console.log(`done ${list.length} screens`);
