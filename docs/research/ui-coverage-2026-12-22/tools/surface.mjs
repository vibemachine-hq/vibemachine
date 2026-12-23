// UI coverage audit VM-2225: what every screen offers. Opens each page of pages.mjs in one UI mode in several tabs at once and
// writes its headings, buttons, links, tabs, menus and form fields to <out>/<mode>/<page>.txt. Buttons that open a menu, dialog or
// disclosure are opened once (writes are blocked) and what they show is listed under them.
//   node surface.mjs <master-port> <expert|simple> <out-dir> [name-regex] [tabs]
/* global document */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import * as lib from '../../bug-hunt-2026-12-22-ui/lib.mjs';
import { pages } from '../../bug-hunt-2026-12-22-ui/pages.mjs';

const [port, mode, out, re = '.', tabs = '6'] = process.argv.slice(2);
const base = `http://127.0.0.1:${port}`;
const cookies = await lib.login(base);
const call = lib.api(base, cookies);
const list = (await pages(call)).filter((p) => new RegExp(re).test(p.name));
const dir = `${out}/${mode}`;
// Pages read well before are kept: a second start only takes the missing and failed ones. It stops taking pages after 50 s.
const done = (p) => existsSync(`${dir}/${p.name}.txt`) && !/^FAIL/m.test(readFileSync(`${dir}/${p.name}.txt`, 'utf8'));
const end = Date.now() + 50_000;
mkdirSync(dir, { recursive: true });
list.splice(0, list.length, ...list.filter((p) => !done(p)));
const b = await lib.launch();
const controls = (page, root) =>
  page.evaluate((sel) => {
    const r = [...document.querySelectorAll(sel)].pop();
    if (!r) return [];
    const vis = (e) => e.getClientRects().length > 0;
    const t = (e) => (e.getAttribute('aria-label') || e.innerText || e.getAttribute('placeholder') || e.getAttribute('title') || '').replace(/\s+/g, ' ').trim().slice(0, 90);
    const lab = (e) => (e.labels?.[0]?.innerText || e.closest('label')?.innerText || t(e)).replace(/\s+/g, ' ').trim().slice(0, 90);
    const o = [];
    for (const e of r.querySelectorAll('h1,h2,h3,button,a[href],[role=tab],[role=menuitem],[role=switch],input,select,textarea')) {
      if (!vis(e)) continue;
      const n = e.tagName.toLowerCase();
      if (/^h\d/.test(n)) o.push(`# ${t(e)}`);
      else if (n === 'select') o.push(`select ${lab(e)} {${[...e.options].slice(0, 14).map((x) => x.text).join(' / ')}}`);
      else if (n === 'input' || n === 'textarea') o.push(`field ${lab(e)} (${e.type})`);
      else o.push(`${n === 'a' ? 'link' : (e.getAttribute('role') ?? 'button')} ${t(e)}${e.disabled ? ' [disabled]' : ''}`);
    }
    return [...new Set(o)];
  }, root);
let n = 0;
await Promise.all(
  Array.from({ length: Number(tabs) }, async () => {
    const ctx = await lib.context(b, base, { view: 'desktop', theme: 'light', cookies });
    // The UI mode is a preference of the owner: answered here, so both modes can be crawled at the same time.
    await ctx.route('**/api/v1/preferences', async (r) => {
      const res = await r.fetch().catch(() => null);
      return res ? r.fulfill({ response: res, json: { ...(await res.json()), ui_mode: mode } }) : r.abort().catch(() => {});
    });
    await ctx.route('**/api/v1/**', (r) => (r.request().method() === 'GET' ? r.fallback() : r.abort()));
    const page = await ctx.newPage();
    page.setDefaultTimeout(1500);
    for (let p = list.shift(); p && Date.now() < end; p = list.shift()) {
      const lines = [];
      try {
        await lib.go(page, p.path);
        await lib.quiet(page, 2500);
        lines.push(...(await controls(page, 'main')));
        const openers = await page.locator('main button[aria-haspopup]:visible, main button[aria-expanded=false]:visible').all();
        const names = [...new Set(await Promise.all(openers.slice(0, 40).map((x) => x.evaluate((e) => (e.getAttribute('aria-label') || e.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 80)))))].filter((x) => x && !/^Help/.test(x));
        for (const name of names.slice(0, 14)) {
          await page.getByRole('button', { name, exact: true }).first().click().catch(() => {});
          const got = await controls(page, '[role=dialog],[role=menu]').catch(() => []);
          if (got.length) lines.push(`== after "${name}"`, ...got.map((x) => `   ${x}`));
          await page.keyboard.press('Escape');
        }
      } catch (e) {
        lines.push(`FAIL ${e.message.split('\n')[0]}`);
      }
      writeFileSync(`${dir}/${p.name}.txt`, `${p.path}\n${lines.join('\n')}\n`);
      n++;
    }
  }),
);
await b.close();
console.log(`${mode}: ${n} pages, ${list.length} left`);
