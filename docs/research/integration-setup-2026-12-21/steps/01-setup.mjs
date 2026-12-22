export async function run({ page, h }) {
  await h.go(page, '/');
  await page.getByLabel('Setup code').fill('8XPF-ME5V-J9C7-ZMEN');
  const pw = page.locator('input[type=password]');
  await pw.nth(0).fill(h.PASSWORD); await pw.nth(1).fill(h.PASSWORD);
  await page.getByRole('button', { name: 'Set up and sign in' }).click();
  await page.waitForTimeout(3000); await h.quiet(page);
  await h.shot(page, 'w02-ai-account-1280', { full: true });
  await h.dump();
}
