// Screenshot of a page (P) at the walk's width as SHOT-<width>; TXT=1 prints its text.
export async function run({ page, h, view }) {
  const w = view === 'desktop' ? 1280 : 390;
  await h.go(page, process.env.P);
  await page.waitForTimeout(1500); await h.quiet(page);
  if (process.env.CLICK) { await page.getByText(process.env.CLICK).first().click(); await page.waitForTimeout(800); await h.quiet(page); }
  await h.shot(page, `${process.env.SHOT}-${w}`, { full: !process.env.NOFULL });
  if (process.env.TXT) console.log(await h.text(page, 'main'));
}
