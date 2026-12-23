// UI bug hunt VM-2223: opens every dialog and menu of the screens with the keyboard (Enter on its button) and checks that
// the focus moves in, stays in while Tab is pressed, that Escape closes it and that the focus returns to the button.
// Stops after 45 s and names what is left. Throwaway masters only: a button that acts at once does act.
//   node dialogscan.mjs <port> <simple|expert> <regex of screen names> [tabs] [desktop|phone]
/* global document */
import * as lib from './lib.mjs';
import { pages } from './pages.mjs';

const [port, mode = 'expert', only = '.', tabs = '3', view = 'desktop'] = process.argv.slice(2);
const base = `http://127.0.0.1:${port}`;
const cookies = await lib.login(base);
const call = lib.api(base, cookies);
await call('PATCH', '/preferences', { ui_mode: mode });
const queue = (await pages(call)).filter((p) => new RegExp(only).test(p.name));
const total = queue.length;
const browser = await lib.launch();
const end = Date.now() + 45_000;
const late = () => Date.now() > end;
const seen = new Set();
const left = new Set();
let opened = 0;
const LAYER = '[role=dialog], [role=alertdialog], [role=menu], [role=listbox]';
const SKIP = /^(sign out|log out|check now|back up now|run|start|stop|pause|resume|refresh|test|retry|clear|accept|got it)\b/i;
const focus = (page) =>
  page.evaluate((sel) => {
    const e = document.activeElement;
    const layers = [...document.querySelectorAll(sel)].filter((l) => l.getClientRects().length);
    return { in: layers.some((l) => l.contains(e)), layers: layers.length, what: `${e.tagName} ${(e.getAttribute('aria-label') || e.textContent || '').trim().slice(0, 30)}`, mark: e.hasAttribute('data-hunt') };
  }, LAYER);
async function worker() {
  const ctx = await lib.context(browser, base, { view, theme: 'light', cookies });
  for (let s; !late() && (s = queue.shift()); ) {
    const page = await ctx.newPage();
    page.on('dialog', (d) => void d.dismiss().catch(() => {}));
    try {
      await lib.go(page, s.path);
      const list = await page.locator('main button, header button').evaluateAll((l) => l.map((x, i) => ({ i, n: (x.getAttribute('aria-label') || x.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 50), ok: !!x.offsetParent && !x.disabled, pop: x.getAttribute('aria-haspopup') })));
      const where = s.name.replace(/^(shop|sync-music|long|workshop)-/, '');
      const todo = list.filter((b) => b.ok && !SKIP.test(b.n) && !seen.has(`${where}|${b.n.replace(/\d+/g, '#')}`));
      let fresh = true;
      for (const b of todo.slice(0, 40)) {
        if (late()) {
          left.add(s.name);
          break;
        }
        const id = `${where}|${b.n.replace(/\d+/g, '#')}`;
        if (seen.has(id)) continue;
        seen.add(id);
        if (!fresh) await lib.go(page, s.path);
        const btn = page.locator('main button, header button').nth(b.i);
        const same = await btn.evaluate((x) => (x.getAttribute('aria-label') || x.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 50)).catch(() => '');
        if (same !== b.n) continue;
        const before = (await focus(page)).layers;
        await btn.evaluate((x) => (x.setAttribute('data-hunt', '1'), x.focus()));
        await page.keyboard.press('Enter');
        await page.waitForTimeout(350);
        const now = await focus(page);
        fresh = false;
        if (now.layers <= before) continue;
        opened++;
        const bad = [];
        if (!now.in) bad.push(`focus not moved in (${now.what})`);
        const role = await page.locator(LAYER).last().getAttribute('role');
        if (role?.includes('dialog')) {
          for (let i = 0; i < 25 && !bad.length; i++) {
            await page.keyboard.press('Tab');
            const f = await focus(page);
            if (!f.in) bad.push(`Tab ${i + 1} leaves it (${f.what})`);
          }
          if (!(await page.locator('[role=dialog], [role=alertdialog]').last().evaluate((d) => !!(d.getAttribute('aria-label') || d.getAttribute('aria-labelledby'))))) bad.push('no name');
        }
        await page.keyboard.press('Escape');
        await page.waitForTimeout(250);
        const after = await focus(page);
        if (after.layers > before) bad.push('Escape does not close it');
        else if (!after.mark) bad.push(`focus after closing: ${after.what}`);
        if (bad.length) console.log(`<${s.name}> [${role}] ${b.n}: ${bad.join('; ')}`);
      }
    } catch (err) {
      console.log(`<${s.name}> SCAN ERROR ${String(err.message).slice(0, 90)}`);
    }
    await page.close().catch(() => {});
  }
  await ctx.close();
}
await Promise.all(Array.from({ length: Number(tabs) }, worker));
for (const s of queue) left.add(s.name);
console.log(`END ${total} screens, ${opened} dialogs and menus${left.size ? `, NOT DONE: ${[...left].join(', ')}` : ''}`);
await browser.close();
process.exit(0);
