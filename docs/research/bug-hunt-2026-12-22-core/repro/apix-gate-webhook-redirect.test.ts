/**
 * VM-2222 (apix-automation-webhook-redirect, second place): the webhook of an approved gate follows redirects as well.
 * A 301/302 (http to https, a login page) turns the POST into a GET without the body; the page's 200 is noted as "Gate
 * action publish done", although nothing received the approval.
 * Expected: the job fails (gates/service.ts: "POST the approval to the gate's webhook; non-2xx or no answer fails the
 * job"), as the notification webhook and the pipelines' http step do ("redirects are not followed").
 */
import { createServer, type Server } from 'node:http';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { gateActionRunner } from '../../../../packages/master/src/gates/service.js';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { listenServerOnTestPort } from '../../../../packages/master/test/ports.js';

let db: MasterDatabase;
let server: Server;
let port: number;
let seen: string[];

beforeEach(async () => {
  db = memoryDb();
  seen = [];
  server = createServer((req, res) => {
    res.setHeader('connection', 'close');
    seen.push(`${req.method} ${req.url}`);
    if (req.url === '/moved') return void res.writeHead(301, { location: '/hook' }).end();
    if (req.url === '/private') return void res.writeHead(302, { location: '/login' }).end();
    res.writeHead(200).end('ok');
  });
  port = await listenServerOnTestPort(server);
});
afterEach(async () => {
  await new Promise((done) => server.close(done));
  db.close();
});

/** The owner approved the gate `publish` whose hook is `path`; how the job ends and what the item's thread says. */
async function approve(path: string) {
  const project = db.repos.projects.create({
    slug: 'shop',
    name: 'Shop',
    config_overrides: { gate_hooks: { publish: { webhook: `http://127.0.0.1:${port}${path}` } } } as never,
  });
  const item = db.repos.inbox.create({ project_id: project.id, type: 'approval', title: 'Publish', created_by: 'run' });
  db.repos.inbox.update(item.id, {
    gate: 'publish',
    status: 'answered',
    answer: { option: 'approve', text: null, by: 'owner', at: '2026-12-22T10:00:00.000Z' },
  } as never);
  const notes: string[] = [];
  const run = gateActionRunner({ repos: db.repos, note: (_i, text) => void notes.push(text) });
  const job = { id: 'job', params: { item_id: item.id } };
  const outcome = await run({
    job,
    params: job.params,
    log: () => undefined,
    progress: () => undefined,
    signal: new AbortController().signal,
  } as never).then(
    () => 'succeeded',
    (err: Error) => `failed: ${err.message}`,
  );
  return { outcome: outcome.split(':')[0], delivered: seen.includes('POST /hook'), note: notes.join(' ') };
}

it('control: a hook that takes the approval', async () => {
  expect(await approve('/hook')).toMatchObject({ outcome: 'succeeded', delivered: true });
});

it.each(['/moved', '/private'])('a hook that redirects (%s) did not get the approval: the job fails', async (path) => {
  const r = await approve(path);
  expect(r.delivered).toBe(false);
  expect(r).toMatchObject({ outcome: 'failed' });
});
