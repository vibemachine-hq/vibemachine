// UI bug hunt VM-1994, live updates: opens pages, starts a run through the API (live-node.sh must be running),
// screenshots every page while the run starts, runs and ends — without a reload — and samples the project header
// every 5 s for 75 s after the end; then reloads and prints where a page's live text differs from its reloaded text.
//   node docs/research/bug-hunt-2026-12-15-ui/observe.mjs <port> <desktop|phone> <light|dark> <tag> [mode dev]
// Findings L1 (cost and usage stale after a run ends) and L2 (header lags 15-30 s, contradicts itself) came from it.
import { writeFileSync } from 'node:fs';
import { launch, context, login, api, watch, quiet, shot, SHOTS } from './lib.mjs';

const [port = '3105', view = 'desktop', theme = 'light', tag = 'a', mode = 'dev'] = process.argv.slice(2);
const base = `http://127.0.0.1:${port}`;
const cookies = await login(base);
const call = api(base, cookies);
const w = view === 'desktop' ? 1280 : 390;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const PAGES = [
  ['dashboard', '/'],
  ['runs', '/projects/shop/runs'],
  ['board', '/projects/shop/board'],
  ['nodes', '/nodes'],
  ['activity', '/activity'],
  ['needs-me', '/needs-me'],
  ['usage', '/usage'],
  ['task', '/projects/shop/tasks/SHO-2'],
];
const b = await launch();
const ctx = await context(b, base, { view, theme, cookies });
const pages = [];
for (const [name, path] of PAGES) {
  const p = await ctx.newPage();
  const log = watch(p);
  await p.goto(path, { waitUntil: 'domcontentloaded' });
  await quiet(p, 10000);
  pages.push({ name, p, log });
}
const text = async (p) => (await p.locator('main').innerText().catch(() => '')).replace(/\s+/g, ' ');
const snap = async (phase) => {
  const out = {};
  for (const { name, p } of pages) {
    await p.bringToFront();
    await quiet(p, 3000);
    await shot(p, `${tag}-${name}-${phase}-${w}-${theme}`);
    out[name] = await text(p);
  }
  return out;
};
const header = async () => {
  const t = await text(pages[2].p);
  const i = t.indexOf('Running:');
  return i < 0 ? t.slice(0, 160) : t.slice(i, i + 170);
};
await snap('0before');
const started = await call('POST', '/projects/shop/runs', { mode, node: 'hunt-live' });
if (started.status !== 201) throw new Error(`start ${started.status} ${JSON.stringify(started.body)}`);
const runId = started.body.id;
const rp = await ctx.newPage();
await rp.goto(`/projects/shop/runs/${runId}`, { waitUntil: 'domcontentloaded' });
pages.push({ name: 'run', p: rp, log: watch(rp) });
await wait(4000);
await snap('1starting');
await wait(20000);
await snap('2running');
let st;
do {
  await wait(2000);
  st = (await call('GET', `/runs/${runId}`)).body;
} while (['queued', 'starting', 'running'].includes(st.status));
console.log('run', runId, st.status, st.ended_at);
for (let s = 0; s <= 75; s += 5) {
  console.log(`header +${s}s:`, await header());
  if (s === 10) await snap('3ended');
  await wait(5000);
}
const ended = await snap('4later');
for (const { p } of pages) await p.reload({ waitUntil: 'domcontentloaded' });
const reloaded = await snap('5reloaded');
const norm = (s) => s.replace(/\b\d+(\.\d+)?\s?(s|min|h|d)\b( ago)?|just now|\d{1,2}:\d{2}(:\d{2})?|CPU \d+%|RAM [\d.]+\/\d+ GB|Temp \d+°C|load [\d. ]+/g, '#');
for (const { name, log } of pages) {
  const same = norm(ended[name] ?? '') === norm(reloaded[name] ?? '');
  console.log(name.padEnd(10), same ? 'same' : 'DIFFERS', log.filter((l) => !/Service Worker/.test(l)).slice(0, 3).join(' | '));
}
writeFileSync(`${SHOTS}/${tag}-report.json`, JSON.stringify({ runId, ended, reloaded }, null, 1));
await b.close();
