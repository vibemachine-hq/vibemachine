// VM-2222: a publish to an ntfy server behind a redirect (http → https, a login portal) is followed: fetch turns the
// POST of a 301/302/303 into a GET without the message, the web page answers 200, and the notification counts as
// delivered. Expected: SPEC §17.44.3 health of deliveries ("a failed send counts"), and `redirect: 'error'` as the
// adapter's own Test and every other channel do (notify-webhook.ts: "Redirects are not followed").
import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import type { IntegrationConfig, NotificationMessage } from '../../../../packages/shared/src/index.js';
import { NtfyIntegrationAdapter } from '../../../../packages/master/src/integrations/notify-ntfy.js';
import { listenOnTestPort } from '../../../../packages/master/test/ports.js';

let server: Server | undefined;
afterEach(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())));

/** `/`: redirects a POST to `/web` as a proxy does that forces https; `/web` is ntfy's web page (GET only). */
async function start(status: number) {
  const published: string[] = [];
  const port = await listenOnTestPort((p) => {
    server = createServer((req, res) => {
      res.setHeader('connection', 'close'); // no kept socket between tests on the same port
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        if (req.method === 'POST' && req.url === '/' && status !== 200) {
          res.writeHead(status, { location: '/web' }).end();
          return;
        }
        if (req.method === 'POST') published.push(body);
        res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html>ntfy');
      });
    });
    return new Promise<void>((resolve, reject) => {
      server!.once('error', reject);
      server!.listen(p, '127.0.0.1', resolve);
    });
  });
  const cfg = {
    id: 'ntfy',
    name: 'ntfy',
    provider: 'ntfy',
    kinds: ['notify'],
    url: `http://127.0.0.1:${port}`,
    settings: { topic: 'alerts' },
    auth: { method: 'none', username: null, secret: null, extra: {} },
  } as IntegrationConfig;
  return { published, cfg };
}

const message = { key: 'k', title: 'Question', body: 'Which one?', urgency: 'high' } as NotificationMessage;
const send = (cfg: IntegrationConfig) =>
  new NtfyIntegrationAdapter().facets.notify(cfg).send(message).then(
    (r) => `delivered ${r.delivered}`,
    () => 'failed',
  );

describe('ntfy publish and redirects', () => {
  for (const status of [301, 302]) {
    it(`a ${status} that drops the message is a failed send, not a delivered one`, async () => {
      const { cfg, published } = await start(status);
      expect({ result: await send(cfg), published: published.length }).toEqual({ result: 'failed', published: 0 });
    });
  }
  it('control: without a redirect the message arrives', async () => {
    const { cfg, published } = await start(200);
    expect({ result: await send(cfg), published: published.length }).toEqual({ result: 'delivered 1', published: 1 });
  });
});
