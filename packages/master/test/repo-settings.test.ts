// Repository settings at the git host through the API (VM-3118): difference, dry run, outcomes, the owner's approval.
import {
  REPO_SETTING_KEYS,
  type Project,
  type RepoRulesetSpec,
  type RepoSettingsResult,
  type RepoSettingsView,
} from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider, GitProviderError } from '../src/git/index.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let git: FakeGitProvider;
let owner: string;
let ctl: string;
let projectId: string;
const URL = '/projects/shop/repos/app/settings';
const REMOTE = 'shop-app';

beforeAll(async () => {
  mdb = memoryDb();
  const tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  git = new FakeGitProvider();
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git,
  });
  const created = await call<Project>('POST', '/projects', {
    name: 'Shop',
    repos: [
      { name: 'ws', role: 'workspace' },
      { name: 'app', role: 'code' },
    ],
  });
  projectId = created.body.id;
  ctl = tokens.create({ scope: `controller:${projectId}` }).secret;
});
afterAll(async () => {
  await app.close();
  mdb.close();
});
beforeEach(() => {
  git.refuse.clear();
  git.settings.set(REMOTE, { description: 'old', visibility: 'private', issues: true, topics: ['a'] });
  git.calls.length = 0;
});

async function call<T = { error: { code: string; details?: { inbox_item_id?: string } } }>(
  method: 'GET' | 'POST' | 'PATCH',
  url: string,
  payload?: object,
  bearer = owner,
) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}
const writes = () => git.calls.filter((c) => c.startsWith('changeRepoSettings'));
const events = () => mdb.repos.events.list({ types: ['repo.settings_changed'], limit: 50 });

it('shows every setting, the ones the host lacks as unsupported', async () => {
  const r = await call<RepoSettingsView>('GET', URL, undefined, ctl);
  expect(r.status).toBe(200);
  expect(r.body).toMatchObject({ repo: 'app', provider: 'fake', remote_name: REMOTE });
  expect(r.body.settings).toHaveLength(REPO_SETTING_KEYS.length);
  expect(r.body.settings[0]).toEqual({ setting: 'description', state: 'ok', value: 'old', reason: null });
  expect(r.body.settings.find((s) => s.setting === 'wiki')).toMatchObject({ state: 'unsupported', value: null });
});

it('a dry run shows the difference and sends nothing', async () => {
  const before = events().length;
  const r = await call<RepoSettingsResult>(
    'PATCH',
    URL,
    {
      settings: { description: 'new', topics: ['a', 'a'], wiki: true, visibility: 'public' },
      dry_run: true,
    },
    ctl,
  );
  expect(r.status).toBe(200);
  expect(r.body.items.map((i) => [i.setting, i.outcome, i.from, i.to])).toEqual([
    ['description', 'would_change', 'old', 'new'],
    ['topics', 'unchanged', ['a'], ['a']],
    ['visibility', 'would_change', 'private', 'public'],
    ['wiki', 'unsupported', null, true],
  ]);
  expect(writes()).toEqual([]);
  expect(events()).toHaveLength(before);
});

it('sends only what differs; a refused setting is reported and the others are applied', async () => {
  git.refuse.set('issues', 'the plan does not allow it');
  const r = await call<RepoSettingsResult>(
    'PATCH',
    URL,
    {
      settings: { description: 'new', topics: ['a'], issues: false },
    },
    ctl,
  );
  expect(r.body.items.map((i) => [i.setting, i.outcome, i.reason])).toEqual([
    ['description', 'applied', null],
    ['topics', 'unchanged', null],
    ['issues', 'refused', 'the plan does not allow it'],
  ]);
  expect(writes()).toEqual([`changeRepoSettings:${REMOTE}:description,issues`]);
  expect(git.settings.get(REMOTE)).toMatchObject({ description: 'new', issues: true, visibility: 'private' });
  expect(events()[0]!.data).toMatchObject({
    repo: 'app',
    changes: [{ setting: 'description', name: null, outcome: 'applied', from: 'old', to: 'new' }],
  });
});

it("a controller makes a repo public only after the owner's approval", async () => {
  const body = { settings: { visibility: 'public' } };
  const asked = await call('PATCH', URL, body, ctl);
  expect([asked.status, asked.body.error.code]).toEqual([409, 'confirmation_required']);
  expect(writes()).toEqual([]);
  const id = asked.body.error.details!.inbox_item_id!;
  expect((await call('POST', `/inbox/${id}/answer`, { option: 'approve' })).status).toBe(200);
  await expect.poll(() => git.settings.get(REMOTE)?.visibility).toBe('public');
});

it('refuses unknown, empty and malformed settings, a repo the host does not serve and a reference repo', async () => {
  for (const settings of [{}, { colour: 'red' }, { topics: ['Not Ok'] }, { homepage: 'javascript:alert(1)' }])
    expect((await call('PATCH', URL, { settings })).status).toBe(400);
  const add = (name: string, over: object) =>
    mdb.repos.repos.create({
      project_id: projectId,
      name,
      role: 'code',
      remote: `https://elsewhere.example.com/a/${name}.git`,
      ...over,
    });
  add('foreign', { provider_access: false });
  add('ref', { role: 'reference', provider_access: true, remote: git.repos.get(REMOTE)!.cloneUrl });
  expect((await call('GET', '/projects/shop/repos/foreign/settings')).status).toBe(409);
  expect((await call('GET', '/projects/shop/repos/ref/settings')).status).toBe(200);
  expect((await call('PATCH', '/projects/shop/repos/ref/settings', { settings: { issues: false } })).status).toBe(409);
  expect(writes()).toEqual([]);
});

