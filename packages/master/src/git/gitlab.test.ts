// GitLab provider (task VM-16) against a scripted REST API v4: no network, no real tokens.
import { describe, expect, it } from 'vitest';
import type { FetchLike } from './fetch.js';
import { GitLabProvider } from './gitlab.js';
import { blobSha } from './provider-http.js';

const TOKEN = 'fake-gitlab-token-for-tests'; // not a glpat- format: GitHub push protection (VM-59)
const P = '/api/v4/projects/acme%2Fteam%2Fapp';

interface Call {
  method: string;
  url: string;
  /** Raw path (encoded) + query. */
  path: string;
  headers: Record<string, string>;
  body: unknown;
}

type Handler = (c: Call) => [number, unknown?];

/** Scripted GitLab: handlers keyed by `METHOD <raw path>` (no query); unknown → 404. */
function scripted(handlers: Record<string, Handler>) {
  const calls: Call[] = [];
  const fetchFn: FetchLike = async (url, init) => {
    const u = new URL(url);
    const call: Call = {
      method: init.method ?? 'GET',
      url,
      path: u.pathname + u.search,
      headers: init.headers as Record<string, string>,
      body: init.body ? JSON.parse(init.body as string) : undefined,
    };
    calls.push(call);
    const h = handlers[`${call.method} ${u.pathname}`];
    const [status, body] = h ? h(call) : [404, { message: '404 Not Found' }];
    return new Response(body === undefined || status === 204 ? null : JSON.stringify(body), { status });
  };
  return { calls, fetchFn };
}

const project = (extra: Record<string, unknown> = {}) => ({
  id: 42,
  name: 'app',
  path: 'app',
  path_with_namespace: 'acme/team/app',
  namespace: { full_path: 'acme/team' },
  http_url_to_repo: 'https://gitlab.example.com/acme/team/app.git',
  ssh_url_to_repo: 'git@gitlab.example.com:acme/team/app.git',
  web_url: 'https://gitlab.example.com/acme/team/app',
  default_branch: 'main',
  visibility: 'private',
  empty_repo: false,
  ...extra,
});

const ns: Record<string, Handler> = {
  'GET /api/v4/user': () => [200, { username: 'tanuki' }],
  'GET /api/v4/namespaces/acme%2Fteam': () => [200, { id: 7, full_path: 'acme/team', kind: 'group' }],
  'GET /api/v4/namespaces/tanuki': () => [200, { id: 3, full_path: 'tanuki', kind: 'user' }],
};

function provider(
  fetchFn: FetchLike,
  opts: { owner?: string | null; token?: string | null; mergeCheckMs?: number } = {},
) {
  return new GitLabProvider({
    url: 'https://gitlab.example.com/',
    ...(opts.owner === null ? {} : { owner: opts.owner ?? 'acme/team' }),
    token: () => (opts.token === null ? undefined : (opts.token ?? TOKEN)),
    fetch: fetchFn,
    mergeCheckMs: opts.mergeCheckMs ?? 2_000,
  });
}

