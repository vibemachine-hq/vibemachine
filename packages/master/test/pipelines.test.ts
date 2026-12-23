/**
 * Pipelines backend (SPEC §17.45, task VM-987): CRUD with versions (history and revert), YAML definitions, validation
 * that reports every problem in one 400, the owner-only switches, project confinement and the dry-run.
 */
import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { SecretVault } from '../src/secrets/index.js';
import { memoryDb } from './db.js';

let db: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let ctl: string;
let otherCtl: string;
let globalCtl: string;
let run: string;
let shopId: string;

const YAML = `
name: deploy-web
description: Build and roll out the web app
triggers:
  - {type: merge, repo: web}
  - {type: manual}
rules: {concurrency: replace, windows: [{days: mon-fri, from: "08:00", to: "20:00"}]}
vars: {APP_URL: https://app.example.com}
secrets: [{env: DEPLOY_KEY, secret: WEB_DEPLOY_KEY}]
steps:
  - name: build
    target: {node: {repos: [web], docker_target: web}}
    run: scripts/build.sh
    timeout_minutes: 20
  - name: deploy
    target: {ssh: {host: 192.0.2.10, user: deploy, key_secret: WEB_DEPLOY_KEY}}
    run: ./update.sh
    on_failure: rollback
  - name: check
    target: {http: {url: "{{vars.APP_URL}}/health?v={{steps.build.outputs.version}}", expect_status: [200]}}
    retries: 3
rollback_steps:
  - name: restore
    target: {ssh: {host: 192.0.2.10, user: deploy, key_secret: WEB_DEPLOY_KEY}}
    run: ./rollback.sh
`;

beforeEach(async () => {
  db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  const shop = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  const other = db.repos.projects.create({ slug: 'other', name: 'Other' });
  shopId = shop.id;
  db.repos.repos.create({ project_id: shop.id, name: 'web', role: 'code', remote: 'http://git/web.git' } as never);
  owner = tokens.create({ scope: 'owner' }).secret;
  ctl = tokens.create({ scope: `controller:${shop.id}` }).secret;
  otherCtl = tokens.create({ scope: `controller:${other.id}` }).secret;
  globalCtl = tokens.create({ scope: 'controller:global' }).secret;
  const r = db.repos.runs.create({
    project_id: shop.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  });
  run = tokens.create({ scope: `run:${r.id}` }).secret;
  const vault = new SecretVault({ repos: db.repos, key: randomBytes(32) });
  vault.put({ name: 'WEB_DEPLOY_KEY', value: 'not-a-real-key-0001', project_ids: [shop.id] }); // secret-scan: allow (fake)
  vault.put({ name: 'OTHER_KEY', value: 'not-a-real-key-0002', project_ids: [other.id] }); // secret-scan: allow (fake)
  vault.put({ name: 'GLOBAL_HOOK', value: 'not-a-real-key-0003' }); // secret-scan: allow (fake)
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    vault,
    // No SSH server here (the dry-run's key exchange): the host is unreachable (VM-848).
    pipelineSsh: {
      keyscan: (host, port) => Promise.reject(new Error(`ssh-keyscan ${host}:${port} found no host keys`)),
    },
  });
  await app.ready();
});
afterEach(async () => {
  await app.close();
  db.close();
});

