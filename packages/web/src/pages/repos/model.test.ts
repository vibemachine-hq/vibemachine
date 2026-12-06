import type { Repo } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import {
  integrationBlock,
  linkComments,
  mirrorStatus,
  repoBody,
  repoForm,
  repoHosting,
  syncReportText,
} from './model.js';

const repo = {
  id: 'R1',
  version: 3,
  name: 'app',
  role: 'code',
  remote: 'https://github.com/me/app.git',
  path: 'repos/app',
  default_branch: 'main',
  merge_to: 'main',
  readonly: false,
  credential: 'GH_BOT',
  mirrors: [],
  push_allow: [],
  push_deny: [],
  agent_branch_pattern: 'vibem/*',
} as unknown as Repo;

describe('repo form (task 339)', () => {
  it('a new repo sends only what was filled in', () => {
    const f = { ...repoForm(null), name: ' docs ', role: 'reference' as const };
    expect(repoBody(f, null)).toEqual({ name: 'docs', role: 'reference' });
    expect(repoBody({ ...f, remote: 'git@github.com:me/d.git', readonly: true, credential: '' }, null)).toEqual({
      name: 'docs',
      role: 'reference',
      remote: 'git@github.com:me/d.git',
      readonly: true,
    });
  });

  it('a pasted credential is sent as {value} (VM-68)', () => {
    const f = repoForm(null);
    expect(repoBody({ ...f, name: 'lib', credentialValue: 'u:p' }, null)).toMatchObject({
      credential: { value: 'u:p' },
    });
    expect(repoBody({ ...repoForm(repo), credentialValue: 'new' }, repo)).toEqual({ credential: { value: 'new' } });
  });

  it('an edit sends changed fields; clearing the credential sends null', () => {
    const f = repoForm(repo);
    expect(repoBody(f, repo)).toEqual({});
    expect(repoBody({ ...f, merge_to: 'develop', credential: '' }, repo)).toEqual({
      merge_to: 'develop',
      credential: null,
    });
  });
});

describe('repoHosting (task 324)', () => {
  const builtin = { kind: 'builtin', url: 'http://10.0.0.2:3100/git', poll_minutes: 5 };
  it('tells provider-hosted repos from generic remotes', () => {
    expect(
      repoHosting({ remote: 'http://10.0.0.2:3100/git/shop-workspace.git', credential: null }, builtin),
    ).toMatchObject({
      label: 'builtin',
      generic: false,
    });
    const gh = repoHosting({ remote: 'https://github.com/o/r.git', credential: 'GH_BOT' }, builtin);
    expect(gh).toMatchObject({ label: 'generic', generic: true });
    expect(gh.features).toContain('credential GH_BOT');
    expect(gh.features).toContain('polled every 5 min');
    expect(repoHosting({ remote: 'git@github.com:o/r.git', credential: null }, builtin).label).toBe('generic · ssh');
    expect(repoHosting({ remote: 'gitea:me/app', credential: null }, { ...builtin, kind: 'gitea' }).label).toBe(
      'gitea',
    );
    expect(repoHosting({ remote: '', credential: null }, builtin).label).toBe('local only');
  });
});

