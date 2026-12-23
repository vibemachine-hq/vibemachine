// UI looks audit VM-2224: many crops on one sheet, wrapped into rows. Research tooling.
//   node tile.mjs <out.png> <sheet-width> <scale> <max-height-px> <file.png>…      paths below .playwright-mcp/looks (without it) or absolute
import { existsSync, readFileSync } from 'node:fs';
import * as lib from '../bug-hunt-2026-12-22-ui/lib.mjs';

const [out, width, scale, max, ...files] = process.argv.slice(2);
const ROOT = new URL('../../../.playwright-mcp/looks', import.meta.url).pathname;
const cells = files.map((f) => {
  const p = f.startsWith('/') ? f : `${ROOT}/${f}`;
  if (!existsSync(p)) return `<figure>no ${f}</figure>`;
  const png = readFileSync(p);
  const w = Math.round(png.readUInt32BE(16) * Number(scale));
  return `<figure><figcaption style="width:${w}px">${f.split('/').pop().replace('.png', '')}</figcaption><div style="width:${w}px;max-height:${Math.round(Number(max) * Number(scale))}px;overflow:hidden"><img style="width:${w}px" src="data:image/png;base64,${png.toString('base64')}"></div></figure>`;
});
const b = await lib.launch();
const page = await b.newPage({ viewport: { width: Number(width), height: 300 } });
await page.setContent(`<style>body{margin:4px;background:#b7b;font:bold 11px sans-serif;display:flex;flex-wrap:wrap;gap:8px;align-items:flex-start}figure{margin:0}figcaption{overflow:hidden;white-space:nowrap}img{display:block}</style>${cells.join('')}`);
await page.waitForFunction(() => [...document.images].every((x) => x.complete));
await page.screenshot({ path: out, fullPage: true });
await b.close();
process.exit(0);
