/**
 * The e2e fixtures themselves (VM-626, VM-1377): a route handler's `route.fetch()` and `page.request` calls survive a reset
 * connection; quiet() names what keeps a page busy (VM-756).
 */
import { createServer, type Server } from 'node:http';
import { freeTestPort } from '../packages/master/test/ports.js';
import { expect, quiet, test } from './fixtures.js';

test('fixtures: route.fetch in a page.route handler and page.request calls retry a reset connection (VM-626, VM-1377)', async ({
  page,
}, info) => {
  test.skip(info.project.name !== 'desktop', 'fixture behaviour, not a screen: once is enough');
  // A server that resets the first connection of every path, the way a keep-alive socket closed under load does.
  const seen = new Set<string>();
  const server: Server = createServer((req, res) => {
    if (!seen.has(req.url!)) {
      seen.add(req.url!);
      req.socket.destroy();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/plain' }).end(`real ${req.url}`);
  });
  const port = await freeTestPort();
  await new Promise<void>((done) => server.listen(port, '127.0.0.1', done));
  try {
    const origin = `http://127.0.0.1:${port}`;
    await page.route(`${origin}/**`, async (r) => {
      const res = await r.fetch();
      await r.fulfill({ response: res, body: `${await res.text()} (changed)` });
    });
    await page.goto(`${origin}/a`);
    await expect(page.locator('body')).toHaveText('real /a (changed)');
    // A spec's own options still apply: without retries the reset reaches the handler.
    await page.unroute(`${origin}/**`);
    let failed = '';
    await page.route(`${origin}/**`, async (r) => {
      try {
        await r.fetch({ maxRetries: 0 });
      } catch (err) {
        failed = String(err);
      }
      await r.fulfill({ body: 'fallback' });
    });
    await page.goto(`${origin}/b`);
    await expect(page.locator('body')).toHaveText('fallback');
    expect(failed).toMatch(/ECONNRESET|socket hang up/);
    // Reads through page.request (the specs' api() helper) retry too.
    const read = await page.request.get(`${origin}/c`);
    expect(await read.text()).toBe('real /c');
    // So do writes (VM-1377): the reset socket never delivered the request, the retry is its only delivery.
    const write = await page.request.post(`${origin}/d`, { data: { a: 1 } });
    expect(await write.text()).toBe('real /d');
  } finally {
    await new Promise((done) => server.close(done));
  }
});

test('fixtures: quiet() that gives up names the request still in flight (VM-756)', async ({ page }, info) => {
  test.skip(info.project.name !== 'desktop', 'fixture behaviour, not a screen: once is enough');
  // A server that never answers /hang.
  const server: Server = createServer((req, res) => {
    if (req.url === '/hang') return;
    res.writeHead(200, { 'content-type': 'text/html' }).end('<p>page</p>');
  });
  const port = await freeTestPort();
  await new Promise<void>((done) => server.listen(port, '127.0.0.1', done));
  try {
    const origin = `http://127.0.0.1:${port}`;
    await page.goto(`${origin}/`);
    await page.evaluate(() => void fetch('/hang', { method: 'POST' }));
    const err = await quiet(page, 1_000).then(
      () => null,
      (e: unknown) => String(e),
    );
    expect(err).toMatch(/page never got quiet/);
    expect(err).toMatch(new RegExp(`fetch POST ${origin}/hang|fetch POST /hang`));
  } finally {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
});