describe('integration and issue sync (VM-775)', () => {
  const gitea = {
    kind: 'gitea',
    url: 'https://gitea.example.com',
    poll_minutes: 5,
    capabilities: { pull_requests: true },
  };
  const onGitea = { ...repo, remote: 'https://gitea.example.com/vibem/app.git', credential: null };

  it('a repo on a provider with pull requests can use them', () => {
    expect(integrationBlock(onGitea, gitea)).toBeNull();
    expect(integrationBlock({ ...onGitea, remote: 'gitea:vibem/app' }, gitea)).toBeNull();
  });

  it('says why not: no pull requests, a generic remote, a read-only repo', () => {
    expect(
      integrationBlock(onGitea, {
        kind: 'builtin',
        url: null,
        poll_minutes: 5,
        capabilities: { pull_requests: false },
      }),
    ).toBe('The git provider (the built-in git server) has no pull requests.');
    expect(integrationBlock(repo, gitea)).toMatch(/generic remote/);
    expect(integrationBlock({ ...onGitea, remote: 'git@gitea.example.com:vibem/app.git' }, gitea)).toMatch(/ssh/);
    expect(integrationBlock({ ...onGitea, role: 'reference' }, gitea)).toMatch(/never merged/);
    expect(integrationBlock(onGitea, undefined)).toMatch(/Loading/);
  });

  it('comments of a link: newest first, the per-task copies folded, at most three', () => {
    const ev = (id: string, ts: string, link: string, body: string, extra: Record<string, unknown> = {}) => ({
      id,
      ts,
      type: 'git.comment',
      data: { link_id: link, author: 'owner', body, path: null, review_state: null, ...extra },
    });
    const events = [
      ev('1', '2026-12-05T10:00:00Z', 'L1', 'first'),
      ev('2', '2026-12-05T11:00:00Z', 'L1', 'second', { review_state: 'REQUEST_CHANGES' }),
      ev('3', '2026-12-05T11:00:00Z', 'L1', 'second', { review_state: 'REQUEST_CHANGES' }),
      ev('4', '2026-12-05T12:00:00Z', 'L2', 'other link'),
      ev('5', '2026-12-05T12:30:00Z', 'L1', 'third', { path: 'src/a.ts' }),
      ev('6', '2026-12-05T13:00:00Z', 'L1', 'fourth'),
      { id: '7', ts: '2026-12-05T14:00:00Z', type: 'git.pr_merged', data: { link_id: 'L1' } },
    ];
    const got = linkComments(events, 'L1');
    expect(got.map((c) => c.body)).toEqual(['fourth', 'third', 'second']);
    expect(got[1]).toMatchObject({ path: 'src/a.ts' });
    expect(got[2]).toMatchObject({ review_state: 'REQUEST_CHANGES' });
    expect(linkComments(events, 'L3')).toEqual([]);
  });

  it('the sync report in one line', () => {
    const zero = {
      pull_requests: 0,
      issues: 0,
      comments: 0,
      merged: 0,
      closed: 0,
      tasks_created: 0,
      tasks_done: 0,
      tasks_reopened: 0,
      tasks_cancelled: 0,
      issues_closed: 0,
    };
    expect(syncReportText(zero)).toBe('Synced: checked 0 pull requests and 0 issues.');
    expect(syncReportText({ ...zero, pull_requests: 1, issues: 2, comments: 1, merged: 1, tasks_done: 2 })).toBe(
      'Synced: checked 1 pull request and 2 issues, 1 new comment, 1 merged, 2 tasks done.',
    );
  });
});

describe('mirrorStatus (VM-869)', () => {
  const job = (id: string, status: string, result: Record<string, unknown> | null, mirror = 'gh') => ({
    id,
    status,
    params: { repo_id: 'R', mirror, branch: 'main' },
    result,
    ended_at: `2026-12-06T0${id}:00:00.000Z`,
    created_at: '2026-12-06T00:00:00.000Z',
  });
  it('takes the newest scan and the newest push of the mirror', () => {
    const jobs = [
      job('5', 'running', null),
      job('4', 'failed', {
        status: 'blocked',
        sha: 'b'.repeat(40),
        scan: { status: 'findings', commits: 2, findings: [{}, {}], gitleaks: 'gitleaks v8.30.1' },
      }),
      job('3', 'succeeded', { status: 'pushed', sha: 'a'.repeat(40), scan: { status: 'clean', commits: 1 } }, 'other'),
      job('2', 'succeeded', {
        status: 'awaiting_approval',
        sha: 'c'.repeat(40),
        scan: { status: 'clean', commits: 1, findings: [] },
      }),
      job('1', 'succeeded', { repo: 'code', sha: 'd'.repeat(40) }), // before VM-869: no status
    ];
    expect(mirrorStatus(jobs, 'R', 'gh')).toEqual({
      active: true,
      scan: { status: 'findings', text: '2 findings · 2 commits', at: '2026-12-06T04:00:00.000Z', job_id: '4' },
      push: { sha: 'd'.repeat(40), at: '2026-12-06T01:00:00.000Z' },
    });
    expect(mirrorStatus(jobs.slice(2), 'R', 'gh').scan?.text).toBe('clean · 1 commit');
    expect(mirrorStatus([], 'R', 'gh')).toEqual({ scan: null, push: null, active: false });
  });
});
