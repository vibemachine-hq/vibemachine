import { launch, context, go, shot, text, BASE } from './lib.mjs';
const b = await launch();
const ctx = await context(b, BASE, { view: 'desktop' });
const p = await ctx.newPage();
await go(p, '/');
await shot(p, 'peek-0');
console.log(await text(p, 'body'));
console.log((await p.$$eval('input,button,select,textarea', (els) => els.map((e) => `${e.tagName} ${e.getAttribute('aria-label') ?? ''} ${e.getAttribute('name') ?? ''} ${e.getAttribute('placeholder') ?? ''} ${e.textContent?.trim().slice(0, 30)}`))).join('\n'));
await b.close();
