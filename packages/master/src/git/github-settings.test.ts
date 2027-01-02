// GitHub repository settings (VM-3118) against a scripted API: what is refused never stops the rest.
import { REPO_SETTING_KEYS } from '@vibem/shared';
import sodium from 'libsodium-wrappers';
import { expect, it } from 'vitest';
import type { FetchLike } from './fetch.js';
import { GitHubProvider } from './github.js';

type Repo = Record<string, unknown>;
const start = (): Repo => ({
  name: 'app',
  description: null,
  homepage: '',
  topics: ['b', 'a'],
  private: true,
  visibility: 'private',
  has_issues: true,
  has_wiki: false,
  has_discussions: false,
  allow_merge_commit: true,
  allow_squash_merge: true,
  allow_rebase_merge: false,
  delete_branch_on_merge: false,
});

/** A repo whose PATCH changes nothing when `refuse` names a reason, and keeps the value of `ignored` fields. */
function github(opts: { refuse?: (body: Repo) => [number, string] | null; ignored?: string[]; repo?: Repo } = {}) {
  const repo = opts.repo ?? start();
  const writes: [string, Repo][] = [];
  const fetch: FetchLike = async (url, init) => {
    const path = new URL(url).pathname;
    const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
    if (path === '/user') return answer(200, { login: 'octo' });
    if (init.method === 'GET') return path === '/repos/octo/app' ? answer(200, repo) : answer(404, {});
    const body = JSON.parse(init.body as string) as Repo;
    writes.push([`${init.method} ${path}`, body]);
    const no = opts.refuse?.(body);
    if (no) return answer(no[0], { message: no[1] });
    if (path.endsWith('/topics')) return answer(200, { names: (repo.topics = body.names) });
    for (const [k, v] of Object.entries(body)) if (!opts.ignored?.includes(k)) repo[k] = v;
    return answer(200, repo);
  };
  return { repo, writes, git: new GitHubProvider({ token: () => 'ghp_fake', fetch }) };
}

it('reads every setting; one GitHub does not show is unreadable, a missing repo is null', async () => {
  const shown = start();
  delete shown.allow_squash_merge;
  const states = (await github({ repo: shown }).git.repoSettings('app'))!;
  const of = (k: string) => states.find((s) => s.setting === k)!;
  expect(states.filter((s) => s.state === 'ok')).toHaveLength(10);
  expect(of('description')).toMatchObject({ state: 'ok', value: '' });
  expect(of('topics').value).toEqual(['a', 'b']);
  expect(of('visibility').value).toBe('private');
  expect(of('squash_merge')).toMatchObject({ state: 'unreadable', value: null });
  expect(await github().git.repoSettings('gone')).toBeNull();
});

it('sends only the named settings, in one request plus the topics', async () => {
  const t = github();
  expect(await t.git.changeRepoSettings('app', { description: 'Shop', issues: false, topics: ['x'] })).toEqual([]);
  expect(t.writes).toEqual([
    ['PATCH /repos/octo/app', { description: 'Shop', has_issues: false }],
    ['PUT /repos/octo/app/topics', { names: ['x'] }],
  ]);
});

it('a refused setting is found and named, the others are applied', async () => {
  const t = github({ refuse: (b) => ('has_wiki' in b ? [422, 'Upgrade to GitHub Pro'] : null) });
  const failed = await t.git.changeRepoSettings('app', { description: 'Shop', wiki: true, discussions: true });
  expect(failed).toEqual([
    { setting: 'wiki', outcome: 'refused', reason: expect.stringContaining('Upgrade to GitHub Pro') as string },
  ]);
  expect(t.repo).toMatchObject({ description: 'Shop', has_wiki: false, has_discussions: true });
});

it('a 200 that kept the old value is a refusal, not applied', async () => {
  const t = github({ ignored: ['has_discussions'] });
  expect(await t.git.changeRepoSettings('app', { discussions: true, issues: false })).toMatchObject([
    { setting: 'discussions', outcome: 'refused' },
  ]);
});

it('changes visibility first and, one by one, switches merge methods on before off', async () => {
  const t = github({
    refuse: (b) => (Object.keys(b).length > 1 || b.visibility ? [403, 'not allowed here'] : null),
  });
  const failed = await t.git.changeRepoSettings('app', {
    merge_commit: false,
    squash_merge: false,
    rebase_merge: true,
    visibility: 'public',
  });
  expect(failed.map((f) => f.setting)).toEqual(['visibility']);
  expect(t.writes.map(([, b]) => Object.keys(b).join())).toEqual([
    'visibility',
    'allow_rebase_merge,allow_merge_commit,allow_squash_merge',
    'allow_rebase_merge',
    'allow_merge_commit',
    'allow_squash_merge',
  ]);
});

