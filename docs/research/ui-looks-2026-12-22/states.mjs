// UI looks audit VM-2224: the loading and the error state of pages. Held or failed API answers, nothing is written. Research tooling.
//   node states.mjs <port> <width> <loading|error> <regex>   -> .playwright-mcp/looks/<width>-<state>/<screen>.png
import { mkdirSync } from 'node:fs';
import * as lib from '../bug-hunt-2026-12-22-ui/lib.mjs';
import { pages } from '../bug-hunt-2026-12-22-ui/pages.mjs';

const [port, width, state, only] = process.argv.slice(2);
const base = `http://127.0.0.1:${port}`;
const cookies = await lib.login(base);
const re = new RegExp(only);
const list = (await pages(lib.api(base, cookies))).filter((s) => re.test(s.name));
const dir = `${new URL('../../../.playwright-mcp/looks', import.meta.url).pathname}/${width}-${state}`;
mkdirSync(dir, { recursive: true });
const w = Number(width);
const b = await lib.launch();
// what the shell itself needs is answered, so that the page's own state shows
const shell = /\/(auth|preferences|health|version|meta|projects$|system|scheduler)/;
await Promise.all([0, 1, 2].map(async (n) => {
  for (let i = n; i < list.length; i += 3) {
    const ctx = await lib.context(b, base, { view: w < 768 ? 'phone' : 'desktop', cookies });
    await ctx.route('**/api/v1/**', async (r) => {
      const q = r.request();
      if (q.method() !== 'GET') return r.abort();
      if (shell.test(new URL(q.url()).pathname)) return r.continue();
      if (state === 'error') return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: { code: 'internal', message: 'database is locked' } }) });
      return undefined; // loading: never answered
    });
    const page = await ctx.newPage();
    await page.setViewportSize({ width: w, height: w < 768 ? 844 : 860 });
    await page.goto(base + list[i].path, { waitUntil: 'domcontentloaded' }).catch((e) => console.log('FAIL', list[i].name, e.message.split('\n')[0]));
    await page.waitForTimeout(state === 'error' ? 10_500 : 1500); // error: the client's own retries come first
    await page.screenshot({ path: `${dir}/${list[i].name}.png`, scale: 'css' });
    await ctx.close();
  }
}));
await b.close();
console.log('done', list.length);
