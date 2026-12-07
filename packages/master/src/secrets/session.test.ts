// Session secrets for nodes (task 214, SPEC §17.30.1): who gets which env, over which channel.
import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { EventBus } from '../events/index.js';
import { HttpError } from '../errors.js';
import { REMOTE_CREDS_ENV } from '../git/remote-creds.js';
import { SessionSecrets } from './session.js';
import { SecretVault } from './vault.js';

function fixture(opts: { allowInsecure?: boolean } = {}) {
  const db = memoryDb();
  const vault = new SecretVault({ repos: db.repos, key: randomBytes(32) });
  const node = db.repos.nodes.create({ name: 'pi', arch: 'arm64', vibem_version: '0.0.0' } as never);
  const other = db.repos.nodes.create({ name: 'pc', arch: 'amd64', vibem_version: '0.0.0' } as never);
  const project = db.repos.projects.create({ slug: 'demo', name: 'Demo' });
  const elsewhere = db.repos.projects.create({ slug: 'other', name: 'Other' });
  vault.put({ name: 'API_KEY', value: 'demo-api-key-value', project_ids: [project.id] });
  vault.put({ name: 'OTHER_KEY', value: 'other-project-value', project_ids: [elsewhere.id] });
  vault.put({ name: 'GITEA_ADMIN_TOKEN', value: 'global-admin-token', project_ids: [] });
  const run = db.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    node_id: node.id,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'starting',
  });
  const publish = vi.fn();
  const sessions = new SessionSecrets({
    repos: db.repos,
    vault,
    events: { publish } as unknown as EventBus,
    sources: [(r) => ({ CLAUDE_CODE_OAUTH_TOKEN: `oauth-for-${r.id}` })],
    ...(opts.allowInsecure ? { allowInsecure: true } : {}),
  });
  return { db, node, other, project, run, publish, sessions, vault };
}

const code = (fn: () => unknown): string => {
  try {
    fn();
  } catch (err) {
    return err instanceof HttpError ? `${err.statusCode} ${err.code}` : String(err);
  }
  return 'ok';
};

describe('SessionSecrets.forRun (task 214)', () => {
  it('delivers the project-scoped secrets plus source env to the run on its node; global and other projects stay', () => {
    const t = fixture();
    const env = t.sessions.forRun(t.node.id, t.run.id, { secure: true });
    expect(env).toEqual({ API_KEY: 'demo-api-key-value', CLAUDE_CODE_OAUTH_TOKEN: `oauth-for-${t.run.id}` });
    // Audited with names only.
    expect(t.publish).toHaveBeenCalledTimes(1);
    const event = t.publish.mock.calls[0]![0] as { type: string; data: unknown; run_id: string };
    expect(event.type).toBe('secrets.delivered');
    expect(event.run_id).toBe(t.run.id);
    expect(event.data).toEqual({ run_id: t.run.id, names: ['API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'], unreadable: [] });
    expect(JSON.stringify(event)).not.toContain('demo-api-key-value');
  });

  it('node-only repo credentials of several sources add up; a later source wins per repo (task VM-178)', () => {
    const t = fixture();
    const creds = (...list: { repo: string; password: string }[]) => ({
      [REMOTE_CREDS_ENV]: JSON.stringify(list.map((c) => ({ ...c, remote: `http://g/${c.repo}.git`, username: 'u' }))),
    });
    const sessions = new SessionSecrets({
      repos: t.db.repos,
      vault: new SecretVault({ repos: t.db.repos, key: randomBytes(32) }),
      sources: [
        () => creds({ repo: 'workspace', password: 'provider' }, { repo: 'lib', password: 'provider' }),
        () => ({ OTHER: 'x' }),
        () => creds({ repo: 'lib', password: 'own' }),
      ],
    });
    const env = sessions.forRun(t.node.id, t.run.id, { secure: true });
    const list = JSON.parse(env[REMOTE_CREDS_ENV]!) as { repo: string; password: string }[];
    expect(list.map((c) => `${c.repo}:${c.password}`)).toEqual(['workspace:provider', 'lib:provider', 'lib:own']);
    expect(env.OTHER).toBe('x');
  });

  it('refuses plain channels unless the owner opted in', () => {
    expect(code(() => fixture().sessions.forRun('x', 'y', { secure: false }))).toBe('403 forbidden');
    const t = fixture({ allowInsecure: true });
    expect(Object.keys(t.sessions.forRun(t.node.id, t.run.id, { secure: false }))).toContain('API_KEY');
  });

  it('refuses other nodes, unknown runs and runs that are not active', () => {
    const t = fixture();
    expect(code(() => t.sessions.forRun(t.other.id, t.run.id, { secure: true }))).toBe('404 not_found');
    expect(code(() => t.sessions.forRun(t.node.id, '01J00000000000000000000000', { secure: true }))).toBe(
      '404 not_found',
    );
    t.db.repos.runs.update(t.run.id, { status: 'running' });
    expect(code(() => t.sessions.forRun(t.node.id, t.run.id, { secure: true }))).toBe('ok');
    for (const status of ['queued', 'succeeded', 'failed', 'stopped', 'lost'] as const) {
      t.db.repos.runs.update(t.run.id, { status });
      expect(code(() => t.sessions.forRun(t.node.id, t.run.id, { secure: true }))).toBe('403 forbidden');
    }
    expect(t.publish).toHaveBeenCalledTimes(1);
  });
});

