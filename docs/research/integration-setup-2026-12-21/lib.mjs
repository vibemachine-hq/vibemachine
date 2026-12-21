// VM-2178: helpers for the integration setup walk (research tooling, not product code). Reuses the VM-1994 hunt helpers.
import './env.mjs';
export * from '../bug-hunt-2026-12-15-ui/lib.mjs';
export const BASE = process.env.BASE ?? 'http://127.0.0.1:3101';
export const PASSWORD = 'setup-owner-password-2178';

/** Visible text of the page's main region (or body), trimmed, for the log. */
export async function text(page, sel = 'main') {
  const el = (await page.$(sel)) ?? (await page.$('body'));
  return ((await el.innerText()) ?? '').replace(/\n{2,}/g, '\n').slice(0, 2500);
}

/** Screenshot at both widths of the same path: `<name>-1280.png` and `<name>-390.png`. */
export async function both(browser, ctxOf, path, name, act) {
  const { context, shot, go } = await import('../bug-hunt-2026-12-15-ui/lib.mjs');
  const out = [];
  for (const view of ['desktop', 'phone']) {
    const ctx = await ctxOf(view);
    const page = await ctx.newPage();
    await go(page, path);
    if (act) await act(page, view);
    out.push(await shot(page, `${name}-${view === 'desktop' ? 1280 : 390}`, { full: true }));
    await ctx.close();
  }
  return out;
}
