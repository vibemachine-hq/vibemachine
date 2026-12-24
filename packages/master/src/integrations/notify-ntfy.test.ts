// A publish to an ntfy server behind a redirect (http → https, a login portal) is a failed send (VM-2399): followed,
// fetch turns the POST of a 301/302/303 into a GET without the message and the web page's 200 counted as delivered.
import { createServer, type Server } from 'node:http';
import type { IntegrationConfig, NotificationMessage } from '@vibem/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { listenOnTestPort } from '../../test/ports.js';
import { NtfyIntegrationAdapter } from './notify-ntfy.js';

let server: Server | undefined;
afterEach(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())));

/** `/` answers a POST with `status` (a redirect to `location`); every other request gets ntfy's web page. */
async function start(status: number, location = '/web') {
  const published: string[] = [];
  const port = await listenOnTestPort((p) => {
    server = createServer((req, res) => {
      res.setHeader('connection', 'close'); // no kept socket between tests on the same port
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        if (req.method === 'POST' && req.url === '/' && status !== 200) {
          res.writeHead(status, { location }).end();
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
  const message = { key: 'k', title: 'Question', body: 'Which one?', urgency: 'high' } as NotificationMessage;
  return { published, send: () => new NtfyIntegrationAdapter().facets.notify(cfg).send(message) };
}

describe('ntfy publish and redirects (VM-2399)', () => {
  it.each([301, 302, 308])('a %i is a failed send that names the new address', async (status) => {
    const w = await start(status, 'https://ntfy.example.com/login?next=secret');
    await expect(w.send()).rejects.toThrow(
      `ntfy answered ${status}: it redirects to https://ntfy.example.com/login; set the server's final address as the URL`,
    );
    expect(w.published).toEqual([]);
  });

  it('a redirect on the same server is not followed either', async () => {
    const w = await start(302);
    await expect(w.send()).rejects.toThrow(/redirects to http:\/\/127\.0\.0\.1:\d+\/web;/);
    expect(w.published).toEqual([]);
  });

  it('without a redirect the message arrives', async () => {
    const w = await start(200);
    await expect(w.send()).resolves.toEqual({ delivered: 1, failed: 0 });
    expect(w.published).toHaveLength(1);
  });
});

it('a topic ntfy does not take is refused with a sentence, not the pattern (VM-2630)', () => {
  const parse = (topic: string) => new NtfyIntegrationAdapter().settingsSchema.safeParse({ topic });
  expect(parse('good_topic-1').success).toBe(true);
  for (const bad of ['my topic!', 'x'.repeat(65)]) {
    expect(parse(bad).error?.issues.map((i) => i.message)).toEqual([
      'Only letters, digits, - and _ are allowed, at most 64 characters',
    ]);
  }
});
