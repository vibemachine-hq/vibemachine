// UI bug hunt VM-2223: finds actions that fail without a word. Every write is answered with 403 and a marker text; each
// visible control of a page is clicked once (a dialog it opens gets its last button clicked too) and the script reports
// controls whose write failed while the marker never showed. Research tooling, throwaway masters only.
//   node silent.mjs <master-port> <desktop|phone> <start> <count> path…
// `start`/`count`: which controls of the page (reloaded before each click; four tabs, about 0.5 s per control).
import * as lib from './lib.mjs';

const [port, view, start, count, ...paths] = process.argv.slice(2);
const base = `http://127.0.0.1:${port}`;
const MARK = 'HUNTFAIL refused';
const SEL =
  'main button:visible, main [role=switch]:visible, main input[type=checkbox]:visible, main input[type=radio]:visible, main select:visible';
const cookies = await lib.login(base);
const browser = await lib.launch();
const ctx = await lib.context(browser, base, { view, theme: 'light', cookies });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const name = (el) =>
  el.evaluate((e) =>
    (e.getAttribute('aria-label') || e.closest('label')?.innerText || e.innerText || e.title || e.tagName)
      .replace(/\s+/g, ' ')
      .slice(0, 60),
  );
async function use(el) {
  const tag = await el.evaluate((e) => e.tagName);
  if (tag !== 'SELECT') return el.click();
  const values = await el.locator('option').evaluateAll((o) => o.map((x) => x.value));
  const now = await el.inputValue();
  const next = values.find((v) => v !== now);
  if (next !== undefined) await el.selectOption(next);
}
/** One tab: takes the next control of `jobs` until none is left. */
async function tab(jobs) {
const page = await ctx.newPage();
page.setDefaultTimeout(1500);
let writes = [];
await page.route('**/api/v1/**', async (r) => {
  const q = r.request();
  if (q.method() === 'GET') return r.continue();
  writes.push(`${q.method()} ${new URL(q.url()).pathname.replace('/api/v1', '')}`);
  const error = { code: 'permission_denied', message: MARK };
  return r.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ error }) });
});
const said = async () => (await page.getByText(MARK).count()) > 0;
for (let job = jobs.shift(); job; job = jobs.shift()) {
    const [path, i] = job;
    try {
      await lib.go(page, path);
      await wait(250);
      const el = page.locator(SEL).nth(i);
      if (!(await el.count()) || (await el.isDisabled())) continue;
      const label = await name(el);
      writes = [];
      await use(el);
      await wait(500);
      const popup = page.locator('[role=dialog]:visible, [role=alertdialog]:visible').last();
      if (!writes.length && (await popup.count())) {
        const last = popup.locator('button:visible:enabled').last();
        if (await last.count()) {
          await last.click();
          await wait(500);
        }
      }
      if (writes.length && !(await said())) {
        await wait(700);
        if (!(await said())) console.log(`SILENT ${path} [${i}] ${label} -> ${[...new Set(writes)].join(', ')}`);
      }
    } catch (err) {
      console.log(`  skip [${i}] ${String(err.message).split('\n')[0].slice(0, 90)}`);
    }
  }
}
const jobs = [];
const first = await ctx.newPage();
for (const path of paths) {
  await lib.go(first, path);
  await wait(500);
  const n = await first.locator(SEL).count();
  console.log(`## ${path} ${n} controls`);
  for (let i = Number(start); i < Math.min(n, Number(start) + Number(count)); i++) jobs.push([path, i]);
}
await first.close();
await Promise.all(Array.from({ length: 4 }, () => tab(jobs)));
await browser.close();
