#!/usr/bin/env node
/* global document, window -- browser code in page.evaluate callbacks */
// VM-1598 design tool: screenshots the main screens of a running throwaway master (seeded with seed-ui + VM-1426's
// seed-big + seed-phone) at phone viewports and measures, in the first viewport, how many px are chrome (app bar,
// banners, project header, tabs, toolbars, bottom nav) and how many are content (task cards, runs, inbox items, chat),
// plus how many content items are fully visible without scrolling. Writes <out>/measurements.json and PNGs.
// Uses the repo's Playwright and a cached Chromium (VIBEM_E2E_CHROMIUM).
//
//   node measure.mjs <base-url> <password> <out-dir> [screen-label…]
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../..');
const { chromium } = createRequire(join(root, 'package.json'))('@playwright/test');
const browser = await chromium.launch({ executablePath: process.env.VIBEM_E2E_CHROMIUM, args: ['--disable-gpu'] });
const [base, password, out, ...only] = process.argv.slice(2);
mkdirSync(out, { recursive: true });

export const VIEWPORTS = [
  { name: '448x998', width: 448, height: 998 }, // Pixel 8 Pro, Chrome, URL bar scrolled away
  { name: '448x920', width: 448, height: 920 }, // Pixel 8 Pro, URL bar shown (≈ installed PWA with system bars)
  { name: '412x915', width: 412, height: 915 }, // common Android
  { name: '390x844', width: 390, height: 844 }, // iPhone 15
];
if (process.env.VM1598_LANDSCAPE) VIEWPORTS.splice(0, VIEWPORTS.length, { name: '998x448', width: 998, height: 448 });

const S = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'screens.json'), 'utf8'));
const screens = only.length ? S.filter((s) => only.includes(s.label)) : S;

async function quiet(page) {
  await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});
  await page.waitForTimeout(1200);
}

const login = await fetch(`${base}/api/v1/auth/login`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ password }),
});
const cookies = login.headers.getSetCookie().map((c) => {
  const [pair] = c.split(';');
  const i = pair.indexOf('=');
  return { name: pair.slice(0, i), value: pair.slice(i + 1), url: base };
});

// `{run}` in a path = the newest live run of the big project (ids change with every seed).
const auth = { cookie: cookies.map((c) => `${c.name}=${c.value}`).join('; ') };
const projects = await (await fetch(`${base}/api/v1/projects`, { headers: auth })).json();
const vm = (projects.items ?? projects).find((p) => p.slug === 'vibe-machine');
const live = await (await fetch(`${base}/api/v1/runs?status=running&limit=50`, { headers: auth })).json();
const runId = (live.items ?? live).find((r) => r.project_id === vm?.id && r.mode !== 'controller')?.id ?? '';

