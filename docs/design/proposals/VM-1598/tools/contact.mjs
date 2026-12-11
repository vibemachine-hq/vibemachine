#!/usr/bin/env node
// VM-1598 design tool: one contact sheet per viewport from measure.mjs's screenshots, each shot captioned with its
// measured content share and visible items.   node contact.mjs <shots-dir> <viewport e.g. 390x844> <out.png>
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../..');
const { chromium } = createRequire(join(root, 'package.json'))('@playwright/test');
const [dir, vp, out] = process.argv.slice(2);
const m = JSON.parse(readFileSync(join(dir, 'measurements.json'), 'utf8'));
const [w] = vp.split('x').map(Number);
const cells = Object.entries(m)
  .filter(([, v]) => v[vp])
  .map(([label, v]) => {
    const x = v[vp];
    const items = x.itemsTotal ? ` · ${x.itemsFull}/${x.itemsTotal} items` : '';
    return `<figure><img src="${pathToFileURL(join(resolve(dir), `${label}-${vp}.png`)).href}"><figcaption><b>${label}</b><br>chrome ${x.vh - x.contentPx} px · content ${x.contentPct} %${items}</figcaption></figure>`;
  })
  .join('');
const html = `<!doctype html><meta charset="utf-8"><style>body{margin:0;padding:16px;background:#0d0f12;color:#e7e9ec;font:12px system-ui,sans-serif}
h1{font-size:16px;margin:0 0 12px}div{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:14px;align-items:start}figure{margin:0}
img{width:100%;height:auto;aspect-ratio:auto;border:1px solid #2a303a;border-radius:6px;display:block}figcaption{margin-top:4px;color:#a9b1bd}b{color:#e7e9ec}</style>
<h1>VM-1598 · today at ${vp} (seeded master, dark theme)</h1><div>${cells}</div>`;
const tmp = join(resolve(dir), `contact-${vp}.html`);
writeFileSync(tmp, html);
const browser = await chromium.launch({ executablePath: process.env.VIBEM_E2E_CHROMIUM });
const page = await browser.newPage({ viewport: { width: Math.round(w * 6 * 0.62), height: 800 } });
await page.goto(pathToFileURL(tmp).href);
await page.waitForLoadState('load');
await page.screenshot({ path: out, fullPage: true });
await browser.close();
