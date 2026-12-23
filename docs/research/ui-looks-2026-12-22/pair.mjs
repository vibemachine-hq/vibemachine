// UI looks audit VM-2224: contact sheets, one row per screen, the shots of several widths/themes side by side. Research tooling.
//   node pair.mjs <out.png> <scale> <max-height-px> <dir,dir…> [--from <y>] <screen>…       dirs are folders below .playwright-mcp/looks
import { existsSync, readFileSync } from 'node:fs';
import * as lib from '../bug-hunt-2026-12-22-ui/lib.mjs';

const args = process.argv.slice(2);
const i = args.indexOf('--from');
const from = i < 0 ? 0 : Number(args.splice(i, 2)[1]);
const [out, scale, max, dirs, ...screens] = args;
const ROOT = new URL('../../../.playwright-mcp/looks', import.meta.url).pathname;
const b = await lib.launch();
const page = await b.newPage({ viewport: { width: 200, height: 200 } });
const rows = screens.map((s) => {
  const cells = dirs.split(',').map((d) => {
    const f = `${ROOT}/${d}/${s}.png`;
    if (!existsSync(f)) return `<i>no ${d}</i>`;
    const w = Math.round(Number(d.split('-')[0]) * Number(scale));
    return `<div style="width:${w}px;max-height:${Math.round(Number(max) * Number(scale))}px;overflow:hidden"><img style="width:${w}px;margin-top:-${Math.round(from * Number(scale))}px" src="data:image/png;base64,${readFileSync(f).toString('base64')}"></div>`;
  });
  return `<p>${s}</p><section>${cells.join('')}</section>`;
});
await page.setContent(`<style>body{margin:4px;background:#b7b;display:inline-block;font:bold 12px sans-serif}p{margin:2px}section{display:flex;gap:6px;align-items:flex-start;margin-bottom:6px}img{display:block}</style>${rows.join('')}`);
await page.waitForFunction(() => [...document.images].every((x) => x.complete));
await page.locator('body').screenshot({ path: out });
await b.close();
