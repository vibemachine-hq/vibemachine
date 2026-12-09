/**
 * Usage › Accounts, the at-limit band (VM-1262): the red band of an account's history marks only the limited periods
 * inside the plot — a two-slot history whose last slot is limited (the case the UI audit found) draws one band over
 * the right half of the chart, never past the chart, the account card or the Accounts card. The seeded master samples
 * once at start (one slot), so the test rewrites the history of the `/usage/accounts` answer. Light and dark at 1280,
 * 1440 and 1920 px (desktop project) and 390 px (phone project).
 */
import { expect, quiet, test, type Page, type TestInfo } from './fixtures.js';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const SHOTS = process.env.VIBEM_E2E_SHOTS ?? '/var/tmp/VibeMachine-shots/e2e';
const base = () => process.env.VIBEM_E2E_BASE!;

async function shot(page: Page, info: TestInfo, name: string): Promise<void> {
  await quiet(page);
  const dir = join(SHOTS, info.project.name);
  mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: join(dir, `${name}.png`), fullPage: false });
}

type Box = { x: number; y: number; width: number; height: number };
const inside = (inner: Box, outer: Box) =>
  inner.x >= outer.x - 1 &&
  inner.y >= outer.y - 1 &&
  inner.x + inner.width <= outer.x + outer.width + 1 &&
  inner.y + inner.height <= outer.y + outer.height + 1;

test(
  'usage accounts: the at-limit band stays inside the chart and the cards (VM-1262)',
  { tag: '@both' },
  async ({ page }, info) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const hour = 3_600_000;
    const slot = Math.floor(Date.now() / hour) * hour;
    await page.route(/\/api\/v1\/usage\/accounts(\?|$)/, async (route) => {
      const res = await route.fetch();
      const body = (await res.json()) as { accounts: { history: unknown[]; limited_min: number }[] };
      for (const a of body.accounts) {
        a.history = [
          { at: new Date(slot - hour).toISOString(), five_hour: 0.4, weekly: 0.6, limited_min: 0 },
          { at: new Date(slot).toISOString(), five_hour: 1, weekly: 0.7, limited_min: 25 },
        ];
        a.limited_min = 25;
      }
      await route.fulfill({ response: res, json: body });
    });
    const widths = info.project.name === 'phone' ? [390] : [1280, 1440, 1920];
    for (const theme of ['light', 'dark'] as const) {
      await page.goto(`${base()}/`);
      await page.evaluate((t) => localStorage.setItem('vm-theme', t), theme);
      for (const width of widths) {
        if (info.project.name !== 'phone') await page.setViewportSize({ width, height: 900 });
        await page.goto(`${base()}/usage`);
        const accounts = page.getByTestId('usage-account');
        await expect(accounts.first()).toBeVisible();
        // The Accounts card: the accounts grid's parent.
        const card = accounts.first().locator('xpath=../..');
        const n = await accounts.count();
        expect(n).toBeGreaterThan(0);
        for (let i = 0; i < n; i++) {
          const account = accounts.nth(i);
          await account.scrollIntoViewIfNeeded();
          const svg = account.locator('svg[role="img"]');
          const bands = svg.locator('rect[data-limited]');
          // One band, over the right half of the plot only.
          await expect(bands).toHaveCount(1);
          const [b, s, a] = await Promise.all([bands.boundingBox(), svg.boundingBox(), account.boundingBox()]);
          expect(inside(b!, s!), `band inside the chart at ${width}px ${theme}`).toBe(true);
          expect(inside(b!, a!), `band inside the account card at ${width}px ${theme}`).toBe(true);
          expect(Math.abs(b!.x - (s!.x + s!.width / 2))).toBeLessThan(2);
          expect(Math.abs(b!.x + b!.width - (s!.x + s!.width))).toBeLessThan(2);
        }
        const outer = await card.boundingBox();
        for (const b of await page.locator('rect[data-limited]').all()) {
          expect(inside((await b.boundingBox())!, outer!), `band inside the Accounts card at ${width}px`).toBe(true);
        }
        await accounts.first().scrollIntoViewIfNeeded();
        await shot(page, info, `vm1262-usage-band-${width}-${theme}`);
      }
    }
    expect(errors).toEqual([]);
  },
);
