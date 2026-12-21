export async function run({ page, h }) {
  await h.go(page, '/settings?section=notifications');
  await page.waitForTimeout(1000);
  for (const ev of ['Inbox · blocking or urgent', 'Run failed', 'System health']) await page.getByLabel(`${ev}: ntfy-reader`).check();
  await page.waitForTimeout(500); await h.quiet(page);
  const save = page.getByRole('button', { name: /^Save/ });
  if (await save.count()) { await save.first().click(); await page.waitForTimeout(1500); await h.quiet(page); }
  await h.shot(page, 'n2-routed-1280');
  console.log(await h.text(page, 'main'));
}
