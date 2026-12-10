#!/usr/bin/env node
/* global document, window -- browser code in page.evaluate callbacks */
// VM-1426 design tool: screenshots pages of a running throwaway master (seeded with seed-big.mjs) or local artboards
// at 1280 and 390 px. Uses the repo's Playwright and a cached Chromium (VIBEM_E2E_CHROMIUM).
//
//   node shoot.mjs app <base-url> <password> <out-dir> <slug> [tab…]     current project tabs
//   node shoot.mjs files <out-dir> <file.html…>                         artboards (full page)
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../..');
const { chromium } = createRequire(join(root, 'package.json'))('@playwright/test');
const executablePath = process.env.VIBEM_E2E_CHROMIUM;
const browser = await chromium.launch({ executablePath, args: ['--disable-gpu'] });
const [cmd, ...args] = process.argv.slice(2);

const VIEWS = [
  { name: 'desktop', width: 1280, height: 800, mobile: false },
  { name: 'phone', width: 390, height: 844, mobile: true },
];

async function quiet(page) {
  await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});
  await page.waitForTimeout(1500);
}

if (cmd === 'app') {
  const [base, password, out, slug, ...only] = args;
  mkdirSync(out, { recursive: true });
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
  const tabs = only.length
    ? only
    : ['controller', 'board', 'milestones', 'lanes', 'runs', 'inbox', 'chats', 'workbench', 'containers', 'memory',
       'repos', 'pipelines', 'automations', 'runbooks', 'settings'];
  for (const v of VIEWS) {
    const ctx = await browser.newContext({
      viewport: { width: v.width, height: v.height },
      deviceScaleFactor: 1,
      isMobile: v.mobile,
      hasTouch: v.mobile,
      colorScheme: 'dark',
    });
    await ctx.addCookies(cookies);
    const page = await ctx.newPage();
    for (const tab of tabs) {
      const [path, label = path.replace(/[/?=&]+/g, '-')] = tab.split('@');
      await page.goto(`${base}/projects/${slug}/${path}`);
      await quiet(page);
      const file = join(out, `${label}-${v.name}.png`);
      await page.screenshot({ path: file });
      // The whole tab content: #main is the scroll container, so measure it and grow the viewport.
      const h = await page.evaluate(() => {
        const m = document.querySelector('#main');
        return Math.max(m?.scrollHeight ?? 0, document.documentElement.scrollHeight);
      });
      if (h > v.height + 40) {
        await page.setViewportSize({ width: v.width, height: Math.min(h, 6000) });
        await quiet(page);
        await page.screenshot({ path: join(out, `${label}-${v.name}-full.png`) });
        await page.setViewportSize({ width: v.width, height: v.height });
      }
      console.log(file, h);
    }
    await ctx.close();
  }
} else if (cmd === 'files') {
  const [out, ...files] = args;
  mkdirSync(out, { recursive: true });
  for (const v of VIEWS) {
    for (const scheme of ['dark']) {
      const ctx = await browser.newContext({ viewport: { width: v.width, height: v.height }, colorScheme: scheme });
      const page = await ctx.newPage();
      for (const f of files) {
        await page.goto(pathToFileURL(resolve(f)).href);
        await page.waitForTimeout(150);
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        const file = join(out, `${basename(f, '.html')}-${v.width}.png`);
        await page.screenshot({ path: file, fullPage: true });
        console.log(file, overflow > 0 ? `OVERFLOW ${overflow}px` : 'ok');
      }
      await ctx.close();
    }
  }
}
await browser.close();
