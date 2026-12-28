// Project integration roles (SPEC §17.44.5, task VM-818): `integrations.roles.*` config keys (global default → project
// override), checked on write (kind, enabled, allowed for the project), shown per role with value, source layer and
// effective integrations; owner-only; an integration a role uses cannot be deleted or narrowed away.
import { ExtensionRegistry, type ProjectIntegrations } from '@vibem/shared';
import { FakeIntegrationAdapter } from '@vibem/shared/testing';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { memoryDb } from './db.js';

describe('integration roles (VM-818)', () => {
  let db: MasterDatabase;
  let app: FastifyInstance;
  let owner: string;
  let ctlShop: string;
  let ctlGlobal: string;
  let shopId: string;

  beforeEach(async () => {
    db = memoryDb();
    const tokens = new TokenService({ repos: db.repos });
    owner = tokens.create({ scope: 'owner' }).secret;
    ctlGlobal = tokens.create({ scope: 'controller:global' }).secret;
    shopId = db.repos.projects.create({ slug: 'shop', name: 'Shop' }).id;
    db.repos.projects.create({ slug: 'other', name: 'Other' });
    ctlShop = tokens.create({ scope: `controller:${shopId}` }).secret;
    const registry = new ExtensionRegistry()
      .register('adapter', new FakeIntegrationAdapter('fakehub', ['git', 'registry', 'tracker']))
      .register('adapter', new FakeIntegrationAdapter('fakeai', ['ai']));
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: pino({ level: 'silent' }),
      db,
      tokens,
      git: new FakeGitProvider('vibem'),
      extensions: registry,
    });
    await app.ready();
    // The registry role takes only a row with an address, a namespace and a login (VM-2393).
    const registryRow = {
      provider: 'fakehub',
      url: 'https://hub.example.com',
      auth: { method: 'none', username: 'ci' },
      settings: { namespace: 'team' },
    };
    for (const body of [
      { name: 'hub', ...registryRow },
      { name: 'hub-other', ...registryRow, allowed_projects: ['other'] },
      { name: 'hub-bare', provider: 'fakehub' },
      { name: 'ntfy', provider: 'ntfy', url: 'https://ntfy.sh' },
    ]) {
      const res = await api('POST', '/integrations', body);
      expect(res.statusCode, res.body).toBe(201);
    }
  });
  afterEach(async () => {
    await app.close();
    db.close();
  });

  const api = (method: string, url: string, payload?: unknown, bearer = owner) =>
    app.inject({
      method: method as never,
      url: `/api/v1${url}`,
      headers: { authorization: `Bearer ${bearer}` },
      ...(payload !== undefined ? { payload: payload as object } : {}),
    });
  const setProject = (roles: object, bearer = owner) =>
    api('PATCH', '/projects/shop/config', { integrations: { roles } }, bearer);
  const setGlobal = (roles: object, bearer = owner) => api('PATCH', '/config', { integrations: { roles } }, bearer);
  const role = async (name: string) => {
    const res = await api('GET', '/projects/shop/integrations');
    expect(res.statusCode, res.body).toBe(200);
    return (res.json() as ProjectIntegrations).roles.find((r) => r.role === name)!;
  };

  it('has no ai role: a patch naming it is dropped, the account priority picks accounts (VM-1757)', async () => {
    const res = await api('POST', '/integrations', { name: 'alpha-ai', provider: 'fakeai' });
    expect(res.statusCode, res.body).toBe(201);
    const roles = (await api('GET', '/projects/shop/integrations')).json() as ProjectIntegrations;
    expect(roles.roles.map((r) => r.role)).not.toContain('ai');
    expect((await setProject({ ai: ['alpha-ai'] })).statusCode).toBe(200);
    const stored = (await api('GET', '/projects/shop/config')).json() as { overrides?: unknown; data?: unknown };
    expect(JSON.stringify(stored)).not.toContain('"ai"');
  });

  it('sets and clears each role; shows value, source layer and effective integrations', async () => {
    expect(await role('registry')).toMatchObject({ kind: 'registry', value: null, source: 'default', effective: [] });
    // The repo host of new projects is a git provider: `hub` has none, so only a project may name it (VM-3101).
    expect((await setGlobal({ repo_host: 'hub' })).json().error).toMatchObject({
      code: 'validation_failed',
      details: { reason: 'not_allowed' },
      message: expect.stringMatching(/hub \(fakehub\) cannot host the repos of new projects yet/),
    });
    expect((await setProject({ repo_host: 'hub' })).statusCode).toBe(200);
    expect((await setGlobal({ issue_sources: ['hub'] })).statusCode).toBe(200);
    expect(await role('repo_host')).toMatchObject({
      value: 'hub',
      source: 'project',
      effective: [expect.objectContaining({ name: 'hub', provider: 'fakehub' })],
    });
    const set = await setProject({ registry: 'hub', notify: ['ntfy'], issue_sources: [] });
    expect(set.statusCode, set.body).toBe(200);
    expect(await role('registry')).toMatchObject({ value: 'hub', source: 'project', effective: [{ name: 'hub' }] });
    expect(await role('notify')).toMatchObject({ value: ['ntfy'], source: 'project', multiple: true });
    // The project's own empty list overrides the global default.
    expect(await role('issue_sources')).toMatchObject({ value: [], source: 'project', effective: [] });
    // Clearing the project's value falls back to the global default, then to the built-in one.
    expect((await setProject({ issue_sources: null, registry: null })).statusCode).toBe(200);
    expect(await role('issue_sources')).toMatchObject({ value: ['hub'], source: 'global' });
    expect(await role('registry')).toMatchObject({ value: null, source: 'default' });
    // Every role is listed.
    const all = (await api('GET', '/projects/shop/integrations')).json() as ProjectIntegrations;
    expect(all.roles.map((r) => r.role)).toEqual(['repo_host', 'registry', 'issue_sources', 'notify', 'deploy']);
  });

  it('refuses integrations not allowed for the project, of the wrong kind, disabled or unknown', async () => {
    const notAllowed = await setProject({ registry: 'hub-other' });
    expect(notAllowed.statusCode).toBe(400);
    expect(notAllowed.json().error).toMatchObject({
      code: 'validation_failed',
      details: { reason: 'not_allowed' },
      message: expect.stringMatching(/hub-other is not allowed for project shop/),
    });
    const wrongKind = await setProject({ notify: ['hub'] });
    expect(wrongKind.json().error.details.reason).toBe('wrong_kind');
    const unknown = await setProject({ deploy: 'nope' });
    expect(unknown.json().error.details.reason).toBe('unknown_reference');
    // A registry without an address is refused by the registry role only.
    expect((await setProject({ registry: 'hub-bare' })).json().error.details.reason).toBe('incomplete');
    expect((await setProject({ repo_host: 'hub-bare' })).statusCode).toBe(200);
    expect((await api('PATCH', '/integrations/ntfy', { enabled: false })).statusCode).toBe(200);
    expect((await setProject({ notify: ['ntfy'] })).json().error.details.reason).toBe('not_allowed');
    // The global default may name an integration only some projects may use: those projects leave it out.
    expect((await setGlobal({ registry: 'hub-other' })).statusCode).toBe(200);
    expect(await role('registry')).toMatchObject({
      source: 'global',
      effective: [],
      warnings: [expect.stringMatching(/not allowed for project shop/)],
    });
  });

  it('a disabled integration falls back as if unset, with a warning; the role follows a rename (VM-2454)', async () => {
    expect((await setProject({ repo_host: 'hub' })).statusCode).toBe(200);
    expect((await api('PATCH', '/integrations/hub', { name: 'hub-main' })).statusCode).toBe(200);
    expect(await role('repo_host')).toMatchObject({ value: 'hub-main', effective: [{ name: 'hub-main' }] });
    expect((await api('PATCH', '/integrations/hub-main', { enabled: false })).statusCode).toBe(200);
    expect(await role('repo_host')).toMatchObject({
      effective: [],
      warnings: [expect.stringMatching(/disabled.*falls back as if unset/)],
    });
  });

  it("an added notify integration in a project's notify role resolves by its name, without a warning (VM-1354)", async () => {
    expect((await setProject({ notify: ['ntfy'] })).statusCode).toBe(200);
    const notify = await role('notify');
    expect(notify.effective.map((e) => e.name)).toEqual(['ntfy']);
    expect(notify.warnings).toEqual([]);
    // The notification table is the whole master's (VM-2840): the project's role writes none of its own.
    expect(db.repos.projects.get(shopId)!.config_overrides).not.toHaveProperty('notifications');
  });

  it('roles are owner-only: controllers cannot change them', async () => {
    for (const token of [ctlShop, ctlGlobal]) {
      const res = await setProject({ registry: 'hub' }, token);
      expect(res.statusCode).toBe(403);
    }
    expect((await setGlobal({ registry: 'hub' }, ctlGlobal)).statusCode).toBe(403);
    // Reading them is fine for the project's controller.
    expect((await api('GET', '/projects/shop/integrations', undefined, ctlShop)).statusCode).toBe(200);
  });

  it('an integration a role uses cannot be deleted or narrowed away (409 with the users)', async () => {
    expect((await setProject({ registry: 'hub', issue_sources: ['hub'] })).statusCode).toBe(200);
    const del = await api('DELETE', '/integrations/hub');
    expect(del.statusCode).toBe(409);
    expect(del.json().error.details).toMatchObject({
      reason: 'in_use',
      users: [
        { project: 'shop', role: 'registry' },
        { project: 'shop', role: 'issue_sources' },
      ],
    });
    const narrowKinds = await api('PATCH', '/integrations/hub', { kinds: ['git', 'tracker'] });
    expect(narrowKinds.statusCode).toBe(409);
    expect(narrowKinds.json().error.details.users).toEqual([{ project: 'shop', role: 'registry' }]);
    const narrowProjects = await api('PATCH', '/integrations/hub', { allowed_projects: ['other'] });
    expect(narrowProjects.statusCode).toBe(409);
    // Allowed for the project that uses it: fine.
    expect((await api('PATCH', '/integrations/hub', { allowed_projects: ['shop'] })).statusCode).toBe(200);
    // Once the roles move away it can go.
    expect((await setProject({ registry: null, issue_sources: null })).statusCode).toBe(200);
    expect((await api('DELETE', '/integrations/hub')).statusCode).toBe(200);
  });
});
