import type { Integration, Repo } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import {
  webhookPingText,
  integrationBlock,
  issueSyncBlock,
  linkComments,
  jobWaits,
  mirrorForm,
  mirrorFormError,
  mirrorsBody,
  mirrorStatus,
  pushLine,
  remoteHint,
  remoteProblem,
  repoBody,
  repoForm,
  repoHosting,
  gitHosts,
  syncReportText,
  type MirrorPushResult,
  withRemote,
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
    expect(repoBody({ ...f, name: 'lib', credentialInput: { value: 'u:p' } }, null)).toMatchObject({
      credential: { value: 'u:p' },
    });
    expect(repoBody({ ...repoForm(repo), credentialInput: { value: 'new' } }, repo)).toEqual({
      credential: { value: 'new' },
    });
  });

  it('a new credential goes when the remote turns from http(s) to ssh or back; the stored one stays (VM-2624)', () => {
    const https = { ...repoForm(null), name: 'lib', remote: 'https://git.example.com/me/lib.git' };
    const token = { ...https, credentialInput: { value: 'tok' } };
    expect(withRemote(token, 'https://git.example.com/me/lib2.git').credentialInput).toEqual({ value: 'tok' });
    const ssh = withRemote(token, 'git@git.example.com:me/lib.git');
    expect(repoBody(ssh, null)).toEqual({ name: 'lib', role: 'code', remote: 'git@git.example.com:me/lib.git' });
    expect(withRemote({ ...ssh, credentialInput: { secret: 'LIB_SSH' } }, https.remote).credentialInput).toBeNull();
    const stored = { ...repoForm(repo), credentialInput: { value: 'new' } };
    expect(withRemote(stored, 'ssh://git@git.example.com/me/x.git')).toMatchObject({
      credential: stored.credential,
      credentialInput: null,
    });
  });

  it('a picked secret is sent by name, and dropping the pick keeps the stored one (VM-2563)', () => {
    const picked = { ...repoForm(repo), credentialInput: { secret: 'OTHER' } };
    expect(repoBody(picked, repo)).toEqual({ credential: 'OTHER' });
    // What SecretField sends when the source is switched back to "Paste value".
    expect(repoBody({ ...picked, credentialInput: null, path: 'x' }, repo)).toEqual({ path: 'x' });
    expect(repoBody({ ...picked, credentialInput: { secret: 'GH_BOT' } }, repo)).toEqual({});
    const mirror = { name: 'gh', url: 'https://github.example.com/a/b.git', credential: 'GH', auto: true };
    const form = { ...mirrorForm(mirror), credentialInput: { secret: 'OTHER' } };
    expect(mirrorsBody([mirror], 'gh', form)[0]).toMatchObject({ credential: 'OTHER' });
    expect(mirrorsBody([mirror], 'gh', { ...form, credentialInput: null })[0]).toMatchObject({ credential: 'GH' });
  });

  it('an edit sends changed fields; clearing the credential sends null', () => {
    const f = repoForm(repo);
    expect(repoBody(f, repo)).toEqual({});
    expect(repoBody({ ...f, merge_to: 'develop', credential: '' }, repo)).toEqual({
      merge_to: 'develop',
      credential: null,
    });
  });

  it('an emptied path or branch stores the default its placeholder names (VM-2555)', () => {
    const r = { ...repo, default_branch: 'trunk', merge_to: 'develop' };
    const f = repoForm(r);
    expect(repoBody({ ...f, merge_to: ' ' }, r)).toEqual({ merge_to: 'trunk' });
    expect(repoBody({ ...f, merge_to: '', default_branch: '' }, r)).toEqual({
      merge_to: 'main',
      default_branch: 'main',
    });
    expect(repoBody({ ...f, path: '' }, r)).toEqual({ path: 'app' });
    const workspace = { ...r, name: 'workspace', role: 'workspace' as const, path: '.' };
    expect(repoBody({ ...repoForm(workspace), path: '' }, workspace)).toEqual({});
  });

  it('an emptied remote is refused, and the hint promises a hosted repo only to a new one (VM-2555)', () => {
    const f = { ...repoForm(repo), remote: '' };
    expect(remoteProblem(f, repo)).toContain('A remote is required');
    expect(remoteProblem(repoForm(repo), repo)).toBeNull();
    expect(remoteHint(f, repo, true)).not.toContain('Empty');
    // A repo that never had a remote can still be edited.
    const local = { ...repo, remote: '' };
    expect(remoteProblem(repoForm(local), local)).toBeNull();
    expect(remoteHint(repoForm(local), local, true)).toContain('runs cannot start');
    const fresh = repoForm(null);
    expect(remoteProblem(fresh, null)).toBeNull();
    expect(remoteHint(fresh, null, true)).toContain('created on the git provider');
    expect(remoteHint(fresh, null, false)).toContain('Empty = no remote');
    const reference = { ...fresh, role: 'reference' as const };
    expect(remoteProblem(reference, null)).toContain('needs a remote');
    expect(remoteHint(reference, null, true)).toContain('Required');
  });
});

