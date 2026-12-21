// New project › Existing repository: NAME, URL, optional CRED; SHOT = screenshot prefix; CREATE=1 submits.
export async function run({ page, h, view }) {
  const w = view === 'desktop' ? 1280 : 390;
  await h.go(page, '/projects');
  await page.getByRole('button', { name: 'New', exact: true }).click();
  await page.getByText('repos, backlog, autonomous loop').click();
  await page.getByText('Agents work on a repository you already have.').click();
  await h.quiet(page);
  await page.getByPlaceholder('e.g. Sync Music').fill(process.env.NAME);
  await page.getByPlaceholder('https://git.example.com/me/app.git').fill(process.env.URL);
  if (process.env.CRED) await page.getByLabel('Credential value').fill(process.env.CRED);
  await page.waitForTimeout(800); await h.quiet(page);
  await h.shot(page, `${process.env.SHOT}-form-${w}`, { full: true });
  if (process.env.CREATE) {
    await page.getByRole('button', { name: 'Create project' }).click();
    await page.waitForTimeout(4000); await h.quiet(page);
    await h.shot(page, `${process.env.SHOT}-after-${w}`, { full: true });
    await h.dump();
  }
}
