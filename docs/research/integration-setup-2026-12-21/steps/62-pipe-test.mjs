export async function run({ page, h, view }) {
  const w = view === 'desktop' ? 1280 : 390;
  await h.go(page, '/projects/sshproj/automation/pipelines/deploy-staging');
  await page.waitForTimeout(1000);
  await page.getByRole('button', { name: process.env.BTN ?? 'Test', exact: true }).first().click();
  await h.quiet(page);
  if (process.env.BTN2) await page.locator('[role=dialog]').getByRole('button', { name: process.env.BTN2, exact: true }).click();
  await page.waitForTimeout(Number(process.env.WAIT ?? 8000)); await h.quiet(page);
  await h.shot(page, `${process.env.SHOT}-${w}`, { full: !process.env.NOFULL });
  const d = await page.$('[role=dialog]');
  console.log(d ? await d.innerText() : await h.text(page, 'main'));
}