describe('pipeline node steps (VM-848)', () => {
  it('an isolated script gets only what the sources add (its step env), none of the project vault secrets', () => {
    const t = fixture();
    const sessions = new SessionSecrets({
      repos: t.db.repos,
      vault: t.vault,
      scripts: () => ({
        sessionTarget: (id) =>
          id === 'STEP' || id === 'PLAIN'
            ? { id, project_id: t.project.id, node_id: t.node.id, ...(id === 'STEP' ? { isolated: true } : {}) }
            : null,
      }),
      sources: [(r): Record<string, string> => (r.id === 'STEP' ? { DEPLOY_TOKEN: 'step-env-value' } : {})],
    });
    expect(sessions.forRun(t.node.id, 'STEP', { secure: true })).toEqual({ DEPLOY_TOKEN: 'step-env-value' });
    expect(Object.keys(sessions.forRun(t.node.id, 'PLAIN', { secure: true }))).toContain('API_KEY');
  });
});

describe('environment-scoped secrets (VM-259)', () => {
  function envFixture() {
    const t = fixture();
    const vault = new SecretVault({ repos: t.db.repos, key: randomBytes(32) });
    const dev = t.db.repos.environments.create({
      project_id: t.project.id,
      name: 'dev',
      deploy: { kind: 'script', command: 'x' },
    });
    const prod = t.db.repos.environments.create({
      project_id: t.project.id,
      name: 'prod',
      gate: 'approval',
      deploy: { kind: 'script', command: 'x' },
    });
    vault.put({ name: 'API_KEY', value: 'project-api-key', project_ids: [t.project.id] });
    vault.put({ name: 'DEV_DB', value: 'dev-db-password', project_ids: [t.project.id], environment_ids: [dev.id] });
    vault.put({ name: 'PROD_DB', value: 'prod-db-password', environment_ids: [prod.id] });
    const targets: Record<string, { environment?: { id: string; gated: boolean } }> = {
      S_DEV: { environment: { id: dev.id, gated: false } },
      S_PROD: { environment: { id: prod.id, gated: true } },
      S_PLAIN: {},
    };
    const sessions = new SessionSecrets({
      repos: t.db.repos,
      vault,
      scripts: () => ({
        sessionTarget: (id) =>
          targets[id] ? { id, project_id: t.project.id, node_id: t.node.id, ...targets[id] } : null,
      }),
    });
    return { ...t, vault, sessions, dev, prod };
  }

  it('gated: only its own scope; ungated: the project and its own; scripts and runs never environment secrets', () => {
    const t = envFixture();
    expect(t.sessions.forRun(t.node.id, 'S_PROD', { secure: true })).toEqual({ PROD_DB: 'prod-db-password' });
    expect(t.sessions.forRun(t.node.id, 'S_DEV', { secure: true })).toEqual({
      API_KEY: 'project-api-key',
      DEV_DB: 'dev-db-password',
    });
    // An automation script (no environment) and a run: the project's secrets only, even DEV_DB (also project-scoped).
    expect(t.sessions.forRun(t.node.id, 'S_PLAIN', { secure: true })).toEqual({ API_KEY: 'project-api-key' });
    expect(t.sessions.forRun(t.node.id, t.run.id, { secure: true })).toEqual({ API_KEY: 'project-api-key' });
    // Node env vars resolve secrets for a project's runs: an environment-scoped one is refused.
    expect(code(() => t.vault.reveal('DEV_DB', { projectId: t.project.id }))).toBe('403 forbidden');
  });

  it('values are redacted; a secret rename keeps the scope; an environment rename needs nothing (ids)', () => {
    const t = envFixture();
    t.sessions.forRun(t.node.id, 'S_PROD', { secure: true });
    expect(t.vault.redactor.redact('connect with prod-db-password')).not.toContain('prod-db-password');
    const moved = t.vault.rename('PROD_DB', 'PROD_DATABASE');
    expect(moved.environment_ids).toEqual([t.prod.id]);
    t.db.repos.environments.update(t.prod.id, { name: 'production' });
    expect(t.sessions.forRun(t.node.id, 'S_PROD', { secure: true })).toEqual({ PROD_DATABASE: 'prod-db-password' });
  });
});
