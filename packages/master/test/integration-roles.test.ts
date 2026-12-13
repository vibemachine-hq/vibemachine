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
    for (const body of [
      { name: 'hub', provider: 'fakehub' },
      { name: 'hub-other', provider: 'fakehub', allowed_projects: ['other'] },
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

  it('an empty ai role lists every enabled ai integration allowed for the project (VM-1255)', async () => {
    for (const body of [
      { name: 'zeta-ai', provider: 'fakeai' },
      { name: 'alpha-ai', provider: 'fakeai' },
      { name: 'other-ai', provider: 'fakeai', allowed_projects: ['other'] },
      { name: 'off-ai', provider: 'fakeai', enabled: false },
    ]) {
      const res = await api('POST', '/integrations', body);
      expect(res.statusCode, res.body).toBe(201);
    }
    expect(await role('ai')).toMatchObject({
      value: [],
      source: 'default',
      all: true,
      effective: [{ name: 'alpha-ai' }, { name: 'zeta-ai' }],
    });
    // Other empty list roles keep meaning none.
    expect((await role('notify')).all).toBeUndefined();
    // A chosen list is exactly that list.
    expect((await setProject({ ai: ['zeta-ai'] })).statusCode).toBe(200);
    const picked = await role('ai');
    expect(picked).toMatchObject({ value: ['zeta-ai'], source: 'project', effective: [{ name: 'zeta-ai' }] });
    expect(picked.all).toBeUndefined();
    // Every named one stopped qualifying: falls back to every allowed account, with the warning.
    expect((await api('PATCH', '/integrations/zeta-ai', { enabled: false })).statusCode).toBe(200);
    expect(await role('ai')).toMatchObject({
      all: true,
      effective: [{ name: 'alpha-ai' }],
      warnings: [expect.stringContaining('zeta-ai is disabled')],
    });
  });

  it('sets and clears each role; shows value, source layer and effective integrations', async () => {
    expect(await role('registry')).toMatchObject({ kind: 'registry', value: null, source: 'default', effective: [] });
    expect((await setGlobal({ repo_host: 'hub', issue_sources: ['hub'] })).statusCode).toBe(200);
    expect(await role('repo_host')).toMatchObject({
      value: 'hub',
      source: 'global',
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
    expect(all.roles.map((r) => r.role)).toEqual(['repo_host', 'registry', 'issue_sources', 'notify', 'ai', 'deploy']);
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

  it('a disabled integration falls back as if unset, with a warning; a renamed one keeps resolving', async () => {
    expect((await setProject({ repo_host: 'hub' })).statusCode).toBe(200);
    expect((await api('PATCH', '/integrations/hub', { name: 'hub-main' })).statusCode).toBe(200);
    expect(await role('repo_host')).toMatchObject({ value: 'hub', effective: [{ name: 'hub-main' }] });
    expect((await api('PATCH', '/integrations/hub-main', { enabled: false })).statusCode).toBe(200);
    expect(await role('repo_host')).toMatchObject({
      effective: [],
      warnings: [expect.stringMatching(/disabled.*falls back as if unset/)],
    });
  });

  it('an added notify integration in the notify role is routed by its name, without a warning (VM-1354)', async () => {
    expect((await setProject({ notify: ['ntfy'] })).statusCode).toBe(200);
    const notify = await role('notify');
    expect(notify.effective.map((e) => e.name)).toEqual(['ntfy']);
    expect(notify.warnings).toEqual([]);
    // The project's notification table now names ntfy where web push was routed, and web push no more (VM-1734).
    const overrides = db.repos.projects.get(shopId)!.config_overrides as {
      notifications?: { routes?: Record<string, string[]> };
    };
    expect(overrides.notifications?.routes?.inbox_blocking).toEqual(['ntfy']);
    expect(overrides.notifications?.routes?.inbox_question).toBeUndefined();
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
