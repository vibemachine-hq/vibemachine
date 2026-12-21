// Integrations › AI › Add an account: dump, optionally API key flow with KEY.
export async function run({ page, h, view }) {
  const w = view === 'desktop' ? 1280 : 390;
  await h.go(page, '/integrations/ai');
  await page.waitForTimeout(800);
  await page.getByRole('button', { name: 'Account', exact: true }).click();
  await h.quiet(page);
  if (process.env.STEPS) for (const s of process.env.STEPS.split('|')) {
    const [kind, a, b] = s.split('=');
    if (kind === 'click') await page.getByText(a, { exact: true }).first().click();
    if (kind === 'btn') await page.getByRole('button', { name: a, exact: true }).first().click();
    if (kind === 'ph') await page.getByPlaceholder(a).first().fill(b);
    if (kind === 'fill') await page.getByLabel(a).first().fill(b);
    if (kind === 'shot') await h.shot(page, `${a}-${w}`, { full: true });
    if (kind === 'wait') await page.waitForTimeout(Number(a));
    await h.quiet(page);
  }
  console.log(await h.text(page, '[role=dialog]'));
  console.log((await page.$$eval('[role=dialog] input,[role=dialog] button,[role=dialog] select', (els) => els.map((e) => `${e.tagName} [${e.getAttribute('aria-label') ?? ''}] ${e.getAttribute('placeholder') ?? ''} «${e.textContent?.trim().slice(0, 40)}»`))).join('\n'));
}
