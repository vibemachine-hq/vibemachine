// Generic git ops (SPEC §17.44.6, task VM-821) on a migrated git integration: until the git adapters move (M15) the
// ops run on the legacy git provider the integration mirrors, for the project whose git provider it is, on the
// project's own repos; a rate limit caps a run's calls per minute.
import { ExtensionRegistry } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { PermissionService } from '../auth/permissions.js';
import type { Grant } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/index.js';
import { FakeGitProvider } from '../git/index.js';
import { Redactor } from '../redact.js';
import { InlineSecrets, SecretVault } from '../secrets/index.js';
import { gitOps, IntegrationOpsService } from './ops.js';
import { IntegrationService } from './service.js';

describe('git ops through a migrated git integration (VM-821)', () => {
  let mdb: MasterDatabase;
  let git: FakeGitProvider;
  let ops: IntegrationOpsService;
  let run: Grant;
  let projectGit: string | undefined;
  let rate: number;

  beforeEach(() => {
    mdb = memoryDb();
    git = new FakeGitProvider('vibem');
    git.issues.set('shop-app', [{ number: 4, title: 'Bug', body: 'b', state: 'open', labels: [] } as never]);
    projectGit = 'home';
    rate = 60;
    const project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
    mdb.repos.repos.create({
      provider_access: true,
      project_id: project.id,
      name: 'app',
      role: 'code',
      remote: 'https://gitea.example.com/vibem/shop-app.git',
    });
    const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
    const vault = new SecretVault({ repos: mdb.repos, key: Buffer.alloc(32, 6), redactor: new Redactor() });
    const integrations = new IntegrationService({
      repos: mdb.repos,
      registry: new ExtensionRegistry(),
      vault,
      inline: new InlineSecrets(vault, events),
      events,
    });
    const created = integrations.create(
      {
        name: 'home',
        provider: 'gitea',
        url: 'https://gitea.example.com',
        auth: { method: 'token', secret: { value: 'fake-gitea-token-for-ops' } },
      },
      'owner',
    );
    mdb.repos.integrations.update(created.id, { migrated_table: 'git_providers', migrated_key: 'home' });
    ops = new IntegrationOpsService({
      integrations,
      repos: mdb.repos,
      permissions: new PermissionService(mdb.repos),
      events,
      legacyGit: (name) => (name === 'home' ? git : undefined),
      projectGitName: () => projectGit,
      ratePerMinute: () => rate,
    });
    const r = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    } as never);
    run = { kind: 'run', run: r.id, project: project.id };
  });
  afterEach(() => mdb.close());

  it('offers the git ops the provider implements and runs them on the provider repo', async () => {
    expect(ops.list('home', { grant: run }).map((o) => [o.name, o.allowed])).toEqual([
      ['pr.get', true],
      ['pr.comments', true],
      ['issue.list', true],
      ['issue.comments', true],
      ['issue.comment', false],
    ]);
    const res = await ops.call('home', 'issue.list', { args: { repo: 'app' } }, { grant: run }, 'run');
    expect(res.result).toEqual([expect.objectContaining({ number: 4, title: 'Bug' })]);
    expect(git.calls).toContain('listIssues:shop-app');
  });

  it('is not usable once the project uses another git provider (and no role names it)', () => {
    projectGit = 'other';
    expect(() => ops.list('home', { grant: run })).toThrow(/not found/);
  });

  it('rate-limits a run', async () => {
    rate = 1;
    await ops.call('home', 'issue.list', { args: { repo: 'app' } }, { grant: run }, 'run');
    await expect(
      ops.call('home', 'issue.list', { args: { repo: 'app' } }, { grant: run }, 'run'),
    ).rejects.toMatchObject({ statusCode: 429 });
  });

  it('issue.comment posts through the provider', async () => {
    const op = gitOps(() => git).find((o) => o.name === 'issue.comment')!;
    await op.run({} as never, { number: 4, body: 'Fixed in VM-1' }, { repo: 'shop-app' });
    expect(git.posted).toEqual([{ repo: 'shop-app', number: 4, body: 'Fixed in VM-1', close: false }]);
  });
});
