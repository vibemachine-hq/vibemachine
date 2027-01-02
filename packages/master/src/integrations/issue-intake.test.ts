// Issue intake rules (task VM-843, part VM-1225): each condition and mode, the daily limit, duplicates and the defaults.
import { DEFAULT_CONFIG, resolveConfig, type IssueIntakeRule } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { GitProviderError } from '../git/provider.js';
import { FakeGitProvider } from '../git/fake.js';
import {
  decideIssueIntake,
  issueAuthorLookup,
  ruleMatches,
  trustMatches,
  type IssueIntakeIssue,
} from './issue-intake.js';

const issue = (over: Partial<IssueIntakeIssue> = {}): IssueIntakeIssue => ({
  repo: 'acme/shop',
  labels: [],
  trust: null,
  ...over,
});
const quiet = { author_issues_today: 0 };
const settings = (rules: IssueIntakeRule[], rate_limit_per_day = 0) => ({ rules, rate_limit_per_day });

describe('issue intake trust (VM-1225)', () => {
  it('a rule matches authors trusted at least as far: owner > collaborator > contributor > anyone', () => {
    const levels = ['owner', 'collaborator', 'contributor', null] as const;
    const table = (trust: IssueIntakeRule['trust']) => levels.map((t) => trustMatches({ trust }, issue({ trust: t })));
    expect(table('owner')).toEqual([true, false, false, false]);
    expect(table('collaborator')).toEqual([true, true, false, false]);
    expect(table('contributor')).toEqual([true, true, true, false]);
    expect(table('anyone')).toEqual([true, true, true, true]);
  });

  it('contributor counts merged pull requests: min_merged_prs (default 1); collaborators always pass', () => {
    const rule = { trust: 'contributor' as const, min_merged_prs: 3 };
    expect(trustMatches(rule, issue({ trust: 'contributor', merged_prs: 2 }))).toBe(false);
    expect(trustMatches(rule, issue({ trust: 'contributor', merged_prs: 3 }))).toBe(true);
    expect(trustMatches(rule, issue({ trust: null, merged_prs: 5 }))).toBe(true); // known PRs, no association
    expect(trustMatches(rule, issue({ trust: 'collaborator', merged_prs: 0 }))).toBe(true);
    expect(trustMatches({ trust: 'contributor' }, issue({ trust: 'contributor' }))).toBe(true); // reported, count unknown
    expect(trustMatches({ trust: 'contributor' }, issue({ trust: null }))).toBe(false);
  });
});

describe('issue intake filters (VM-1225)', () => {
  it('labels: any of them, case-insensitive; repos: name or full path', () => {
    const rule: IssueIntakeRule = { trust: 'anyone', labels: ['Bug', 'security'], repos: ['shop'], mode: 'auto' };
    expect(ruleMatches(rule, issue({ labels: ['bug'] }))).toBe(true);
    expect(ruleMatches(rule, issue({ labels: ['SECURITY', 'x'] }))).toBe(true);
    expect(ruleMatches(rule, issue({ labels: ['feature'] }))).toBe(false);
    expect(ruleMatches(rule, issue({ labels: [] }))).toBe(false);
    expect(ruleMatches(rule, issue({ repo: 'acme/blog', labels: ['bug'] }))).toBe(false);
    expect(ruleMatches(rule, issue({ repo: 'shop', labels: ['bug'] }))).toBe(true);
    expect(ruleMatches({ ...rule, repos: ['acme/shop'] }, issue({ labels: ['bug'] }))).toBe(true);
    // The sync also offers the VibeMachine repo name and the provider's short name (VM-1227).
    const aliased = issue({ repo: 'acme/p-shop', repo_names: ['shop', 'p-shop'], labels: ['bug'] });
    expect(ruleMatches(rule, aliased)).toBe(true);
    expect(ruleMatches({ ...rule, repos: ['blog'] }, aliased)).toBe(false);
    expect(ruleMatches({ trust: 'anyone', labels: [], repos: [], mode: 'auto' }, issue())).toBe(true); // empty = any
  });
});

