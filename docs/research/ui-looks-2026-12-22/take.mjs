// UI looks audit VM-2224: takes many states (dialogs, menus, live pages) in several views at once. Research tooling.
//   import { take } from './take.mjs'; await take(port, [{ name, path, act: async (page, h) => {}, mock: [[/regex/, json]], write: false }], ['1280-light', '390-dark']);
// Screenshots: .playwright-mcp/looks/<width>-<theme>-d/<name>.png (pair.mjs puts them on sheets). Write requests are blocked unless `write` is set.
// Prints for each state what the script saw: the dialog's height against the window, its buttons below the edge, sideways scroll, console errors.
/* global document, innerHeight, innerWidth -- browser code in page.evaluate callbacks */
import { mkdirSync } from 'node:fs';
import * as lib from '../bug-hunt-2026-12-22-ui/lib.mjs';

export const ROOT = new URL('../../../.playwright-mcp/looks', import.meta.url).pathname;
export { lib };

export async function take(port, states, views, { tabs = 4, height } = {}) {
  const base = `http://127.0.0.1:${port}`;
  const cookies = await lib.login(base);
  const b = await lib.launch();
  const jobs = views.flatMap((v) => states.map((s) => [v, s]));
  const lines = [];
  await Promise.all(
    Array.from({ length: tabs }, async () => {
      for (let j = jobs.shift(); j; j = jobs.shift()) {
        const [view, s] = j;
        const [w, theme] = [Number(view.split('-')[0]), view.split('-')[1]];
        const dir = `${ROOT}/${view}-d`;
        mkdirSync(dir, { recursive: true });
        const ctx = await lib.context(b, base, { view: w < 768 ? 'phone' : 'desktop', theme, cookies });
        const page = await ctx.newPage();
        page.setDefaultTimeout(4000);
        const log = lib.watch(page);
        await page.setViewportSize({ width: w, height: height ?? (w < 768 ? 844 : 860) });
        if (!s.write) await ctx.route('**/api/v1/**', (r) => (r.request().method() === 'GET' ? r.fallback() : r.abort()));
        for (const [re, body, status] of s.mock ?? [])
          await ctx.route(re, (r) => (r.request().method() === 'GET' || s.write ? r.fulfill({ status: status ?? 200, contentType: 'application/json', body: JSON.stringify(body) }) : r.abort()));
        const say = [];
        try {
          await lib.go(page, s.path);
          await s.act?.(page, { w, say: (t) => say.push(t), quiet: () => lib.quiet(page, 3000), wait: (ms) => page.waitForTimeout(ms), click: (n, o = {}) => page.getByRole(o.role ?? 'button', { name: n, exact: o.exact }).nth(o.nth ?? 0).click() });
          await lib.quiet(page, 3000);
        } catch (e) {
          say.push(`FAIL ${e.message.split('\n').slice(0, 3).join(' ').slice(0, 220)}`);
        }
        await page.screenshot({ path: `${dir}/${s.name}.png`, scale: 'css' });
        say.push(
          ...(await page.evaluate(() => {
            const out = [];
            const d = [...document.querySelectorAll('[role=dialog],[role=alertdialog]')].pop();
            if (document.documentElement.scrollWidth > innerWidth + 1) out.push(`page ${document.documentElement.scrollWidth} wide`);
            if (d) {
              const r = d.getBoundingClientRect();
              const sc = [d, ...d.querySelectorAll('*')].reduce((m, e) => Math.max(m, e.scrollHeight - e.clientHeight > 4 && /auto|scroll/.test(getComputedStyle(e).overflowY) ? e.scrollHeight : 0), 0);
              out.push(`dialog ${Math.round(r.width)}x${Math.round(r.height)}${sc ? ` inner ${sc}` : ''}`);
              const below = [...d.querySelectorAll('button')].filter((x) => x.getBoundingClientRect().top > Math.min(innerHeight, r.bottom)).map((x) => x.textContent.trim().slice(0, 22));
              if (below.length) out.push(`below: ${below.slice(-4).join(' | ')}`);
            }
            return out;
          })),
        );
        const errs = [...new Set(log)].filter((l) => !/ERR_FAILED|ERR_BLOCKED|Service Worker/.test(l));
        lines.push(`${s.name} ${view}: ${say.join(' · ')}${errs.length ? ` NET ${errs.slice(0, 2).join(' || ').slice(0, 200)}` : ''}`);
        await ctx.close();
      }
    }),
  );
  await b.close();
  console.log(lines.sort().join('\n'));
}
