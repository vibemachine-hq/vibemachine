// Project PROJ › Repos › Add repo: NAME, URL, CRED (paste); SHOT; ADD=1 saves.
export async function run({ page, h, view }) {
  const w = view === 'desktop' ? 1280 : 390;
  await h.go(page, `/projects/${process.env.PROJ}/repos`);
  await page.getByRole('button', { name: 'Add repo' }).click();
  await h.quiet(page);
  const dlg = page.locator('[role=dialog]');
  if (process.env.DUMP) console.log((await dlg.locator('input,select,button,textarea').evaluateAll((els) => els.map((e) => `${e.tagName} [${e.getAttribute('aria-label') ?? ''}] ${e.getAttribute('placeholder') ?? ''} «${e.textContent?.trim().slice(0, 40)}»`))).join('\n'));
  await dlg.locator('input').first().fill(process.env.NAME);
  await dlg.getByLabel('Remote').fill(process.env.URL);
  if (process.env.MERGE) await dlg.getByLabel('Merge target').fill(process.env.MERGE);
  if (process.env.CRED) await dlg.getByLabel('Credential value').fill(process.env.CRED);
  await h.quiet(page);
  await h.shot(page, `${process.env.SHOT}-form-${w}`, { full: true });
  if (process.env.ADD) {
    await dlg.getByRole('button', { name: /^(Add|Save)/ }).last().click();
    await page.waitForTimeout(6000); await h.quiet(page);
    await h.shot(page, `${process.env.SHOT}-after-${w}`, { full: true });
    console.log(await h.text(page, 'main'));
  }
}