describe('issue intake decisions (VM-1225)', () => {
  it('the first matching rule decides each mode; auto keeps its status; no match = ignore', () => {
    const rules: IssueIntakeRule[] = [
      { trust: 'anyone', labels: ['spam'], mode: 'ignore' },
      { trust: 'collaborator', labels: ['urgent'], mode: 'auto', status: 'ready' },
      { trust: 'collaborator', mode: 'auto' },
      { trust: 'contributor', mode: 'confirm' },
    ];
    const s = settings(rules);
    expect(decideIssueIntake(s, issue({ trust: 'owner', labels: ['spam'] }), quiet)).toMatchObject({
      mode: 'ignore',
      rule: 0,
    });
    expect(decideIssueIntake(s, issue({ trust: 'collaborator', labels: ['urgent'] }), quiet)).toMatchObject({
      mode: 'auto',
      status: 'ready',
      rule: 1,
    });
    expect(decideIssueIntake(s, issue({ trust: 'owner' }), quiet)).toMatchObject({
      mode: 'auto',
      status: 'backlog',
      rule: 2,
    });
    const contributor = decideIssueIntake(s, issue({ trust: 'contributor' }), quiet);
    expect(contributor).toMatchObject({ mode: 'confirm', rule: 3 });
    expect(contributor.reason).toBe('rule 4 (trust contributor (1+ merged PRs)): confirm');
    expect(decideIssueIntake(s, issue({ trust: null }), quiet)).toEqual({
      mode: 'ignore',
      status: 'backlog',
      rule: null,
      reason: 'no intake rule matches',
    });
  });

  it('over the daily limit auto asks first and confirm ignores; the repo owner is exempt; 0 = no limit', () => {
    const s = settings(
      [
        { trust: 'collaborator', mode: 'auto' },
        { trust: 'anyone', mode: 'confirm' },
      ],
      3,
    );
    const busy = { author_issues_today: 3 };
    expect(decideIssueIntake(s, issue({ trust: 'collaborator' }), { author_issues_today: 2 }).mode).toBe('auto');
    const limited = decideIssueIntake(s, issue({ trust: 'collaborator' }), busy);
    expect(limited.mode).toBe('confirm');
    expect(limited.reason).toMatch(/filed 3 issues today \(limit 3\): confirm$/);
    expect(decideIssueIntake(s, issue(), busy).mode).toBe('ignore');
    expect(decideIssueIntake(s, issue({ trust: 'owner' }), busy).mode).toBe('auto');
    expect(decideIssueIntake({ ...s, rate_limit_per_day: 0 }, issue(), { author_issues_today: 999 }).mode).toBe(
      'confirm',
    );
  });

  it('a likely duplicate of an open task turns auto into confirm with the task offered; ignore stays ignore', () => {
    const s = settings([
      { trust: 'anyone', labels: ['wontfix'], mode: 'ignore' },
      { trust: 'collaborator', mode: 'auto' },
      { trust: 'anyone', mode: 'confirm' },
    ]);
    const dup = { author_issues_today: 0, duplicate_of: 'VM-7' };
    expect(decideIssueIntake(s, issue({ trust: 'collaborator' }), dup)).toMatchObject({
      mode: 'confirm',
      duplicate_of: 'VM-7',
      reason: 'rule 2 (trust collaborator): auto; looks like VM-7: confirm',
    });
    expect(decideIssueIntake(s, issue(), dup)).toMatchObject({ mode: 'confirm', duplicate_of: 'VM-7' });
    expect(decideIssueIntake(s, issue({ labels: ['wontfix'] }), dup)).not.toHaveProperty('duplicate_of');
    // Over the limit and a duplicate: the limit wins for confirm (ignored), auto still asks with the task offered.
    const both = { author_issues_today: 9, duplicate_of: 'VM-7' };
    expect(decideIssueIntake({ ...s, rate_limit_per_day: 2 }, issue(), both).mode).toBe('ignore');
    expect(decideIssueIntake({ ...s, rate_limit_per_day: 2 }, issue({ trust: 'collaborator' }), both)).toMatchObject({
      mode: 'confirm',
      duplicate_of: 'VM-7',
    });
  });

  it('defaults: the owner and collaborators get a backlog task, everyone else a card; config validates the rules', () => {
    const intake = DEFAULT_CONFIG.integrations.issue_intake;
    expect(intake).toMatchObject({ rate_limit_per_day: 5, comment_task_key: true, close_on_done: true });
    for (const trust of ['owner', 'collaborator'] as const) {
      expect(decideIssueIntake(intake, issue({ trust }), quiet)).toMatchObject({ mode: 'auto', status: 'backlog' });
    }
    for (const trust of ['contributor', null] as const) {
      expect(decideIssueIntake(intake, issue({ trust }), quiet).mode).toBe('confirm');
    }
    const project = { integrations: { issue_intake: { rules: [{ trust: 'anyone', mode: 'auto', status: 'ready' }] } } };
    expect(resolveConfig({ project } as never).config.integrations.issue_intake.rules).toEqual([
      { trust: 'anyone', mode: 'auto', status: 'ready' },
    ]);
    const bad = { integrations: { issue_intake: { rules: [{ trust: 'friends', mode: 'auto' }] } } };
    expect(() => resolveConfig({ project: bad } as never)).toThrow(/issue_intake\.rules\.0\.trust/);
  });
});

