// VM-3148: a file a script built goes up to the master as one POST: whole, ended by a stop, or cut short by a refusal.
import { createServer, type RequestListener } from 'node:http';
import { afterEach, expect, it } from 'vitest';
import { freeTestPort } from '../../master/test/ports.js';
import { masterUpload } from './join.js';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

async function master(answer: RequestListener): Promise<string> {
  const server = createServer(answer);
  const port = await freeTestPort();
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  cleanups.push(() => new Promise((r) => (server.closeAllConnections(), server.close(r))));
  return `http://127.0.0.1:${port}/api/v1/runs/X/artifacts`;
}
const opts = { token: 'T', mime: 'application/octet-stream' };
/** Never ends by itself. */
async function* endless(): AsyncGenerator<Uint8Array> {
  for (;;) {
    yield new Uint8Array(1000);
    await new Promise((r) => setImmediate(r));
  }
}

it('sends the body with its length and the node token', async () => {
  const url = await master((req, res) => {
    let got = '';
    req.on('data', (d: Buffer) => (got += d.toString()));
    req.on('end', () => {
      res.statusCode = 201;
      res.end(`${req.headers.authorization} ${req.headers['content-length']} ${got}`);
    });
  });
  const body = (async function* () {
    yield Buffer.from('the ');
    yield await Promise.resolve(Buffer.from('app'));
  })();
  expect(await masterUpload(url, body, { ...opts, size: 7 })).toEqual({ status: 201, body: 'Bearer T 7 the app' });
});

it('an answer before the end of the body settles the upload', async () => {
  const url = await master((_req, res) => {
    res.statusCode = 413;
    res.end('too large');
  });
  expect(await masterUpload(url, endless(), { ...opts, size: 1e9 })).toEqual({ status: 413, body: 'too large' });
});

it('a stop ends the upload', async () => {
  const stop = new AbortController();
  const url = await master((req) => void req.once('data', () => stop.abort()));
  await expect(masterUpload(url, endless(), { ...opts, size: 1e9, signal: stop.signal })).rejects.toThrow(/abort/i);
});
