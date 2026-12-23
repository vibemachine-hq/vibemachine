// VM-2222: in `auto` mode (the default) the poller keeps the branch heads it read before a webhook took over. When no
// delivery came for 24 h (a quiet day) it resumes and compares with those old heads, while `ownMergeShas` and
// `reported` look back only 24 h: VibeMachine's own merges and pushes a webhook already reported are published again as
// outside pushes (`repo.pushed`), so a `merge` pipeline deploys them a second time.
// Expected (SPEC §17.44.3 "Events", VM-859): "run branches, VibeMachine's own recent merges and a head a webhook already
// reported are skipped"; a resumed poll must begin with a baseline (or compare with what was reported since).
import { ExtensionRegistry } from '../../../../packages/shared/src/index.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/index.js';
import { IntegrationPoller, WEBHOOK_FRESH_MS } from '../../../../packages/master/src/integrations/git-poll.js';
import { IntegrationService } from '../../../../packages/master/src/integrations/service.js';
import { Redactor } from '../../../../packages/master/src/redact.js';
import { InlineSecrets, SecretVault } from '../../../../packages/master/src/secrets/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const sha = (c: string) => c.repeat(40);
let clock: number;
let mdb: MasterDatabase;
let events: EventBus;
let projectId: string;
let repoId: string;
let heads: Record<string, string>;
let poller: IntegrationPoller;

beforeEach(() => {
  clock = Date.parse('2026-11-24T12:00:00Z');
  mdb = memoryDb(clock);
  events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction, now: () => clock });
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
      auth: { method: 'token', secret: { value: 'fake-poll-token-value-1' } }, // secret-scan: allow (fake)
      settings: { owner: 'acme' },
    },
    'owner',
  );
  projectId = mdb.repos.projects.create({ slug: 'shop', name: 'Shop', git_provider: 'gh' }).id;
  repoId = mdb.repos.repos.create({
    provider_access: true,
    project_id: projectId,
    name: 'app',
    role: 'code',
    remote: 'https://github.com/acme/shop-app.git',
  }).id;
  heads = { main: sha('a'), release: sha('1') };
  poller = new IntegrationPoller({
    repos: mdb.repos,
    integrations,
    events,
    now: () => clock,
    fetch: (url) =>
      Promise.resolve(
        new Response(
          JSON.stringify(
            new URL(url).pathname.endsWith('/branches')
              ? Object.entries(heads).map(([name, s]) => ({ name, commit: { sha: s } }))
              : [],
          ),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      ),
  });
});
afterEach(() => mdb.close());

const polled = () =>
  mdb.repos.events
    .list({ type: 'repo.pushed', order: 'asc' })
    .map((e) => e.data as { branch: string; after: string | null; via?: string })
    .filter((d) => d.via === 'poll')
    .map((d) => `${d.branch}@${d.after?.slice(0, 2)}`);

/** VibeMachine merges a run into main; the git server's push delivery for it arrives a second later. */
function ownMerge(after: string): void {
  events.publish({
    type: 'run.merged',
    actor: 'system',
    project_id: projectId,
    summary: 'merged',
    data: { repo: 'app', branch: 'vibem/run-1', base: 'main', result: { status: 'merged', sha: after } },
  });
  heads.main = after;
  clock += 1000;
  poller.noteWebhook(projectId);
}

it('a quiet day after a merge: VibeMachine’s own merge is not reported as an outside push', async () => {
  await poller.tick(); // master start: no delivery yet, the first pass records the heads
  clock += 60_000;
  ownMerge(sha('b')); // the hook works: polling stops for the project
  clock += 3600_000;
  await poller.tick();
  expect(polled()).toEqual([]);
  clock += WEBHOOK_FRESH_MS; // Saturday: nobody pushed for 24 h, the poller takes over again
  await poller.tick();
  expect(polled()).toEqual([]);
});

it('a push the webhook reported days ago is not reported again when polling resumes', async () => {
  await poller.tick();
  clock += 60_000;
  heads.release = sha('2');
  poller.noteWebhook(projectId);
  events.publish({
    type: 'repo.pushed',
    actor: 'system',
    project_id: projectId,
    summary: 'webhook',
    data: { repo_id: repoId, repo: 'app', branch: 'release', before: sha('1'), after: sha('2') },
  });
  clock += 2 * 3600_000;
  poller.noteWebhook(projectId); // an issue comment
  clock += WEBHOOK_FRESH_MS;
  await poller.tick();
  expect(polled()).toEqual([]);
});

it('control: a merge of the last 24 h is skipped while polling', async () => {
  await poller.tick();
  clock += 60_000;
  events.publish({
    type: 'run.merged',
    actor: 'system',
    project_id: projectId,
    summary: 'merged',
    data: { repo: 'app', branch: 'vibem/run-1', base: 'main', result: { status: 'merged', sha: sha('b') } },
  });
  heads.main = sha('b');
  clock += 600_000;
  await poller.tick();
  expect(polled()).toEqual([]);
});
