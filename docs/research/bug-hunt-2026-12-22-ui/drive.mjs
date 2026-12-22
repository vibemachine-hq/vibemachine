// UI bug hunt VM-2223: a browser that stays open between steps. It listens on a local port; every POST body is a piece
// of JavaScript that runs with the open page. Research tooling, not product code (throwaway masters only).
//   node drive.mjs <listen-port> <master-port> [desktop|phone] [light|dark]        (start it as a background job)
//   ./do.sh <listen-port> <<'JS' … JS     prints what the piece logged, then new console errors and failed requests
// In scope: page, ctx, call(method, path, body), log(...), go(path), quiet(), shot(name), txt(selector?, max?), use(view, theme),
// ui('simple'|'expert'), sleep(ms), look() (layout heuristics), foc() (the focused element), g (kept between steps).
/* global document -- browser code in page.evaluate callbacks */
import { createServer } from 'node:http';
import * as lib from './lib.mjs';

const [listen, port, view = 'desktop', theme = 'light'] = process.argv.slice(2);
const base = `http://127.0.0.1:${port}`;
const cookies = await lib.login(base);
const call = lib.api(base, cookies);
const browser = await lib.launch();
const s = { ctx: null, page: null, net: [] };
const g = {};

async function use(v, t) {
  await s.ctx?.close();
  s.ctx = await lib.context(browser, base, { view: v, theme: t, cookies });
  s.page = await s.ctx.newPage();
  s.page.setDefaultTimeout(5000);
  s.net = lib.watch(s.page);
  return s.page;
}
await use(view, theme);

const AsyncFunction = (async () => {}).constructor;
createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', async () => {
    const out = [];
    const log = (...a) => out.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' '));
    const start = s.net.length;
    const names = {
      call, log, g, lib, base, cookies, browser,
      use: async (v, t) => (names.page = await use(v, t)),
      go: async (p) => (await lib.go(s.page, p), s.page.url().replace(base, '')),
      quiet: (t) => lib.quiet(s.page, t),
      shot: (n, o) => lib.shot(s.page, n, o),
      look: async () => log('look', await lib.heuristics(s.page)),
      ui: (m) => call('PATCH', '/preferences', { ui_mode: m }),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      txt: async (sel = 'main', max = 1500) => log((await s.page.locator(sel).first().innerText()).replace(/\n+/g, ' | ').slice(0, max)),
      foc: async () => log('focus', await s.page.evaluate(() => { const e = document.activeElement; return `${e.tagName} ${e.getAttribute('aria-label') ?? e.textContent.slice(0, 50)}`; })),
    };
    try {
      const keys = Object.keys(names);
      await new AsyncFunction('S', ...keys, `with (S) { ${body} }`.replace(/^with \(S\) /, 'const page = S.page, ctx = S.ctx; '))(s, ...keys.map((k) => names[k]));
    } catch (err) {
      out.push(`ERROR ${String(err.message).slice(0, 700)}`);
    }
    const net = [...new Set(s.net.slice(start))];
    if (net.length) out.push(`NET ${net.slice(0, 8).join(' || ')}`);
    res.end(`${out.join('\n')}\n`);
  });
}).listen(Number(listen), '127.0.0.1', () => console.log('ready'));
