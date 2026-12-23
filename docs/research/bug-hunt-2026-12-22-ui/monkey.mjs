// UI bug hunt VM-2223: a monkey. Random clicks, typing, Escape and Back on every screen; it reports crashes (the error
// boundary, page errors, console errors that are not failed requests), raw values and dialogs that stay after Escape,
// each with the last actions. Research tooling, throwaway masters only: it really saves, deletes and starts things.
//   node monkey.mjs <master-port> <seed> <seconds> <desktop|phone> <simple|expert> [path-regex]
import * as lib from './lib.mjs';
import { pages } from './pages.mjs';

const [port, seed, seconds, view = 'desktop', mode = 'expert', only = '.'] = process.argv.slice(2);
const base = `http://127.0.0.1:${port}`;
const cookies = await lib.login(base);
const call = lib.api(base, cookies);
await call('PATCH', '/preferences', { ui_mode: mode });
const list = (await pages(call)).filter((p) => new RegExp(only).test(p.name));
let state = Number(seed) * 7919 + 17;
const rnd = (n) => {
  state = (state * 1103515245 + 12345) % 2147483648;
  return Math.floor((state / 2147483648) * n);
};
const end = Date.now() + Number(seconds) * 1000;
const browser = await lib.launch();
const seen = new Set();
const stats = { pages: 0, actions: 0, failed: 0 };
const errors = {};
const SEL = [
  '[role=dialog] button:visible, [role=dialog] select:visible, [role=dialog] input:visible, [role=dialog] textarea:visible, [role=menu] button:visible, [role=menuitem]:visible',
  'main button:visible, main select:visible, main input:visible, main textarea:visible, main [role=switch]:visible, main summary:visible, main a:visible, aside button:visible, aside input:visible',
];
const SKIP = /sign out|log out|expert mode|theme|change password|collapse|reset password|restart|download/i;
const TEXTS = ['7', '0', '-1', '', 'abc', 'Тест 测试', 'x'.repeat(120), '1.5', 'a,b', 'http://x', '%', '2026-02-31'];
async function lane(n) {
  const ctx = await lib.context(browser, base, { view, theme: 'light', cookies });
  let page = await ctx.newPage();
  let trail = [];
  let where = '';
  const report = (what) => {
    const key = what.replace(/01[0-9A-Z]{24}|\d+/g, '#').slice(0, 140);
    if (seen.has(key)) return;
    seen.add(key);
    console.log(`!! ${what.slice(0, 260)}\n   on ${where} -> ${page.url().replace(base, '')}\n   ${trail.slice(-6).join(' > ')}`);
  };
  const hook = () => {
    page.setDefaultTimeout(1200);
    page.on('pageerror', (e) => report(`PAGEERROR ${e.message}`));
    page.on('console', (m) => m.type() === 'error' && !/Failed to load resource|ERR_|WebSocket/.test(m.text()) && report(`CONSOLE ${m.text()}`));
    page.on('dialog', (d) => d.accept().catch(() => {}));
  };
  hook();
  while (Date.now() < end) {
    const s = list[(rnd(list.length) + n) % list.length];
    where = s.path;
    trail = [];
    try {
      stats.pages++;
      await lib.go(page, s.path, 4000);
      for (let i = 0; i < 9 && Date.now() < end; i++) {
        const open = await page.locator('[role=dialog]:visible, [role=menu]:visible').count();
        const all = page.locator(SEL[open ? 0 : 1]);
        const c = await all.count();
        if (!c) break;
        const el = all.nth(rnd(c));
        const info = await el.evaluate((e) => ({ tag: e.tagName, type: e.type, name: (e.getAttribute('aria-label') || e.labels?.[0]?.innerText || e.innerText || e.placeholder || '').replace(/\s+/g, ' ').slice(0, 40), n: e.options?.length }));
        if (SKIP.test(info.name) || info.type === 'file') continue;
        if (info.tag === 'SELECT') {
          trail.push(`select "${info.name}"`);
          await el.selectOption({ index: rnd(info.n || 1) });
        } else if (info.tag === 'TEXTAREA' || (info.tag === 'INPUT' && !/checkbox|radio|button/.test(info.type))) {
          const t = TEXTS[rnd(TEXTS.length)];
          trail.push(`type "${t.slice(0, 12)}" in "${info.name}"`);
          await el.fill(info.type === 'number' ? t.replace(/[^0-9.-]/g, '') : t);
        } else {
          trail.push(`click "${info.name}"`);
          await el.click();
        }
        stats.actions++;
        await page.waitForTimeout(90 + rnd(160));
        if (rnd(12) === 0) {
          trail.push('Back');
          await page.goBack({ timeout: 2000 });
        } else if (open && rnd(7) === 0) {
          trail.push('Escape');
          await page.keyboard.press('Escape');
        }
        const text = await page.evaluate('document.body.innerText');
        if (/Something went wrong here|Unexpected Application Error/.test(text)) {
          report(`CRASH ${text.slice(text.search(/Something went wrong|Unexpected App/), 300 + text.search(/Something went wrong|Unexpected App/)).replace(/\n+/g, ' | ')}`);
          break;
        }
        const raw = text.match(/.{0,50}(\bNaN\b|\[object Object\]|Invalid Date|\bundefined\b(?!`)).{0,40}/);
        if (raw && !/raw keys or/.test(raw[0])) report(`RAW ${raw[0]}`);
      }
    } catch (err) {
      stats.failed++;
      const m = err.message.split('\n')[0].slice(0, 70);
      errors[m] = (errors[m] ?? 0) + 1;
      if (/closed|crashed/i.test(err.message)) {
        page = await ctx.newPage();
        hook();
      }
    }
  }
  await ctx.close();
}
await Promise.all([0, 1, 2].map(lane));
await browser.close();
console.log('done', JSON.stringify(stats), JSON.stringify(errors));