describe('GitLabProvider (VM-16)', () => {
  it('check() uses the PRIVATE-TOKEN header, names the namespace and the version', async () => {
    const s = scripted({ ...ns, 'GET /api/v4/version': () => [200, { version: '17.6.1' }] });
    const status = await provider(s.fetchFn).check();
    expect(status).toMatchObject({
      kind: 'gitlab',
      ok: true,
      url: 'https://gitlab.example.com',
      owner: 'acme/team',
      version: '17.6.1',
    });
    expect(s.calls[0]!.headers['private-token']).toBe(TOKEN);
    const mine = await provider(s.fetchFn, { owner: null }).check();
    expect(mine.owner).toBe('tanuki');
    const bad = scripted({ 'GET /api/v4/namespaces/acme%2Fteam': () => [401, { message: '401 Unauthorized' }] });
    const failed = await provider(bad.fetchFn).check();
    expect(failed).toMatchObject({ ok: false });
    expect(failed.error).toMatch(/GitLab refused/);
    expect(JSON.stringify(failed)).not.toContain(TOKEN);
  });

  it('creates a private project in the namespace; a taken path → exists', async () => {
    const s = scripted({
      ...ns,
      'POST /api/v4/projects': (c) =>
        (c.body as { name: string }).name === 'taken'
          ? [400, { message: { name: ['has already been taken'], path: ['has already been taken'] } }]
          : [201, project({ empty_repo: true, default_branch: null })],
    });
    const gl = provider(s.fetchFn);
    const repo = await gl.createRepo({ name: 'app' });
    expect(repo).toMatchObject({ owner: 'acme/team', name: 'app', fullName: 'acme/team/app', empty: true });
    expect(s.calls.find((c) => c.method === 'POST')!.body).toMatchObject({
      name: 'app',
      path: 'app',
      namespace_id: 7,
      visibility: 'private',
      initialize_with_readme: false,
      default_branch: 'main',
    });
    await expect(gl.createRepo({ name: 'taken' })).rejects.toMatchObject({ code: 'exists' });
  });

  it('gets and deletes projects by namespace path', async () => {
    const s = scripted({ ...ns, [`GET ${P}`]: () => [200, project()], [`DELETE ${P}`]: () => [202, {}] });
    const gl = provider(s.fetchFn);
    expect(await gl.getRepo('app')).toMatchObject({ cloneUrl: 'https://gitlab.example.com/acme/team/app.git' });
    expect(await gl.getRepo('nope')).toBeNull();
    expect(await gl.deleteRepo('app')).toBe(true);
    expect(await gl.deleteRepo('nope')).toBe(false);
  });

  it('seeds and commits in one commit through the commits API; unchanged files are skipped', async () => {
    let empty = true;
    const s = scripted({
      ...ns,
      [`GET ${P}`]: () => [200, project({ empty_repo: empty })],
      [`GET ${P}/repository/files/same.txt`]: () => [200, { blob_id: blobSha('same\n') }],
      [`GET ${P}/repository/files/docs%2Fchanged.md`]: () => [200, { blob_id: blobSha('old') }],
      [`POST ${P}/repository/commits`]: () => [201, { id: 'c1' }],
    });
    const gl = provider(s.fetchFn);
    await gl.seedFiles({ repo: 'app', message: 'Initial', files: [{ path: 'README.md', content: '# A' }] });
    const seed = s.calls.find((c) => c.method === 'POST')!.body as { branch: string; actions: { action: string }[] };
    expect(seed).toMatchObject({ branch: 'main', commit_message: 'Initial', author_name: 'VibeMachine' });
    expect(seed.actions).toEqual([
      { action: 'create', file_path: 'README.md', encoding: 'base64', content: Buffer.from('# A').toString('base64') },
    ]);
    empty = false;
    const res = await gl.commitFiles({
      repo: 'app',
      message: 'update',
      files: [
        { path: 'same.txt', content: 'same\n' },
        { path: 'docs/changed.md', content: 'new' },
        { path: 'added.txt', content: 'x' },
      ],
    });
    expect(res).toEqual({ commit: 'c1', changed: ['docs/changed.md', 'added.txt'] });
    const body = s.calls.filter((c) => c.method === 'POST').at(-1)!.body as { actions: { action: string }[] };
    expect(body.actions.map((a) => a.action)).toEqual(['update', 'create']);
    expect(
      await gl.commitFiles({ repo: 'app', message: 'n', files: [{ path: 'same.txt', content: 'same\n' }] }),
    ).toEqual({ commit: null, changed: [] });
  });

  it('protects branches (maintainers push, no force push), updating existing rules', async () => {
    const s = scripted({
      ...ns,
      [`GET ${P}/protected_branches`]: () => [200, [{ name: 'main' }]],
      [`PATCH ${P}/protected_branches/main`]: () => [200, {}],
      [`POST ${P}/protected_branches`]: () => [201, {}],
    });
    await provider(s.fetchFn).protectBranches({ repo: 'app', branches: ['main', 'dev'] });
    expect(s.calls.find((c) => c.method === 'PATCH')!.body).toEqual({ allow_force_push: false });
    expect(s.calls.find((c) => c.method === 'POST')!.body).toEqual({
      name: 'dev',
      push_access_level: 40,
      merge_access_level: 40,
      allow_force_push: false,
    });
  });

  it('branch push access: protected and can_push of the token user; a missing branch is null (VM-2184)', async () => {
    const s = scripted({
      ...ns,
      [`GET ${P}/repository/branches/main`]: () => [200, { name: 'main', protected: true, can_push: false }],
      [`GET ${P}/repository/branches/dev`]: () => [200, { name: 'dev', protected: false, can_push: true }],
    });
    const p = provider(s.fetchFn);
    expect(await p.branchPushAccess('app', 'main')).toEqual({ protected: true, canPush: false });
    expect(await p.branchPushAccess('app', 'dev')).toEqual({ protected: false, canPush: true });
    expect(await p.branchPushAccess('app', 'gone')).toBeNull();
    expect(s.calls.every((c) => c.method === 'GET')).toBe(true);
  });

  describe('mergeBranch', () => {
    const input = { repo: 'app', head: 'vibem/run-1', base: 'main', title: 'Merge run 1', deleteHead: true };
    const merging = (opts: {
      statuses: string[];
      conflicts?: boolean;
      after?: string;
      commits?: number;
      extra?: Record<string, Handler>;
    }) => {
      let polls = 0;
      let merged = false;
      return scripted({
        ...ns,
        [`GET ${P}/repository/branches/main`]: () => [200, { commit: { id: merged ? (opts.after ?? 'm1') : 'base1' } }],
        [`GET ${P}/repository/branches/vibem%2Frun-1`]: () => [200, { commit: { id: 'head1' } }],
        [`GET ${P}/repository/compare`]: () => [
          200,
          { commits: Array.from({ length: opts.commits ?? 1 }, () => ({})), diffs: [{ new_path: 'src/a.ts' }] },
        ],
        [`POST ${P}/merge_requests`]: () => [201, { iid: 9, web_url: 'u', title: 't', state: 'opened' }],
        [`GET ${P}/merge_requests/9`]: () => {
          const detail = opts.statuses[Math.min(polls++, opts.statuses.length - 1)]!;
          return [
            200,
            {
              iid: 9,
              state: merged ? 'merged' : 'opened',
              detailed_merge_status: detail,
              has_conflicts: opts.conflicts,
            },
          ];
        },
        [`PUT ${P}/merge_requests/9/merge`]: () => {
          merged = true;
          return [200, { state: 'merged' }];
        },
        [`PUT ${P}/merge_requests/9`]: () => [200, {}],
        [`GET ${P}`]: () => [200, { default_branch: 'main' }],
        [`DELETE ${P}/repository/branches/vibem%2Frun-1`]: () => [204],
        ...opts.extra,
      });
    };

    it('waits until GitLab has checked the merge request, merges it and reports the result', async () => {
      const s = merging({ statuses: ['checking', 'mergeable'] });
      expect(await provider(s.fetchFn).mergeBranch(input)).toEqual({ status: 'merged', sha: 'm1' });
      expect(s.calls.find((c) => c.path.endsWith('/merge'))!.body).toEqual({
        merge_commit_message: 'Merge run 1',
        should_remove_source_branch: false,
      });
      expect(s.calls.at(-1)).toMatchObject({ method: 'DELETE', path: `${P}/repository/branches/vibem%2Frun-1` });
      const ff = merging({ statuses: ['mergeable'], after: 'head1' });
      expect(await provider(ff.fetchFn).mergeBranch(input)).toEqual({ status: 'fast_forward', sha: 'head1' });
    });

    it('the run branch became the default: the base takes its place first; a refusal is a warning (VM-3177)', async () => {
      let defaultBranch = 'vibem/run-1';
      let refuse = false;
      const extra: Record<string, Handler> = {
        [`GET ${P}/repository/branches/main`]: () => [404, {}],
        [`POST ${P}/repository/branches`]: () => [201, {}],
        [`GET ${P}`]: () => [200, { default_branch: defaultBranch }],
        [`PUT ${P}`]: (c) => {
          if (refuse) return [403, { message: '403 Forbidden' }];
          defaultBranch = (c.body as { default_branch: string }).default_branch;
          return [200, {}];
        },
      };
      const s = merging({ statuses: ['mergeable'], extra });
      expect(await provider(s.fetchFn).mergeBranch(input)).toEqual({ status: 'fast_forward', sha: 'head1' });
      expect(defaultBranch).toBe('main');
      expect(s.calls.at(-1)!.method).toBe('DELETE');
      defaultBranch = 'vibem/run-1';
      refuse = true;
      expect(await provider(s.fetchFn).mergeBranch(input)).toEqual({
        status: 'fast_forward',
        sha: 'head1',
        cleanup: expect.any(String),
      });
    });

    it('a conflict closes the merge request and lists the files; nothing new → up_to_date', async () => {
      const s = merging({ statuses: ['conflict'], conflicts: true });
      expect(await provider(s.fetchFn).mergeBranch(input)).toEqual({ status: 'conflict', files: ['src/a.ts'] });
      expect(s.calls.find((c) => c.method === 'PUT')!.body).toEqual({ state_event: 'close' });
      expect(s.calls.some((c) => c.path.endsWith('/merge'))).toBe(false);
      const none = merging({ statuses: ['mergeable'], commits: 0 });
      expect(await provider(none.fetchFn).mergeBranch(input)).toEqual({ status: 'up_to_date' });
    });

    it('a rule that forbids the merge is refused at once; a required pipeline after the wait (VM-2250)', async () => {
      const no = { [`PUT ${P}/merge_requests/9/merge`]: () => [405, { message: '405 Method Not Allowed' }] as never };
      const s = merging({ statuses: ['checking', 'not_approved'], extra: no });
      expect(await provider(s.fetchFn).mergeBranch(input)).toEqual({
        status: 'refused',
        message: 'GitLab refused to merge vibem/run-1 into main: not approved (405): 405 Method Not Allowed',
      });
      // The run branch and the merge request stay.
      expect(s.calls.some((c) => c.method === 'DELETE' || JSON.stringify(c.body ?? {}).includes('state_event'))).toBe(
        false,
      );
      const ci = merging({ statuses: ['ci_must_pass', 'mergeable'] });
      expect(await provider(ci.fetchFn).mergeBranch(input)).toMatchObject({ status: 'merged' });
      const red = merging({ statuses: ['ci_must_pass'], extra: no });
      expect(await provider(red.fetchFn, { mergeCheckMs: 0 }).mergeBranch(input)).toMatchObject({ status: 'refused' });
    });

    it('reuses an open merge request for the same branches; a missing base is created at the head', async () => {
      const s = merging({
        statuses: ['mergeable'],
        extra: {
          [`POST ${P}/merge_requests`]: () => [409, { message: ['Another open merge request already exists'] }],
          // Other projects' requests for the same branch names lead the list (VM-2413; null = the fork is gone).
          [`GET ${P}/merge_requests`]: () => [
            200,
            [
              { iid: 11, title: 'fork', state: 'opened', source_project_id: 666, target_project_id: 1 },
              { iid: 10, title: 'gone', state: 'opened', source_project_id: null, target_project_id: 1 },
              { iid: 9, web_url: 'u', title: 't', state: 'opened', source_project_id: 1, target_project_id: 1 },
            ],
          ],
        },
      });
      expect(await provider(s.fetchFn).mergeBranch(input)).toMatchObject({ status: 'merged' });
      const fresh = scripted({
        ...ns,
        [`GET ${P}/repository/branches/vibem%2Frun-1`]: () => [200, { commit: { id: 'head1' } }],
        [`POST ${P}/repository/branches`]: () => [201, {}],
        [`GET ${P}`]: () => [200, { default_branch: 'main' }],
        [`DELETE ${P}/repository/branches/vibem%2Frun-1`]: () => [204],
      });
      expect(await provider(fresh.fetchFn).mergeBranch(input)).toEqual({ status: 'fast_forward', sha: 'head1' });
      expect(fresh.calls.find((c) => c.method === 'POST')!.path).toContain('branch=main&ref=head1');
    });

    it('with sha merges the tested commit through a temporary branch; recentCommits lists the branch (VM-1438)', async () => {
      const TESTED = '3333333333333333333333333333333333333333';
      const FOREIGN = '4'.repeat(40);
      const TEMP = `vibem-merge-${TESTED.slice(0, 12)}`;
      let temp = false;
      let merged = false;
      const s = scripted({
        ...ns,
        [`GET ${P}/repository/branches/main`]: () => [200, { commit: { id: merged ? TESTED : 'base1' } }],
        [`GET ${P}/repository/branches/vibem%2Frun-1`]: () => [200, { commit: { id: 'tip9' } }],
        [`GET ${P}/repository/branches/${TEMP}`]: () => (temp ? [200, { commit: { id: TESTED } }] : [404, {}]),
        [`GET ${P}/repository/commits/${TESTED.slice(0, 12)}`]: () => [200, { id: TESTED }],
        [`POST ${P}/repository/branches`]: () => {
          temp = true;
          return [201, {}];
        },
        [`DELETE ${P}/repository/branches/${TEMP}`]: () => {
          const had = temp;
          temp = false;
          return had ? [204] : [404, {}];
        },
        [`GET ${P}`]: () => [200, { default_branch: 'main' }],
        [`DELETE ${P}/repository/branches/vibem%2Frun-1`]: () => [204],
        [`GET ${P}/repository/commits/${FOREIGN}`]: () => [200, { id: FOREIGN }],
        // VM-1788: from=tip to=<commit> lists what the commit has that the branch lacks: none for a commit of it.
        [`GET ${P}/repository/compare`]: (c) =>
          c.path.includes('from=tip9')
            ? [200, { commits: c.path.includes(FOREIGN) ? [{}] : [], diffs: [] }]
            : [200, { commits: [{}], diffs: [] }],
        [`POST ${P}/merge_requests`]: () => [201, { iid: 9, web_url: 'u', title: 't', state: 'opened' }],
        [`GET ${P}/merge_requests/9`]: () => [
          200,
          { iid: 9, state: merged ? 'merged' : 'opened', detailed_merge_status: 'mergeable' },
        ],
        [`PUT ${P}/merge_requests/9/merge`]: () => {
          merged = true;
          return [200, { state: 'merged' }];
        },
        [`GET ${P}/repository/commits`]: () => [200, [{ id: 'tip9' }, { id: TESTED }]],
      });
      const gl = provider(s.fetchFn);
      expect(gl.capabilities.mergeCommit).toBe(true);
      expect(await gl.mergeBranch({ ...input, sha: TESTED.slice(0, 12) })).toEqual({
        status: 'fast_forward',
        sha: TESTED,
      });
      expect(s.calls.find((c) => c.method === 'POST' && c.path.includes('/repository/branches'))!.path).toContain(
        `branch=${TEMP}&ref=${TESTED}`,
      );
      expect(s.calls.find((c) => c.path.endsWith('/merge_requests'))!.body).toMatchObject({
        source_branch: TEMP,
        target_branch: 'main',
      });
      expect(s.calls.find((c) => c.path.endsWith('/merge'))!.body).toMatchObject({
        should_remove_source_branch: false,
      });
      // The temporary branch is gone again; the run's branch is deleted as asked.
      expect(temp).toBe(false);
      expect(s.calls.some((c) => c.method === 'DELETE' && c.path.endsWith('/vibem%2Frun-1'))).toBe(true);
      // An unknown commit is missing, nothing is created.
      const before = s.calls.length;
      expect(await gl.mergeBranch({ ...input, sha: 'f'.repeat(40) })).toEqual({
        status: 'missing',
        message: `commit ${'f'.repeat(40)} not found in app`,
      });
      expect(s.calls.slice(before).some((c) => c.method !== 'GET')).toBe(false);
      // VM-1788: a commit that is not on the branch (another branch's) is refused, nothing is created.
      expect(await gl.mergeBranch({ ...input, sha: FOREIGN })).toEqual({
        status: 'missing',
        message: `commit ${FOREIGN} is not on branch vibem/run-1 of app: only a commit of the branch is merged`,
      });
      expect(s.calls.slice(before).some((c) => c.method !== 'GET')).toBe(false);

      expect(await gl.recentCommits('app', 'vibem/run-1', 50)).toEqual(['tip9', TESTED]);
      expect(s.calls.at(-1)!.path).toBe(`${P}/repository/commits?ref_name=vibem%2Frun-1&per_page=50`);
      expect(await gl.recentCommits('app', 'gone', 50)).toBeNull();
    });
  });

  it('merge requests and notes: user notes are comments, approvals and change requests are review verdicts', async () => {
    const s = scripted({
      ...ns,
      [`GET ${P}/merge_requests/9`]: () => [
        200,
        {
          iid: 9,
          web_url: 'u9',
          title: 'T',
          state: 'merged',
          source_branch: 'h',
          target_branch: 'main',
          merge_commit_sha: 'mc',
        },
      ],
      [`GET ${P}/merge_requests/9/notes`]: () => [
        200,
        [
          {
            id: 1,
            body: 'please rename',
            author: { username: 'ann' },
            created_at: '2026-12-05T10:00:00Z',
            position: { new_path: 'src/a.ts' },
          },
          { id: 2, body: 'added 1 commit', system: true, created_at: '2026-12-05T10:01:00Z' },
          {
            id: 3,
            body: 'requested changes',
            system: true,
            author: { username: 'ann' },
            created_at: '2026-12-05T10:02:00Z',
          },
          { id: 4, body: 'approved this merge request', system: true, created_at: '2026-12-05T10:03:00Z' },
        ],
      ],
    });
    const gl = provider(s.fetchFn);
    expect(await gl.getPullRequest('app', 9)).toMatchObject({ state: 'merged', mergeSha: 'mc', head: 'h' });
    const notes = await gl.listComments('app', 9, { pullRequest: true });
    expect(notes.map((n) => [n.kind, n.id, n.state, n.path])).toEqual([
      ['comment', 1, null, 'src/a.ts'],
      ['review', 3, 'REQUEST_CHANGES', null],
      ['review', 4, 'APPROVED', null],
    ]);
    expect(notes[0]!.url).toBe('https://gitlab.example.com/acme/team/app/-/merge_requests/9#note_1');
  });

  it('issues by iid with labels; comment and close an issue', async () => {
    const s = scripted({
      ...ns,
      [`GET ${P}/issues`]: () => [
        200,
        [
          {
            iid: 3,
            title: 'Bug',
            description: null,
            state: 'opened',
            labels: ['bug'],
            web_url: 'u3',
            author: { username: 'ann' },
            updated_at: 'x',
          },
        ],
      ],
      [`GET ${P}/issues/3`]: () => [200, { iid: 3 }],
      [`POST ${P}/issues/3/notes`]: () => [201, {}],
      [`PUT ${P}/issues/3`]: () => [200, {}],
    });
    const gl = provider(s.fetchFn);
    expect(await gl.listIssues('app', { since: '2026-12-01T00:00:00Z' })).toEqual([
      { number: 3, title: 'Bug', body: '', state: 'open', labels: ['bug'], url: 'u3', author: 'ann', updatedAt: 'x' },
    ]);
    expect(s.calls.find((c) => c.path.includes('/issues?'))!.path).toContain('updated_after=2026-12-01T00%3A00%3A00Z');
    await gl.commentIssue('app', 3, 'done', { close: true });
    expect(s.calls.at(-2)).toMatchObject({ method: 'POST', body: { body: 'done' } });
    expect(s.calls.at(-1)).toMatchObject({ method: 'PUT', body: { state_event: 'close' } });
  });

  it('issue authors: members by access level (Developer+ collaborator, Owner owner), merged MRs counted (VM-1226)', async () => {
    const members = [
      { username: 'dev', access_level: 30 },
      { username: 'boss', access_level: 50 },
      { username: 'guest', access_level: 10 },
    ];
    const s = scripted({
      ...ns,
      [`GET ${P}/merge_requests`]: (c) => [200, c.path.includes('author_username=guest') ? [{}, {}] : []],
      [`GET ${P}/members/all`]: (c) => [200, members.filter((m) => c.path.includes(`query=${m.username}`))],
    });
    const gl = provider(s.fetchFn);
    expect(await gl.issueAuthor('app', 'dev')).toEqual({ trust: 'collaborator', merged_prs: 0 });
    expect(await gl.issueAuthor('app', 'boss')).toEqual({ trust: 'owner', merged_prs: 0 });
    expect(await gl.issueAuthor('app', 'guest')).toEqual({ trust: 'contributor', merged_prs: 2 });
    expect(await gl.issueAuthor('app', 'stranger')).toEqual({ trust: null, merged_prs: 0 });
    expect(s.calls.find((c) => c.path.includes('/merge_requests?'))!.path).toContain(
      'state=merged&author_username=dev',
    );
    // A user namespace: its user is the owner.
    const u = scripted({
      ...ns,
      'GET /api/v4/projects/tanuki%2Fapp/merge_requests': () => [403, {}],
      'GET /api/v4/projects/tanuki%2Fapp/members/all': () => [403, {}],
    });
    const mine = provider(u.fetchFn, { owner: 'tanuki' });
    expect(await mine.issueAuthor('app', 'Tanuki')).toEqual({ trust: 'owner', merged_prs: null });
    expect(await mine.issueAuthor('app', 'other')).toEqual({ trust: null, merged_prs: null });
  });

  it('merge request list: opened by default; closed = merged, closed and locked; one issue (VM-1056)', async () => {
    const mr = (iid: number, state: string) => ({ iid, web_url: `m${iid}`, title: `T${iid}`, state });
    const s = scripted({
      ...ns,
      [`GET ${P}/merge_requests`]: () => [200, [mr(4, 'opened'), mr(3, 'merged'), mr(2, 'closed'), mr(1, 'locked')]],
      [`GET ${P}/issues/3`]: () => [200, { iid: 3, title: 'Bug', state: 'opened', web_url: 'u3', labels: ['bug'] }],
    });
    const gl = provider(s.fetchFn);
    await gl.listPullRequests('app');
    expect(s.calls.at(-1)!.path).toContain('/merge_requests?state=opened&order_by=created_at&sort=desc&per_page=30');
    const closed = await gl.listPullRequests('app', { state: 'closed', limit: 2 });
    expect(closed.map((p) => [p.number, p.state])).toEqual([
      [3, 'merged'],
      [2, 'closed'],
    ]);
    expect(s.calls.at(-1)!.path).toContain('state=all');
    expect(await gl.getIssue('app', 3)).toMatchObject({ number: 3, state: 'open', labels: ['bug'] });
    expect(await gl.getIssue('app', 9)).toBeNull();
  });

  it('pages of closed merge requests skip the open ones; a comment goes to the merge request (VM-2839)', async () => {
    const mr = (iid: number) => ({ iid, web_url: `m${iid}`, title: `T${iid}`, state: iid % 2 ? 'closed' : 'opened' });
    const all = Array.from({ length: 250 }, (_, i) => mr(250 - i));
    const s = scripted({
      ...ns,
      [`GET ${P}/merge_requests`]: (c) => {
        const page = Number(/[?&]page=(\d+)/.exec(c.path)![1]);
        return [200, all.slice((page - 1) * 100, page * 100)];
      },
      [`GET ${P}/merge_requests/3`]: () => [
        200,
        { ...mr(3), description: 'Why', sha: 'abc', author: { username: 'dev' } },
      ],
      [`GET ${P}/issues`]: () => [200, []],
      [`POST ${P}/merge_requests/3/notes`]: () => [201, {}],
    });
    const gl = provider(s.fetchFn);
    const page = await gl.listPullRequests('app', { state: 'closed', limit: 40, page: 2 });
    expect([page.length, page[0]!.number, page.at(-1)!.number]).toEqual([40, 169, 91]);
    expect(s.calls.filter((c) => c.path.includes('/merge_requests?'))).toHaveLength(2);
    expect(await gl.getPullRequest('app', 3)).toMatchObject({ body: 'Why', headSha: 'abc', author: 'dev' });
    await gl.listIssues('app', { state: 'open', max: 20 });
    expect(s.calls.at(-1)!.path).toContain('/issues?state=opened');
    await gl.commentPullRequest('app', 3, 'Hi');
    expect(s.calls.at(-1)).toMatchObject({ method: 'POST', path: `${P}/merge_requests/3/notes`, body: { body: 'Hi' } });
  });

  describe('tags and CI checks for pipeline git steps (VM-1367)', () => {
    const SHA = 'c'.repeat(40);
    const TAGGED = 't'.repeat(40);
    const repo = (extra: Record<string, Handler> = {}) =>
      scripted({
        ...ns,
        [`GET ${P}/repository/commits/main`]: () => [200, { id: SHA }],
        [`GET ${P}/repository/commits/v1.0.0`]: () => [200, { id: TAGGED }],
        [`GET ${P}/repository/tags/v1.0.0`]: () => [200, { name: 'v1.0.0', commit: { id: TAGGED } }],
        ...extra,
      });

    it('tagSha reads the commit; createTag never moves a tag, annotates with a message, misses an unknown ref', async () => {
      const s = repo({
        [`POST ${P}/repository/tags`]: (c) => [
          201,
          { name: (c.body as { tag_name: string }).tag_name, commit: { id: SHA } },
        ],
      });
      const gl = provider(s.fetchFn);
      expect(await gl.tagSha('app', 'v1.0.0')).toBe(TAGGED);
      expect(await gl.tagSha('app', 'v9')).toBeNull();
      expect(await gl.createTag({ repo: 'app', name: 'v1.0.0', ref: 'main' })).toEqual({
        status: 'exists',
        sha: TAGGED,
      });
      expect(s.calls.some((c) => c.method === 'POST')).toBe(false);
      expect(await gl.createTag({ repo: 'app', name: 'v1.1.0', ref: 'main', message: 'Release 1.1.0' })).toEqual({
        status: 'created',
        sha: SHA,
      });
      expect(s.calls.at(-1)!.body).toEqual({ tag_name: 'v1.1.0', ref: SHA, message: 'Release 1.1.0' });
      await gl.createTag({ repo: 'app', name: 'v1.1.1', ref: 'main' });
      expect(s.calls.at(-1)!.body).toEqual({ tag_name: 'v1.1.1', ref: SHA });
      expect(await gl.createTag({ repo: 'app', name: 'v2', ref: 'nope' })).toEqual({
        status: 'missing',
        message: 'ref nope not found in app',
      });
    });

    it('a protected tag refused names GitLab’s message; one created meanwhile is `exists`', async () => {
      let exists = false;
      const handlers = (raced: boolean): Record<string, Handler> => ({
        [`GET ${P}/repository/tags/v3`]: () =>
          exists ? [200, { commit: { id: SHA } }] : [404, { message: '404 Tag Not Found' }],
        [`POST ${P}/repository/tags`]: () => {
          if (raced) exists = true;
          return raced ? [400, { message: 'Tag v3 already exists' }] : [403, { message: '403 Forbidden' }];
        },
      });
      await expect(
        provider(repo(handlers(false)).fetchFn).createTag({ repo: 'app', name: 'v3', ref: 'main' }),
      ).rejects.toThrow(/GitLab refused the tag v3.*403 Forbidden/);
      expect(await provider(repo(handlers(true)).fetchFn).createTag({ repo: 'app', name: 'v3', ref: 'main' })).toEqual({
        status: 'exists',
        sha: SHA,
      });
    });

    it('commitChecks: the commit statuses (CI jobs included) of the commit a ref names; null for an unknown ref', async () => {
      const s = repo({
        [`GET ${P}/repository/commits/${TAGGED}/statuses`]: () => [
          200,
          [
            { name: 'build', status: 'success', target_url: 'https://gitlab.example.com/j/1', description: null },
            { name: 'test', status: 'failed', target_url: null, description: 'exit 1' },
            { name: 'lint', status: 'failed', allow_failure: true },
            { name: 'deploy', status: 'manual', allow_failure: true },
            { name: 'e2e', status: 'running' },
            { name: 'docs', status: 'skipped' },
            { name: 'old', status: 'canceled' },
          ],
        ],
      });
      const checks = await provider(s.fetchFn).commitChecks('app', 'v1.0.0');
      expect(checks?.sha).toBe(TAGGED);
      expect(checks?.checks.map((c) => [c.name, c.state, c.description])).toEqual([
        ['build', 'success', ''],
        ['test', 'failure', 'exit 1'],
        ['lint', 'success', 'failed (allowed to fail)'],
        ['deploy', 'success', ''],
        ['e2e', 'pending', ''],
        ['docs', 'success', ''],
        ['old', 'pending', ''],
      ]);
      expect(s.calls.at(-1)!.path).toBe(`${P}/repository/commits/${TAGGED}/statuses?per_page=100&page=1`);
      expect(await provider(s.fetchFn).commitChecks('app', 'nope')).toBeNull();
    });

    it('commitChecks fails when more statuses exist than were read; exactly 1000 are all (VM-2904)', async () => {
      const read = (n: number, opts?: { partial: boolean }) => {
        const all = Array.from({ length: n }, (_, i) => ({ name: `ci/${i}`, status: i < 1000 ? 'success' : 'failed' }));
        const s = repo({
          [`GET ${P}/repository/commits/${TAGGED}/statuses`]: (c) => {
            const page = Number(new URL(c.url).searchParams.get('page'));
            return [200, all.slice((page - 1) * 100, page * 100)];
          },
        });
        return provider(s.fetchFn).commitChecks('app', 'v1.0.0', opts);
      };
      await expect(read(1001)).rejects.toThrow('v1.0.0 has more than 1000 commit statuses on GitLab');
      expect((await read(1000))?.checks).toHaveLength(1000);
      expect((await read(1001, { partial: true }))?.sha).toBe(TAGGED);
    });
  });

  it('git credential is oauth2 + the token; no per-run tokens', async () => {
    const gl = provider(scripted(ns).fetchFn);
    expect(gl.capabilities.scopedTokens).toBe(false);
    expect(await gl.gitCredential()).toEqual({ username: 'oauth2', password: TOKEN });
    await expect(gl.issueScopedToken()).rejects.toMatchObject({ code: 'unauthorized' });
    expect(await provider(scripted(ns).fetchFn, { token: null }).gitCredential()).toBeNull();
  });

  it('ensureWebhook sets the token and exactly the asked trigger flags; same URL → update (VM-781)', async () => {
    const hooks: { id: number; url: string }[] = [];
    const s = scripted({
      ...ns,
      [`GET ${P}/hooks`]: () => [200, hooks],
      [`POST ${P}/hooks`]: () => [201, { id: 5 }],
      [`PUT ${P}/hooks/5`]: () => [200, { id: 5 }],
    });
    const gl = provider(s.fetchFn);
    const input = {
      repo: 'app',
      url: 'https://vm.example.com/api/v1/webhooks/gitlab/shop',
      secret: 'tok',
      events: ['issues_events', 'pipeline_events', 'not_a_flag'],
    };
    expect(await gl.ensureWebhook(input)).toEqual({ status: 'created', events: ['issues_events', 'pipeline_events'] });
    expect(s.calls.at(-1)).toMatchObject({
      method: 'POST',
      body: {
        url: input.url,
        token: 'tok',
        enable_ssl_verification: true,
        issues_events: true,
        pipeline_events: true,
        push_events: false,
        tag_push_events: false,
        note_events: false,
      },
    });
    hooks.push({ id: 5, url: input.url });
    expect((await gl.ensureWebhook(input)).status).toBe('updated');
    expect(s.calls.at(-1)).toMatchObject({ method: 'PUT', body: { token: 'tok' } });

    const refused = scripted({
      ...ns,
      [`GET ${P}/hooks`]: () => [200, []],
      [`POST ${P}/hooks`]: () => [422, { message: { url: ['is blocked'] } }],
    });
    await expect(provider(refused.fetchFn).ensureWebhook(input)).rejects.toMatchObject({
      code: 'invalid',
      message: expect.stringMatching(/GitLab refused the webhook/),
    });
  });
});
