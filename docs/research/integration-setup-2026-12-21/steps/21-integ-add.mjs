// Integrations › TAB › Add: PROVIDER (select label), NAME, URL, TOKEN, OWNER; SHOT; ADD=1 saves.
export async function run({ page, h, view }) {
  const w = view === 'desktop' ? 1280 : 390;
  await h.go(page, `/integrations/${process.env.TAB}`);
  await page.getByRole('button', { name: /^Add/ }).first().click();
  await h.quiet(page);
  const dlg = page.locator('[role=dialog]');
  if (process.env.PROVIDER) await dlg.locator('select').first().selectOption({ label: process.env.PROVIDER });
  await h.quiet(page);
  const inputs = dlg.locator('input[type=text], input:not([type])');
  await inputs.first().fill(process.env.NAME);
  if (process.env.URL) await dlg.getByPlaceholder(/^https?:\/\//).first().fill(process.env.URL);
  if (process.env.SIGNIN) { await dlg.getByText(process.env.SIGNIN, { exact: true }).first().click(); await h.quiet(page); }
  if (process.env.TOKEN) await dlg.locator('input[aria-label$="value"]').first().fill(process.env.TOKEN);
  if (process.env.OWNER) await dlg.getByPlaceholder('my-org').first().fill(process.env.OWNER);
  if (process.env.EVENTS) await dlg.getByText(process.env.EVENTS, { exact: true }).first().click();
  for (const [k, v] of Object.entries(process.env).filter(([k]) => k.startsWith('FIELD_'))) await dlg.getByLabel(k.slice(6).replace(/_/g, ' '), { exact: false }).first().fill(v);
  await h.quiet(page);
  await h.shot(page, `${process.env.SHOT}-form-${w}`, { full: true });
  if (process.env.ADD) {
    await dlg.getByRole('button', { name: 'Add', exact: true }).click();
    await page.waitForTimeout(6000); await h.quiet(page);
    await h.shot(page, `${process.env.SHOT}-after-${w}`, { full: true });
    console.log(await h.text(page, 'main'));
  }
}
