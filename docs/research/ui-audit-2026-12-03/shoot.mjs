// UI audit screenshot pass (VM-350, updated for round 2 VM-597: /settings/<section> paths, node Logs tab, 1440 px,
// board Lanes for every project, phone tab-bar-covers-controls check). Not product code: a research tool kept in git so a killed run does not lose it.
/* global document, window, getComputedStyle -- browser code in page.evaluate callbacks */
//
//   node docs/research/ui-audit-2026-12-03/shoot.mjs <base-url> <password> <out-dir> <light|dark> <d|p|wide|w1440> [filter]
//
// Logs in to a seeded throwaway master (scripts/seed-ui.mjs, test port 3101-3119), visits every nav screen, project
// tab, settings section, node tab and run page, saves full-page PNGs to <out-dir>/<theme>-<vp>/<screen>.png and writes
// heuristics (console/page errors, HTTP >= 400, horizontal overflow, hard-clipped text, overlapping controls) to
// <out-dir>/<theme>-<vp>/report.json. Chromium: $VIBEM_E2E_CHROMIUM or the newest headless shell under /vibem/tools.
import { chromium } from '@playwright/test';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [base, password, outRoot, theme, vp, filter] = process.argv.slice(2);
const VIEWPORTS = {
  d: { viewport: { width: 1280, height: 800 } },
  p: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
  wide: { viewport: { width: 1920, height: 1080 } },
  w1440: { viewport: { width: 1440, height: 900 } },
};

function findChromium() {
  if (process.env.VIBEM_E2E_CHROMIUM) return process.env.VIBEM_E2E_CHROMIUM;
  const found = [];
  const walk = (dir, depth) => {
    if (depth > 4 || !existsSync(dir)) return;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (!e.isDirectory() && !e.isSymbolicLink()) continue;
      const m = /^chromium_headless_shell-(\d+)$/.exec(e.name);
      if (m) {
        for (const arch of ['linux-arm64', 'linux64', 'linux']) {
          const exe = join(dir, e.name, `chrome-headless-shell-${arch}`, 'chrome-headless-shell');
          if (existsSync(exe)) found.push({ rev: Number(m[1]), exe });
        }
      } else walk(join(dir, e.name), depth + 1);
    }
  };
  walk('/vibem/tools/.browsers', 0);
  return found.sort((a, b) => b.rev - a.rev)[0]?.exe;
}

const browser = await chromium.launch({ executablePath: findChromium(), headless: true });
const ctx = await browser.newContext({ ...VIEWPORTS[vp], colorScheme: theme, locale: 'en-GB', timezoneId: 'UTC' });
const login = await ctx.request.post(`${base}/api/v1/auth/login`, { data: { password } });
if (!login.ok()) throw new Error(`login ${login.status()}`);
const api = async (path) => (await ctx.request.get(`${base}/api/v1${path}`)).json();

const screens = [
  ['dashboard', '/'],
  ['inbox', '/inbox'],
  ['activity', '/activity'],
  ['projects', '/projects'],
  ['global-controller', '/controller'],
  ['nodes', '/nodes'],
  ['accounts', '/accounts'],
  ['accounts-logins', '/accounts?view=logins'],
  ['jobs', '/jobs'],
  ['usage', '/usage'],
  ['usage-tokens-30d-model', '/usage?range=30d&metric=tokens&by=model'],
  ['usage-by-account', '/usage?by=account'],
  ['search', '/search?q=checkout'],
  ['search-empty', '/search?q=zzzz-no-such-thing'],
  ['history', '/history'],
  ['more', '/more'],
  ['not-found', '/no-such-page'],
];
for (const s of [
  'general', 'security', 'git', 'registry', 'tools', 'packages', 'mcp', 'automations', 'skills', 'prompts',
  'notifications', 'preview', 'secrets', 'tokens', 'updates', 'diagnostics', 'about', 'advanced',
])
  screens.push([`settings-${s}`, `/settings/${s}`]);
