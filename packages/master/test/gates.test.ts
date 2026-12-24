// Gated actions (task 53): approvals name configured gates; owner approval runs the gate's webhook as a master job
// (signed with a vault secret); rejection runs nothing; a failing hook fails the job and notes it on the item.
import { createHmac, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { InboxItem, Job, Project } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { SecretVault } from '../src/secrets/vault.js';
import { memoryDb } from './db.js';
import { listenServerOnTestPort } from './ports.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let ctl: string;
let runSecret: string;
let project: Project;
let hook: Server;
let hookUrl: string;
let hookStatus = 200;
let hookLocation: string | undefined;
/**
 * The hook's own path (VM-1098): test ports (3101–3119) are shared by every vitest worker, so a late request of another
 * worker's test to a port this hook reuses must not count as a call of this one.
 */
let hookPath = '';
const received: { headers: Record<string, string | string[] | undefined>; body: string }[] = [];

beforeEach(async () => {
  received.length = 0;
  hookStatus = 200;
  hookLocation = undefined;
  hookPath = `/hooks/deploy-${randomBytes(6).toString('hex')}`;
  hook = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      if (req.url !== hookPath) {
        res.writeHead(404).end();
        return;
      }
      received.push({ headers: req.headers, body });
      res
        .writeHead(hookStatus, {
          'content-type': 'text/plain',
          ...(hookLocation ? { location: hookLocation } : {}),
        })
        .end(hookStatus === 200 ? 'deployed v1.2' : 'boom');
    });
  });
  const port = await listenServerOnTestPort(hook);
  hookUrl = `http://127.0.0.1:${port}${hookPath}`;

  mdb = memoryDb();
  const tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  });
  runSecret = tokens.create({ scope: `run:${run.id}` }).secret;
  const vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  vault.put({ name: 'DEPLOY_HOOK_KEY', value: 'hook-signing-key-0123456789' });
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    vault,
    git: new FakeGitProvider(),
  });
});
afterEach(async () => {
  await app.close();
  mdb.close();
  await new Promise((r) => hook.close(r));
});

async function call<T>(method: 'GET' | 'PATCH' | 'POST', url: string, payload?: object, bearer = owner) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}

const ask = (gate: string, bearer = runSecret) =>
  call<InboxItem>(
    'POST',
    '/inbox',
    {
      type: 'approval',
      gate,
      title: 'Deploy v1.2 to prod',
      context: 'All tests green.',
      options: [
        { key: 'approve', label: 'Approve' },
        { key: 'reject', label: 'Reject' },
      ],
    },
    bearer,
  );

