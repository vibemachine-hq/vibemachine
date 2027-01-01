// A request its client aborted is no server fault (VM-2992): logged at info; any other error stays an error line.
import { createWriteStream } from 'node:fs';
import { connect } from 'node:net';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { installErrorHandlers } from '../src/errors.js';
import { listenOnTestPort } from './ports.js';

interface Line {
  level: number;
  msg: string;
}
const ERROR = 50;
let app: FastifyInstance;
let port: number;
let lines: Line[] = [];
let wake: () => void = () => undefined;
/** Called once a handler has the body stream: the client may leave now. */
let started: () => void = () => undefined;

const logged = async (msg: string): Promise<Line> => {
  for (;;) {
    const hit = lines.find((l) => l.msg === msg);
    if (hit) return hit;
    await new Promise<void>((r) => (wake = r));
  }
};

beforeAll(async () => {
  app = Fastify({
    logger: {
      level: 'debug',
      stream: {
        write: (l: string) => {
          lines.push(JSON.parse(l) as Line);
          wake();
        },
      },
    },
  });
  installErrorHandlers(app);
  // As the uploads take their body: the raw stream.
  app.addContentTypeParser('application/octet-stream', (_req, body, done) => done(null, body));
  app.post('/upload', async (req) => {
    started();
    await pipeline(req.body as Readable, createWriteStream('/dev/null'));
    return { ok: true };
  });
  app.post('/fault', async (req) => {
    const gone = new Promise((r) => req.raw.once('close', r));
    req.raw.on('error', () => undefined);
    started();
    await gone;
    throw new TypeError('a fault of the master');
  });
  app.post('/broken', async () => {
    throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
  });
  port = await listenOnTestPort((p) => app.listen({ port: p, host: '127.0.0.1' }));
});
afterAll(() => app.close());

/** Sends 5 of 1000 bytes and hangs up once the handler runs. */
async function abort(path: string): Promise<void> {
  lines = [];
  const running = new Promise<void>((r) => (started = r));
  const socket = connect(port, '127.0.0.1');
  socket.on('error', () => undefined);
  socket.write(
    `POST ${path} HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nContent-Length: 1000\r\n\r\nhello`,
  );
  await running;
  socket.destroy();
}

it('an upload the client cancels leaves no error line', async () => {
  await abort('/upload');
  expect((await logged('the client closed the request')).level).toBeLessThan(ERROR);
  expect(lines.filter((l) => l.level >= ERROR)).toEqual([]);
});

it('a fault while the client leaves is still logged as an error', async () => {
  await abort('/fault');
  expect((await logged('unhandled error')).level).toBe(ERROR);
});

it('a connection reset elsewhere, with the client still there, is still an error and a 500', async () => {
  lines = [];
  const res = await fetch(`http://127.0.0.1:${port}/broken`, { method: 'POST' });
  expect(res.status).toBe(500);
  expect((await logged('unhandled error')).level).toBe(ERROR);
});
