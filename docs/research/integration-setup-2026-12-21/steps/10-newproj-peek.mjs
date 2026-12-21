export async function run({ page, h }) {
  await h.go(page, '/projects');
  await page.getByRole('button', { name: 'New', exact: true }).click();
  await page.getByText('repos, backlog, autonomous loop').click();
  await h.quiet(page);
  await h.dump();
  await h.shot(page, 'peek-newproj', { full: true });
}
