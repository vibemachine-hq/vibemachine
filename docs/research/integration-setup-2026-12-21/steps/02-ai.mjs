export async function run({ page, h }) {
  await h.go(page, '/');
  await page.getByRole('button', { name: 'Add an AI account' }).click();
  await h.quiet(page);
  await h.dump();
  await h.shot(page, 'w02-account-dialog-1280', { full: true });
}
