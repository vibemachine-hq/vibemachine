// UI bug hunt VM-2223: pages left open. Opens each screen with a movable clock, jumps ahead, lets the page's own timers
// run and compares its text with the same page reloaded at that time. A line on one side only is something that stood
// still (or a page that dropped something). The master keeps its real clock. Research tooling, throwaway masters only.
//   node clockscan.mjs <port> <simple|expert> <hours> <regex of screen names> [tabs]        (stops after 35 s)
/* global document */
import * as lib from './lib.mjs';
import { pages } from './pages.mjs';

const [port, mode = 'expert', hours = '3', only = '.', tabs = '5'] = process.argv.slice(2);
const base = `http://127.0.0.1:${port}`;
const cookies = await lib.login(base);
const call = lib.api(base, cookies);
await call('PATCH', '/preferences', { ui_mode: mode });
const queue = (await pages(call)).filter((p) => new RegExp(only).test(p.name));
const total = queue.length;
const browser = await lib.launch();
const end = Date.now() + 35_000;
const text = (page) =>
  page.evaluate(() => [...document.querySelectorAll('body')].map((e) => e.innerText).join('\n').split('\n').map((l) => l.trim()).filter(Boolean));
// Ages stand still everywhere (VM-2704): only their number is dropped, not what they say.
const norm = (l) => l.replace(/\bjust now\b/g, '# ago').replace(/\d+ ?(s|min|h|d|w|mo) ago\b/g, '# ago').replace(/^(connecting|live)$/, '#');
const minus = (a, b) => {
  const left = b.map(norm);
  return a.filter((l) => {
    const i = left.indexOf(norm(l));
    if (i >= 0) left.splice(i, 1);
    return i < 0;
  });
};
let done = 0;
await Promise.all(
  Array.from({ length: Number(tabs) }, async () => {
    // A context per tab: the clock belongs to the context.
    const ctx = await lib.context(browser, base, { view: 'desktop', theme: 'light', cookies });
    const page = await ctx.newPage();
    await page.clock.install();
    for (let s; Date.now() < end && (s = queue.shift()); ) {
      try {
        await lib.go(page, s.path);
        await page.clock.fastForward(Number(hours) * 3_600_000);
        await page.clock.runFor(65_000);
        await lib.quiet(page, 4000);
        const open = await text(page);
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.clock.runFor(1500);
        await lib.quiet(page, 6000);
        const fresh = await text(page);
        const stale = minus(open, fresh);
        const now = minus(fresh, open);
        done++;
        if (stale.length + now.length) console.log(`${s.name}\n   open:   ${stale.slice(0, 8).join(' | ').slice(0, 420)}\n   reload: ${now.slice(0, 8).join(' | ').slice(0, 420)}`);
      } catch (err) {
        console.log(`${s.name}: ${String(err.message).split('\n')[0].slice(0, 160)}`);
      }
    }
    await ctx.close();
  }),
);
await browser.close();
console.log(`END ${done} of ${total} screens${queue.length ? `; left: ${queue.map((q) => q.name).join(' ')}` : ''}`);
