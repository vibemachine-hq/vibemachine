import { describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { EventBus } from '../events/bus.js';
import { ProjectService } from '../projects/service.js';
import { RepoService } from '../projects/repos.js';
import { FakeGitProvider } from './fake.js';
import { GitProviderError } from './provider.js';
import { providerRepoName, reconcileBranchProtection } from './protect.js';

describe('branch protection of hosted repos (task 287)', () => {
  it('provisioning protects the default branch after seeding; merge_to changes and new repos are protected too', async () => {
    const db = memoryDb();
    const git = new FakeGitProvider();
    const projects = new ProjectService({ db, git });
    const project = await projects.create({ name: 'Alpha', repos: [{ name: 'code' }] } as never, 'owner');
    expect(git.calls.indexOf('protectBranches:alpha-workspace:main')).toBeGreaterThan(
      git.calls.indexOf('seedFiles:alpha-workspace'),
    );
    expect([...git.protectedBranches.get('alpha-code')!]).toEqual(['main']);

    const repos = new RepoService({ db, git });
    const code = repos.load(project, 'code');
    repos.update(project, code, { merge_to: 'release' } as never, 'owner');
    await new Promise((r) => setTimeout(r, 10));
    expect([...git.protectedBranches.get('alpha-code')!].sort()).toEqual(['main', 'release']);
    await repos.create(project, { name: 'lib' } as never, 'owner');
    expect([...git.protectedBranches.get('alpha-lib')!]).toEqual(['main']);
    db.close();
  });

  it('a protection failure does not undo the project; the reconcile protects hosted repos only and logs failures', async () => {
    const db = memoryDb();
    const git = new FakeGitProvider();
    const original = git.protectBranches.bind(git);
    let fail = true;
    git.protectBranches = (input) =>
      fail ? Promise.reject(new GitProviderError('unavailable', 'gitea down')) : original(input);
    const events = new EventBus({ repos: db.repos, transaction: db.transaction });
    const project = await new ProjectService({ db, git, events }).create({ name: 'Beta' } as never, 'owner');
    expect(db.repos.projects.get(project.id)).toBeDefined();
    const event = db.repos.events.list({ limit: 10 }).find((e) => e.type === 'project.created')!;
    expect((event.data as { unprotected?: string[] }).unprotected).toEqual(['beta-workspace']);

    const rows = [
      ...db.repos.repos.list(project.id),
      {
        name: 'ext',
        remote: 'https://github.com/someone/ext.git',
        default_branch: 'main',
        merge_to: 'main',
        readonly: false,
      },
    ];
    const log: string[] = [];
    expect(await reconcileBranchProtection(git, rows, (m) => log.push(m))).toEqual({
      protected: [],
      failed: ['http://git.fake/vibem/beta-workspace.git'],
    });
    expect(log[0]).toMatch(/gitea down/);
    fail = false;
    expect((await reconcileBranchProtection(git, rows)).protected).toEqual([
      'http://git.fake/vibem/beta-workspace.git',
    ]);
    expect(await providerRepoName(git, 'https://github.com/someone/ext.git')).toBeNull();
    expect(await providerRepoName(git, 'http://git.fake/vibem/beta-workspace')).toBe('beta-workspace');
    db.close();
  });
});
