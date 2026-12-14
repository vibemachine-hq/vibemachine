/**
 * PWA on a secure origin (task VM-32, M6 acceptance): the seeded master is served on 127.0.0.1, which browsers treat
 * as a secure context, so the service worker registers and Chromium's own installability check runs, as on an HTTPS
 * install. A push message is delivered into the real service worker through DevTools (headless Chromium has no push
 * service): the notification it shows carries the master's payload and deep-links to the inbox item. What stays for
 * the owner's devices: a real push service (FCM / Mozilla / Apple) delivering to a phone and the install itself.
 */
import { expect, loadMs, test, type Page } from './fixtures.js';

const base = () => process.env.VIBEM_E2E_BASE!;

async function controlled(page: Page): Promise<void> {
  await page.goto(`${base()}/`);
  await page.waitForLoadState('load');
  expect(await page.evaluate(() => window.isSecureContext && 'serviceWorker' in navigator)).toBe(true);
  await page.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: loadMs(15_000) });
}

/**
 * The headless shell has no notification platform (permission is always denied), so a shim stands in for the
 * browser's notification UI: prepended to the served sw.js, it records `showNotification` calls on a BroadcastChannel
 * and, asked by the page, fires the worker's own `notificationclick` listener the way a tap on the notification (or on
 * one of its buttons) would, with the window focus that tap allows. Everything else is the shipped sw.js.
 */
const SHIM = `
const __vm = new BroadcastChannel('vm32');
const __click = [];
const __add = self.addEventListener.bind(self);
self.addEventListener = (type, fn, o) => (type === 'notificationclick' ? __click.push(fn) : __add(type, fn, o));
// focus() needs the user activation a real notification tap grants; a simulated click has none.
WindowClient.prototype.focus = async function () { return this; };
ServiceWorkerRegistration.prototype.showNotification = async function (title, options) {
  __vm.postMessage({ kind: 'shown', title, options });
};
__vm.onmessage = async (m) => {
  if (m.data.kind !== 'click') return;
  const n = m.data.notification;
  const waits = [];
  const event = { action: m.data.action || '', notification: { ...n, close() {} }, waitUntil: (p) => waits.push(p) };
  for (const fn of __click) fn(event);
  try { await Promise.all(waits); __vm.postMessage({ kind: 'clicked' }); }
  catch (e) { __vm.postMessage({ kind: 'clicked', error: String(e) }); }
};
`;

type Shown = {
  title: string;
  options: {
    body: string;
    tag: string;
    requireInteraction: boolean;
    data: { url: string; actions: { action: string; url: string }[] };
    actions?: { action: string; title: string }[];
  };
};

test('pwa: install and push', async ({ page, browser }) => {
  await test.step('PWA: installable on a secure origin — manifest without errors, no installability errors (VM-32)', async () => {
    // A context of its own: the push step below needs its shimmed sw.js to be the first one registered.
    const ctx = await browser.newContext({ storageState: process.env.VIBEM_E2E_STATE! });
    try {
      const p = await ctx.newPage();
      await controlled(p);
      const cdp = await ctx.newCDPSession(p);
      const manifest = (await cdp.send('Page.getAppManifest')) as {
        url: string;
        errors: { message: string; critical: number }[];
        parsed?: { name?: string; display?: string; start_url?: string };
      };
      expect(manifest.url).toBe(`${base()}/manifest.webmanifest`);
      expect(manifest.errors).toEqual([]);
      // Chromium reports why it would not offer "Install app"; none on our origin (SW with fetch handler, icons, etc.).
      await expect
        .poll(async () =>
          ((await cdp.send('Page.getInstallabilityErrors')).installabilityErrors ?? []).map((e) => e.errorId),
        )
        .toEqual([]);
    } finally {
      await ctx.close();
    }
  });

  await test.step('PWA: a push of an urgent inbox item shows a notification that deep-links to the item; a button answers (VM-32)', async () => {
    const items = (await (await page.request.get(`${base()}/api/v1/inbox?status=open&limit=1`)).json()) as {
      items: { id: string; title: string }[];
    };
    const item = items.items[0]!;
    expect(item, 'the seeded master has an open inbox item').toBeTruthy();

    const ctx = page.context();
    await ctx.route(/\/sw\.js$/, async (route) => {
      const res = await route.fetch();
      await route.fulfill({ response: res, body: SHIM + (await res.text()) });
    });
    const answered: string[] = [];
    await ctx.route(/\/api\/v1\/push-test-answer\/.*/, async (route) => {
      answered.push(route.request().method());
      await route.fulfill({ json: { message: 'Answered: Yes' } });
    });
    await page.addInitScript(() => {
      const w = window as unknown as { __vm: unknown[] };
      w.__vm = [];
      new BroadcastChannel('vm32').onmessage = (m) => {
        // The page's own click requests come back on this channel too.
        if (m.data.kind !== 'click') w.__vm.push(m.data);
      };
    });

    const cdp = await ctx.newCDPSession(page);
    const registrations: { registrationId: string; scopeURL: string; isDeleted: boolean }[] = [];
    cdp.on('ServiceWorker.workerRegistrationUpdated', (e) => registrations.push(...e.registrations));
    await cdp.send('ServiceWorker.enable');
    await controlled(page);
    const live = () => registrations.find((r) => r.scopeURL === `${base()}/` && !r.isDeleted);
    await expect.poll(live).toBeTruthy();
    const messages = () => page.evaluate(() => (window as unknown as { __vm: { kind: string }[] }).__vm);

    // The payload as PushService builds it for an urgent inbox item (packages/master/src/push/service.ts).
    const payload = {
      title: 'Urgent: needs you',
      body: item.title,
      url: `/inbox?item=${item.id}`,
      tag: `inbox:${item.id}`,
      urgency: 'high',
      actions: [{ action: 'a0', title: 'Yes', url: '/api/v1/push-test-answer/a0' }],
    };
    await cdp.send('ServiceWorker.deliverPushMessage', {
      origin: base(),
      registrationId: live()!.registrationId,
      data: JSON.stringify(payload),
    });
    await expect.poll(async () => (await messages()).length, { timeout: loadMs(10_000) }).toBe(1);
    const n = (await messages())[0] as unknown as Shown;
    expect(n.title).toBe(payload.title);
    expect(n.options).toMatchObject({
      body: item.title,
      tag: payload.tag,
      requireInteraction: true,
      data: { url: payload.url },
    });
    expect(n.options.actions).toEqual([{ action: 'a0', title: 'Yes' }]);
    const notification = { title: n.title, tag: n.options.tag, data: n.options.data };

    // A button: the worker POSTs the answer link once and replaces the notification with the result.
    await page.evaluate(
      (x) => new BroadcastChannel('vm32').postMessage({ kind: 'click', action: 'a0', notification: x }),
      notification,
    );
    await expect.poll(async () => (await messages()).length).toBe(3);
    const [, again, clicked] = (await messages()) as unknown as [Shown, Shown, { kind: string; error?: string }];
    expect(clicked).toEqual({ kind: 'clicked' });
    expect(answered).toEqual(['POST']);
    expect(again.options).toMatchObject({ body: 'Answered: Yes', tag: payload.tag, data: { url: payload.url } });

    // A tap on the notification: the open window navigates to the item.
    await Promise.all([
      page.waitForURL((u) => u.searchParams.get('item') === item.id),
      page.evaluate((x) => new BroadcastChannel('vm32').postMessage({ kind: 'click', notification: x }), notification),
    ]);
    expect(new URL(page.url()).pathname).toBe('/inbox');
    await expect(page.getByText(item.title).locator('visible=true').first()).toBeVisible();
  });
});