describe('issue author lookup per sync pass (VM-1226)', () => {
  it('asks the provider once per repo and author; trusts what the issue reports for owners and collaborators', async () => {
    const git = new FakeGitProvider();
    git.setIssueAuthor('ann', { trust: 'contributor', merged_prs: 4 });
    const lookup = issueAuthorLookup(git);
    expect(await lookup('shop', { author: 'ann' })).toEqual({ trust: 'contributor', merged_prs: 4 });
    expect(await lookup('shop', { author: 'Ann' })).toEqual({ trust: 'contributor', merged_prs: 4 });
    expect(await lookup('blog', { author: 'ann' })).toEqual({ trust: 'contributor', merged_prs: 4 });
    expect(await lookup('shop', { author: 'bob', authorTrust: 'collaborator' })).toEqual({ trust: 'collaborator' });
    expect(await lookup('shop', { author: 'eve', authorTrust: null })).toEqual({ trust: null, merged_prs: 0 });
    expect(git.authorLookups).toEqual(['shop:ann', 'blog:ann', 'shop:eve']);
    // A reported contributor keeps that trust when the lookup knows no more.
    git.setIssueAuthor('cid', { trust: null, merged_prs: null });
    expect(await lookup('shop', { author: 'cid', authorTrust: 'contributor' })).toEqual({
      trust: 'contributor',
      merged_prs: null,
    });
  });

  it('goes by the account id where the issue has one: the name never counts (VM-2271)', async () => {
    const git = new FakeGitProvider();
    git.setIssueAuthor('ann', { trust: 'collaborator', merged_prs: null });
    git.setIssueAuthor('id-1', { trust: 'collaborator', merged_prs: null });
    const lookup = issueAuthorLookup(git);
    expect((await lookup('SHOP', { author: 'Ann', authorId: 'id-1' })).trust).toBe('collaborator');
    expect((await lookup('SHOP', { author: 'Ann', authorId: 'id-2' })).trust).toBeNull();
    expect(await lookup('SHOP', { author: 'Ann', authorId: null })).toEqual({ trust: null });
    expect(git.authorLookups).toEqual(['SHOP:id-1', 'SHOP:id-2']);
  });

  it('a provider without the lookup, a failing one or no author: what the issue said, else unknown', async () => {
    const filed = { author: 'Ann', authorId: 'ann' };
    const byId = issueAuthorLookup({
      issueAuthor: async (_repo, id) => {
        if (id === 'down') throw new Error('timeout');
        return { trust: id === 'ann' ? 'owner' : null, merged_prs: null };
      },
    });
    expect((await byId('shop', { ...filed, creatorId: 'ann' })).trust).toBe('owner');
    expect((await byId('shop', { ...filed, creatorId: 'eve' })).trust).toBeNull();
    expect((await byId('shop', { ...filed, creatorId: null })).trust).toBeNull();
    expect(await byId('shop', { ...filed, creatorId: 'down' })).toMatchObject({ trust: null, failed: 'timeout' });
    expect(await issueAuthorLookup({})('shop', { author: 'ann', authorTrust: 'contributor' })).toEqual({
      trust: 'contributor',
    });
    expect(await issueAuthorLookup({})('shop', { author: 'ann' })).toEqual({ trust: null });
    const failing = { issueAuthor: () => Promise.reject(new Error('down')) };
    expect(await issueAuthorLookup(failing)('shop', { author: 'ann' })).toEqual({ trust: null, failed: 'down' });
    // The provider knows no such login: an answer, not a failure (VM-2313).
    const gone = { issueAuthor: () => Promise.reject(new GitProviderError('invalid', 'no such user', 422)) };
    expect(await issueAuthorLookup(gone)('shop', { author: 'ann' })).toEqual({ trust: null });
    const git = new FakeGitProvider();
    expect(await issueAuthorLookup(git)('shop', { author: '' })).toEqual({ trust: null });
    expect(git.authorLookups).toEqual([]);
  });
});
