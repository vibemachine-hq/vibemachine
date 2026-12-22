// UI bug hunt VM-2223: runs axe-core over every screen of pages.mjs and groups what it finds by rule and element. axe-core
// is not a dependency of the repo: install it in a directory of its own and give the path of axe.min.js.
//   node axescan.mjs <master-port> <axe.min.js> <out.json> [desktop|phone] [light|dark] [simple|expert] [forced]
// `forced` also emulates forced colours (Windows high contrast) and saves a screenshot per screen.
import { readFileSync, writeFileSync } from 'node:fs';
import * as lib from './lib.mjs';
import { pages } from './pages.mjs';

const [port, axePath, out, view = 'desktop', theme = 'light', mode = 'expert', forced] = process.argv.slice(2);
const base = `http://127.0.0.1:${port}`;
const axe = readFileSync(axePath, 'utf8');
const cookies = await lib.login(base);
const call = lib.api(base, cookies);
await call('PATCH', '/preferences', { ui_mode: mode });
const browser = await lib.launch();
const ctx = await lib.context(browser, base, { view, theme, cookies });
const page = await ctx.newPage();
if (forced) await page.emulateMedia({ forcedColors: 'active', colorScheme: theme });
const found = {};
for (const { name, path } of await pages(call)) {
  try {
    await lib.go(page, path);
    if (forced) {
      await lib.shot(page, `forced-${view}-${name}`);
      continue;
    }
    await page.evaluate(axe);
    const res = await page.evaluate(() =>
      globalThis.axe.run(globalThis.document, { resultTypes: ['violations'], rules: { region: { enabled: false } } }),
    );
    for (const v of res.violations)
      for (const n of v.nodes) {
        const html = n.html.replace(/\s+/g, ' ').slice(0, 160);
        const key = `${v.id} | ${html.replace(/[0-9a-zA-Z_:«»-]*\d[0-9a-zA-Z_:«»-]*/g, '#').slice(0, 90)}`;
        const e = (found[key] ??= { rule: v.id, impact: v.impact, count: 0, html, why: n.failureSummary?.slice(0, 260), pages: [] });
        e.count += 1;
        if (e.pages.length < 6 && !e.pages.includes(name)) e.pages.push(name);
      }
  } catch (err) {
    console.log(name, String(err.message).slice(0, 120));
  }
}
writeFileSync(out, JSON.stringify(Object.values(found), null, 1));
await browser.close();
process.exit(0);
