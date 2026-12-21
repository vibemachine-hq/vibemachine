export async function run({ page, h, view }) {
  const w = view === 'desktop' ? 1280 : 390;
  await h.go(page, '/settings?section=secrets');
  await page.waitForTimeout(800);
  await page.getByRole('button', { name: 'Delete DEPLOY_PW' }).click();
  await h.quiet(page);
  await h.shot(page, `s1-delete-secret-confirm-${w}`);
  const d = await page.$('[role=dialog],[role=alertdialog]');
  console.log(d ? await d.innerText() : 'no dialog');
  if (process.env.DO) {
    await page.locator('[role=dialog],[role=alertdialog]').getByRole('button', { name: /^Delete/ }).last().click();
    await page.waitForTimeout(1500); await h.quiet(page);
  }
}
