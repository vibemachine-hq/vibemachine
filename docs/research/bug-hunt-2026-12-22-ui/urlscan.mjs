// UI bug hunt VM-2223: opens screens with odd values in every address parameter the app reads (old bookmarks, typos) and prints
// crashes, page errors, raw values and pages that show nothing.
//   node urlscan.mjs <port> <desktop|phone> <shard>/<shards>      about 45 s per shard of 3
import * as lib from './lib.mjs';

const [port, view, shard = '0/1'] = process.argv.slice(2);
const [k, n] = shard.split('/').map(Number);
const base = `http://127.0.0.1:${port}`;
const cookies = await lib.login(base);
const browser = await lib.launch();
const P = {
  '/inbox': ['status', 'type', 'kinds', 'project', 'q', 'item', 'group', 'review', 'since', 'sort', 'entry', 'discuss', 'view', 'stale'],
  '/projects/shop/board': ['view', 'task', 'q', 'status', 'lane', 'milestone', 'sort', 'msort', 'graph', 'new', 'lane_settings', 'kind', 'group', 'cancelled', 'superseded'],
  '/projects/shop/runs': ['status', 'mode', 'node', 'account', 'since', 'sort', 'by', 'range', 'failed'],
  '/projects/shop/memory': ['q', 'kind', 'id', 'superseded', 'sort', 'view', 'm', 'status'],
  '/projects/shop/settings': ['section', 'setting', 'advanced', 'group', 'focus'],
  '/projects/shop/workbench/files': ['repo', 'path', 'ref', 'run', 'view', 'q', 'in', 'split'],
  '/projects/shop/workbench/terminal': ['run', 'node', 'container', 'to', 'split'],
  '/projects/shop/controller': ['chat', 'run', 'from', 'text'],
  '/usage': ['range', 'since', 'metric', 'project', 'by', 'group', 'node', 'account', 'spend', 'view', 'from', 'to'],
  '/activity': ['kind', 'type', 'project', 'since', 'entity', 'id', 'q', 'cause', 'node', 'types'],
  '/activity/jobs': ['job', 'status', 'kind', 'node', 'project', 'stuck'],
  '/history': ['kind', 'entity', 'id', 'project', 'since', 'v'],
  '/settings': ['section', 'setting', 'advanced', 'group', 'focus'],
  '/settings/tools': ['view', 'tool', 'q', 'show', 'node', 'kind', 'status'],
  '/integrations/mcp': ['new', 'q', 'url', 'title', 'kind'],
  '/search': ['q', 'types', 'project', 'since', 'in', 'kind'],
  '/share': ['id', 'title', 'text', 'url'],
  '/controller': ['chat', 'new', 'project', 'text'],
  '/nodes': ['view', 'tab', 'node', 'sort', 'new'],
  '/projects': ['status', 'sort', 'q', 'view', 'new'],
};
const ODD = ['nonsense', '-1', '%00', '99999999999999999999', '%7B%22a%22%3A1%7D', '__proto__', 'constructor', '2026-13-45', 'a,b,,c', ''];
const jobs = [];
for (const [path, ps] of Object.entries(P)) {
  for (const v of ODD) jobs.push(`${path}?${ps.map((p) => `${p}=${v}`).join('&')}`); // all at once: any crash shows
  for (const p of ps) jobs.push(`${path}?${p}=${ODD[(jobs.length * 3) % 8]}`);
}
const mine = jobs.filter((_, i) => i % n === k);
const end = Date.now() + 50_000;
let done = 0;
const ctx = await lib.context(browser, base, { view, cookies });
await Promise.all([0, 1, 2].map(async () => {
  const page = await ctx.newPage();
  let errs = [];
  page.on('pageerror', (e) => errs.push(e.message.slice(0, 140)));
  page.on('response', (r) => r.status() >= 500 && errs.push(`HTTP ${r.status()} ${r.url().slice(base.length, base.length + 120)}`));
  for (let u; Date.now() < end && (u = mine.shift()); ) {
    errs = [];
    await lib.go(page, u, 4000).catch((e) => errs.push(`GO ${e.message.slice(0, 80)}`));
    const t = await page.locator('main').first().innerText({ timeout: 1500 }).catch(() => '');
    const bad = [];
    if (/something went wrong|stopped working|could not be shown/i.test(t)) bad.push('CRASH');
    const raw = t.match(/.{0,30}(\bundefined\b|\bNaN\b|\[object|Invalid Date).{0,30}/);
    if (raw) bad.push(`RAW ${raw[0]}`);
    if (t.trim().length < 40) bad.push(`EMPTY "${t.trim()}"`);
    if (bad.length || errs.length) console.log(u.slice(0, 200), bad.join(' ; '), [...new Set(errs)].join(' ; '));
    done++;
  }
}));
console.log(`END ${done} addresses, ${mine.length} not done`);
process.exit(0);
