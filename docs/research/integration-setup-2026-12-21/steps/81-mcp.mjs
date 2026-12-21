export async function run({ page, h, view }) {
  const w = view === 'desktop' ? 1280 : 390;
  await h.go(page, '/integrations/mcp');
  await page.getByRole('button', { name: 'Add server', exact: true }).click();
  await h.quiet(page);
  const d = page.locator('[role=dialog]').last();
  await d.getByLabel('Server name').fill('tracker');
  await d.getByText("http", { exact: true }).first().click();
  await h.quiet(page);
  const url = d.getByPlaceholder(/^https?:/).first();
  await url.fill('http://vibem-test-gitea-0htvagcr:3000/mcp');
  await h.shot(page, `m1-mcp-wrong-url-form-${w}`, { full: true });
  if (process.env.ADD) {
    await d.getByRole('button', { name: 'Add server', exact: true }).click();
    await page.waitForTimeout(3000); await h.quiet(page);
    await h.shot(page, `m1-mcp-wrong-url-after-${w}`, { full: true });
    console.log(await h.text(page, 'main'));
  }
}
