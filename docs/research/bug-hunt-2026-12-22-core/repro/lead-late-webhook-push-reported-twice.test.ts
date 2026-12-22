// VM-2222: a push the poller already reported is reported a second time when its webhook delivery arrives later (a
// delayed or retried delivery, or one inside the 5 s settle wait): two `repo.pushed` for one push, so a merge pipeline
// deploys the same commit twice. The poller checks what a webhook reported (`IntegrationPoller.reported`), the webhook
// side (`GitWebhooks.pushed`) checks only VibeMachine's own merges.
// Expected (SPEC §17.44.3 "Events"; VM-1273: "tag and merge pipelines would deploy twice"): one push, one event.
import { createHmac } from 'node:crypto';
import { ExtensionRegistry } from '../../../../packages/shared/src/index.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/index.js';
import { IntegrationPoller } from '../../../../packages/master/src/integrations/git-poll.js';
import { IntegrationService } from '../../../../packages/master/src/integrations/service.js';
import { Redactor } from '../../../../packages/master/src/redact.js';
import { InlineSecrets, SecretVault } from '../../../../packages/master/src/secrets/index.js';
import { GitWebhooks, webhookSecretName } from '../../../../packages/master/src/webhooks/git.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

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
    delivered: (id) => poller.noteWebhook(id),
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
