const YAML = `name: deploy-staging
steps:
  - name: deploy
    target: {ssh: {host: vibem-test-sshd-0htvagcr, port: 2222, user: vibem, password_secret: DEPLOY_PW}}
    run: 'echo deployed'
`;
export async function run({ page, h, view }) {
  const w = view === 'desktop' ? 1280 : 390;
  await h.go(page, '/projects/sshproj/pipelines');
  await page.getByRole('button', { name: 'New pipeline' }).click();
  await h.quiet(page);
  await page.getByText('YAML', { exact: true }).first().click();
  await h.quiet(page);
  const ta = page.locator('textarea').first();
  await ta.fill(YAML);
  await h.quiet(page);
  await h.shot(page, `p1-pipeline-ssh-form-${w}`, { full: true });
  if (process.env.ADD) {
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    await page.waitForTimeout(2500); await h.quiet(page);
    await h.shot(page, `p1-pipeline-ssh-created-${w}`, { full: true });
    console.log('URL', page.url());
    console.log(await h.text(page, 'main'));
  }
}