it('after an answer that is no answer the rest is not tried', async () => {
  const t = github({ refuse: () => [502, 'bad gateway'] });
  const failed = await t.git.changeRepoSettings('app', { visibility: 'public', description: 'x', topics: [] });
  expect(failed.map((f) => [f.setting, f.outcome])).toEqual([
    ['visibility', 'failed'],
    ['description', 'failed'],
    ['topics', 'failed'],
  ]);
  expect(failed[1]!.reason).toMatch(/^not tried: /);
  expect(t.writes).toHaveLength(1);
});

// Actions permissions, variables, secrets and rulesets (VM-3189).
const keys = await (async () => {
  await sodium.ready;
  return sodium.crypto_box_keypair();
})();
const ruleset = (over: object = {}) => ({
  name: 'main',
  target: 'branch' as const,
  enforcement: 'active' as const,
  conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } },
  rules: [{ type: 'deletion' }],
  ...over,
});

function actions(refuse: (call: string) => [number, string] | null = () => null) {
  const state = {
    permissions: {
      enabled: true,
      allowed_actions: 'all',
      selected_actions_url: 'x',
      sha_pinning_required: true,
    } as Repo,
    selected: { github_owned_allowed: true, verified_allowed: false, patterns_allowed: [] } as Repo,
    workflow: { default_workflow_permissions: 'write', can_approve_pull_request_reviews: false } as Repo,
    variables: new Map([['REGION', 'eu']]),
    secrets: new Map([['OLD', 'x']]),
    rulesets: new Map<number, Repo>([
      [7, { id: 7, source_type: 'Repository', source: 'octo/app', _links: {}, bypass_actors: [], ...ruleset() }],
    ]),
  };
  const writes: [string, Repo | null][] = [];
  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const path = u.pathname.replace('/repos/octo/app', '');
    const method = init.method!;
    const answer = (status: number, body?: unknown) =>
      new Response(body === undefined ? null : JSON.stringify(body), { status });
    if (u.pathname === '/user') return answer(200, { login: 'octo' });
    const body = init.body ? (JSON.parse(init.body as string) as Repo) : null;
    if (method !== 'GET') writes.push([`${method} ${path}`, body]);
    const no = refuse(`${method} ${path}`);
    if (no) return answer(no[0], { message: no[1] });
    const [, kind, id] = /^\/(?:actions\/)?(variables|secrets|rulesets)(?:\/(.+))?$/.exec(path) ?? [];
    const page = <T>(all: T[]) => {
      const size = Number(u.searchParams.get('per_page'));
      const at = (Number(u.searchParams.get('page') ?? 1) - 1) * size;
      return all.slice(at, at + size);
    };
    if (path === '') return answer(200, start());
    const permission = { '': 'permissions', '/selected-actions': 'selected', '/workflow': 'workflow' } as const;
    if (path.startsWith('/actions/permissions')) {
      const key = permission[path.replace('/actions/permissions', '') as keyof typeof permission];
      if (key === 'selected' && state.permissions.allowed_actions !== 'selected') return answer(409, { message: 'no' });
      if (method === 'GET') return answer(200, state[key]);
      state[key] = body!;
      return answer(204);
    }
    if (kind === 'variables') {
      if (method === 'GET')
        return answer(200, { variables: page([...state.variables].map(([name, value]) => ({ name, value }))) });
      if (method === 'POST') state.variables.set(body!.name as string, body!.value as string);
      else if (!state.variables.has(id!)) return answer(404, { message: 'Not Found' });
      else if (method === 'DELETE') state.variables.delete(id!);
      else state.variables.set(id!, body!.value as string);
      return answer(method === 'POST' ? 201 : 204, method === 'POST' ? {} : undefined);
    }
    if (kind === 'secrets') {
      if (id === 'public-key')
        return answer(200, { key_id: 'k1', key: Buffer.from(keys.publicKey).toString('base64') });
      if (method === 'GET') return answer(200, { secrets: page([...state.secrets.keys()].map((name) => ({ name }))) });
      if (method === 'DELETE') state.secrets.delete(id!);
      else state.secrets.set(id!, body!.encrypted_value as string);
      return answer(204);
    }
    if (kind === 'rulesets') {
      if (method === 'GET') return answer(200, id ? state.rulesets.get(Number(id)) : [...state.rulesets.values()]);
      const n = id ? Number(id) : 8;
      state.rulesets.set(n, { id: n, ...body });
      return answer(200, state.rulesets.get(n));
    }
    return answer(404, { message: 'Not Found' });
  };
  return { state, writes, git: new GitHubProvider({ token: () => 'ghp_fake', fetch }) };
}