describe('git host of a new repo (VM-3117)', () => {
  it('sends host, name and visibility only where the master takes them', () => {
    const f = { ...repoForm(null), name: 'port', host: 'personal', remote_name: ' my-port ' };
    expect(repoBody(f, null)).toEqual({ name: 'port', role: 'code', host: 'personal', remote_name: 'my-port' });
    expect(repoBody({ ...f, visibility: 'public' }, null)).toMatchObject({ visibility: 'public' });
    const remote = 'https://git.example.com/me/port.git';
    expect(repoBody({ ...f, remote, visibility: 'public' }, null)).toEqual({
      name: 'port',
      role: 'code',
      host: 'personal',
      remote,
    });
    expect(repoBody({ ...f, remote, role: 'reference' }, null)).toEqual({ name: 'port', role: 'reference', remote });
    expect(repoBody({ ...repoForm(null), name: 'app' }, null)).toEqual({ name: 'app', role: 'code' });
    expect(remoteHint(f, null, true)).toContain('created on personal');
  });

  it("offers enabled git integrations the project may use, not the project's own", () => {
    const row = (name: string, more: object = {}) =>
      ({
        name,
        kinds: ['git'],
        enabled: true,
        allowed_projects: [],
        migrated_from: null,
        ...more,
      }) as unknown as Integration;
    const rows = [
      row('home', { migrated_from: { table: 'git_providers', key: 'home' } }),
      row('built in', { migrated_from: { table: 'builtin', key: 'builtin' } }),
      row('forge'),
      row('off', { enabled: false }),
      row('chat', { kinds: ['notify'] }),
      row('mine', { allowed_projects: ['P1'] }),
      row('theirs', { allowed_projects: ['P2'] }),
    ];
    expect(gitHosts(rows, 'P1', 'home').map((h) => h.host)).toEqual(['builtin', 'forge', 'mine']);
  });

  it('a repo on its own host is no generic remote; pull requests follow that host', () => {
    const r = {
      remote: 'https://git.example.com/me/a.git',
      credential: null,
      host: 'forge',
      role: 'code',
      readonly: false,
    } as const;
    const forge = {
      kind: 'forgejo',
      url: 'https://git.example.com',
      poll_minutes: 5,
      capabilities: { pull_requests: true },
    };
    expect(repoHosting(r, forge)).toMatchObject({ label: 'forge', generic: false });
    expect(integrationBlock(r, forge)).toBeNull();
    expect(integrationBlock(r, null)).toContain('forge is not available');
    expect(repoHosting(r, null).features).toContain('not available');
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
    expect(gh.features).toContain('Missing: pull requests and issue sync');
    expect(repoHosting({ remote: 'git@github.com:o/r.git', credential: null }, builtin).label).toBe('generic · ssh');
    // An ssh remote with the owner's own key (VM-833): merged by the master, not polled.
    const keyed = repoHosting({ remote: 'git@github.com:o/r.git', credential: 'OWNER_SSH' }, builtin).features;
    expect(keyed).toContain('ssh key OWNER_SSH (vault)');
    expect(keyed).toContain('merged by the master');
    expect(keyed).not.toContain('polled every');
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

  it('with an issue tracker, issue sync does not depend on the git provider (VM-2319)', () => {
    const block = 'The git provider (the built-in git server) has no pull requests.';
    expect(issueSyncBlock(repo, block, true)).toBeNull();
    expect(issueSyncBlock(repo, block, false)).toBe(block);
    expect(issueSyncBlock({ ...repo, role: 'reference' }, 'Read-only repos are never merged.', true)).toMatch(/never/);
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
    expect(syncReportText({ ...zero, issues: 3, issues_pending: 1, issues_ignored: 2 })).toBe(
      'Synced: checked 0 pull requests and 3 issues, 1 issue waiting for you in the Inbox, 2 issues ignored.',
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
      diverged: [],
      scan: { status: 'findings', text: '2 findings · 2 commits', at: '2026-12-06T04:00:00.000Z', job_id: '4' },
      push: { sha: 'd'.repeat(40), at: '2026-12-06T01:00:00.000Z' },
      last: { result: 'blocked', at: '2026-12-06T04:00:00.000Z', job_id: '4', error: null },
    });
    expect(mirrorStatus(jobs.slice(2), 'R', 'gh').scan?.text).toBe('clean · 1 commit');
    expect(mirrorStatus(jobs.slice(2), 'R', 'gh').last?.result).toBe('awaiting approval');
    expect(mirrorStatus([], 'R', 'gh')).toEqual({ scan: null, push: null, last: null, active: false, diverged: [] });
  });
  it('a check that found the mirror up to date is no push (VM-3017)', () => {
    const jobs = [
      job('2', 'succeeded', { status: 'up_to_date', sha: 'd'.repeat(40) }),
      job('1', 'succeeded', { status: 'pushed', sha: 'd'.repeat(40) }),
    ];
    expect(mirrorStatus(jobs, 'R', 'gh')).toMatchObject({ last: { job_id: '1' }, push: { sha: 'd'.repeat(40) } });
  });
  it('reports a failed push with its error (VM-870)', () => {
    const failed = { ...job('6', 'failed', null), error: 'push of main to mirror gh failed: 403' };
    expect(mirrorStatus([failed, job('1', 'succeeded', { sha: 'd'.repeat(40) })], 'R', 'gh').last).toEqual({
      result: 'failed',
      at: '2026-12-06T06:00:00.000Z',
      job_id: '6',
      error: 'push of main to mirror gh failed: 403',
    });
  });
});

describe('jobWaits (VM-2644)', () => {
  it('holds until the queued push has ended, whatever its result; other jobs do not count', () => {
    const of = (status: string) => [
      { id: 'old', status: 'failed' },
      { id: 'new', status },
    ];
    expect(jobWaits([{ id: 'old', status: 'failed' }], 'new')).toBe(true); // the list is from before the push
    expect(['queued', 'running'].map((s) => jobWaits(of(s), 'new'))).toEqual([true, true]);
    expect(['succeeded', 'failed', 'cancelled'].map((s) => jobWaits(of(s), 'new'))).toEqual([false, false, false]);
  });
});

describe('pushLine (VM-915)', () => {
  const last = (result: MirrorPushResult) => ({ result, at: 't', job_id: 'j', error: null });
  it("says 'never pushed' only when no push was tried", () => {
    expect(pushLine({ push: null, last: null })).toBe('never');
    for (const r of ['failed', 'blocked', 'cancelled', 'awaiting approval'] as const) {
      expect(pushLine({ push: null, last: last(r) })).toBeNull(); // the "last push: …" line says it
    }
    const push = { sha: 'a'.repeat(40), at: 't0' };
    expect(pushLine({ push, last: last('failed') })).toBe(push);
  });
});

describe('mirror form (VM-870)', () => {
  const mirrors = [
    { name: 'vbt', url: 'https://github.example.com/a/vbt.git', credential: 'VBT_TOKEN', auto: true },
    { name: 'backup', url: 'https://git.example.com/b.git', credential: null, auto: false },
  ];
  it('toggles one mirror and sends the others unchanged, credentials by name', () => {
    expect(mirrorsBody(mirrors, 'VBT', { ...mirrorForm(mirrors[0]!), auto: false })).toEqual([
      { name: 'vbt', url: 'https://github.example.com/a/vbt.git', credential: 'VBT_TOKEN', auto: false },
      mirrors[1],
    ]);
  });
  it('adds with a pasted credential, removes, renames', () => {
    const added = mirrorsBody(mirrors, null, {
      name: ' gh ',
      url: 'https://github.example.com/a/b.git ',
      credential: 'X',
      credentialInput: { value: 'tok' },
      auto: false,
      public: true,
      force: false,
    });
    expect(added[2]).toEqual({
      name: 'gh',
      url: 'https://github.example.com/a/b.git',
      credential: { value: 'tok' },
      auto: false,
    });
    expect(mirrorsBody(mirrors, 'vbt', null)).toEqual([mirrors[1]]);
    expect(mirrorsBody(mirrors, 'backup', { ...mirrorForm(mirrors[1]!), name: 'bk' })[1]).toMatchObject({ name: 'bk' });
    expect(mirrorForm(null)).toEqual({
      name: '',
      url: '',
      credential: '',
      credentialInput: null,
      auto: false,
      public: true,
      force: false,
    });
  });
  it('a private mirror keeps its flag when another mirror changes; the form turns it on and off (VM-1365)', () => {
    const withPrivate = [mirrors[0]!, { ...mirrors[1]!, public: false }];
    expect(mirrorForm(withPrivate[1]!).public).toBe(false);
    expect(mirrorsBody(withPrivate, 'vbt', { ...mirrorForm(withPrivate[0]!), auto: false })[1]).toEqual({
      ...mirrors[1],
      public: false,
    });
    expect(mirrorsBody(withPrivate, 'backup', { ...mirrorForm(withPrivate[1]!), public: true })[1]).toEqual(mirrors[1]);
    expect(mirrorsBody(mirrors, 'vbt', { ...mirrorForm(mirrors[0]!), public: false })[0]).toMatchObject({
      name: 'vbt',
      public: false,
    });
  });
  it('a one-way mirror keeps its flag when another mirror changes; the form turns it on and off (VM-1561)', () => {
    const withForce = [mirrors[0]!, { ...mirrors[1]!, force: true }];
    expect(mirrorForm(withForce[1]!).force).toBe(true);
    expect(mirrorsBody(withForce, 'vbt', { ...mirrorForm(withForce[0]!), auto: false })[1]).toEqual({
      ...mirrors[1],
      force: true,
    });
    expect(mirrorsBody(withForce, 'backup', { ...mirrorForm(withForce[1]!), force: false })[1]).toEqual(mirrors[1]);
  });
  it('explains what blocks a save', () => {
    const f = mirrorForm(null);
    expect(mirrorFormError(f, mirrors, null)).toBe('Give the mirror a name.');
    expect(mirrorFormError({ ...f, name: 'a b' }, mirrors, null)).toMatch(/letters, digits/);
    expect(mirrorFormError({ ...f, name: 'VBT' }, mirrors, null)).toBe('A mirror named VBT exists.');
    expect(mirrorFormError({ ...f, name: 'VBT', url: 'https://x.example.com/y' }, mirrors, 'vbt')).toBeNull();
    expect(mirrorFormError({ ...f, name: 'gh' }, mirrors, null)).toBe('Give the mirror URL.');
    expect(mirrorFormError({ ...f, name: 'gh', url: 'https://u:p@x.example.com/y' }, mirrors, null)).toMatch(
      /no password/,
    );
    expect(mirrorFormError({ ...f, name: 'gh', url: 'https://x.example.com/y' }, mirrors, null)).toBeNull();
  });
});

describe('webhook install result (VM-2195)', () => {
  it('says whether the test delivery came', () => {
    const url = 'https://vm.example.com/api/v1/webhooks/gitea/shop';
    const said = (ping: 'received' | 'not_received' | 'sent' | 'not_sent' | undefined, kind = 'gitea') =>
      webhookPingText({ ping, url, repos: [{ status: 'created' }, { status: 'failed' }] }, kind);
    expect(said('received')).toEqual({
      tone: 'green',
      text: 'Test delivery received: the git server reaches VibeMachine.',
    });
    const lost = said('not_received');
    expect(lost.tone).toBe('red');
    expect(lost.text).toContain(`cannot reach ${url}`);
    expect(said('sent').tone).toBe('tx3');
    expect(said('not_sent', 'gitlab').text).toContain('sends no test delivery');
    expect(said(undefined, 'bitbucket').text).toContain('sends no test delivery');
    // Gitea and GitHub have one: this one failed.
    expect(said('not_sent').text).toContain('could not be sent');
  });

  it('says nothing about deliveries when no webhook was installed (VM-2557)', () => {
    const said = (...statuses: ('failed' | 'skipped')[]) =>
      webhookPingText({ ping: 'not_sent', url: 'https://x', repos: statuses.map((status) => ({ status })) }, 'gitea');
    expect(said('failed', 'skipped')).toEqual({
      tone: 'red',
      text: 'No webhook is installed. Fix the reason above, then install again.',
    });
    expect(said('skipped').text).toContain('no repo on the git provider');
    expect(said().text).toContain('no repo on the git provider');
  });
});
