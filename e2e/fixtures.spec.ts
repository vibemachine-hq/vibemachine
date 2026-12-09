/**
 * The e2e fixtures themselves (VM-626, VM-1377): a route handler's `route.fetch()` and `page.request` calls survive a reset
 * connection; quiet() names what keeps a page busy (VM-756); the seeded master's login retries a dropped connection
 * (VM-1378).
 */
import { createServer, type Server } from 'node:http';
import { expect, loginOwner, masterHealthy, quiet, reservePort, test } from './fixtures.js';

/**
 * Listens on a test port claimed like a seeded master's (VM-1378): a plain free-port check let these servers take a
 * port another worker's master was about to bind, answer its health check and drop its login.
 */
async function listenReserved(server: Server): Promise<number> {
  const { port, release } = await reservePort();
  server.once('close', release);
  await new Promise<void>((done, fail) => {
    server.once('error', fail);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', fail);
      done();
    });
  }).catch((err: unknown) => {
    release();
    throw err;
  });
  return port;
}

test(
  'fixtures: route.fetch in a page.route handler and page.request calls retry a reset connection (VM-626, VM-1377)',
  { tag: '@both' },
  async ({ page }, info) => {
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
    const port = await listenReserved(server);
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
  },
);

test(
  'fixtures: quiet() that gives up names the request still in flight (VM-756)',
  { tag: '@both' },
  async ({ page }, info) => {
    test.skip(info.project.name !== 'desktop', 'fixture behaviour, not a screen: once is enough');
    // A server that never answers /hang.
    const server: Server = createServer((req, res) => {
      if (req.url === '/hang') return;
      res.writeHead(200, { 'content-type': 'text/html' }).end('<p>page</p>');
    });
    const port = await listenReserved(server);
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
  },
);

test(
  'fixtures: the seeded master login retries a dropped connection, never an answer (VM-1378)',
  { tag: '@both' },
  // eslint-disable-next-line no-empty-pattern -- no page: this test needs no seeded master
  async ({}, info) => {
    test.skip(info.project.name !== 'desktop', 'fixture behaviour, not a screen: once is enough');
    // A master stand-in that closes the first two login connections before answering, like the flake.
    let drops = 2;
    let logins = 0;
    const server: Server = createServer((req, res) => {
      logins++;
      if (drops > 0) {
        drops--;
        req.socket.destroy();
        return;
      }
      res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"bad_password"}');
    });
    const port = await listenReserved(server);
    try {
      const base = `http://127.0.0.1:${port}`;
      const res = await loginOwner(base, 'pw');
      // The answer after two drops comes back as it is: a 401 is not retried.
      expect(res.status).toBe(401);
      expect(logins).toBe(3);
      // Out of attempts: the error names the socket error and the master's stderr.
      drops = 5;
      logins = 0;
      const err = await loginOwner(base, 'pw', { exited: () => false, stderr: () => 'boom on stderr' }, 2).then(
        () => '',
        (e: unknown) => String(e),
      );
      expect(logins).toBe(2);
      expect(err).toMatch(/failed \(2 attempts\).*fetch failed/s);
      expect(err).toMatch(/master stderr: boom on stderr/);
      // A master that exited is not retried.
      logins = 0;
      const gone = await loginOwner(base, 'pw', { exited: () => true, stderr: () => 'crashed' }).then(
        () => '',
        (e: unknown) => String(e),
      );
      expect(logins).toBe(1);
      expect(gone).toMatch(/master exited.*crashed/s);
    } finally {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    }
  },
);

test(
  'fixtures: a seeded master counts as up only on a master health answer (VM-1378)',
  { tag: '@both' },
  // eslint-disable-next-line no-empty-pattern -- no page: this test needs no seeded master
  async ({}, info) => {
    test.skip(info.project.name !== 'desktop', 'fixture behaviour, not a screen: once is enough');
    // Another test's server on the port answers 200 to anything: that is not a master.
    let body = 'real /api/v1/health';
    const server: Server = createServer((_req, res) => res.writeHead(200).end(body));
    const port = await listenReserved(server);
    try {
      const base = `http://127.0.0.1:${port}`;
      expect(await masterHealthy(base)).toBe(false);
      body = '{"status":"ok"}';
      expect(await masterHealthy(base)).toBe(false);
      body = '{"status":"ok","role":"master","uptime_s":0}';
      expect(await masterHealthy(base)).toBe(true);
    } finally {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    }
  },
);
