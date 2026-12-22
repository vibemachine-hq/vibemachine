export async function run({ page, h }) {
  await h.go(page, '/integrations/mcp');
  await page.getByRole('button', { name: 'Add server', exact: true }).click();
  await h.quiet(page);
  const d = page.locator('[role=dialog]').last();
  console.log(await d.innerText());
  console.log((await d.locator('input,select,button,textarea').evaluateAll((els) => els.map((e) => `${e.tagName} [${e.getAttribute('aria-label') ?? ''}] ${e.getAttribute('placeholder') ?? ''} «${e.textContent?.trim().slice(0, 40)}»`))).join('\n'));
}