const TABS = ['controller', 'board', 'milestones', 'runs', 'chats', 'workbench', 'containers', 'memory', 'repos',
  'automations', 'runbooks', 'settings'];
for (const t of TABS) screens.push([`shop-${t}`, `/projects/shop/${t}`]);
screens.push(['shop-board-list', '/projects/shop/board?view=list']);
screens.push(['shop-board-lanes', '/projects/shop/board?view=lanes']);
screens.push(['shop-board-drawer', '/projects/shop/board?task=SHO-1']);
for (const w of ['files', 'browser', 'terminal']) screens.push([`shop-workbench-${w}`, `/projects/shop/workbench/${w}`]);
for (const s of ['general', 'mcp', 'skills', 'prompts', 'packages', 'registry', 'secrets', 'danger'])
  screens.push([`shop-settings-${s}`, `/projects/shop/settings?section=${s}`]);
for (const t of ['board', 'board?view=lanes', 'board?view=list', 'runs', 'controller', 'milestones'])
  screens.push([`music-${t.replace(/[?=]/g, '-')}`, `/projects/sync-music/${t}`]);
for (const t of ['board', 'board?view=list', 'runs', 'memory', 'settings'])
  screens.push([`long-${t.replace(/[?=]/g, '-')}`, `/projects/kvartyrna-bukhhalteriia/${t}`]);
for (const t of ['', 'chats', 'workbench', 'runbooks', 'board', 'runs'])
  screens.push([`workshop-${t || 'home'}`, `/projects/tcl-tv-cleanup/${t}`]);

const nodes = (await api('/nodes?limit=50')).items ?? [];
for (const n of nodes)
  for (const t of ['overview', 'resources', 'runs', 'devices', 'settings', 'system', 'logs'])
    screens.push([`node-${n.name ?? n.id}-${t}`, `/nodes/${n.id}/${t}`]);
const projects = (await api('/projects?limit=50')).items ?? [];
const slugOf = Object.fromEntries(projects.map((p) => [p.id, p.slug]));
const runs = (await api('/runs?limit=100')).items ?? [];
const seenKinds = new Set();
for (const r of runs) {
  const slug = slugOf[r.project_id];
  if (!slug) continue;
  const key = `${r.kind ?? r.mode}-${r.status}`;
  const first = !seenKinds.has(key);
  seenKinds.add(key);
  const tabs = first ? ['', '?tab=live', '?tab=log', '?tab=transcript', '?tab=artifacts', '?tab=details'] : [''];
  for (const t of tabs)
    screens.push([`run-${key}-${r.id.slice(-6)}${t.replace('?tab=', '-')}`, `/projects/${slug}/runs/${r.id}${t}`]);
}

const dir = join(outRoot, `${theme}-${vp}`);
mkdirSync(dir, { recursive: true });
const reportFile = join(dir, 'report.json');
const report = filter && existsSync(reportFile) ? JSON.parse(readFileSync(reportFile, 'utf8')) : {};
const page = await ctx.newPage();
let current;
page.on('console', (m) => m.type() === 'error' && current?.console.push(m.text().slice(0, 300)));
page.on('pageerror', (e) => current?.console.push(`pageerror: ${String(e).slice(0, 300)}`));
page.on('response', (r) => r.status() >= 400 && current?.http.push(`${r.status()} ${r.request().method()} ${r.url()}`));