it('reads the Actions permissions, every page of variables, the secret names and the own rulesets', async () => {
  const t = actions();
  for (let i = 0; i < 40; i++) t.state.variables.set(`V${i}`, 'x');
  const states = (await t.git.repoSettings('app'))!;
  const of = (k: string) => states.find((s) => s.setting === k)!;
  expect(states).toHaveLength(REPO_SETTING_KEYS.length);
  expect(of('ci_enabled').value).toBe(true);
  expect(of('ci_allowed_actions').value).toBe('all');
  expect(of('ci_allowed_patterns')).toMatchObject({ state: 'unreadable', value: null });
  expect(of('ci_token_permissions').value).toBe('write');
  expect(Object.keys(of('variables').value as object)).toHaveLength(41);
  expect(of('secrets').value).toEqual(['OLD']);
  expect(of('rulesets').value).toEqual([ruleset({ bypass_actors: [] })]);
});

it('what the token may not read is unreadable with the permission to add, the rest is read', async () => {
  const t = actions((c) => (c.includes('/secrets') ? [403, 'Resource not accessible by personal access token'] : null));
  const states = (await t.git.repoSettings('app', ['secrets', 'variables']))!;
  expect(states.find((s) => s.setting === 'secrets')).toMatchObject({
    state: 'unreadable',
    reason: expect.stringContaining("'Secrets: read'") as string,
  });
  expect(states.find((s) => s.setting === 'variables')).toMatchObject({ state: 'ok', value: { REGION: 'eu' } });
  expect(states.some((s) => s.setting === 'rulesets')).toBe(false);
});

it('changes the Actions permissions and keeps the fields that are not named', async () => {
  const t = actions();
  const failed = await t.git.changeRepoSettings('app', {
    ci_allowed_actions: 'selected',
    ci_allowed_patterns: ['acme/*'],
    ci_token_permissions: 'read',
  });
  expect(failed).toEqual([]);
  expect(t.writes).toEqual([
    ['PUT /actions/permissions', { enabled: true, allowed_actions: 'selected', sha_pinning_required: true }],
    [
      'PUT /actions/permissions/selected-actions',
      { github_owned_allowed: true, verified_allowed: false, patterns_allowed: ['acme/*'] },
    ],
    [
      'PUT /actions/permissions/workflow',
      { default_workflow_permissions: 'read', can_approve_pull_request_reviews: false },
    ],
  ]);
});

it('a refused permission, variable and ruleset are named with their reason, the rest is applied', async () => {
  const t = actions((c) =>
    c === 'PUT /actions/permissions/workflow'
      ? [409, 'The organization prevents it']
      : c.endsWith('/variables/REGION')
        ? [403, 'Resource not accessible by integration']
        : c === 'PUT /rulesets/7'
          ? [403, 'Upgrade to GitHub Pro']
          : null,
  );
  const failed = await t.git.changeRepoSettings('app', {
    ci_enabled: false,
    ci_token_permissions: 'read',
    variables: { REGION: 'us', NEW: '1' },
    rulesets: [ruleset({ enforcement: 'disabled' }), ruleset({ name: 'tags', target: 'tag' })],
  });
  expect(failed.map((f) => [f.setting, f.name, f.outcome])).toEqual([
    ['ci_token_permissions', undefined, 'refused'],
    ['variables', 'REGION', 'refused'],
    ['rulesets', 'main', 'refused'],
  ]);
  expect(failed[0]!.reason).toContain('The organization prevents it');
  expect(failed[1]!.reason).toContain("'Variables: write'");
  expect(failed[2]!.reason).toMatch(/Upgrade to GitHub Pro$/);
  expect(t.state.permissions.enabled).toBe(false);
  expect(t.state.variables.get('NEW')).toBe('1');
  expect(t.state.rulesets.get(8)).toMatchObject({ name: 'tags', target: 'tag' });
});

it("a secret is sent only sealed with the repo's key; entries are removed by null", async () => {
  const t = actions();
  const value = 'plain-value-ж';
  expect(
    await t.git.changeRepoSettings('app', { secrets: { TOKEN: value, OLD: null }, variables: { REGION: null } }),
  ).toEqual([]);
  expect(JSON.stringify(t.writes)).not.toContain('plain-value');
  const box = Buffer.from(t.state.secrets.get('TOKEN')!, 'base64');
  expect(sodium.crypto_box_seal_open(box, keys.publicKey, keys.privateKey, 'text')).toBe(value);
  expect(t.writes.find(([c]) => c === 'PUT /actions/secrets/TOKEN')![1]!.key_id).toBe('k1');
  expect(t.state.secrets.has('OLD')).toBe(false);
  expect(t.state.variables.size).toBe(0);
});

it('no answer to one variable: it has no clear outcome and nothing after it is tried', async () => {
  const t = actions((c) => (c.endsWith('/variables/A') ? [502, 'bad gateway'] : null));
  const failed = await t.git.changeRepoSettings('app', {
    variables: { A: '1', B: '2' },
    secrets: { TOKEN: 'x' },
    rulesets: [ruleset()],
  });
  expect(failed.map((f) => [f.name, f.outcome])).toEqual([
    ['A', 'failed'],
    ['B', 'failed'],
    ['TOKEN', 'failed'],
    ['main', 'failed'],
  ]);
  expect(t.writes).toHaveLength(1);
});
