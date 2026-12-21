export async function run({ page, h }) {
  await h.go(page, '/projects/sshproj/pipelines');
  await page.getByRole('button', { name: 'New pipeline' }).click();
  await h.quiet(page);
  console.log(await h.text(page, '[role=dialog]'));
  console.log((await page.locator('[role=dialog]').locator('input,select,button,textarea').evaluateAll((els) => els.map((e) => `${e.tagName} [${e.getAttribute('aria-label') ?? ''}] ${e.getAttribute('placeholder') ?? ''} «${e.textContent?.trim().slice(0, 40)}»`))).join('\n'));
}
