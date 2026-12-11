#!/usr/bin/env node
// VM-1598 design tool: screenshots every phone frame (each .col of the artboards) on its own, at 1280 px page width,
// so each frame can be checked at 1:1 — and measures the proposed frames like measure.mjs does the app: where the first
// content item starts and how many cards/rows are fully visible above the bottom nav.
//   node frames.mjs <out-dir> <artboard.html…>
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../..');
const { chromium } = createRequire(join(root, 'package.json'))('@playwright/test');
const browser = await chromium.launch({ executablePath: process.env.VIBEM_E2E_CHROMIUM, args: ['--disable-gpu'] });
const [out, ...files] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, colorScheme: 'dark' });
for (const f of files) {
  await page.goto(pathToFileURL(resolve(f)).href);
  const cols = page.locator('.col');
  const n = await cols.count();
  for (let i = 0; i < n; i++) {
    const c = cols.nth(i);
    const file = join(out, `${basename(f, '.html')}-${String(i + 1).padStart(2, '0')}.png`);
    await c.screenshot({ path: file });
    const m = await c.evaluate((col) => {
      const ph = col.querySelector('.phone');
      if (!ph || ph.querySelector('.bands')) return null;
      const top = ph.getBoundingClientRect().top;
      const nav = ph.querySelector('.bnav, .abar, .comp, .kbd');
      const bottom = (nav ?? ph).getBoundingClientRect()[nav ? 'top' : 'bottom'];
      const items = [...ph.querySelectorAll('.scroll .card, .scroll .icard, .scroll .rrow')].filter((e) => !e.closest('.sheet'));
      const tops = items.map((e) => e.getBoundingClientRect().top - top);
      const full = items.filter((e) => e.getBoundingClientRect().bottom <= bottom + 0.5).length;
      return { first: tops.length ? Math.round(Math.min(...tops)) : null, full, h: Math.round(ph.getBoundingClientRect().height) };
    });
    console.log(basename(file), (await c.locator('.cap').first().textContent()).slice(0, 60), m ? JSON.stringify(m) : '');
  }
}
await browser.close();
