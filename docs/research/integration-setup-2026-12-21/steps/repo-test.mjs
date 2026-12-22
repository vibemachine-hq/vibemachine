// Project PROJ › Settings › Repos & Git: open the repo whose remote contains REMOTE, press Test access, screenshot SHOT.
export async function run({ page, h, view }) {
  const w = view === 'desktop' ? 1280 : 390;
  await h.go(page, `/projects/${process.env.PROJ}/repos`);
  await page.waitForTimeout(1000);
  await page.getByRole('button', { name: `Details of ${process.env.REPO}` }).click();
  await h.quiet(page);
  await page.getByRole('button', { name: 'Test access' }).first().click();
  await page.waitForTimeout(5000); await h.quiet(page);
  await h.shot(page, `${process.env.SHOT}-${w}`, { full: true });
  console.log(await h.text(page, `main`));
}
