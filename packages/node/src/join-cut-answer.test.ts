// VM-2486 (found by bug hunt VM-2222): the connection breaks in the middle of the master's answer (it restarts, a VPN
// drops). masterHttps() never settled, so `vibem-node join` ended with Node's "unsettled top-level await"; over http the
// join went on with an empty answer. Expected: an error that names the lost connection (joinFailureText, `reset`) and
// says that the join token is probably used up.
import { createHash, X509Certificate } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:https';
import { afterEach, expect, it } from 'vitest';
import { createCa, issueCert } from '../../master/src/tls/x509.js';
import { freeTestPort } from '../../master/test/ports.js';
import { joinFailureText, joinMaster, masterDownload, masterHttps, pinMasterCa } from './join.js';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

async function ask(cut: boolean): Promise<string> {
  const ca = createCa('test CA');
  const cert = issueCert({ cn: 'x', ips: ['127.0.0.1'], serverAuth: true, days: 1, issuer: ca });
  const server = createServer({ key: cert.key, cert: cert.cert }, (_req, res) => {
    const body = JSON.stringify({ token: 'x', node: { id: 'N1' } });
    res.writeHead(201, { 'content-length': Buffer.byteLength(body) });
    if (!cut) return void res.end(body);
    res.write(body.slice(0, 10), () => setTimeout(() => res.destroy(), 20));
  });
  const port = await freeTestPort();
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  cleanups.push(() => new Promise((r) => (server.closeAllConnections(), server.close(r))));
  return Promise.race([
    masterHttps(`https://127.0.0.1:${port}/api/v1/nodes/join`, {
      method: 'POST',
      body: '{}',
      ca: ca.cert,
      timeoutMs: 500,
    }).then(
      (r) => `answer ${r.status}`,
      () => 'an error',
    ),
    new Promise<string>((r) => setTimeout(() => r('nothing after 3 s'), 3000)),
  ]);
}

it('control: a whole answer arrives', async () => {
  expect(await ask(false)).toBe('answer 201');
});

it('an answer cut in the middle is an error', async () => {
  expect(await ask(true)).toBe('an error');
});

it('over plain http an answer cut in the middle is an error too, not a node without a name and token', async () => {
  const server = createHttpServer((_req, res) => {
    res.writeHead(201, { 'content-type': 'application/json', 'content-length': 500 });
    res.write('{"token":', () => setTimeout(() => res.destroy(), 20));
  });
  const port = await freeTestPort();
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  cleanups.push(() => new Promise((r) => (server.closeAllConnections(), server.close(r))));
  const joined = await joinMaster({
    master: `http://127.0.0.1:${port}`,
    joinToken: 't',
    name: 'n1',
    hello: {},
  } as never).then(
    (r) => `joined as ${JSON.stringify(r)}`,
    () => 'an error',
  );
  expect(joined).toBe('an error');
});

/** A plain http server that answers `status` with the start of a longer body and cuts it, or with all of `body`. */
async function httpMaster(status: number, body: string, cut: boolean): Promise<string> {
  const server = createHttpServer((_req, res) => {
    res.writeHead(status, { 'content-length': body.length + (cut ? 100 : 0) });
    if (!cut) return void res.end(body);
    res.write(body, () => setTimeout(() => res.destroy(), 20));
  });
  const port = await freeTestPort();
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  cleanups.push(() => new Promise((r) => (server.closeAllConnections(), server.close(r))));
  return `http://127.0.0.1:${port}`;
}
const failure = async (master: string) =>
  joinFailureText(
    await joinMaster({ master, joinToken: 't', name: 'n1', hello: {} } as never).catch((e: unknown) => e),
    master,
  );

it('the owner reads what happened and that the token is probably used up', async () => {
  const text = await failure(await httpMaster(201, '{"token":', true));
  expect(text).toMatch(/^vibem-node: join failed: reset: the connection to 127\.0\.0\.1:\d+ broke off in the middle/);
  expect(text).toMatch(/probably used up/);
  expect(text).not.toMatch(/not used up/);
});

it('a refusal whose reason is cut keeps its status; a whole answer without a node is not taken as joined', async () => {
  expect(await failure(await httpMaster(503, '{"err', true))).toMatch(/join failed \(503\)/);
  const page = await failure(await httpMaster(200, '<h1>Router</h1>', false));
  expect(page).toMatch(/bad_answer: the answer to the join holds no node and token/);
  expect(page).toMatch(/check the address is your VibeMachine master/);
});

it('cut before the join itself (CA, health): the lost connection is named, not the CA, and the token still works', async () => {
  const ca = createCa('test CA');
  const cert = issueCert({ cn: 'x', ips: ['127.0.0.1'], serverAuth: true, days: 1, issuer: ca });
  let cutAt = '/nodes/ca';
  const server = createServer({ key: cert.key, cert: cert.cert }, (req, res) => {
    const body = JSON.stringify({ pem: ca.cert });
    res.writeHead(200, { 'content-length': Buffer.byteLength(body) });
    if (!req.url?.endsWith(cutAt)) return void res.end(body);
    res.write(body.slice(0, 10), () => setTimeout(() => res.destroy(), 20));
  });
  const port = await freeTestPort();
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  cleanups.push(() => new Promise((r) => (server.closeAllConnections(), server.close(r))));
  const master = `https://127.0.0.1:${port}`;
  const pin = `sha256:${createHash('sha256').update(new X509Certificate(ca.cert).raw).digest('hex')}`;
  for (cutAt of ['/nodes/ca', '/health']) {
    const text = joinFailureText(await pinMasterCa(master, pin).catch((e: unknown) => e), master);
    expect(text, cutAt).toMatch(/join failed: reset: /);
    expect(text, cutAt).toMatch(/not used up/);
  }
});

it('a download whose error answer is cut fails with its status', async () => {
  const url = await httpMaster(500, 'broken', true);
  await expect(masterDownload(url, '/dev/null', { token: 'fake' })).rejects.toThrow('HTTP 500: broken');
});
