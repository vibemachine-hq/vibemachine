// UI bug hunt VM-2223: contact sheets of sweep screenshots, to look at many screens at once. Research tooling.
//   node sheet.mjs <out-prefix> <columns> <tile-width> <max-tile-height> <per-sheet> <png>...
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { launch } from './lib.mjs';

const [out, cols, w, h, per, ...files] = process.argv.slice(2);
const b = await launch();
const page = await b.newPage({ viewport: { width: Number(cols) * (Number(w) + 10) + 10, height: 800 } });
for (let i = 0; i * Number(per) < files.length; i++) {
  const part = files.slice(i * Number(per), (i + 1) * Number(per));
  const html = part
    .map((f) => `<figure><figcaption>${basename(f, '.png')}</figcaption><div><img src="data:image/png;base64,${readFileSync(f).toString('base64')}"></div></figure>`)
    .join('');
  await page.setContent(`<style>body{margin:5px;display:flex;flex-wrap:wrap;gap:8px;font:bold 13px sans-serif;background:#c8c}figure{margin:0;width:${w}px}figure div{max-height:${h}px;overflow:hidden}img{width:100%;display:block}</style>${html}`);
  await page.waitForFunction(() => [...document.images].every((x) => x.complete));
  await page.screenshot({ path: `${out}-${i + 1}.png`, fullPage: true });
}
await b.close();
