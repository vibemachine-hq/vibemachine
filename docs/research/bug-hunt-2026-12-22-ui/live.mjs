// UI bug hunt VM-2223, live updates in short: opens the given pages, starts one run through the API (live-node.sh must
// be joined), samples every page while it runs and 12 s after it ended, reloads and prints what the live page showed
// differently from the reloaded one. Shorter than observe.mjs (about 90 s, most of it the run itself).
//   node live.mjs <port> <desktop|phone> <simple|expert> <tag> <mode> name=path...   (RUN in a path = the run's id)
import { launch, context, login, api, watch, quiet, shot } from './lib.mjs';

const [port, view, uiMode, tag, mode, ...specs] = process.argv.slice(2);
const base = `http://127.0.0.1:${port}`;
const cookies = await login(base);
const call = api(base, cookies);
await call('PATCH', '/preferences', { ui_mode: uiMode });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const b = await launch();
const ctx = await context(b, base, { view, theme: 'light', cookies });
const pages = [];
const open = async (name, path) => {
  const p = await ctx.newPage();
  const log = watch(p);
  await p.goto(path, { waitUntil: 'domcontentloaded' });
  await quiet(p, 10000);
  pages.push({ name, p, log });
};
for (const s of specs.filter((x) => !x.includes('RUN'))) await open(...s.split(/=(.*)/s));
const started = await call('POST', `/projects/${process.env.PROJECT ?? 'shop'}/runs`, { mode, node: 'hunt-live', ...JSON.parse(process.env.BODY ?? '{}') });
if (started.status !== 201) throw new Error(`start ${started.status} ${JSON.stringify(started.body)}`);
const run = started.body.id;
for (const s of specs.filter((x) => x.includes('RUN'))) await open(...s.replace('RUN', run).split(/=(.*)/s));
const texts = async (phase) => {
  const out = {};
  for (const { name, p } of pages) {
    await p.bringToFront();
    await quiet(p, 2000);
    await shot(p, `live/${tag}-${name}-${phase}`);
    out[name] = await p.evaluate(() => document.body.innerText);
  }
  return out;
};
const status = async () => (await call('GET', `/runs/${run}`)).body;
let st = await status();
while (st.status === 'queued' || st.status === 'starting') { await wait(500); st = await status(); }
await wait(2500);
const a = await texts('1running');
while (['running', 'idle'].includes(st.status)) { await wait(1000); st = await status(); }
console.log('run', run, st.status, st.reason ?? '', 'cost', JSON.stringify(st.usage ?? {}).slice(0, 200));
await wait(12000);
const live = await texts('2ended');
for (const { p } of pages) await p.reload({ waitUntil: 'domcontentloaded' });
const fresh = await texts('3reloaded');
const norm = (s) => s.split('\n').map((l) => l.replace(/\b\d+(\.\d+)?\s?(s|m|min|h|d)\b( ago)?|just now|\d{1,2}:\d{2}(:\d{2})?/g, '#').trim()).filter(Boolean);
for (const { name, log } of pages) {
  const [x, y] = [norm(live[name]), norm(fresh[name])];
  const only = (p, q) => { const left = [...q]; return p.filter((l) => { const i = left.indexOf(l); if (i < 0) return true; left.splice(i, 1); return false; }); };
  console.log(`## ${name}: live only`, JSON.stringify(only(x, y)).slice(0, 700), '| reloaded only', JSON.stringify(only(y, x)).slice(0, 700));
  const l = [...new Set(log.filter((z) => !/Service Worker/.test(z)))];
  if (l.length) console.log('   log', l.slice(0, 5).join(' || '));
}
if (process.env.SHOW) for (const n of process.env.SHOW.split(',')) console.log(`-- ${n} while running:\n${a[n]?.slice(0, 1500)}`);
await b.close();
