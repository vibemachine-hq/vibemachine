// VM-2178: a small step runner. `node walk.mjs <script.mjs>`: the script exports `run({ page, ctx, b, h })`, where h
// holds the helpers; the walk keeps one logged-in desktop context in state.json cookies between scripts.
import './env.mjs';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import * as lib from './lib.mjs';
const h = { ...lib };
const STATE = new URL('./.state.json', import.meta.url).pathname;
const view = process.env.VIEW ?? 'desktop';
const b = await h.launch();
const ctx = await h.context(b, h.BASE, { view });
if (existsSync(STATE)) await ctx.addCookies(JSON.parse(readFileSync(STATE, 'utf8')));
const page = await ctx.newPage();
const log = h.watch(page);
h.dump = async () => {
  console.log('--- URL', page.url());
  console.log(await h.text(page, 'body'));
  console.log((await page.$$eval('input,button,select,textarea,[role=tab],a[href]', (els) => els.filter((e) => e.offsetParent).map((e) => `${e.tagName} [${e.getAttribute('aria-label') ?? ''}] ${e.getAttribute('placeholder') ?? ''} ${e.getAttribute('href') ?? ''} «${e.textContent?.trim().slice(0, 40)}»`))).join('\n'));
};
h.page = page;
try {
  const mod = await import(new URL(process.argv[2], `file://${process.cwd()}/`).href);
  await mod.run({ page, ctx, b, h, view });
} finally {
  writeFileSync(STATE, JSON.stringify(await ctx.cookies()));
  if (log.length) console.log('--- browser log\n' + log.slice(0, 20).join('\n'));
  await b.close();
}