for (const [name, path] of screens) {
  if (filter && !new RegExp(filter).test(name)) continue;
  current = { path, console: [], http: [] };
  try {
    await page.goto(`${base}${path}`, { waitUntil: 'load', timeout: 20000 });
    await page.waitForTimeout(1500);
    current.checks = await page.evaluate(() => {
      const out = { overflowX: 0, clipped: [], overlaps: [], offscreen: [] };
      out.overflowX = document.documentElement.scrollWidth - window.innerWidth;
      const vis = (el) => {
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
      };
      const label = (el) => (el.innerText || el.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 60);
      for (const el of document.querySelectorAll('body *')) {
        if (!vis(el) || el.children.length > 3) continue;
        const s = getComputedStyle(el);
        const text = label(el);
        if (!text) continue;
        if (
          (s.overflowX === 'hidden' || s.overflow === 'hidden') &&
          el.scrollWidth > el.clientWidth + 2 &&
          s.textOverflow !== 'ellipsis'
        )
          out.clipped.push(text);
        const r = el.getBoundingClientRect();
        if (el.children.length === 0 && (r.right > window.innerWidth + 1 || r.left < -1)) out.offscreen.push(text);
      }
      const ctl = [...document.querySelectorAll('button, a, input, select, textarea, [role=tab]')].filter(vis);
      for (let i = 0; i < ctl.length && out.overlaps.length < 15; i++)
        for (let j = i + 1; j < ctl.length; j++) {
          if (ctl[i].contains(ctl[j]) || ctl[j].contains(ctl[i])) continue;
          const a = ctl[i].getBoundingClientRect();
          const b = ctl[j].getBoundingClientRect();
          const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left);
          const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
          if (ox > 4 && oy > 4) out.overlaps.push(`${label(ctl[i])} × ${label(ctl[j])}`);
        }
      // Phone: controls under the fixed bottom tab bar once every scroller is at its end (VM-597).
      out.underTabBar = [];
      const bar = [...document.querySelectorAll('nav, [role=tablist], div')].find((el) => {
        const s2 = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return s2.position === 'fixed' && r.bottom >= window.innerHeight - 2 && r.width >= window.innerWidth - 2 && r.height > 30 && r.height < 120;
      });
      if (bar) {
        const br = bar.getBoundingClientRect();
        for (const el of document.querySelectorAll('*')) {
          const s3 = getComputedStyle(el);
          if ((s3.overflowY === 'auto' || s3.overflowY === 'scroll') && el.scrollHeight > el.clientHeight) el.scrollTop = el.scrollHeight;
        }
        window.scrollTo(0, document.documentElement.scrollHeight);
        for (const c of ctl) {
          if (bar.contains(c) || !vis(c)) continue;
          const r = c.getBoundingClientRect();
          if (r.bottom > br.top + 4 && r.top < br.bottom) {
            // only when the page cannot scroll it any further into view
            out.underTabBar.push(`${label(c)} (${Math.round(r.top)}-${Math.round(r.bottom)} vs bar ${Math.round(br.top)})`);
          }
        }
        out.underTabBar = out.underTabBar.slice(0, 15);
        for (const el of document.querySelectorAll('*')) if (el.scrollTop) el.scrollTop = 0;
        window.scrollTo(0, 0);
      }
      out.clipped = [...new Set(out.clipped)].slice(0, 20);
      out.offscreen = [...new Set(out.offscreen)].slice(0, 20);
      return out;
    });
    // The shell scrolls an inner container, so fullPage alone stops at the fold: grow the viewport by the largest
    // inner overflow (capped), shoot, restore.
    const extra = await page.evaluate(() => {
      let max = 0;
      for (const el of document.querySelectorAll('body *')) {
        const oy = getComputedStyle(el).overflowY;
        if ((oy === 'auto' || oy === 'scroll') && el.clientHeight > 200) max = Math.max(max, el.scrollHeight - el.clientHeight);
      }
      return max;
    });
    const size = VIEWPORTS[vp].viewport;
    if (extra > 0) {
      await page.setViewportSize({ width: size.width, height: Math.min(size.height + extra, 7000) });
      await page.waitForTimeout(400);
    }
    current.extraHeight = extra;
    await page.screenshot({ path: join(dir, `${name}.png`), fullPage: true, timeout: 20000 });
    if (extra > 0) await page.setViewportSize(size);
  } catch (e) {
    current.error = String(e).slice(0, 300);
  }
  report[name] = current;
  writeFileSync(join(dir, 'report.json'), JSON.stringify(report, null, 1));
  process.stdout.write(`${name} `);
}
writeFileSync(join(dir, 'report.json'), JSON.stringify(report, null, 1));
await browser.close();
console.log(`\n${Object.keys(report).length} screens -> ${dir}`);