// Variables, secrets and rulesets (VM-3189).
const VALUE = 'vault-value-5f1c'; // secret-scan: allow (fake)
const putSecret = (name: string, project_ids: string[] = [], value = VALUE) =>
  call('POST', '/secrets', { name, value, project_ids });

it('variables and rulesets: a dry run shows each entry, a change leaves the others alone', async () => {
  const main: RepoRulesetSpec = {
    name: 'main',
    target: 'branch',
    enforcement: 'active',
    rules: [{ type: 'deletion' }],
  };
  git.settings.set(REMOTE, { variables: { A: '1', B: '2', C: '3' }, rulesets: [{ ...main, bypass_actors: [] }] });
  const settings = {
    variables: { A: '1', B: null, D: '4' },
    // As GitHub exports them.
    rulesets: [
      {
        id: 1,
        source_type: 'Repository',
        source: 'acme/other',
        ...main,
        rules: [{ type: 'deletion' }, { type: 'creation' }],
      },
      { ...main, name: 'tags', target: 'tag' },
    ],
  };
  const dry = await call<RepoSettingsResult>('PATCH', URL, { settings, dry_run: true }, ctl);
  expect(dry.status).toBe(200);
  expect(dry.body.items.map((i) => [i.setting, i.name, i.outcome])).toEqual([
    ['variables', 'A', 'unchanged'],
    ['variables', 'B', 'would_change'],
    ['variables', 'D', 'would_change'],
    ['rulesets', 'main', 'would_change'],
    ['rulesets', 'tags', 'would_change'],
  ]);
  expect(dry.body.items[1]).toMatchObject({ from: '2', to: null });
  expect(dry.body.items[3]).toMatchObject({
    from: { rules: [{ type: 'deletion' }] },
    to: { rules: [{ type: 'deletion' }, { type: 'creation' }], bypass_actors: [] },
  });
  expect(writes()).toEqual([]);

  git.refuse.set('rulesets:tags', 'the plan has no tag rules');
  const r = await call<RepoSettingsResult>('PATCH', URL, { settings }, ctl);
  expect(r.body.items.map((i) => [i.name, i.outcome, i.reason])).toEqual([
    ['A', 'unchanged', null],
    ['B', 'applied', null],
    ['D', 'applied', null],
    ['main', 'applied', null],
    ['tags', 'refused', 'the plan has no tag rules'],
  ]);
  expect(git.settings.get(REMOTE)!.variables).toEqual({ A: '1', C: '3', D: '4' });
  expect(git.settings.get(REMOTE)!.rulesets).toEqual([
    { ...main, bypass_actors: [], rules: [{ type: 'deletion' }, { type: 'creation' }] },
  ]);
  expect(events()[0]!.summary).toContain('variables B, variables D, rulesets main');
});

it('a secret is filled from the vault; its value is in no answer, event or error', async () => {
  await putSecret('DEPLOY', [projectId]);
  git.settings.set(REMOTE, { secrets: ['OLD', 'USED'] });
  const settings = { secrets: { NEW: { secret: 'DEPLOY' }, USED: { secret: 'DEPLOY' }, OLD: null, GONE: null } };
  const dry = await call<RepoSettingsResult>('PATCH', URL, { settings, dry_run: true }, ctl);
  expect(dry.body.items.map((i) => [i.name, i.outcome, i.from, i.to])).toEqual([
    ['NEW', 'would_change', 'not set', 'set'],
    ['USED', 'would_change', 'set', 'replaced'],
    ['OLD', 'would_change', 'set', 'not set'],
    ['GONE', 'unchanged', 'not set', 'not set'],
  ]);
  expect(writes()).toEqual([]);

  git.refuse.set('secrets:USED', `the host repeats ${VALUE} in its answer`);
  const r = await call<RepoSettingsResult>('PATCH', URL, { settings });
  expect(r.body.items.map((i) => i.outcome)).toEqual(['applied', 'refused', 'applied', 'unchanged']);
  expect(r.body.items[1]!.reason).toMatch(/^the host repeats .+ in its answer$/);
  expect(git.ciSecrets.get(`${REMOTE}:NEW`)).toBe(VALUE);

  const broken = git.changeRepoSettings.bind(git);
  git.changeRepoSettings = () => Promise.reject(new GitProviderError('unavailable', `lost after ${VALUE}`));
  const lost = await call('PATCH', URL, { settings });
  git.changeRepoSettings = broken;
  expect(lost.status).toBe(503);
  expect(JSON.stringify([dry, r, lost, mdb.repos.events.list({ limit: 200 })])).not.toContain(VALUE);
});

it("a secret is checked before anything is sent; a controller's waits for the owner", async () => {
  await putSecret('DEPLOY', [projectId]);
  const other = await call<Project>('POST', '/projects', { name: 'Other' });
  await putSecret('FOREIGN', [other.body.id]);
  git.settings.set(REMOTE, { description: 'old', secrets: [] });
  git.calls.length = 0;
  const set = (secret: string, bearer = owner) =>
    call('PATCH', URL, { settings: { description: 'new', secrets: { TOKEN: { secret } } } }, bearer);
  const pasted = await set('ghp_pastedByMistake'); // secret-scan: allow (fake)
  expect(pasted.status).toBe(400);
  expect(JSON.stringify(pasted.body)).not.toContain('pastedByMistake');
  expect((await set('FOREIGN')).status).toBe(403);
  const asked = await set('DEPLOY', ctl);
  expect([asked.status, asked.body.error.code]).toEqual([409, 'confirmation_required']);
  expect(writes()).toEqual([]);
  // Removing one hands nothing over.
  expect((await call('PATCH', URL, { settings: { secrets: { TOKEN: null } } }, ctl)).status).toBe(200);
});
