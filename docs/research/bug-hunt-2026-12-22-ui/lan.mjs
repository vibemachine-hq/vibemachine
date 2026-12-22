// UI bug hunt VM-2223: the UI over a plain-HTTP address that is not localhost (a LAN address: no secure context, so no
// navigator.clipboard, service worker or notifications). Lists console errors of every screen, then runs a piece of JS.
//   node lan.mjs <master-port> [sweep]  < piece.js       (in scope: page, go, log, lib, call)
import { readFileSync } from 'node:fs';
import { chromium } from '@playwright/test';
import * as lib from './lib.mjs';
import { pages } from './pages.mjs';

const [port, sweep] = process.argv.slice(2);
const local = `http://127.0.0.1:${port}`;
const base = `http://vibemachine.example:${port}`;
const call = lib.api(local, await lib.login(local));
const browser = await chromium.launch({
  executablePath: lib.EXE,
  args: ['--host-resolver-rules=MAP vibemachine.example 127.0.0.1', '--renderer-process-limit=3'],
});
const cookies = await lib.login(local);
const ctx = await browser.newContext({ baseURL: base, viewport: { width: 1280, height: 860 }, colorScheme: 'light' });
await ctx.addCookies(cookies.map((c) => ({ ...c, domain: 'vibemachine.example' })));
const page = await ctx.newPage();
page.setDefaultTimeout(5000);
const log = (...a) => console.log(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' '));
const errs = new Map();
page.on('console', (m) => m.type() === 'error' && errs.set(m.text().slice(0, 160), page.url()));
page.on('pageerror', (e) => errs.set(`PAGEERROR ${e.message.slice(0, 160)}`, page.url()));
const go = (p) => page.goto(base + p, { waitUntil: 'load' }).then(() => page.waitForTimeout(sweep ? 250 : 700));
await go('/');
log('secure', await page.evaluate('isSecureContext'), 'clipboard', await page.evaluate('typeof navigator.clipboard'), page.url());
if (sweep) for (const s of await pages(call)) await go(s.path).catch((e) => log('FAIL', s.name, e.message.slice(0, 80)));
else {
  const AsyncFunction = (async () => {}).constructor;
  await new AsyncFunction('page', 'go', 'log', 'lib', 'call', readFileSync(0, 'utf8'))(page, go, log, lib, call);
}
for (const [e, u] of errs) log('ERR', e, u.replace(base, ''));
await browser.close();
