// VM-2222: PUT /runs/:id/test-machines/:tm/files streams its body, but is not in `NOT_IDEMPOTENT` (api/register.ts), so
// with an `Idempotency-Key` the master fingerprints the open request object and dies in endless recursion: 500.
// Expected (docs/API.md "Idempotency": every authenticated write accepts the header): the same answer as without it,
// as the two other streamed uploads (`/runs/:id/artifacts`, `/uploads`) do.
import { afterEach, beforeEach, expect, it } from 'vitest';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { listenOnTestPort } from '../../../../packages/master/test/ports.js';

let mdb: MasterDatabase;
let app: Awaited<ReturnType<typeof buildApp>>;
let base: string;
let run: { id: string; secret: string };

beforeEach(async () => {
  mdb = memoryDb(Date.now());
  const tokens = new TokenService({ repos: mdb.repos });
  const shop = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  const r = mdb.repos.runs.create({
    project_id: shop.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  } as never);
  run = { id: r.id, secret: tokens.create({ scope: `run:${r.id}` }).secret };
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db: mdb, tokens });
  const port = await listenOnTestPort((p) => app.listen({ port: p, host: '127.0.0.1' }));
  base = `http://127.0.0.1:${port}/api/v1`;
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

async function send(method: string, path: string, key?: string): Promise<number> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${run.secret}`,
      'content-type': 'application/x-tar',
      connection: 'close',
      ...(key ? { 'idempotency-key': key } : {}),
    },
    body: 'a file',
  });
  await res.arrayBuffer();
  return res.status;
}

it('control: the header changes nothing on the other streamed uploads', async () => {
  expect(await send('POST', '/uploads?name=a.txt', 'k1')).toBe(201);
  expect(await send('POST', `/runs/${run.id}/artifacts?name=a.txt&kind=log`, 'k2')).toBe(201);
});

it('a copy into a test machine answers the same with and without an Idempotency-Key', async () => {
  const path = `/runs/${run.id}/test-machines/abcdef-1/files?path=/tmp`;
  const plain = await send('PUT', path);
  expect(plain).toBe(404); // no such machine here: the handler was reached
  expect(await send('PUT', path, 'k3')).toBe(plain);
});
