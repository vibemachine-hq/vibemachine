// UI bug hunt VM-2223: round trip of the settings page. Changes the controls of a page in batches, saves, reloads and prints every
// control that does not show the value it showed before Save, and every refused batch. Changes everything: a throwaway master of its own.
//   node setscan.mjs <port> <path> <select|number|toggle|radio|time|text> [first] [count] [batch]
/* global Event, sessionStorage -- browser code in page.evaluate callbacks */
import * as lib from './lib.mjs';

const [port, path, kind, first = '0', count = '60', batch = '15'] = process.argv.slice(2);
const base = `http://127.0.0.1:${port}`;
const cookies = await lib.login(base);
const call = lib.api(base, cookies);
await call('PATCH', '/preferences', { ui_mode: 'expert' });
const browser = await lib.launch();
const page = await (await lib.context(browser, base, { cookies })).newPage();
page.setDefaultTimeout(2500);
const SEL = {
  select: 'main select',
  number: 'main input[type=number]',
  toggle: 'main [role=switch], main input[type=checkbox]',
  radio: 'main [role=radiogroup]',
  time: 'main input[type=time], main input[type=range]',
  text: 'main input[type=text], main textarea',
}[kind];
const show = (e) => {
  let p = e;
  let row = '';
  for (let i = 0; i < 8 && p && !row; i++, p = p.parentElement) row = p.id || p.dataset?.path || p.dataset?.setting || '';
  const n = (e.getAttribute('aria-label') ?? e.closest('label')?.textContent ?? '').trim().slice(0, 60);
  const v = e.tagName === 'SELECT' ? e.selectedOptions[0]?.textContent : e.getAttribute('role') === 'switch' ? e.getAttribute('aria-checked') : e.getAttribute('role') === 'radiogroup' ? [...e.querySelectorAll('[role=radio]')].find((r) => r.getAttribute('aria-checked') === 'true')?.textContent : e.type === 'checkbox' ? String(e.checked) : e.value;
  return { row, n, v: (v ?? '').trim(), off: !!e.disabled || e.getAttribute('aria-disabled') === 'true' };
};
const end = Date.now() + Number(process.env.SECS ?? 55) * 1000;
await lib.go(page, path);
await page.waitForTimeout(500);
const total = await page.locator(SEL).count();
let at = Number(first);
const stop = Math.min(total, at + Number(count));
for (; at < stop && Date.now() < end; at += Number(batch)) {
  await page.evaluate(() => sessionStorage.clear()); // a refused batch stays staged otherwise
  await lib.go(page, path);
  await page.waitForTimeout(400);
  const els = page.locator(SEL);
  const done = [];
  for (let i = at; i < Math.min(at + Number(batch), stop); i++) {
    const el = els.nth(i);
    try {
      const b = await el.evaluate(show);
      if (b.off) continue;
      if (kind === 'select') {
        const vs = await el.evaluate((e) => [...e.options].filter((o) => !o.disabled && o.value !== e.value && !/other|custom|type/i.test(o.textContent)).map((o) => o.value));
        if (!vs.length) continue;
        await el.selectOption(vs.at(-1));
      } else if (kind === 'number') {
        const [min, max] = await el.evaluate((e) => [e.min, e.max]);
        let n = Number(b.v || 0) + 1;
        if (max && n > Number(max)) n = Number(b.v) - 1;
        if (min && n < Number(min)) n = Number(min);
        await el.fill(String(n));
      } else if (kind === 'toggle') await el.click();
      else if (kind === 'radio') await el.locator('[role=radio][aria-checked=false]').last().click();
      else if (kind === 'time') await el.evaluate((e) => {
        const v = e.type === 'time' ? '05:35' : String(Number(e.value) + Number(e.step || 1) <= Number(e.max) ? Number(e.value) + Number(e.step || 1) : Number(e.value) - Number(e.step || 1));
        Object.getOwnPropertyDescriptor(e.constructor.prototype, 'value').set.call(e, v);
        e.dispatchEvent(new Event('input', { bubbles: true }));
        e.dispatchEvent(new Event('change', { bubbles: true }));
      });
      else await el.fill(b.v ? `${b.v}x` : 'x');
      done.push({ i, before: b.v });
    } catch (err) {
      console.log(`#${i} cannot change: ${String(err.message).split('\n')[0].slice(0, 100)}`);
    }
  }
  if (kind === 'radio') await page.keyboard.press('Escape'); // the choice 'Custom' opens a popover
  await page.waitForTimeout(150);
  for (const d of done) d.set = await els.nth(d.i).evaluate(show).catch(() => null);
  const res = page.waitForResponse((r) => /\/(config|nodes)/.test(r.url()) && r.request().method() !== 'GET', { timeout: 6000 }).catch(() => null);
  const save = page.getByRole('button', { name: 'Save', exact: true }).last();
  if (!(await save.isEnabled().catch(() => false))) {
    console.log(`batch ${at}: Save not enabled; changed ${done.map((d) => d.set?.n).join(', ').slice(0, 300)}`);
    continue;
  }
  await save.click();
  const confirm = page.getByRole('dialog').getByRole('button', { name: /save|apply|confirm|turn|yes/i }).last();
  if (await confirm.isVisible({ timeout: 300 }).catch(() => false)) await confirm.click().catch(() => 0);
  const r = await res;
  if (!r || r.status() >= 300) console.log(`batch ${at}: ${r ? `${r.status()} ${(await r.text()).slice(0, 400)}` : 'no request'}`);
  if (!r || r.status() >= 300) continue;
  await lib.go(page, path);
  await page.waitForTimeout(400);
  for (const d of done) {
    if (!d.set) continue;
    const now = await els.evaluateAll((l, [f, row, n]) => l.map(new Function(`return ${f}`)()).filter((x) => x.row === row && x.n === n), [show.toString(), d.set.row, d.set.n]).catch(() => []);
    if (d.set.v === d.before) console.log(`#${d.i} ${d.set.row} "${d.set.n}": did not take the change (${d.before})`);
    else if (!now.some((x) => x.v === d.set.v)) console.log(`#${d.i} ${d.set.row} "${d.set.n}": ${d.before} -> set ${d.set.v} -> after reload ${now.map((x) => x.v).join('/') || 'gone'}`);
  }
}
console.log(`${kind}: ${Math.min(at, stop)} of ${total}`);
process.exit(0);
