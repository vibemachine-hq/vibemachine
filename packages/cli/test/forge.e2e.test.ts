// `vibem pr ls|show` and `vibem issue ls|show|comment` (task VM-1056) against a real test master: an integration
// whose git facet is a fake git provider, named by the project's repo_host role; the commands name the role, not the
// integration, and the master runs the generic git ops with the integration's credential.
import type { IntegrationFacets } from '@vibem/shared';
import { FakeIntegrationAdapter } from '@vibem/shared/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeGitProvider } from '../../master/src/git/index.js';
import { main } from '../src/index.js';
import { fakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

/** The fake adapter without its own ops, with a git facet: the generic git ops apply. */
class GitHubLike extends FakeIntegrationAdapter {
  override readonly ops = [];
  readonly facets: IntegrationFacets;
  constructor(readonly git: FakeGitProvider) {
    super('forgehub', ['git']);
    this.facets = { git: () => git };
  }
}

const git = new FakeGitProvider('acme');
let m: TestMaster;
let runToken: string;

beforeAll(async () => {
  m = await startTestMaster({ adapters: [new GitHubLike(git)] });
  const shop = m.db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  m.db.repos.repos.create({
    provider_access: true,
    project_id: shop.id,
    name: 'app',
    role: 'code',
    remote: 'https://forge.example.com/acme/shop-app.git',
  });
  git.repos.set('shop-app', {} as never);
  await git.openPullRequest({ repo: 'shop-app', head: 'feat/cart', base: 'main', title: 'Add cart', body: '' });
  await git.openPullRequest({ repo: 'shop-app', head: 'fix/old', base: 'main', title: 'Old fix', body: '' });
  await git.commentIssue('shop-app', 2, '', { close: true });
  git.comments.set('shop-app#1', [
    {
      id: 1,
      kind: 'review',
      author: 'rev',
      body: 'Looks good',
      path: null,
      state: 'APPROVED',
      url: null,
      createdAt: '2026-12-01T10:00:00Z',
    },
  ]);
  git.issues.set('shop-app', [
    {
      number: 5,
      title: 'Checkout breaks',
      body: 'Steps: open the cart',
      state: 'open',
      labels: ['bug'],
      url: 'https://forge.example.com/acme/shop-app/issues/5',
      author: 'ann',
      updatedAt: '2026-12-02T09:00:00Z',
    },
    {
      number: 3,
      title: 'Done thing',
      body: '',
      state: 'closed',
      labels: [],
      url: 'https://forge.example.com/acme/shop-app/issues/3',
      author: 'bob',
      updatedAt: '2026-11-02T09:00:00Z',
    },
  ]);
  const owner = async (argv: string[], stdin?: string) => (await run(m.owner, argv, stdin)).code;
  expect(
    await owner(
      ['integration', 'add', 'forge', '--provider', 'forgehub', '--url', 'https://forge.example.com', '--token', '-'],
      'forge-credential-value-4711\n',
    ),
  ).toBe(0);
  expect(await owner(['integration', 'use', 'forge', '--role', 'repo_host', '-p', 'shop'])).toBe(0);
  const r = m.db.repos.runs.create({
    project_id: shop.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  } as never);
  runToken = m.tokens.create({ scope: `run:${r.id}` }).secret;
});
afterAll(async () => {
  await m.close();
});

async function run(token: string, argv: string[], stdin?: string) {
  const io = fakeIO({
    env: { VIBEM_API: m.url, VIBEM_TOKEN: token, VIBEM_PROJECT: 'shop' },
    ...(stdin !== undefined ? { stdin } : {}),
  });
  const code = await main(argv, io);
  return { code, out: io.stdout.join('\n'), err: io.stderr.join('\n') };
}

describe('vibem pr / vibem issue (VM-1056)', () => {
  it('a run lists and shows pull requests of its repo host without naming the integration or the repo', async () => {
    const ls = await run(runToken, ['pr', 'ls']);
    expect(ls, ls.err).toMatchObject({ code: 0 });
    expect(ls.out.split('\n')).toEqual([expect.stringMatching(/^# untrusted/), '#1  open  feat/cart → main  Add cart']);
    const all = await run(runToken, ['pr', 'ls', '--state', 'all', '--repo', 'app']);
    expect(all.out).toMatch(/#2 {2}closed {2}fix\/old → main {2}Old fix/);
    expect((await run(runToken, ['pr', 'ls', '--state', 'merged'])).code).toBe(2);

    const show = await run(runToken, ['pr', 'show', '1']);
    expect(show.code).toBe(0);
    expect(show.out).toMatch(/^#1 open {2}feat\/cart → main$/m);
    expect(show.out).toMatch(/title: Add cart/);
    expect(show.out).toMatch(/comments: 1\n {2}2026-12-01T10:00 {2}rev {2}review APPROVED {2}Looks good/);
    const missing = await run(runToken, ['pr', 'show', '#9']);
    expect(missing).toMatchObject({ code: 1, err: 'pull request #9 not found (forge)' });
  });

  it('lists and shows issues; comments only with ops_write (owner yes, a dev run by default no)', async () => {
    const ls = await run(runToken, ['issue', 'ls']);
    expect(ls.code, ls.err).toBe(0);
    expect(ls.out).toMatch(/#5 {2}open {2}2026-12-02 {2}\[bug\] {2}Checkout breaks/);
    expect(ls.out).not.toMatch(/Done thing/);
    expect((await run(runToken, ['issue', 'ls', '--state', 'all'])).out).toMatch(/#3 {2}closed/);

    const show = await run(runToken, ['issue', 'show', '5', '--json']);
    expect(JSON.parse(show.out)).toMatchObject({
      integration: 'forge',
      op: 'issue.get',
      untrusted: true,
      result: { number: 5, labels: ['bug'], comments: [] },
    });

    const denied = await run(runToken, ['issue', 'comment', '5', 'Fixed']);
    expect(denied.code).toBe(1);
    expect(denied.err).toMatch(/permission|denied|not allowed/i);
    const ok = await run(m.owner, ['issue', 'comment', '5', '-'], 'Fixed in VM-1\n');
    expect(ok).toMatchObject({ code: 0, out: 'commented on issue #5 (forge)' });
    expect(git.posted).toContainEqual({ repo: 'shop-app', number: 5, body: 'Fixed in VM-1', close: false });
  });
});
