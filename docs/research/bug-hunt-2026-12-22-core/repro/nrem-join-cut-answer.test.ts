// VM-2222: when the connection breaks in the middle of the master's answer (the master restarts, a VPN drops),
// masterHttps() never settles: it has no handler for a cut response, and its timeout belongs to the closed connection.
// `vibem-node join` then ends with Node's "unsettled top-level await" and exit code 13 instead of a reason.
// Expected: the join fails with an error that names the lost connection (joinFailureText, cause `reset`).
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:https';
import { afterEach, expect, it } from 'vitest';
import { createCa, issueCert } from '../../../../packages/master/src/tls/x509.js';
import { freeTestPort } from '../../../../packages/master/test/ports.js';
import { joinMaster, masterHttps } from '../../../../packages/node/src/join.js';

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
    masterHttps(`https://127.0.0.1:${port}/api/v1/nodes/join`, { method: 'POST', body: '{}', ca: ca.cert, timeoutMs: 500 }).then(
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
  const joined = await joinMaster({ master: `http://127.0.0.1:${port}`, joinToken: 't', name: 'n1', hello: {} } as never).then(
    (r) => `joined as ${JSON.stringify(r)}`,
    () => 'an error',
  );
  expect(joined).toBe('an error');
});
