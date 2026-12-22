// UI bug hunt VM-2223: opens every screen of pages.mjs and lists suspicious text: undefined, NaN, raw ids, "1 tasks",
// double spaces or punctuation, unformatted timestamps. Research tooling, throwaway masters only.
//   node textscan.mjs <port> <simple|expert> [timezone]
/* global document */
import * as lib from './lib.mjs';
import { pages } from './pages.mjs';

const [port, mode = 'expert', timezoneId] = process.argv.slice(2);
const base = `http://127.0.0.1:${port}`;
const cookies = await lib.login(base);
const call = lib.api(base, cookies);
await call('PATCH', '/preferences', { ui_mode: mode });
const list = await pages(call);
const browser = await lib.launch();
const RULES = [
  ['undefined', /\b(undefined|NaN|\[object \w+\]|Invalid Date|null)\b/],
  ['plural', /(^|[^\d.,:#-])1 (runs|tasks|items|entries|projects|nodes|files|lines|changes|settings|accounts|secrets|days|hours|minutes|events|steps|jobs|rules|repos|tools|servers|milestones|lanes|chats|sessions|machines|times|versions|skills|attempts|commits|others|messages|questions|results|checks|updates|packages|containers|tokens|overrides|exceptions|images|weeks|months|people|errors|warnings)\b/],
  ['ulid', /\b01[0-9A-HJKMNP-TV-Z]{24}\b/],
  ['iso', /\b20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d/],
  ['punct', /(\.\.(?!\.)(?<!\.\.\.)[^./]|,,| ,|\( | \)|\s·\s*·|·\s*$|^\s*· )/],
  ['neg', /(^|\s)-\d+(\.\d+)? (min|h|d|s|MB|GB|%|runs|tasks)\b/],
  ['key', /\b[a-z]+_[a-z]+_?[a-z]*\b/],
];
const seen = new Map();
const lanes = 4;
const context = async () => {
  const c = await lib.context(browser, base, { view: 'desktop', theme: 'light', cookies });
  if (timezoneId) await (await c.newCDPSession(await c.newPage())).send('Emulation.setTimezoneOverride', { timezoneId }).catch(() => {});
  return c;
};
await Promise.all(
  Array.from({ length: lanes }, async (_, n) => {
    const ctx = await context();
    const page = await ctx.newPage();
    for (let i = n; i < list.length; i += lanes) {
      const s = list[i];
      try {
        await lib.go(page, s.path);
        const lines = await page.evaluate(() =>
          (document.querySelector('[role=dialog]') ?? document.querySelector('main') ?? document.body).innerText.split('\n'),
        );
        for (const l of lines) for (const [k, re] of RULES) {
          const m = l.match(re);
          if (!m) continue;
          const id = `${k} ${l.trim().slice(0, 150)}`;
          if (!seen.has(id)) seen.set(id, s.name);
        }
      } catch (err) {
        console.log(`FAIL ${s.name}: ${String(err.message).slice(0, 100)}`);
      }
    }
    await ctx.close();
  }),
);
await browser.close();
for (const [id, name] of [...seen].sort()) console.log(`${id}   <${name}>`);
console.log(`done ${list.length} screens`);
