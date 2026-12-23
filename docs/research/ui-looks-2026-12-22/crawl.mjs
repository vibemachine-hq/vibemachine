// UI looks audit VM-2224: opens every button and menu item of the given screens (all writes blocked), takes a screenshot of each dialog, menu
// and popover that appears and prints its size, buttons below its edge and texts cut without an ellipsis. Research tooling.
//   node crawl.mjs <port> <width>-<theme> <i/n> <regex of pages.mjs names, or name=path> …      stops after 52 s and names what is left
// Screenshots: .playwright-mcp/looks/<width>-<theme>-c/<screen>__<button>[__<item>].png
/* global document, innerHeight, innerWidth -- browser code in page.evaluate callbacks */
import { mkdirSync } from 'node:fs';
import * as lib from '../bug-hunt-2026-12-22-ui/lib.mjs';
import { pages } from '../bug-hunt-2026-12-22-ui/pages.mjs';

const [port, view, shard, ...specs] = process.argv.slice(2);
const base = `http://127.0.0.1:${port}`;
const [w, theme] = [Number(view.split('-')[0]), view.split('-')[1]];
const dir = `${new URL('../../../.playwright-mcp/looks', import.meta.url).pathname}/${view}-c`;
mkdirSync(`${dir}/crop`, { recursive: true });
const cookies = await lib.login(base);
const known = await pages(lib.api(base, cookies));
let list = specs.flatMap((s) => (/^[\w-]+=\//.test(s) ? [{ name: s.split('=')[0], path: s.slice(s.indexOf('=') + 1) }] : known.filter((p) => new RegExp(`^(${s})$`).test(p.name))));
const [sh, of] = shard.split('/').map(Number);
list = list.filter((_, i) => i % of === sh);
const end = Date.now() + 52_000;
const SKIP = /^(Pause|Run now|Edit name|Rename project|Pin|Unpin|Kanban$|List$|Lanes$|Milestones$|General|MCP$|Skills$|Prompts$|Rules$|Tools$|Repos|Secrets$|Permissions$|Danger|Integrations$|Registry$|Basic|Advanced|Prev|Next|Older|Newer|Show models|Sign out|Collapse|Expert mode|System theme|Light|Dark|Copy|Download|Turn on|Search|live|\d+ health|Back|Refresh|Retry|Needs you)/i;
const slug = (t) => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').slice(0, 34);
const b = await lib.launch();
const left = [];

const layer = (page) =>
  page.evaluate(() => {
    const seen = (e) => e.getClientRects().length > 0;
    const d = [...document.querySelectorAll('[role=dialog],[role=alertdialog],[role=menu],[role=listbox],[data-popover]')].filter(seen).pop();
    if (!d) return null;
    const r = d.getBoundingClientRect();
    const inner = [d, ...d.querySelectorAll('*')].reduce((m, e) => Math.max(m, e.scrollHeight - e.clientHeight > 4 && /auto|scroll/.test(getComputedStyle(e).overflowY) ? e.scrollHeight : 0), 0);
    const below = [...d.querySelectorAll('button')].filter((x) => x.getBoundingClientRect().top > Math.min(innerHeight, r.bottom) - 4).map((x) => x.textContent.trim().slice(0, 20));
    const cut = [...d.querySelectorAll('*')].filter((e) => e.children.length === 0 && e.scrollWidth > e.clientWidth + 2 && getComputedStyle(e).overflow !== 'visible' && e.textContent.trim()).map((e) => e.textContent.trim().slice(0, 26));
    const out = [`${d.getAttribute('role')} ${Math.round(r.width)}x${Math.round(r.height)}${inner ? ` inner ${inner}` : ''}`];
    if (r.left < 0 || r.right > innerWidth || r.top < 0 || r.bottom > innerHeight + 1) out.push(`OUTSIDE ${Math.round(r.left)},${Math.round(r.top)}-${Math.round(r.right)},${Math.round(r.bottom)}`);
    if (below.length) out.push(`below: ${below.slice(-3).join('|')}`);
    if (cut.length) out.push(`cut: ${cut.slice(0, 3).join('|')}`);
    return { box: [r.left, r.top, r.width, r.height], role: d.getAttribute('role'), title: (d.querySelector('h1,h2,h3')?.textContent ?? '').slice(0, 60), text: out.join(' · ') };
  });
const names = (page, sel) => page.locator(sel).evaluateAll((es) => es.map((e, i) => ({ i, t: (e.getAttribute('aria-label') ?? e.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 60), ok: e.getClientRects().length > 0 && !e.disabled && e.getAttribute('aria-disabled') !== 'true' && !['tab', 'switch', 'checkbox'].includes(e.getAttribute('role')) })));

async function screen(s) {
  const ctx = await lib.context(b, base, { view: w < 768 ? 'phone' : 'desktop', theme, cookies });
  await ctx.route('**/api/v1/**', (r) => (r.request().method() === 'GET' ? r.continue() : r.abort()));
  const page = await ctx.newPage();
  page.setDefaultTimeout(1500);
  page.setDefaultNavigationTimeout(9000);
  await page.setViewportSize({ width: w, height: w < 768 ? 844 : 860 });
  await lib.go(page, s.path, 5000);
  const sel = 'main button:not(nav button, [role=tablist] button), main [role=button], main summary';
  const seen = new Set();
  const lines = [];
  const reset = async () => {
    await page.keyboard.press('Escape').catch(() => {});
    await page.keyboard.press('Escape').catch(() => {});
    if ((await layer(page)) || !page.url().endsWith(s.path)) await lib.go(page, s.path, 4000);
  };
  const snap = async (name, l) => {
    await lib.quiet(page, 1200);
    await page.screenshot({ path: `${dir}/${name}.png`, scale: 'css' });
    const [x, y] = [Math.max(0, l.box[0] - 8), Math.max(0, l.box[1] - 8)];
    const h = w < 768 ? 844 : 860;
    await page.screenshot({ path: `${dir}/crop/${name}.png`, scale: 'css', clip: { x, y, width: Math.min(w - x, l.box[2] + 16), height: Math.max(20, Math.min(h - y, l.box[3] + 16)) } });
    lines.push(`  ${name}: ${l.title ? `"${l.title}" ` : ''}${l.text}`);
  };
  const open = async (t) => {
    const all = await names(page, sel);
    const x = all.find((y) => y.ok && y.t === t);
    if (!x) return null;
    await page.locator(sel).nth(x.i).click().catch(() => {});
    await page.waitForTimeout(120);
    return layer(page);
  };
  const kinds = new Set();
  for (const { t } of (await names(page, sel)).filter((x) => x.ok && x.t && !SKIP.test(x.t))) {
    const kind = t.replace(/[\d#]+|\b[A-Z]{2,4}-\d+/g, '').replace(/(Actions|Menu|Edit|Remove|Delete|Open|More|Rename) .*/i, '$1');
    if (kinds.has(kind)) continue; // one of each kind of row button
    kinds.add(kind);
    if (Date.now() > end) { left.push(`${s.name}:${t}`); continue; }
    try {
      const l = await open(t);
      if (l && !seen.has(l.title + l.text)) {
        seen.add(l.title + l.text);
        const name = `${s.name}__${slug(t)}`;
        await snap(name, l);
        if (l.role === 'menu') {
          const items = (await names(page, '[role=menu] [role^=menuitem]')).filter((x) => x.ok && !SKIP.test(x.t));
          for (const it of items) {
            if (Date.now() > end) { left.push(`${name}:${it.t}`); continue; }
            await reset();
            if (!(await open(t))) continue;
            await page.locator('[role=menu] [role^=menuitem]').nth(it.i).click().catch(() => {});
            await page.waitForTimeout(150);
            const d = await layer(page);
            if (d && d.role !== 'menu' && !seen.has(d.title + d.text)) {
              seen.add(d.title + d.text);
              await snap(`${name}__${slug(it.t)}`, d);
            }
          }
        }
      }
      await reset();
    } catch (e) {
      lines.push(`  ${s.name} "${t}": FAIL ${e.message.split('\n')[0].slice(0, 100)}`);
    }
  }
  await ctx.close();
  console.log(`${s.name} ${view}\n${lines.join('\n')}`);
}
await Promise.all([0, 1, 2].map(async () => {
  for (let s = list.shift(); s; s = list.shift()) {
    if (Date.now() > end) left.push(s.name);
    else await screen(s).catch((e) => console.log(s.name, 'FAIL', e.message.split('\n')[0]));
  }
}));
if (left.length) console.log(`LEFT ${left.length}: ${left.slice(0, 30).join(', ')}`);
await b.close();
process.exit(0);
