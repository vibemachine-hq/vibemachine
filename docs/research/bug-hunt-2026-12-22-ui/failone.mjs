// UI bug hunt VM-2223: as failscan.mjs, but one read at a time fails (403, which the app does not retry) or hangs while
// all others answer. Prints a screen and read when the page changed without an error or loading text, with the lines
// that appeared. Confirm a hit with a 500 (retried for about 7 s). Research tooling, throwaway masters only.
//   node failone.mjs <port> <fail|slow> <simple|expert> <regex of screen names> [tabs]
/* global document */
import * as lib from './lib.mjs';
import { pages } from './pages.mjs';

const [port, how = 'fail', mode = 'expert', only = '.', tabs = '7'] = process.argv.slice(2);
const base = `http://127.0.0.1:${port}`;
const cookies = await lib.login(base);
const call = lib.api(base, cookies);
await call('PATCH', '/preferences', { ui_mode: mode });
const list = (await pages(call)).filter((p) => new RegExp(only).test(p.name));
const browser = await lib.launch();
const KEEP = /\/api\/v1\/(auth|preferences|version|setup|meta|events)\b/;
const SAYS = /HUNT|could not|cannot|can't|failed to|not loaded|loading|not known|unknown|reading|checking/i;
const shape = (url) => url.pathname.replace('/api/v1', '').replace(/01[0-9A-Z]{24}/g, ':id') + (url.search ? url.search.replace(/01[0-9A-Z]{24}/g, ':id').slice(0, 60) : '');
const text = (page) =>
  page.evaluate(() => [...document.querySelectorAll('main, [role=dialog], aside, header')].map((e) => e.innerText).join('\n').split('\n').map((l) => l.trim()).filter(Boolean));
// Clock times, ages and the header's connection word differ between any two loads.
const norm = (l) => l.replace(/\d+ ?(s|min|h|d)( ago)?\b/g, '#').replace(/\b\d\d:\d\d(:\d\d)?\b/g, '#').replace(/^(connecting|live)$/, '#');
const queue = [];
const out = [];
const worker = async (job) => {
  const ctx = await lib.context(browser, base, { view: 'desktop', theme: 'light', cookies });
  for (let s; (s = queue.shift()); ) {
    const page = await ctx.newPage();
    try {
      await job(page, s);
    } catch (err) {
      out.push(`${s.name} ${s.read ?? ''}: SCAN ERROR ${String(err.message).slice(0, 80)}`);
    }
    await page.close().catch(() => {});
  }
  await ctx.close();
};
const run = async (jobs, job) => {
  queue.push(...jobs);
  await Promise.all(Array.from({ length: Number(tabs) }, () => worker(job)));
};
const next = [];
await run(list, async (page, s) => {
  const reads = new Set();
  page.on('request', (r) => {
    const u = new URL(r.url());
    if (r.method() === 'GET' && u.pathname.startsWith('/api/v1/') && !KEEP.test(u.pathname)) reads.add(shape(u));
  });
  await lib.go(page, s.path);
  const good = new Set((await text(page)).map(norm));
  for (const read of reads) next.push({ ...s, read, good });
});
// A read that many screens share (the shell's own) is tried on two of them only.
const times = new Map();
const jobs = next.filter((s) => {
  times.set(s.read, (times.get(s.read) ?? 0) + 1);
  return times.get(s.read) <= 2;
});
console.log(`${list.length} screens, ${jobs.length} of ${next.length} reads to try`);
const seen = new Set();
await run(jobs, async (page, s) => {
  await page.route('**/api/v1/**', async (r) => {
    const u = new URL(r.request().url());
    if (r.request().method() !== 'GET' || shape(u) !== s.read) return r.continue().catch(() => {});
    if (how === 'slow') return; // never answered
    return r.fulfill({ status: 403, contentType: 'application/json', body: '{"error":{"code":"forbidden","message":"HUNT failed read"}}' }).catch(() => {});
  });
  await page.goto(base + s.path, { waitUntil: 'commit' });
  await page.waitForFunction(() => (document.querySelector('main')?.innerText.length ?? 0) > 20, null, { timeout: 9000 }).catch(() => {});
  await page.waitForTimeout(400);
  if (how === 'fail') await lib.quiet(page, 3000).catch(() => {});
  else await page.waitForTimeout(900);
  const lines = await text(page);
  const now = new Set(lines.map(norm));
  const fresh = [...now].filter((l) => !s.good.has(l));
  const gone = [...s.good].filter((l) => !now.has(l));
  if (!lines.length) return void out.push(`${s.name} ${s.read}: blank page`);
  if (lines.some((l) => SAYS.test(l) && !s.good.has(norm(l))) || (!fresh.length && !gone.length)) return;
  const id = `${s.read} :: + ${fresh.slice(0, 5).map((l) => l.slice(0, 90)).join(' | ')} :: - ${gone.length}: ${gone.slice(0, 5).map((l) => l.slice(0, 50)).join(' | ')}`;
  if (!seen.has(id)) console.log(`<${s.name}> ${id}`);
  seen.add(id);
});
await browser.close();
for (const l of out) console.log(l);
console.log(`done ${list.length} screens, ${jobs.length} reads`);
