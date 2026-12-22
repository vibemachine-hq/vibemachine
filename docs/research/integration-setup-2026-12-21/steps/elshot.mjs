// Screenshot of the region around the element with text NEAR on page P (scrolled into view): SHOT-<width>.
export async function run({ page, h, view }) {
  const w = view === 'desktop' ? 1280 : 390;
  await h.go(page, process.env.P);
  await page.waitForTimeout(1500); await h.quiet(page);
  if (process.env.CLICKBTN) { await page.getByRole('button', { name: process.env.CLICKBTN }).first().click(); await page.waitForTimeout(4000); await h.quiet(page); }
  const el = page.getByText(process.env.NEAR, { exact: true }).first();
  await el.scrollIntoViewIfNeeded();
  await page.evaluate(() => window.scrollBy(0, -120));
  await page.waitForTimeout(300);
  await h.shot(page, `${process.env.SHOT}-${w}`);
  if (process.env.TXT) console.log(await h.text(page, 'main'));
}