async function jobsSettled(): Promise<Job[]> {
  const end = Date.now() + 5000;
  for (;;) {
    const jobs = mdb.repos.jobs.list({ kind: 'gate_action' });
    if (jobs.every((j) => ['succeeded', 'failed'].includes(j.status)) || Date.now() > end) return jobs;
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('gated actions (task 53)', () => {
  it('approvals name a configured gate; internal gates are refused', async () => {
    expect((await ask('publish')).status).toBe(201);
    const unknown = await ask('launch_rockets');
    expect(unknown.status).toBe(400);
    expect(JSON.stringify(unknown.body)).toMatch(/unknown gate launch_rockets; configured gates: publish, push_public/);
    expect((await ask('package_install')).status).toBe(400);
    // The owner adds a gate for the project: it becomes requestable there.
    expect((await call('PATCH', '/projects/shop/config', { gates: ['publish', 'launch_rockets'] })).status).toBe(200);
    expect((await ask('launch_rockets')).status).toBe(201);
  });

  it('owner approval runs the gate hook (signed webhook) once; the outcome lands in the thread', async () => {
    const hooks = { publish: { webhook: hookUrl, secret: 'DEPLOY_HOOK_KEY' } };
    // Hooks are owner-only config (task 306).
    expect((await call('PATCH', '/projects/shop/config', { gate_hooks: hooks }, ctl)).status).toBe(403);
    expect((await call('PATCH', '/projects/shop/config', { gate_hooks: hooks })).status).toBe(200);

    const item = (await ask('publish')).body;
    // A controller cannot approve; the owner can.
    expect((await call('POST', `/inbox/${item.id}/answer`, { option: 'approve' }, ctl)).status).toBe(403);
    expect((await call('POST', `/inbox/${item.id}/answer`, { option: 'approve', text: 'go' })).status).toBe(200);
    const [job] = await jobsSettled();
    expect(job).toMatchObject({ status: 'succeeded', project_id: project.id });
    expect(received).toHaveLength(1);
    const { headers, body } = received[0]!;
    const sig = createHmac('sha256', 'hook-signing-key-0123456789').update(body).digest('hex');
    expect(headers['x-vibemachine-signature']).toBe(`sha256=${sig}`);
    expect(headers['x-vibemachine-gate']).toBe('publish');
    expect(JSON.parse(body)).toMatchObject({
      event: 'gate.approved',
      gate: 'publish',
      project: { slug: 'shop' },
      item: { id: item.id, title: 'Deploy v1.2 to prod', context: 'All tests green.' },
      approval: { option: 'approve', text: 'go' },
    });
    const after = (await call<InboxItem>('GET', `/inbox/${item.id}`)).body;
    expect(after.thread.at(-1)).toMatchObject({
      by: 'system',
      text: 'Gate action publish done: HTTP 200: deployed v1.2',
    });
  });

  it.each([301, 302, 307])(
    'a hook that redirects (%i) did not get the approval: the job fails (VM-2488)',
    async (code) => {
      await call('PATCH', '/projects/shop/config', { gate_hooks: { publish: { webhook: hookUrl } } });
      hookStatus = code;
      hookLocation = `${hookPath}/login?next=secret`;
      const item = (await ask('publish')).body;
      await call('POST', `/inbox/${item.id}/answer`, { option: 'approve' });
      const [job] = await jobsSettled();
      expect(job).toMatchObject({ status: 'failed' });
      const after = (await call<InboxItem>('GET', `/inbox/${item.id}`)).body;
      expect(after.thread.at(-1)?.text).toBe(
        `Gate action publish failed: gate hook publish answered HTTP ${code}: it redirects to ${hookUrl}/login; ` +
          'set the final address as the URL',
      );
    },
  );

  it('an approval still open when the requesting run ends says nobody waits any more (task 314)', async () => {
    const item = (await ask('publish')).body;
    const stopped = await call('POST', `/runs/${item.run_id}/stop`, { reason: 'done' });
    expect(stopped.status, JSON.stringify(stopped.body)).toBeLessThan(300);
    const end = Date.now() + 2000;
    let after = (await call<InboxItem>('GET', `/inbox/${item.id}`)).body;
    while (after.thread.length === 0 && Date.now() < end) {
      await new Promise((r) => setTimeout(r, 20));
      after = (await call<InboxItem>('GET', `/inbox/${item.id}`)).body;
    }
    expect(after.status).toBe('open');
    expect(after.thread.at(-1)).toMatchObject({
      by: 'system',
      text: `The requesting run ${item.run_id} ended; no agent waits for this answer any more. Approve or reject only to record the decision.`,
    });
  });

  it('rejection runs nothing; a failing hook fails the job and says so on the item', async () => {
    await call('PATCH', '/projects/shop/config', { gate_hooks: { publish: { webhook: hookUrl } } });
    const rejected = (await ask('publish')).body;
    expect((await call('POST', `/inbox/${rejected.id}/answer`, { option: 'reject', text: 'not today' })).status).toBe(
      200,
    );
    await new Promise((r) => setTimeout(r, 100));
    expect(mdb.repos.jobs.list({ kind: 'gate_action' })).toEqual([]);
    expect(received).toEqual([]);

    hookStatus = 500;
    const failing = (await ask('publish')).body;
    await call('POST', `/inbox/${failing.id}/answer`, { option: 'approve' });
    const [job] = await jobsSettled();
    expect(job).toMatchObject({ status: 'failed' });
    expect(job!.error).toMatch(/gate hook publish answered HTTP 500: boom/);
    // Unsigned without a secret.
    expect(received[0]!.headers['x-vibemachine-signature']).toBeUndefined();
    const after = (await call<InboxItem>('GET', `/inbox/${failing.id}`)).body;
    expect(after.thread.at(-1)?.text).toMatch(/^Gate action publish failed: gate hook publish answered HTTP 500/);
  });

  // Task 312 (testing session 26): prompt_builder.<mode>.forbid network/sudo/system_packages feed the run's network
  // policy and non-root runs (task 309), so lifting them is owner-only like network/run_as (task 306).
  it('a project controller cannot lift runtime-mapped prompt_builder forbid values (task 312)', async () => {
    const forbid = { prompt_builder: { dev: { forbid: ['network', 'sudo'] } } };
    expect((await call('PATCH', '/projects/shop/config', forbid)).status).toBe(200);
    expect((await call('PATCH', '/projects/shop/config', { network: { dev: { policy: 'full' } } }, ctl)).status).toBe(
      403,
    );
    const lifted = await call<{ message: string }>(
      'PATCH',
      '/projects/shop/config',
      { prompt_builder: { dev: { forbid: [] } } },
      ctl,
    );
    expect(lifted.status).toBe(403);
    expect(JSON.stringify(lifted.body)).toContain('prompt_builder.dev.forbid[network]');
    expect(JSON.stringify(lifted.body)).toContain('prompt_builder.dev.forbid[sudo]');
    // Removing the whole prompt_builder override lifts them as well.
    expect((await call('PATCH', '/projects/shop/config', { prompt_builder: null }, ctl)).status).toBe(403);
    // Adding values (narrowing) and changing non-mapped ones stays allowed.
    const narrowed = { prompt_builder: { dev: { forbid: ['network', 'sudo', 'system_packages', 'ci_config'] } } };
    expect((await call('PATCH', '/projects/shop/config', narrowed, ctl)).status).toBe(200);
    const fewer = { prompt_builder: { dev: { forbid: ['network', 'sudo', 'system_packages'] } } };
    expect((await call('PATCH', '/projects/shop/config', fewer, ctl)).status).toBe(200);
    expect(
      (await call('PATCH', '/projects/shop/config', { prompt_builder: { test: { forbid: ['sudo'] } } }, ctl)).status,
    ).toBe(200);
    // The owner may lift them.
    expect((await call('PATCH', '/projects/shop/config', { prompt_builder: { dev: { forbid: [] } } })).status).toBe(
      200,
    );
  });

  it('a project override by a controller cannot lift a runtime-mapped forbid set globally (task 312)', async () => {
    expect((await call('PATCH', '/config', { prompt_builder: { merge: { forbid: ['network'] } } })).status).toBe(200);
    const lifted = await call('PATCH', '/projects/shop/config', { prompt_builder: { merge: { forbid: [] } } }, ctl);
    expect(lifted.status).toBe(403);
  });
});
