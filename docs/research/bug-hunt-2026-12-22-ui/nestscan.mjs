// UI bug hunt VM-2223: layers on top of a drawer or dialog. Opens a drawer, presses each of its buttons and, when that opens a second
// layer (dialog, menu, popover), closes it with Escape and in a second round with a click beside it. Prints when the drawer went
// too, when the layer stayed, or when the focus was lost. Everything that acts at once is skipped by name; use a throwaway master.
//   node nestscan.mjs <port> <desktop|phone> <simple|expert> <esc|out> <path>[>>button to open the drawer]…
import * as lib from './lib.mjs';

const [port, view, mode, how, ...targets] = process.argv.slice(2);
const base = `http://127.0.0.1:${port}`;
const cookies = await lib.login(base);
await lib.api(base, cookies)('PATCH', '/preferences', { ui_mode: mode });
const browser = await lib.launch();
const ctx = await lib.context(browser, base, { view, cookies });
const SKIP = /^(close|cancel|save|add note|check|test|install|sync|retry|approve|start|resume|undo|copy|ready|reopen|verify|mark|send|release|confirm)/i;
const LAYERS = 'main aside:visible, body > aside:visible, [role=dialog]:visible, [role=alertdialog]:visible, [role=menu]:visible, [role=listbox]:visible';
const end = Date.now() + 50_000;
let n = 0;
await Promise.all(targets.map(async (t) => {
  const [path, opener] = t.split('>>');
  const page = await ctx.newPage();
  page.setDefaultTimeout(2500);
  const open = async () => {
    await lib.go(page, path);
    if (opener) await page.locator('main').getByText(opener, { exact: true }).first().click();
    await page.waitForTimeout(350);
  };
  await open().catch((e) => console.log(`${t}: cannot open ${e.message.slice(0, 80)}`));
  const names = () => page.locator(LAYERS).last().locator('button:visible:not([disabled]), summary:visible').evaluateAll((l) => l.map((b, i) => ({ i, s: (b.getAttribute('aria-label') || b.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 40) })));
  const count = () => page.locator(LAYERS).count();
  const base0 = await count();
  if (!base0) return console.log(`${t}: no drawer`);
  const list = await names();
  for (const b of list) {
    if (Date.now() > end) return console.log(`${t}: stopped at ${b.s}`);
    if (!b.s || SKIP.test(b.s)) continue;
    if ((await count()) !== base0) await open().catch(() => 0);
    const now = await names().catch(() => []);
    const hit = now.find((x) => x.s === b.s);
    if (!hit) continue;
    const btn = page.locator(LAYERS).last().locator('button:visible:not([disabled]), summary:visible').nth(hit.i);
    await btn.click().catch(() => 0);
    await page.waitForTimeout(300);
    const c = await count();
    if (c <= base0) continue;
    n++;
    if (how === 'esc') await page.keyboard.press('Escape');
    else await page.mouse.click(4, 4);
    await page.waitForTimeout(350);
    const after = await count();
    const f = await page.evaluate(() => document.activeElement?.tagName);
    if (after < base0) console.log(`${t} "${b.s}": the drawer closed too`);
    else if (after > base0) console.log(`${t} "${b.s}": the layer stayed (${how})`);
    else if (how === 'esc' && f === 'BODY') console.log(`${t} "${b.s}": focus lost`);
  }
}));
console.log(`END ${n} layers on a drawer`);
process.exit(0);
