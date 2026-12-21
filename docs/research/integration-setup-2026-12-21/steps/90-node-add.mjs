export async function run({ page, h, view }) {
  const w = view === 'desktop' ? 1280 : 390;
  await h.go(page, '/nodes');
  await page.getByRole('button', { name: /Add node/ }).first().click();
  await page.waitForTimeout(1500); await h.quiet(page);
  if (process.env.PICK) { await page.getByText(process.env.PICK, { exact: true }).first().click(); await page.waitForTimeout(1500); await h.quiet(page); }
  if (process.env.BTN) { await page.getByRole('button', { name: process.env.BTN }).first().click(); await page.waitForTimeout(2500); await h.quiet(page); }
  await page.evaluate(() => { const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT); let n; while ((n = w.nextNode())) n.textContent = n.textContent.replace(/vbm_[A-Za-z0-9_-]+/g, 'vbm_<join token, masked>').replace(/192\.168\.\d+\.\d+/g, '192.0.2.10'); });
  await h.shot(page, `nd1-add-node-${w}`, { full: true });
  const d = await page.$('[role=dialog]');
  console.log(d ? await d.innerText() : await h.text(page, 'main'));
}
