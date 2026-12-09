/**
 * Task VM-932: Discuss on every card opens the conversation with the card's controller beside the list (a full-screen
 * sheet on phones) without leaving the inbox: the pinned card, the thread (the controller replies with `vibem inbox
 * say`), the owner's composer. The controller's suggested answer (`POST /inbox/:id/suggestion`) shows on the card and
 * in the panel; Ignore clears it, Apply answers the item with one click (undo window included). At 1280 px and
 * 390 px (projects desktop/phone). The discuss request itself is stubbed: a real one would start a controller session
 * in the shared seeded master.
 */
import { expect, loadMs, quiet, test, type Page, type TestInfo } from './fixtures.js';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const SHOTS = process.env.VIBEM_E2E_SHOTS ?? '/var/tmp/VibeMachine-shots/e2e';
const base = () => process.env.VIBEM_E2E_BASE!;

async function shot(page: Page, info: TestInfo, name: string): Promise<void> {
  await quiet(page);
  const overflow = await page.evaluate(() => {
    const els = [document.documentElement, document.getElementById('main')].filter(Boolean) as HTMLElement[];
    return els.some((e) => e.scrollWidth > e.clientWidth + 1);
  });
  expect(overflow, `${name}: horizontal scrolling`).toBe(false);
  const text = await page.locator('body').innerText();
  expect(text, `${name}: raw placeholder`).not.toMatch(/\bundefined\b|\bNaN\b|\[object Object\]/);
  const dir = join(SHOTS, info.project.name);
  mkdirSync(dir, { recursive: true });
  const was = await page.evaluate(() => document.documentElement.className);
  for (const theme of ['dark', 'light'] as const) {
    await page.evaluate((t) => {
      document.documentElement.classList.remove('vm-dark', 'vm-light');
      document.documentElement.classList.add(`vm-${t}`);
    }, theme);
    await quiet(page);
    await page.screenshot({ path: join(dir, `${name}-${theme}.png`) });
  }
  await page.evaluate((c) => (document.documentElement.className = c), was);
}

type Item = {
  id: string;
  status: string;
  answer: { option: string | null; text: string | null } | null;
  suggestion?: { option: string | null; text: string | null } | null;
};

async function post<T>(page: Page, path: string, data?: object, token?: string): Promise<T> {
  const res = await page.request.post(`${base()}/api/v1${path}`, {
    ...(data ? { data } : {}),
    ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
  });
  expect(res.ok(), `POST ${path}: ${res.status()} ${await res.text()}`).toBe(true);
  return (await res.json()) as T;
}
async function get(page: Page, id: string): Promise<Item> {
  return (await (await page.request.get(`${base()}/api/v1/inbox/${id}`)).json()) as Item;
}

