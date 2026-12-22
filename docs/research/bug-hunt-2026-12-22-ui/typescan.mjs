// UI bug hunt VM-2223: types into every text and number field of the screens, and of the dialogs their New/Add/Edit
// buttons open, with real key presses and a pause in the middle. Prints fields that lose the focus or do not hold what
// was typed. Playwright's fill() hides both. It saves nothing itself, but use a throwaway master.
//   node typescan.mjs <port> <simple|expert> <regex of screen names> [tabs] [desktop|phone] [shard, e.g. 0/3]
// Stops after 45 s and names what is left. A page with very many fields (set-advanced) needs a shard of its fields per run.
/* global document, Element */
import * as lib from './lib.mjs';
import { pages } from './pages.mjs';

const [port, mode = 'expert', only = '.', tabs = '3', view = 'desktop', shard = '0/1'] = process.argv.slice(2);
const base = `http://127.0.0.1:${port}`;
const cookies = await lib.login(base);
const call = lib.api(base, cookies);
await call('PATCH', '/preferences', { ui_mode: mode });
const pipelines = ((await call('GET', '/pipelines?limit=3')).body.items ?? []).map((p) => ({ name: `pipeline-${p.name}`, path: `/pipelines/${p.id}` }));
const queue = [...(await pages(call)), ...pipelines].filter((p) => new RegExp(only).test(p.name));
const total = queue.length;
const browser = await lib.launch();
const FIELDS = 'input:not([type]), input[type=text], input[type=search], input[type=number], input[type=url], input[type=password], input[type=email], textarea';
const OPENS = /^(\+|new|add|edit|create|rename|replace|override)\b/i;
const [part, parts] = shard.split('/').map(Number);
const end = Date.now() + 45_000;
const late = () => Date.now() > end;
const left = new Set();
const seen = new Set();
let typed = 0;
const label = (e) => e.evaluate((x) => x.getAttribute('aria-label') || x.closest('label')?.innerText.split('\n')[0] || x.placeholder || x.name || x.id);
async function scan(page, where, scope) {
  const all = page.locator(scope).locator(FIELDS);
  for (let i = part; i < (await all.count()); i += parts) {
    if (late()) return void left.add(where);
    const f = all.nth(i);
    if (!(await f.isVisible().catch(() => false)) || !(await f.isEditable().catch(() => false))) continue;
    const name = await label(f).catch(() => '?');
    const number = (await f.getAttribute('type')) === 'number';
    const id = `${name}|${number}|${where.replace(/^(shop|sync-music|long|workshop)-/, '')}`;
    if (seen.has(id)) continue;
    seen.add(id);
    await f.click({ timeout: 1500 }).catch(() => {});
    if (!(await f.evaluate((e) => e === document.activeElement).catch(() => false))) continue;
    await page.keyboard.press('Control+End');
    await page.keyboard.press('End');
    const before = await f.inputValue();
    const [a, b] = number ? ['1', '2'] : ['a ', 'b,c'];
    await page.keyboard.type(a, { delay: 50 });
    await page.waitForTimeout(420);
    await page.keyboard.type(b, { delay: 50 });
    await page.waitForTimeout(60);
    typed++;
    const focus = await page.evaluate(() => (document.activeElement instanceof Element ? document.activeElement.tagName : '?'));
    const now = await f.inputValue({ timeout: 800 }).catch(() => '(field gone)');
    const max = await f.getAttribute('maxlength', { timeout: 500 }).catch(() => null);
    const lost = focus !== 'INPUT' && focus !== 'TEXTAREA';
    if (lost || (now !== before + a + b && !(max && now.length >= Number(max)))) console.log(`<${where}> ${name}: ${JSON.stringify(before.slice(-30))} + ${JSON.stringify(a + b)} -> ${JSON.stringify(now.slice(-40))}${lost ? ` FOCUS LOST (${focus})` : ''}`);
  }
}
async function worker() {
  const ctx = await lib.context(browser, base, { view, theme: 'light', cookies });
  for (let s; !late() && (s = queue.shift()); ) {
    const page = await ctx.newPage();
    page.on('dialog', (d) => void d.accept().catch(() => {}));
    try {
      await lib.go(page, s.path);
      const names = await page.locator('main button').evaluateAll((l) => l.filter((x) => x.offsetParent && !x.disabled).map((x) => (x.getAttribute('aria-label') || x.textContent || '').trim()));
      await scan(page, s.name, 'body');
      for (const n of [...new Set(names)].filter((x) => OPENS.test(x)).slice(0, 6)) {
        const key = `open|${n}|${s.name.replace(/^(shop|sync-music|long|workshop)-/, '')}`;
        if (seen.has(key)) continue;
        seen.add(key);
        await lib.go(page, s.path);
        await page.locator('main').getByRole('button', { name: n, exact: true }).first().click({ timeout: 1500 }).catch(() => {});
        await page.waitForTimeout(500);
        await scan(page, `${s.name} > ${n.slice(0, 40)}`, (await page.getByRole('dialog').count()) ? '[role=dialog]' : 'body');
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
console.log(`END ${total} screens, ${typed} fields typed into${left.size ? `, NOT DONE: ${[...left].join(', ')}` : ''}`);
await browser.close();
process.exit(0);
