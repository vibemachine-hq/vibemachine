// VM-1223 repro: the cloud-git polling fallback (IntegrationPoller, VM-859) skips a branch move when ANY repo.pushed
// event of the last 24 h had the same branch and `after` sha (`reported()`), meant to skip a head a webhook already
// reported. A force-push back to an earlier head (main A → B → A, e.g. reverting a bad push with `git push -f`) or a
// branch deleted, re-created and deleted again within a day is therefore never reported: no repo.pushed, so push-
// triggered pipelines do not redeploy the restored head.
import { ExtensionRegistry } from '../../../../packages/shared/src/index.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../../../packages/master/test/db.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import type { IntegrationRow } from '../../../../packages/master/src/db/repositories/integrations.js';
import { EventBus } from '../../../../packages/master/src/events/index.js';
import { Redactor } from '../../../../packages/master/src/redact.js';
import { InlineSecrets, SecretVault } from '../../../../packages/master/src/secrets/index.js';
import { IntegrationPoller } from '../../../../packages/master/src/integrations/git-poll.js';
import { IntegrationService } from '../../../../packages/master/src/integrations/service.js';

const sha = (c: string) => c.repeat(40);
const TOKEN = 'ghp_fakepolltoken000000000000000000000';

class FakeGitHub {
  branches: Record<string, string> = { main: sha('a') };
  fetch = (url: string): Promise<Response> => {
    const path = new URL(url).pathname;
    const rate = { 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '4990', 'x-ratelimit-reset': '0' };
    let body: unknown;
    if (path.endsWith('/branches')) body = Object.entries(this.branches).map(([name, s]) => ({ name, commit: { sha: s } }));
    else if (path.endsWith('/issues')) body = [{ id: 1, updated_at: '2026-11-24T10:00:00Z' }];
    else return Promise.resolve(new Response('{}', { status: 404, headers: rate }));
    return Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: rate }));
  };
}

describe('IntegrationPoller: force-push back to an earlier head', () => {
  let mdb: MasterDatabase;
  let events: EventBus;
  let integrations: IntegrationService;
  let gh: FakeGitHub;
  let clock: number;
  let projectId: string;

  beforeEach(() => {
    mdb = memoryDb();
    events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
    const vault = new SecretVault({ repos: mdb.repos, key: Buffer.alloc(32, 7), redactor: new Redactor() });
    integrations = new IntegrationService({
      repos: mdb.repos,
      registry: new ExtensionRegistry(),
      vault,
      inline: new InlineSecrets(vault, events),
      events,
    });
    integrations.create(
      { name: 'gh', provider: 'github', url: 'https://github.com', auth: { method: 'token', secret: { value: TOKEN } }, settings: { owner: 'acme' } },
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
    gh = new FakeGitHub();
    clock = Date.parse('2026-11-24T12:00:00Z');
  });
  afterEach(() => mdb.close());

  const pushed = () =>
    mdb.repos.events
      .list({ type: 'repo.pushed', order: 'asc' })
      .map((e) => e.data as { branch: string; before: string | null; after: string | null });

  it('reports main A → B → C → B and a second deletion of a re-created branch', async () => {
    const p = new IntegrationPoller({
      repos: mdb.repos,
      integrations,
      events,
      fetch: gh.fetch,
      now: () => clock,
      defaultSeconds: () => 300,
    });
    const row = (): IntegrationRow => mdb.repos.integrations.byName('gh')!;
    const pass = async (branches: Record<string, string>) => {
      gh.branches = branches;
      clock += 300_000;
      await p.pollIntegration(row());
    };
    await p.pollIntegration(row()); // baseline: main = a
    await pass({ main: sha('b'), feature: sha('f') }); // main a→b, feature created
    await pass({ main: sha('c') }); // main b→c (a bad push), feature deleted
    await pass({ main: sha('b'), feature: sha('f') }); // revert: force-push main back to b; feature re-created
    await pass({ main: sha('b') }); // feature deleted again
    expect(pushed().map((e) => `${e.branch} ${e.before?.[0] ?? '-'}→${e.after?.[0] ?? '-'}`)).toEqual([
      'main a→b',
      'feature -→f',
      'main b→c',
      'feature f→-',
      'main c→b',
      'feature -→f',
      'feature f→-',
    ]);
  });
});
