export async function run({ page, h, view }) {
  const w = view === 'desktop' ? 1280 : 390;
  await h.go(page, '/integrations/mcp');
  await page.getByText('tracker', { exact: true }).first().click();
  await h.quiet(page);
  await page.getByRole('button', { name: /Check now/ }).first().click();
  await page.waitForTimeout(12000); await h.quiet(page);
  await h.shot(page, `m1-mcp-check-${w}`);
  const d = await page.$('[role=dialog]');
  console.log(d ? await d.innerText() : await h.text(page, 'main'));
}
