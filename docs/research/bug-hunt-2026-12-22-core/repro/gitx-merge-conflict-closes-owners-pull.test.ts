// VM-2222: GiteaProvider and GitLabProvider merge through a pull request. When one is open already for the two
// branches they take that one, and on a conflict they close it, whoever opened it: the owner's release pull request
// (develop into main) is closed by the first pipeline merge that conflicts. GitLab's gets a new title as well.
// Expected: the contract of `mergeBranch` (shared/src/extensions/git.ts: "a conflict changes nothing"), and the Bitbucket
// provider with its test ("An owner's open pull request is left open"); SPEC: a conflict closes the pull request "the
// admin account opens" for the merge.
import { expect, it } from 'vitest';
import type { FetchLike } from '../../../../packages/master/src/git/fetch.js';
import { GiteaProvider } from '../../../../packages/master/src/git/gitea.js';
import { GitLabProvider } from '../../../../packages/master/src/git/gitlab.js';

const TITLE = 'Release 2.0';
const input = { repo: 'app', head: 'develop', base: 'main', title: 'Merge develop into main' };
const json = (status: number, body?: unknown) =>
  new Response(body === undefined ? null : JSON.stringify(body), { status });

/** A server where `develop` conflicts with `main`; `pull` is its only pull request, open from the start or not. */
function server(ownersPull: boolean) {
  const pull = { exists: ownersPull, title: TITLE, state: 'open' };
  const sha = (branch: string) => (branch === 'main' ? 'a' : 'd').repeat(40);
  const gitea: FetchLike = async (url, init) => {
    const { pathname } = new URL(url);
    const call = `${init.method ?? 'GET'} ${pathname.replace('/api/v1/repos/acme/app', '')}`;
    const body = init.body ? JSON.parse(init.body as string) : {};
    const view = { number: 1, title: pull.title, state: pull.state, head: { ref: 'develop' }, base: { ref: 'main' } };
    if (call === 'GET /api/v1/orgs/acme') return json(200, { username: 'acme' });
    if (call.startsWith('GET /branches/')) return json(200, { commit: { id: sha(call.slice(14)) } });
    if (call === 'POST /pulls') {
      if (pull.exists) return json(409, { message: 'pull request already exists for these targets [id: 1]' });
      Object.assign(pull, { exists: true, title: body.title });
      return json(201, view);
    }
    if (call === 'GET /pulls') return json(200, [view]);
    if (call === 'GET /pulls/1/commits') return json(200, [{ sha: sha('develop') }]);
    if (call.startsWith('GET /compare/')) return json(200, { total_commits: 1, commits: [{ sha: 'c' }] }); // diverged
    if (call === 'POST /pulls/1/merge') return json(405, { message: 'Please try again later' });
    if (call === 'GET /pulls/1') return json(200, { ...view, mergeable: false, merged: false });
    if (call === 'GET /pulls/1/files') return json(200, [{ filename: 'src/a.ts' }]);
    if (call === 'PATCH /pulls/1') {
      Object.assign(pull, body);
      return json(201, view);
    }
    return json(404, { message: `unexpected ${call}` });
  };
  const gitlab: FetchLike = async (url, init) => {
    const { pathname } = new URL(url);
    const call = `${init.method ?? 'GET'} ${pathname.replace('/api/v4/projects/acme%2Fapp', '')}`;
    const body = init.body ? JSON.parse(init.body as string) : {};
    const view = { iid: 1, title: pull.title, state: 'opened', detailed_merge_status: 'conflict', has_conflicts: true };
    if (call === 'GET /api/v4/user') return json(200, { username: 'bot' });
    if (call === 'GET /api/v4/namespaces/acme') return json(200, { id: 7, full_path: 'acme', kind: 'group' });
    if (call.startsWith('GET /repository/branches/')) return json(200, { commit: { id: sha(call.slice(25)) } });
    if (call === 'GET /repository/compare') return json(200, { commits: [{}], diffs: [{ new_path: 'src/a.ts' }] });
    if (call === 'POST /merge_requests') {
      if (pull.exists) return json(409, { message: ['Another open merge request already exists'] });
      Object.assign(pull, { exists: true, title: body.title });
      return json(201, view);
    }
    if (call === 'GET /merge_requests') return json(200, [view]);
    if (call === 'GET /merge_requests/1') return json(200, view);
    if (call === 'PUT /merge_requests/1') {
      if (body.title) pull.title = body.title;
      if (body.state_event === 'close') pull.state = 'closed';
      return json(200, view);
    }
    return json(404, { message: `unexpected ${call}` });
  };
  const opts = { owner: 'acme', token: () => 't', mergeCheckMs: 0 };
  return {
    pull,
    gitea: new GiteaProvider({ ...opts, url: 'https://gitea.example.com', fetch: gitea }),
    gitlab: new GitLabProvider({ ...opts, url: 'https://gitlab.example.com', fetch: gitlab } as never),
  };
}

for (const kind of ['gitea', 'gitlab'] as const) {
  it(`control: ${kind} closes the pull request it opened for a merge that conflicts`, async () => {
    const s = server(false);
    expect(await s[kind].mergeBranch(input)).toEqual({ status: 'conflict', files: ['src/a.ts'] });
    expect(s.pull).toMatchObject({ exists: true, state: 'closed' });
  });

  it(`${kind} leaves the owner's open pull request as it was when the merge conflicts`, async () => {
    const s = server(true);
    expect(await s[kind].mergeBranch(input)).toEqual({ status: 'conflict', files: ['src/a.ts'] });
    expect(s.pull).toEqual({ exists: true, title: TITLE, state: 'open' });
  });
}