const call = async (method: string, url: string, token: string, payload?: object, headers = {}) => {
  const res = await app.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${token}`, ...headers },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as Record<string, unknown> & { problems?: string[] } };
};
const problems = (body: Record<string, unknown>) =>
  ((body.error as { details?: { problems?: string[] } } | undefined)?.details?.problems ?? []) as string[];

describe('pipelines API (VM-987)', () => {
  it('creates from YAML with defaults, reads by id and name, lists per project; events and versions', async () => {
    const created = await call('POST', '/pipelines', ctl, { project: 'shop', yaml: YAML });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body).toMatchObject({
      name: 'deploy-web',
      project_id: shopId,
      version: 1,
      enabled: true,
      approval: false,
      runs_may_run: false,
      created_by: `controller:${shopId}`,
      rules: { concurrency: 'replace' },
    });
    expect((created.body.steps as unknown[]).length).toBe(3);
    const id = created.body.id as string;
    expect((await call('GET', `/pipelines/${id}`, owner)).body.name).toBe('deploy-web');
    // By name: with ?project=, or the caller's own project (runs and project controllers).
    expect((await call('GET', '/pipelines/deploy-web?project=shop', owner)).status).toBe(200);
    expect((await call('GET', '/pipelines/deploy-web', run)).status).toBe(200);
    expect((await call('GET', '/pipelines/deploy-web', ctl)).body.id).toBe(id);
    const list = await call('GET', '/pipelines?project=shop', run);
    expect((list.body.items as unknown[]).length).toBe(1);
    expect(db.repos.events.list({ type: 'pipeline.created' }).length).toBe(1);

    // A YAML patch replaces the keys it has; explicit fields win over it; If-Match guards the version.
    const patched = await call(
      'PATCH',
      `/pipelines/${id}`,
      ctl,
      { yaml: 'description: Second\nenabled: false', enabled: true },
      { 'if-match': '"1"' },
    );
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    expect(patched.body).toMatchObject({ version: 2, description: 'Second', enabled: true });
    expect((await call('PATCH', `/pipelines/${id}`, ctl, { description: 'x' }, { 'if-match': '"1"' })).status).toBe(
      409,
    );
    // Name taken: 409.
    const twin = await call('POST', '/pipelines', owner, { project: 'shop', yaml: YAML });
    expect(twin.status).toBe(409);

    // History and revert (§17.18): version 1's description comes back as version 3.
    const history = await call('GET', `/history?entity=pipeline&id=${id}`, owner);
    expect(history.status, JSON.stringify(history.body)).toBe(200);
    expect((history.body.items as unknown[]).length).toBe(2);
    const reverted = await call('POST', '/history/revert', owner, { entity: 'pipeline', id, version: 1 });
    expect(reverted.status, JSON.stringify(reverted.body)).toBe(200);
    const after = (await call('GET', `/pipelines/${id}`, owner)).body;
    expect(after).toMatchObject({ version: 3, description: 'Build and roll out the web app' });

    expect((await call('DELETE', `/pipelines/${id}`, ctl)).status).toBe(200);
    expect((await call('GET', `/pipelines/${id}`, owner)).status).toBe(404);
  });

  it('secrets it names show in used_by, follow a rename; a deleted one makes it need the secret (VM-2190)', async () => {
    const created = await call('POST', '/pipelines', ctl, {
      project: 'shop',
      yaml: YAML.replace('  - {type: manual}', '  - {type: manual}\n  - {type: webhook, secret: GLOBAL_HOOK}'),
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const id = created.body.id as string;
    expect(created.body.missing_secrets).toEqual([]);
    const usedBy = async (name: string) => {
      const list = (await call('GET', '/secrets', owner)).body.items as {
        name: string;
        used_by: { kind: string; label: string }[];
      }[];
      return list.find((x) => x.name === name)?.used_by ?? [];
    };
    expect(await usedBy('WEB_DEPLOY_KEY')).toEqual([{ kind: 'pipeline', id, label: 'pipeline deploy-web (shop)' }]);
    expect(await usedBy('GLOBAL_HOOK')).toEqual([{ kind: 'pipeline', id, label: 'pipeline deploy-web (shop)' }]);

    // A rename moves every reference: secrets, ssh key_secret of steps and rollback steps.
    const renamed = await call('PATCH', '/secrets/WEB_DEPLOY_KEY', owner, { name: 'WEB_SSH_KEY' });
    expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
    const after = db.repos.pipelines.get(id)!;
    expect(after.secrets).toEqual([{ env: 'DEPLOY_KEY', secret: 'WEB_SSH_KEY' }]);
    expect(after.steps[1]?.target.ssh?.key_secret).toBe('WEB_SSH_KEY');
    expect(after.rollback_steps[0]?.target.ssh?.key_secret).toBe('WEB_SSH_KEY');
    expect(JSON.stringify(after)).not.toContain('WEB_DEPLOY_KEY');

    // Deleted: the pipeline answers what it needs, and the dry-run says so.
    expect((await call('DELETE', '/secrets/WEB_SSH_KEY', owner)).status).toBe(200);
    expect((await call('GET', `/pipelines/${id}`, owner)).body.missing_secrets).toEqual(['WEB_SSH_KEY']);
    const listed = (await call('GET', '/pipelines?project=shop', owner)).body.items as { missing_secrets: string[] }[];
    expect(listed[0]?.missing_secrets).toEqual(['WEB_SSH_KEY']);
    const plan = await call('POST', `/pipelines/${id}/test`, owner, {});
    expect(plan.body.ok).toBe(false);
    expect(JSON.stringify(plan.body.checks)).toContain('needs secret WEB_SSH_KEY: it is not in the vault');
  });

  it('confines controllers and runs; global pipelines and the owner-only switches stay the owner’s', async () => {
    const base = {
      project: 'shop',
      name: 'ping',
      steps: [{ name: 'ping', target: { http: { url: 'https://example.com/' } } }],
    };
    // Another project's controller and runs cannot write; runs cannot write their own either.
    expect((await call('POST', '/pipelines', otherCtl, base)).status).toBe(403);
    expect((await call('POST', '/pipelines', run, base)).status).toBe(403);
    const made = await call('POST', '/pipelines', ctl, base);
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const id = made.body.id as string;
    expect((await call('GET', `/pipelines/${id}`, otherCtl)).status).toBe(403);
    expect((await call('PATCH', `/pipelines/${id}`, run, { description: 'x' })).status).toBe(403);
    // Global pipelines: the owner's only (not even the global controller).
    const global = { name: 'nightly', steps: base.steps };
    expect((await call('POST', '/pipelines', globalCtl, global)).status).toBe(403);
    expect((await call('POST', '/pipelines', owner, global)).status).toBe(201);
    // runs_may_run on and approval off: owner-only.
    expect((await call('POST', '/pipelines', ctl, { ...base, name: 'p2', runs_may_run: true })).status).toBe(403);
    expect((await call('PATCH', `/pipelines/${id}`, ctl, { runs_may_run: true })).status).toBe(403);
    expect((await call('PATCH', `/pipelines/${id}`, ctl, { approval: true })).status).toBe(200);
    const off = await call('PATCH', `/pipelines/${id}`, ctl, { approval: false });
    expect(off.status).toBe(403);
    expect(JSON.stringify(off.body)).toContain('only the owner');
    expect((await call('PATCH', `/pipelines/${id}`, owner, { approval: false, runs_may_run: true })).status).toBe(200);
  });

  it('validation answers every problem at once with clear messages', async () => {
    const res = await call('POST', '/pipelines', owner, {
      project: 'shop',
      name: 'broken',
      vars: { API_TOKEN: 'plain-but-named-like-a-token' },
      secrets: [
        { env: 'KEY', secret: 'MISSING_SECRET' },
        { env: 'OTHER', secret: 'OTHER_KEY' },
      ],
      triggers: [
        { type: 'schedule', cron: '0 3 * *' },
        { type: 'merge', repo: 'nope' },
      ],
      steps: [
        { name: 'build', target: { node: { node: 'ghost', repos: ['web', 'api'] } } },
        { name: 'build', target: { ssh: { host: '192.0.2.10' } }, run: 'x' },
        { name: 'ping', target: { http: { url: 'https://user@example.com/{{steps.later.outputs.x}}' } }, run: 'curl' },
        { name: 'later', target: { portainer: { integration: 'portainer-prod', endpoint: 1, stack: 'web' } } },
        { name: 'fail', target: { node: {} }, run: 'false', on_failure: 'rollback' },
      ],
    });
    expect(res.status).toBe(400);
    const p = problems(res.body);
    const want = [
      'vars.API_TOKEN looks like a secret',
      'secrets[0]: needs secret MISSING_SECRET: it is not in the vault',
      'secrets[1]: secret OTHER_KEY is not allowed for this project',
      'triggers[0].cron',
      'triggers[1].repo: the project has no repo nope',
      'steps[0]: a node step needs run',
      'steps[0].target.node.node: node ghost not found',
      'steps[0].target.node.repos: the project has no repo api',
      'steps[1]: step name build is used twice',
      'steps[1].target.ssh: user is required',
      'steps[1].target.ssh: key_secret or password_secret is required',
      'steps[2]: a http step takes no run command',
      'steps[2].target.http.url: no credentials in URLs',
      '{{steps.later.outputs.x}} names no earlier step',
      'steps[3].target.portainer.integration: integration portainer-prod not found',
      'a step fails over to rollback, but the pipeline has no rollback_steps',
    ];
    for (const w of want)
      expect(
        p.some((x) => x.includes(w)),
        `${w}\n${p.join('\n')}`,
      ).toBe(true);
    // Zod shape errors (target with two kinds, unknown trigger) come back as 400 too.
    const shape = await call('POST', '/pipelines', owner, {
      project: 'shop',
      name: 'x',
      steps: [{ name: 's', target: { node: {}, http: { url: 'https://e.com' } }, run: 'x' }],
    });
    expect(shape.status).toBe(400);
    expect(JSON.stringify(shape.body)).toContain('exactly one of');
    // YAML problems: unparsable, unknown fields, project inside the YAML.
    expect(problems((await call('POST', '/pipelines', owner, { project: 'shop', yaml: 'a: [' })).body)[0]).toMatch(
      /^yaml: /,
    );
    const unknown = await call('POST', '/pipelines', owner, {
      project: 'shop',
      yaml: 'name: x\nproject: shop\nfoo: 1',
    });
    expect(problems(unknown.body)).toEqual([
      'yaml.project: give the project with --project, not in the YAML',
      'yaml.foo: unknown field',
    ]);
    const typed = await call('POST', '/pipelines', owner, { project: 'shop', yaml: 'name: x\nsteps: [{name: s}]' });
    expect(problems(typed.body).join('\n')).toContain('yaml.steps.0.target');
    // A global pipeline may not use a project's secret.
    const global = await call('POST', '/pipelines', owner, {
      name: 'g',
      triggers: [{ type: 'webhook', secret: 'GLOBAL_HOOK' }],
      secrets: [{ env: 'K', secret: 'WEB_DEPLOY_KEY' }],
      steps: [{ name: 's', target: { http: { url: 'https://example.com/' } } }],
    });
    expect(problems(global.body)).toEqual(['secrets[0]: secret WEB_DEPLOY_KEY is not allowed for global pipelines']);
  });

  it('git steps (VM-1359): checked at save, project pipelines only, described and dry-run in the plan', async () => {
    const bad = await call('POST', '/pipelines', owner, {
      project: 'shop',
      name: 'release',
      steps: [
        { name: 'merge', target: { git: { action: 'merge', from: 'develop', into: 'main', repo: 'api' } }, run: 'x' },
        { name: 'tag', target: { git: { action: 'tag', name: '{{steps.later.outputs.v}}', ref: 'main' } } },
        { name: 'ci', target: { git: { action: 'check_ci', ref: 'main', integration: 'ghost-host' } } },
      ],
    });
    expect(bad.status).toBe(400);
    const p = problems(bad.body);
    for (const w of [
      'steps[0]: a git step takes no run command',
      'steps[0].target.git.repo: the project has no repo api',
      'steps[1].target.git.name: {{steps.later.outputs.v}} names no earlier step',
      'steps[2].target.git.integration: integration ghost-host not found',
    ]) {
      expect(
        p.some((x) => x.includes(w)),
        `${w}\n${p.join('\n')}`,
      ).toBe(true);
    }
    // Every field that is filled at run time is checked at save (VM-2318).
    const later = '{{steps.later.outputs.v}}';
    const fields = await call('POST', '/pipelines', owner, {
      project: 'shop',
      name: 'fields',
      steps: [
        { action: 'merge', from: 'develop', into: 'main', expect: later },
        { action: 'set_version', ref: 'develop', version: later, files: ['package.json'] },
        { action: 'wait_ci', workflow: 'ci.yml', ref: 'main', run_id: later },
        { action: 'wait_ci', workflow: 'ci.yml', ref: 'main', sha: later },
        { action: 'check_ci', ref: 'main', check: later },
        { action: 'run_ci', workflow: 'ci.yml', ref: 'main', inputs: { ok: 'true', v: later, e: '{{vars.NOPE}}' } },
      ].map((git, i) => ({ name: `s${i}`, target: { git } })),
    });
    expect(fields.status).toBe(400);
    expect(problems(fields.body)).toEqual([
      ...['expect', 'version', 'run_id', 'sha', 'check', 'inputs.v'].map(
        (f, i) => `steps[${i}].target.git.${f}: ${later} names no earlier step`,
      ),
      'steps[5].target.git.inputs.e: {{vars.NOPE}} names no var',
    ]);
    const global = await call('POST', '/pipelines', owner, {
      name: 'g-release',
      steps: [{ name: 'ci', target: { git: { action: 'check_ci', ref: 'main' } } }],
    });
    expect(problems(global.body).join('\n')).toContain('global pipelines have none');

    const ok = await call('POST', '/pipelines', owner, {
      project: 'shop',
      yaml: [
        'name: release',
        'steps:',
        '  - {name: ci, target: {git: {action: check_ci, ref: develop}}}',
        '  - {name: merge, target: {git: {action: merge, from: develop, into: main, repo: web}}}',
        '  - {name: tag, target: {git: {action: tag, name: "v{{vars.VERSION}}", ref: "{{steps.merge.outputs.sha}}"}}}',
        'vars: {VERSION: 1.2.0}',
      ].join('\n'),
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    const plan = await call('POST', `/pipelines/${ok.body.id as string}/test`, owner, {});
    expect(plan.status, JSON.stringify(plan.body)).toBe(200);
    const steps = plan.body.steps as { name: string; summary: string; checks: { check: string; status: string }[] }[];
    expect(steps.map((s) => s.summary)).toEqual([
      'git check_ci of develop (the repo on repo_host)',
      'git merge develop into main (web on repo_host, merge commit, never forced)',
      'git tag v{{vars.VERSION}} at {{steps.merge.outputs.sha}} (the repo on repo_host)',
    ]);
    // Every git step got the target's own check (here the project has no usable repo host: an error, nothing sent).
    for (const s of steps) expect(s.checks.some((c) => c.check === 'git')).toBe(true);
  });

  it('dry-run resolves the plan without side effects; matches an event against the triggers and conditions', async () => {
    const created = await call('POST', '/pipelines', owner, { project: 'shop', yaml: YAML });
    const id = created.body.id as string;
    const before = db.repos.events.list({}).length;
    const plan = await call('POST', `/pipelines/${id}/test`, run, {});
    expect(plan.status, JSON.stringify(plan.body)).toBe(200);
    expect(plan.body).toMatchObject({
      pipeline: 'deploy-web',
      version: 1,
      ok: false, // no connected node carries deploy target `web`
      trigger: { type: 'manual', matches: true },
      approval: false,
    });
    const steps = plan.body.steps as {
      name: string;
      summary: string;
      env: string[];
      checks: { check: string; status: string; detail: string }[];
    }[];
    expect(steps.map((s) => s.name)).toEqual(['build', 'deploy', 'check']);
    expect(steps[0]!.checks).toEqual([
      { check: 'node', status: 'error', detail: 'no connected node fits (a ready node with deploy target web)' },
    ]);
    expect(steps[1]!.summary).toBe('ssh deploy@192.0.2.10: ./update.sh');
    // The ssh target's key exchange (VM-848): the host is unreachable, so nothing is pinned.
    expect(steps[1]!.checks[0]).toEqual({
      check: 'host key',
      status: 'error',
      detail: 'ssh-keyscan 192.0.2.10:22 found no host keys',
    });
    expect(steps[1]!.env).toContain('DEPLOY_KEY');
    expect(JSON.stringify(plan.body)).not.toContain('not-a-real-key');
    expect(steps[2]!.summary).toContain('GET {{vars.APP_URL}}/health');
    // Nothing happened: no event, no job.
    expect(db.repos.events.list({}).length).toBe(before);

    // An event: a push to the merge branch of `web` matches the merge trigger; another repo does not.
    const push = (repo: string) =>
      db.repos.events.append({
        type: 'repo.pushed',
        actor: 'system',
        project_id: shopId,
        summary: 'push',
        data: { repo, branch: 'main', before: 'a', after: 'b' },
      }).seq;
    const hit = await call('POST', `/pipelines/${id}/test`, owner, { event: push('web') });
    expect(hit.body.trigger).toMatchObject({ type: 'merge', matches: true });
    const miss = await call('POST', `/pipelines/${id}/test`, owner, { event: push('api') });
    expect(miss.body.trigger).toMatchObject({ matches: false });
    expect((await call('POST', `/pipelines/${id}/test`, owner, { event: 999_999 })).status).toBe(404);
  });

  it('MCP: the generated tools create, list and dry-run pipelines with the caller’s rights', async () => {
    const rpc = async (name: string, args: object, token: string) => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/vibem-mcp',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json' },
        payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
      });
      const msg = res.json() as {
        result?: { isError?: boolean; structuredContent?: Record<string, unknown> };
        error?: { message: string };
      };
      return { ...msg.result, ...(msg.error ? { isError: true, error: msg.error.message } : {}) };
    };
    const made = await rpc('create_pipeline', { body: { project: 'shop', yaml: YAML } }, ctl);
    expect(made.isError, JSON.stringify(made)).toBeUndefined();
    expect(made.structuredContent).toMatchObject({ name: 'deploy-web', version: 1 });
    const listed = await rpc('list_pipelines', { query: { project: 'shop' } }, run);
    expect((listed.structuredContent?.items as unknown[]).length).toBe(1);
    const plan = await rpc('test_pipeline', { id: 'deploy-web', body: {} }, run);
    expect(plan.structuredContent).toMatchObject({ pipeline: 'deploy-web', trigger: { type: 'manual' } });
    // A run may not write, through MCP as through the API.
    expect((await rpc('delete_pipeline', { id: 'deploy-web' }, run)).isError).toBe(true);
  });
});
