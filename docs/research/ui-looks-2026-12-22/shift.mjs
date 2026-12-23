// UI looks audit VM-2224: how much a page jumps while it loads. Every API answer is held for a time that depends on its path (150 to 900 ms, as on a
// slow link), then the layout shifts of the browser are added up and the elements that moved are named. Research tooling.
//   node shift.mjs <port> <simple|expert (only a name)> <width> <regex> [--min 0.05]
/* global window, PerformanceObserver -- browser code */
import * as lib from '../bug-hunt-2026-12-22-ui/lib.mjs';
import { pages } from '../bug-hunt-2026-12-22-ui/pages.mjs';

const [port, , width, only] = process.argv.slice(2);
const base = `http://127.0.0.1:${port}`;
const cookies = await lib.login(base);
const re = new RegExp(only);
const list = (await pages(lib.api(base, cookies))).filter((s) => re.test(s.name));
const b = await lib.launch();
const w = Number(width);
const hash = (t) => [...t].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 997, 7);
await Promise.all([0, 1, 2].map(async (n) => {
  const ctx = await lib.context(b, base, { view: w < 768 ? 'phone' : 'desktop', cookies });
  await ctx.addInitScript(() => {
    window.__ls = [];
    const T = (e) => (e?.nodeType === 1 ? `<${e.tagName.toLowerCase()}> "${(e.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 40)}"` : '?');
    new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__ls.push([Math.round(e.startTime), +e.value.toFixed(3), e.sources.slice(0, 3).map((s) => `${T(s.node)} y ${Math.round(s.previousRect.y)}→${Math.round(s.currentRect.y)} h ${Math.round(s.previousRect.height)}→${Math.round(s.currentRect.height)}`)]); }).observe({ type: 'layout-shift', buffered: true });
  });
  await ctx.route('**/api/v1/**', async (r) => { const p = new URL(r.request().url()).pathname; await new Promise((x) => setTimeout(x, /auth|preferences/.test(p) ? 40 : 150 + (hash(p) % 750))); await r.continue().catch(() => {}); });
  for (let i = n; i < list.length; i += 3) {
    const page = await ctx.newPage().catch(() => null);
    if (!page) { console.log("FAIL", list[i].name, "no page"); continue; }
    await page.setViewportSize({ width: w, height: w < 768 ? 844 : 860 });
    try {
      await page.goto(base + list[i].path, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(3200); // measuring time: the longest chain of held answers
      const ls = await page.evaluate(() => window.__ls);
      const sum = ls.reduce((a, x) => a + x[1], 0);
      if (sum >= 0.05) console.log(`${list[i].name} ${w}: ${sum.toFixed(2)}\n${ls.filter((x) => x[1] > 0.02).map((x) => `   ${x[0]} ms ${x[1]} ${x[2].join(' ; ')}`).join('\n')}`);
    } catch (e) { console.log('FAIL', list[i].name, String(e.message).split('\n')[0]); }
    await page.close();
  }
}));
await b.close();
console.log('done', list.length);
