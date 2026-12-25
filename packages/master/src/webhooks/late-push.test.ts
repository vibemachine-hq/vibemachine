// One push is one repo.pushed, whichever of the integration poller and the push webhook comes first (VM-2227; from the
// core bug hunt VM-2222): two events would let a merge pipeline deploy the same commit twice.
import { createHmac } from 'node:crypto';
import { ExtensionRegistry } from '@vibem/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/index.js';
import { IntegrationPoller } from '../integrations/git-poll.js';
import { IntegrationService } from '../integrations/service.js';
import { Redactor } from '../redact.js';
import { InlineSecrets, SecretVault } from '../secrets/index.js';
import { GitWebhooks, webhookSecretName } from './git.js';
import { memoryDb } from '../../test/db.js';

const sha = (c: string) => c.repeat(40);
const SECRET = 'hook-value'; // secret-scan: allow (fake)
let mdb: MasterDatabase;
let events: EventBus;
let projectId: string;
let clock: number;
let heads: Record<string, string>;
let poller: IntegrationPoller;
let hooks: GitWebhooks;

beforeEach(() => {
  mdb = memoryDb();
  events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const vault = new SecretVault({ repos: mdb.repos, key: Buffer.alloc(32, 7), redactor: new Redactor() });
  const integrations = new IntegrationService({
    repos: mdb.repos,
    registry: new ExtensionRegistry(),
    vault,
    inline: new InlineSecrets(vault, events),
    events,
  });
  integrations.create(
    {
      name: 'gh',
      provider: 'github',
      url: 'https://github.com',
      auth: { method: 'token', secret: { value: 'ghp_fakepolltoken000000000000000000000' } }, // secret-scan: allow (fake)
      settings: { owner: 'acme' },
    },
    'owner',
  );
  projectId = mdb.repos.projects.create({ slug: 'shop', name: 'Shop', git_provider: 'gh' }).id;
  mdb.repos.repos.create({
    provider_access: true,
    project_id: projectId,
    name: 'app',
    role: 'code',
    remote: 'https://github.com/acme/shop-app.git',
  });
  clock = Date.parse('2026-11-24T12:00:00Z'); // memoryDb's clock starts 2026-11-24T10:00Z
  heads = { main: sha('a') };
  poller = new IntegrationPoller({
    repos: mdb.repos,
    integrations,
    sync: { soon: () => Promise.resolve({} as never) },
    events,
    fetch: (url) => {
      const body = new URL(url).pathname.endsWith('/branches')
        ? Object.entries(heads).map(([name, s]) => ({ name, commit: { sha: s } }))
        : [];
      return Promise.resolve(
        new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }),
      );
    },
    now: () => clock,
    defaultSeconds: () => 300,
  });
  hooks = new GitWebhooks({
    repos: mdb.repos,
    vault: { get: (n) => (n === webhookSecretName(projectId) ? {} : undefined), reveal: () => SECRET },
    tasks: { create: vi.fn(), handoff: vi.fn() } as never,
    events,
    pushSettleMs: 0,
    delivered: (id, repo) => poller.noteWebhook(id, repo),
    now: () => clock,
  });
});
afterEach(() => mdb.close());

async function deliver(before: string, after: string, delivery: string) {
  const raw = JSON.stringify({ ref: 'refs/heads/main', before, after, repository: { name: 'shop-app' } });
  const signature = createHmac('sha256', SECRET).update(raw).digest('hex');
  return hooks.receive('shop', raw, { event: 'push', signature, delivery }, 'github');
}
const pushed = () =>
  mdb.repos.events
    .list({ type: 'repo.pushed', order: 'asc' })
    .map((e) => e.data as { branch: string; after: string | null })
    .map((d) => `${d.branch}@${d.after?.slice(0, 1)}`);

it('control: the webhook reports the push first, the next poll does not repeat it', async () => {
  await poller.tick(); // baseline
  heads = { main: sha('b') };
  expect((await deliver(sha('a'), sha('b'), 'd1')).body).toMatchObject({ accepted: true, action: 'push' });
  clock += 300_000;
  await poller.pollIntegration(mdb.repos.integrations.byName('gh')!);
  expect(pushed()).toEqual(['main@b']);
});

it('the poll reports the push first, its late webhook delivery does not repeat it', async () => {
  await poller.tick(); // baseline
  heads = { main: sha('b') };
  clock += 300_000;
  await poller.tick(); // auto mode: no delivery in the last 24 h, so it polls
  expect(pushed()).toEqual(['main@b']);
  clock += 60_000; // the git server delivers the same push a minute late
  await deliver(sha('a'), sha('b'), 'd1');
  expect(pushed(), 'one push, one repo.pushed').toEqual(['main@b']);
});

it('two pushes one pass saw as one move: neither late delivery repeats it, a push after them is reported', async () => {
  await poller.tick();
  heads = { main: sha('c') };
  clock += 300_000;
  await poller.tick();
  await deliver(sha('a'), sha('b'), 'd1');
  await deliver(sha('b'), sha('c'), 'd2');
  expect(pushed()).toEqual(['main@c']);
  // A force-push back to where the pass started, and on again: real pushes.
  await deliver(sha('c'), sha('a'), 'd3');
  await deliver(sha('a'), sha('c'), 'd4');
  expect(pushed()).toEqual(['main@c', 'main@a', 'main@c']);
});