const resultsFile = join(out, 'measurements.json');
const results = existsSync(resultsFile) ? JSON.parse(readFileSync(resultsFile, 'utf8')) : {};
for (const v of VIEWPORTS) {
  const ctx = await browser.newContext({
    viewport: { width: v.width, height: v.height },
    deviceScaleFactor: 1,
    isMobile: true,
    hasTouch: true,
    colorScheme: 'dark',
  });
  await ctx.addCookies(cookies);
  const page = await ctx.newPage();
  for (const s of screens) {
    await page.goto(`${base}${s.path.replace('{run}', runId)}`);
    await quiet(page);
    for (const step of s.click ?? []) {
      await page.locator(step).first().click({ timeout: 5000 }).catch((e) => console.error(s.label, 'click', step, e.message));
      await quiet(page);
    }
    // Content block and the end of the content (a chat's composer) by Playwright locator, first visible one.
    const topOf = async (sel) =>
      sel ? ((await page.locator(sel).filter({ visible: true }).first().boundingBox({ timeout: 2000 }).catch(() => null))?.y ?? null) : null;
    const contentY = await topOf(s.content);
    const endY = await topOf(s.contentEnd);
    const m = await page.evaluate(
      ({ items, contentY, endY, overlay }) => {
        const vh = window.innerHeight;
        const vw = window.innerWidth;
        // A full-screen sheet (the task drawer) covers the shell: measure inside it, with no shell bars or bottom nav.
        const sheet = overlay ? document.querySelector(overlay) : null;
        const main = sheet ?? document.querySelector('#main');
        const mainTop = main && !sheet ? main.getBoundingClientRect().top : 0;
        const nav = sheet ? null : document.querySelector('nav[aria-label="Main"].fixed');
        const navTop0 = nav && getComputedStyle(nav).display !== 'none' ? nav.getBoundingClientRect().top : vh;
        // A chat's composer (or another bottom bar of the page) ends the content above the bottom nav.
        const navTop = endY !== null && endY < navTop0 ? endY : navTop0;
        // Shell bars above #main: the top bar and the banners, by element.
        const shell = [];
        if (main && !sheet) {
          for (const el of main.parentElement.children) {
            if (el === main) break;
            const r = el.getBoundingClientRect();
            if (r.height > 0) shell.push({ what: (el.textContent || el.tagName).trim().replace(/\s+/g, ' ').slice(0, 70), h: Math.round(r.height) });
          }
        }
        const vis = (el) => {
          const r = el.getBoundingClientRect();
          const cs = getComputedStyle(el);
          return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none';
        };
        const all = items ? [...document.querySelectorAll(items)].filter(vis) : [];
        // Content starts at the first item (or at the content block when a screen has no items, e.g. a form).
        const tops = all.map((e) => e.getBoundingClientRect().top);
        const firstTop = contentY !== null ? Math.min(contentY, ...tops) : tops.length ? Math.min(...tops) : null;
        const fully = all.filter((e) => {
          const r = e.getBoundingClientRect();
          return r.top >= 0 && r.bottom <= navTop + 0.5;
        }).length;
        const partly = all.filter((e) => {
          const r = e.getBoundingClientRect();
          return r.top < navTop && r.bottom > 0;
        }).length;
        // Page chrome inside #main above the first item: the blocks the first item sits under, by element.
        const page = [];
        if (main && firstTop !== null) {
          const walk = (parent, depth) => {
            for (const el of parent.children) {
              const r = el.getBoundingClientRect();
              if (r.height === 0 || r.bottom <= mainTop) continue;
              if (r.top >= firstTop) continue;
              const kids = [...el.children].filter((k) => k.getBoundingClientRect().height > 0).length;
              if ((r.bottom <= firstTop + 1 && (r.height <= 60 || kids < 2 || depth >= 3)) || depth >= 6) {
                page.push({
                  what: (el.getAttribute('aria-label') || el.textContent || el.tagName).trim().replace(/\s+/g, ' ').slice(0, 70),
                  top: Math.round(r.top),
                  h: Math.round(Math.min(r.bottom, firstTop) - Math.max(r.top, mainTop)),
                });
              } else walk(el, depth + 1);
            }
          };
          walk(main, 0);
        }
        // Blocks side by side (a toolbar row) become one band: merged by their vertical extent, labels joined.
        const bands = [];
        for (const b of [...page].filter((b) => b.h > 2).sort((a, b) => a.top - b.top)) {
          const last = bands[bands.length - 1];
          if (last && b.top < last.top + last.h - 1) {
            last.h = Math.max(last.h, b.top + b.h - last.top);
            if (!last.what.includes(b.what)) last.what = `${last.what} | ${b.what}`.slice(0, 90);
          } else bands.push({ ...b });
        }
        page.splice(0, page.length, ...bands);
        // Tap targets under 44 px among visible buttons/links in the first viewport.
        const small = [...document.querySelectorAll('button, a[href], [role="tab"], select, input:not([type=hidden])')]
          .filter(vis)
          .filter((e) => {
            const r = e.getBoundingClientRect();
            return r.top < navTop && r.bottom > 0 && (r.height < 44 || r.width < 24);
          }).length;
        const ct = firstTop === null ? navTop : Math.max(mainTop, Math.min(firstTop, navTop));
        return {
          vh,
          vw,
          overflowX: Math.max(0, document.documentElement.scrollWidth - vw, main ? main.scrollWidth - main.clientWidth : 0),
          shellTop: Math.round(mainTop),
          shell,
          pageChrome: Math.round(ct - mainTop),
          page,
          pageGaps: Math.round(ct - mainTop - page.reduce((a, b) => a + b.h, 0)),
          bottomNav: Math.round(vh - navTop0),
          bottomBar: Math.round(navTop0 - navTop),
          contentTop: Math.round(ct),
          contentPx: Math.round(navTop - ct),
          contentPct: Math.round(((navTop - ct) / vh) * 100),
          itemsTotal: all.length,
          itemsFull: fully,
          itemsPartly: partly,
          smallTargets: small,
          scrollHeight: main ? main.scrollHeight : document.documentElement.scrollHeight,
        };
      },
      { items: s.items ?? null, contentY, endY, overlay: s.overlay ?? null },
    );
    const file = join(out, `${s.label}-${v.name}.png`);
    await page.screenshot({ path: file });
    // After scrolling: what stays on screen (sticky header and tabs, fixed bars). A page whose #main does not scroll
    // (the Kanban board: each column scrolls by itself) keeps the first viewport's chrome.
    if (!s.overlay) {
      // Scroll first and let the collapse-on-scroll hook (VM-1627: a scroll listener + a 200 ms transition) hide the
      // shell, then measure: measured in the same tick the shell still shows (VM-1628 read 83 % instead of 90 %).
      const scrolls = await page.evaluate(() => {
        const main = document.querySelector('#main');
        if (!main) return null;
        const res = main.scrollHeight > main.clientHeight + 2;
        main.scrollTop = Math.min(1200, main.scrollHeight);
        return res;
      });
      await page.waitForTimeout(600);
      m.scrolled = await page.evaluate((scrolls) => {
        const main = document.querySelector('#main');
        if (!main) return null;
        const vh = window.innerHeight;
        const nav = document.querySelector('nav[aria-label="Main"].fixed');
        const navTop = nav && getComputedStyle(nav).display !== 'none' ? nav.getBoundingClientRect().top : vh;
        const mainTop = main.getBoundingClientRect().top;
        let top = mainTop;
        for (const el of main.querySelectorAll('*')) {
          if (getComputedStyle(el).position !== 'sticky') continue;
          const r = el.getBoundingClientRect();
          if (r.height > 0 && r.top <= mainTop + 1 && r.bottom > top && r.bottom < vh / 2) top = r.bottom;
        }
        const res = { mainScrolls: scrolls, stickyPx: Math.round(top - mainTop), contentPx: Math.round(navTop - top), contentPct: Math.round(((navTop - top) / vh) * 100) };
        main.scrollTop = 0;
        return res;
      }, scrolls);
      if (m.scrolled && !m.scrolled.mainScrolls) m.scrolled = { ...m.scrolled, contentPx: m.contentPx, contentPct: m.contentPct };
    }
    results[s.label] = { ...(results[s.label] ?? {}), [v.name]: m };
    console.log(
      `${s.label.padEnd(22)} ${v.name}  chrome ${String(m.vh - m.contentPx).padStart(4)}px  content ${String(m.contentPct).padStart(3)}%  items ${m.itemsFull}/${m.itemsTotal}  overflowX ${m.overflowX}`,
    );
  }
  await ctx.close();
}
writeFileSync(resultsFile, JSON.stringify(results, null, 1));
await browser.close();