test(
  'inbox: Discuss opens the controller chat beside the list; its suggestion is applied with one click (VM-932)',
  { tag: '@both' },
  async ({ page }, info) => {
    test.setTimeout(180_000);
    const desktop = info.project.name !== 'phone';
    const problems: string[] = [];
    page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
    page.on('response', (r) => {
      if (r.status() >= 400 && r.url().includes('/api/v1/inbox')) problems.push(`HTTP ${r.status()} ${r.url()}`);
    });
    const tag = info.project.name;
    const project = await post<{ id: string; slug: string; name: string }>(page, '/projects', {
      name: `Discuss shop ${tag}`,
    });
    const ctl = (
      await post<{ secret: string }>(page, '/tokens', { scope: `controller:${project.id}`, name: `vm932 ${tag}` })
    ).secret;
    const q = await post<Item>(page, '/inbox', {
      project_id: project.id,
      type: 'question',
      title: `Which webhook signing secret should checkout use in prod? (${tag})`,
      options: [
        { key: 'a', label: 'Vault secret per environment' },
        { key: 'b', label: 'One shared secret for all environments' },
      ],
      default: 'a',
    });
    const other = await post<Item>(page, '/inbox', {
      project_id: project.id,
      type: 'question',
      title: `Retry failed deliveries with backoff? (${tag})`,
      options: [
        { key: 'a', label: 'Exponential backoff' },
        { key: 'b', label: 'Fixed retry' },
      ],
    });
    let discussed = 0;
    await page.route('**/api/v1/inbox/*/discuss', async (r) => {
      discussed++;
      await r.fulfill({ json: { ok: true, run_id: null } });
    });

    await page.goto(`${base()}/inbox?project=${project.id}`);
    const card = page.locator('article').filter({ hasText: 'Which webhook signing secret' });
    await card.getByRole('button', { name: 'Discuss this card' }).click();
    const panel = page.getByTestId('discuss-panel');
    await expect(panel).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/inbox\\?.*discuss=${q.id}`));
    await expect.poll(() => discussed).toBe(1);
    await expect(panel).toContainText(`${project.name} controller`);
    await expect(panel.getByTestId('pinned-card')).toContainText('Which webhook signing secret');
    await expect(panel.getByRole('link', { name: `Open the ${project.name} controller tab` })).toHaveAttribute(
      'href',
      `/projects/${project.slug}/controller`,
    );

    // The owner asks; the controller replies in the thread and suggests an answer.
    const composer = panel.getByRole('textbox', { name: 'Message to the controller' });
    await composer.fill('Why not one shared secret? Rotating one value is simpler.');
    await composer.press('Enter');
    await expect(panel.getByTestId('thread-you')).toContainText('Why not one shared secret?');
    await expect(composer).toHaveValue('');
    await post(page, `/inbox/${q.id}/messages`, { text: 'A leaked dev key would also verify prod events.' }, ctl);
    await post(page, `/inbox/${q.id}/suggestion`, { option: 'a', text: 'Name them STRIPE_WH_<ENV>' }, ctl);
    await expect(panel.getByTestId('thread-controller')).toContainText('A leaked dev key', { timeout: loadMs(20_000) });
    const suggested = panel.getByTestId('suggested-answer');
    await expect(suggested).toContainText('Vault secret per environment', { timeout: loadMs(20_000) });
    await expect(suggested).toContainText('With the note: “Name them STRIPE_WH_<ENV>”');
    await shot(page, info, 'vm932-discuss-panel');

    // Ignore clears it.
    await suggested.getByRole('button', { name: 'Ignore' }).click();
    await expect(suggested).toHaveCount(0);
    await expect.poll(async () => (await get(page, q.id)).suggestion ?? null).toBeNull();

    // Close; a new suggestion shows on the card, Apply answers it.
    await panel.getByRole('button', { name: 'Close the discussion' }).click();
    await expect(panel).toHaveCount(0);
    await post(page, `/inbox/${q.id}/suggestion`, { option: 'a', text: 'Name them STRIPE_WH_<ENV>' }, ctl);
    await page.reload();
    const strip = card.getByTestId('suggestion-strip');
    await expect(strip).toContainText(`${project.name} controller suggests A`);
    await expect(strip).toContainText('“Name them STRIPE_WH_<ENV>”');
    await shot(page, info, 'vm932-suggestion-strip');
    await strip.getByRole('button', { name: 'Apply A' }).click();
    await expect(
      page.getByTestId('answered-row').filter({ hasText: 'A · Vault secret per environment' }),
    ).toBeVisible();
    await expect
      .poll(async () => (await get(page, q.id)).answer, { timeout: loadMs(20_000) })
      .toMatchObject({ option: 'a', text: 'Name them STRIPE_WH_<ENV>' });

    const otherCard = page.locator('article').filter({ hasText: 'Retry failed deliveries' });
    if (desktop) {
      // `c` on the focused card opens it; Esc closes.
      await otherCard.locator('[data-row-link]').first().focus();
      await page.keyboard.press('c');
      await expect(panel).toBeVisible();
      await expect(panel.getByTestId('pinned-card')).toContainText('Retry failed deliveries');
      await page.keyboard.press('Escape');
      await expect(panel).toHaveCount(0);
    } else {
      // Phone: a full-screen sheet.
      await otherCard.getByRole('button', { name: 'Discuss this card' }).click();
      await expect(panel).toBeVisible();
      const box = (await panel.boundingBox())!;
      expect(box.width).toBeGreaterThanOrEqual(page.viewportSize()!.width - 1);
      await shot(page, info, 'vm932-discuss-sheet');
      await panel.getByRole('button', { name: 'Close the discussion' }).click();
      await expect(panel).toHaveCount(0);
    }
    expect((await get(page, other.id)).status).toBe('open');
    expect(problems).toEqual([]);
  },
);
