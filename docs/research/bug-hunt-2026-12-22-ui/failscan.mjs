// UI bug hunt VM-2223: opens every screen while its reads fail or hang, and lists what the page then states as a fact
// (0, "No …", "yet", "not found", "off") although nothing was read. The same page with good answers is the baseline:
// lines that also stand there are left out. Research tooling, throwaway masters only.
//   node failscan.mjs <port> <fail|slow> <simple|expert> [regex of screen names] [tabs]
/* global document */
import * as lib from './lib.mjs';
import { pages } from './pages.mjs';

const [port, how = 'fail', mode = 'expert', only = '.', tabs = '6'] = process.argv.slice(2);
const base = `http://127.0.0.1:${port}`;
const cookies = await lib.login(base);
const call = lib.api(base, cookies);
await call('PATCH', '/preferences', { ui_mode: mode });
const list = (await pages(call)).filter((p) => new RegExp(only).test(p.name));
const browser = await lib.launch();
// What the shell itself needs stays good: the page under test is what fails.
const KEEP = /\/api\/v1\/(auth|preferences|health|me|version|setup|meta)\b/;
const CLAIM = /(^|[^\d.,:#/-])0($|[^\d.,:%])|\b(no|none|nothing|never|not|yet|empty|unknown|off|default|disabled)\b/i;
const text = (page) =>
  page.evaluate(() => (document.querySelector('[role=dialog]') ?? document.querySelector('main') ?? document.body).innerText.split('\n').map((l) => l.trim()).filter(Boolean));
const out = [];
await Promise.all(
  Array.from({ length: Number(tabs) }, async (_, n) => {
    const ctx = await lib.context(browser, base, { view: 'desktop', theme: 'light', cookies });
    for (let i = n; i < list.length; i += Number(tabs)) {
      const s = list[i];
      const page = await ctx.newPage();
      try {
        await lib.go(page, s.path);
        const good = new Set(await text(page));
        await page.route('**/api/v1/**', async (r) => {
          const url = new URL(r.request().url());
          if (r.request().method() !== 'GET' || KEEP.test(url.pathname)) return r.continue().catch(() => {});
          if (how === 'slow') {
            await new Promise((d) => setTimeout(d, 6000));
            return r.continue().catch(() => {});
          }
          return r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":{"code":"internal","message":"HUNT failed read"}}' }).catch(() => {});
        });
        await page.goto(base + s.path, { waitUntil: 'commit' });
        await page.waitForTimeout(how === 'slow' ? 2500 : 9500);
        const lines = await text(page);
        const claims = [...new Set(lines.filter((l) => CLAIM.test(l) && !good.has(l)))].map((l) => l.slice(0, 140));
        const says = lines.some((l) => /HUNT failed read|could not|cannot|failed|loading/i.test(l));
        out.push({ s, claims, says, n: lines.length });
        await lib.shot(page, `failscan-${how}-${mode}-${s.name}`);
      } catch (err) {
        out.push({ s, claims: [`SCAN ERROR ${String(err.message).slice(0, 100)}`], says: false, n: 0 });
      }
      await page.close();
    }
    await ctx.close();
  }),
);
await browser.close();
for (const r of out.sort((a, b) => a.s.name.localeCompare(b.s.name)))
  if (r.claims.length || !r.says) console.log(`${r.s.name}${r.says ? '' : ' [says no error/loading]'} (${r.n} lines): ${r.claims.join(' | ')}`);
console.log(`done ${out.length} screens`);
