// UI bug hunt VM-2223: opens every screen in Chromium and in Firefox or WebKit and prints what differs: page errors, layout
// heuristics, missing or extra controls, controls whose size or place differs. Research tooling, throwaway masters only.
//   HUNT_ENGINE=firefox|webkit HUNT_PW_WS=ws://<host>:3000/ node enginescan.mjs <port> <simple|expert> <desktop|phone> <light|dark> <regex> [tabs]
// The Playwright server: see the head of findings.md, Tooling. Screenshots: shots/<engine>-<view>-<screen>.png.
/* global document, getComputedStyle -- browser code in page.evaluate callbacks */
import * as lib from './lib.mjs';
import { pages } from './pages.mjs';

const [port, mode, view, theme, re = '.', tabs = '3'] = process.argv.slice(2);
const engine = process.env.HUNT_ENGINE;
const base = `http://127.0.0.1:${port}`;
const cookies = await lib.login(base);
const call = lib.api(base, cookies);
await call('PATCH', '/preferences', { ui_mode: mode });
const list = (await pages(call)).filter((p) => new RegExp(re).test(p.name));
const other = await lib.launch();
delete process.env.HUNT_ENGINE;
const chrome = await lib.launch();
const end = Date.now() + Number(process.env.SECS ?? 50) * 1000;

const collect = () =>
  [...document.querySelectorAll('button, a[href], input, select, textarea, h1, h2, h3, svg, img, canvas, [role="switch"], [role="dialog"], table, pre, summary')]
    .filter((e) => !e.closest('svg') || e.tagName === 'svg')
    .map((e) => {
      const r = e.getBoundingClientRect();
      const s = getComputedStyle(e);
      const shown = r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.opacity !== '0';
      const name = `${e.tagName.toLowerCase()} ${(e.getAttribute('aria-label') ?? e.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 40)}`;
      return { name, shown, x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), clip: e.scrollWidth - e.clientWidth };
    });

async function look(ctx, p, name) {
  const page = await ctx.newPage();
  const net = lib.watch(page);
  await lib.go(page, p.path);
  for (let n = -1, same = 0, i = 0; same < 2 && i < 12; i++) {
    const now = await page.evaluate(() => document.querySelectorAll('*').length);
    same = now === n ? same + 1 : 0;
    n = now;
    await page.waitForTimeout(250);
  }
  const out = { els: await page.evaluate(collect), heur: await lib.heuristics(page), net: net.filter((n) => !/Service Worker/.test(n)), h: await page.evaluate(() => document.documentElement.scrollHeight) };
  if (name) await lib.shot(page, name);
  await page.close();
  return out;
}

process.env.HUNT_ENGINE = engine;
const co = await lib.context(other, base, { view, theme, cookies });
delete process.env.HUNT_ENGINE;
const cc = await lib.context(chrome, base, { view, theme, cookies });
const queue = [...list];
await Promise.all(
  Array.from({ length: Number(tabs) }, async () => {
    for (let p = queue.shift(); p && other.isConnected(); p = Date.now() < end ? queue.shift() : undefined) {
      const lines = [];
      try {
        const [a, b] = await Promise.all([look(cc, p), look(co, p, `${engine}-${view}-${p.name}`)]);
        for (const n of b.net) if (!a.net.includes(n)) lines.push(`net ${n.slice(0, 200)}`);
        for (const n of b.heur) if (!a.heur.includes(n)) lines.push(`look ${n}`);
        const [sa, sb] = [a.els.filter((e) => e.shown), b.els.filter((e) => e.shown)];
        const names = (l) => l.map((e) => e.name);
        for (const n of new Set(names(sa))) if (!names(sb).includes(n)) lines.push(`missing ${n}`);
        for (const n of new Set(names(sb))) if (!names(sa).includes(n)) lines.push(`extra ${n}`);
        for (const e of sa) {
          const o = sb.find((x) => x.name === e.name && !x.used);
          if (!o) continue;
          o.used = true;
          const dw = Math.abs(o.w - e.w), dh = Math.abs(o.h - e.h);
          if ((dw > 14 && dw > e.w * 0.12) || (dh > 5 && dh > e.h * 0.15)) lines.push(`size ${e.name}: ${e.w}x${e.h} -> ${o.w}x${o.h}`);
        }
        if (Math.abs(a.h - b.h) > Math.max(60, a.h * 0.06)) lines.push(`page height ${a.h} -> ${b.h}`);
      } catch (err) {
        lines.push(`ERROR ${String(err.message).slice(0, 160)}`);
      }
      if (lines.length) console.log(`## ${p.name} ${p.path}\n${[...new Set(lines)].slice(0, Number(process.env.MAX ?? 8)).map((l) => `  ${l}`).join('\n')}`);
    }
  }),
);
console.log(`done, left: ${queue.map((p) => p.name).join(' ') || 'none'}`);
process.exit(0);
