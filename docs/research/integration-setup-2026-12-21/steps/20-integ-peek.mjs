export async function run({ page, h }) {
  await h.go(page, `/integrations/${process.env.TAB}`);
  await page.getByRole('button', { name: /^Add/ }).first().click();
  await h.quiet(page);
  if (process.env.PICK) { await page.getByText(process.env.PICK, { exact: true }).first().click(); await h.quiet(page); }
  console.log(await h.text(page, '[role=dialog]'));
  console.log((await page.$$eval('[role=dialog] input,[role=dialog] button,[role=dialog] select,[role=dialog] textarea', (els) => els.map((e) => `${e.tagName} [${e.getAttribute('aria-label') ?? ''}] ${e.getAttribute('placeholder') ?? ''} «${e.textContent?.trim().slice(0, 40)}»`))).join('\n'));
}
