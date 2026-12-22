// VM-2222: with `events: auto` the poller stops for a whole project as soon as one authenticated webhook delivery arrives
// for it. Webhooks are installed per repo: a repo added to the project later, or one whose hook could not be created,
// has none. Its pushes are then seen by nobody, as long as another repo of the project delivers once a day.
// Expected: SPEC §17.44.3 "Events" `auto`: "webhooks while they arrive", else polling; the poller's head comment: "a
// working webhook switches polling off by itself". For this repo none works. (The SPEC decides per project, which is
// the flaw: nothing in it says that a repo without a webhook is left out.)
import { ExtensionRegistry } from '../../../../packages/shared/src/index.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/index.js';
import { IntegrationPoller } from '../../../../packages/master/src/integrations/git-poll.js';
import { IntegrationService } from '../../../../packages/master/src/integrations/service.js';
import { Redactor } from '../../../../packages/master/src/redact.js';
import { InlineSecrets, SecretVault } from '../../../../packages/master/src/secrets/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let clock: number;
let mdb: MasterDatabase;
let heads: Record<string, string>;
let project_id: string;
let poller: IntegrationPoller;

beforeEach(() => {
  clock = Date.parse('2026-11-24T12:00:00Z');
  mdb = memoryDb(clock);
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction, now: () => clock });
  const vault = new SecretVault({ repos: mdb.repos, key: Buffer.alloc(32, 7), redactor: new Redactor() });
  const inline = new InlineSecrets(vault, events);
  const integrations = new IntegrationService({ repos: mdb.repos, registry: new ExtensionRegistry(), vault, inline, events });
  const secret = { value: 'ghp_fakepolltoken000000000000000000000' }; // secret-scan: allow (fake)
  integrations.create(
    { name: 'gh', provider: 'github', url: 'https://github.com', auth: { method: 'token', secret }, settings: { owner: 'acme' } },
    'owner',
  );
  project_id = mdb.repos.projects.create({ slug: 'p', name: 'P', git_provider: 'gh' }).id;
  heads = { app: 'a'.repeat(40), api: 'a'.repeat(40) };
  for (const name of Object.keys(heads)) {
    const remote = `https://github.com/acme/${name}.git`;
    mdb.repos.repos.create({ provider_access: true, project_id, name, role: 'code', remote });
  }
  poller = new IntegrationPoller({
    repos: mdb.repos,
    integrations,
    events,
    now: () => clock,
    fetch: async (url) => {
      const repo = /\/repos\/acme\/([^/]+)\/branches$/.exec(new URL(url).pathname)?.[1];
      return new Response(JSON.stringify(repo ? [{ name: 'main', commit: { sha: heads[repo] } }] : []));
    },
  });
});
afterEach(() => mdb.close());

/** Six hours of passes, one every ten minutes, with a push to `api` after the first; the pushes reported for it. */
async function sixHours(deliveries: boolean) {
  for (let i = 0; i < 36; i++) {
    // What the webhook route does for a delivery of the repo `app`, the one with a hook.
    if (deliveries && i % 6 === 1) poller.noteWebhook(project_id);
    if (i === 2) heads.api = 'b'.repeat(40);
    await poller.tick();
    clock += 600_000;
  }
  return mdb.repos.events
    .list({ type: 'repo.pushed', order: 'asc' })
    .map((e) => e.data as { repo: string; branch: string })
    .map((d) => `${d.repo}:${d.branch}`);
}

it('control: without any webhook the push to `api` is found', async () => {
  expect(await sixHours(false)).toEqual(['api:main']);
});

it('a push to a repo without a webhook is found while another repo of the project delivers', async () => {
  expect(await sixHours(true)).toEqual(['api:main']);
});
