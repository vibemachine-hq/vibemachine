// Danger mode A3b (task VM-548): the danger session's workspace — read-write checkouts of the configured projects'
// repos and the companion repo, node-only credentials, nothing when the mode is off.
import { randomBytes } from 'node:crypto';
import { DEFAULT_CONFIG, type NodeRunStartMessage, type Project, type Repo, type Run } from '@vibem/shared';
import { Redactor } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { FakeGitProvider } from '../git/index.js';
import { SecretVault } from '../secrets/vault.js';
import { dangerRepoPlan } from './danger-repos.js';
import { NodeRunDispatcher, runGitTokenNames } from './dispatch.js';
import { RunLogService } from './run-log.js';
import { RunService } from './service.js';

const repo = (over: Partial<Repo>): Repo =>
  ({
    id: `r-${over.name}`,
    project_id: 'p',
    role: 'code',
    remote: `http://git/${over.name}.git`,
    path: over.name,
    default_branch: 'main',
    merge_to: 'main',
    readonly: false,
    push_allow: ['origin'],
    push_deny: [],
    credential: null,
    provider_access: true,
    ...over,
  }) as Repo;

const controllers = (over: Partial<(typeof DEFAULT_CONFIG)['controllers']>) => ({
  controllers: { ...DEFAULT_CONFIG.controllers, ...over },
});

describe('dangerRepoPlan (VM-548)', () => {
  const vm = { id: 'vm', slug: 'vibe-machine', internal: false } as Project;
  const own = [repo({ name: 'workspace', role: 'workspace', path: '.' })];
  const lookup = {
    project: (slug: string) =>
      slug === 'vibe-machine' ? vm : slug === 'global-controller' ? ({ ...vm, internal: true } as Project) : undefined,
    repos: () => [
      repo({ name: 'web', path: 'packages/web-app' }),
      repo({ name: 'workspace', role: 'workspace', path: '.' }),
      repo({ name: 'docs', role: 'reference', path: 'ref/docs', readonly: true }),
      repo({ name: 'deploy', remote: 'git@host:deploy.git' }),
    ],
  };

  it('nothing configured: no repos, no notes', () => {
    expect(dangerRepoPlan(controllers({}), own, lookup)).toEqual({
      specs: [],
      projects: [],
      companion: null,
      notes: [],
    });
  });

  it("the projects' repos under danger/<slug>/ (workspace first, as a code repo), the companion under danger/companion/", () => {
    const plan = dangerRepoPlan(
      controllers({
        danger_repos: ['vibe-machine', 'nope', 'global-controller'],
        danger_companion_remote: 'https://git.example.com/owner/companion.git',
        danger_companion_credential: 'COMPANION_TOKEN',
        danger_companion_branch: 'trunk',
      }),
      own,
      lookup,
    );
    expect(plan.specs.map((s) => [s.name, s.role, s.path, s.readonly])).toEqual([
      ['vibe-machine.workspace', 'code', 'danger/vibe-machine', false],
      ['vibe-machine.web', 'code', 'danger/vibe-machine/packages/web-app', false],
      ['vibe-machine.docs', 'reference', 'danger/vibe-machine/ref/docs', true],
      ['companion', 'code', 'danger/companion', false],
    ]);
    expect(plan.companion).toMatchObject({
      credential: 'COMPANION_TOKEN',
      spec: { default_branch: 'trunk', merge_to: 'trunk', push_allow: ['origin'] },
    });
    expect(plan.notes).toEqual([
      'danger repos: vibe-machine.deploy left out (SSH remote)',
      'danger repos: no project nope',
      'danger repos: no project global-controller',
    ]);
  });

  it('an internal project without a workspace repo (scratch workspace) gets none, and says why', () => {
    const plan = dangerRepoPlan(controllers({ danger_repos: ['vibe-machine'] }), [], lookup);
    expect(plan.specs).toEqual([]);
    expect(plan.notes[0]).toMatch(/no workspace repo/);
  });
});

describe('the danger session gets the extra repos with node-only credentials (VM-548)', () => {
  let mdb: MasterDatabase;
  let global: Project;
  let vm: Project;
  let git: FakeGitProvider;
  let vault: SecretVault;
  let sent: NodeRunStartMessage['run'][];
  let dispatcher: NodeRunDispatcher;
  let runLog: RunLogService;
  let nodeId: string;
  const nowMs = Date.parse('2026-12-03T12:00:00.000Z');
  const redactor = new Redactor();

  beforeEach(async () => {
    mdb = memoryDb();
    const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
    git = new FakeGitProvider();
    for (const name of ['global-controller-workspace', 'vibe-machine-workspace', 'vibe-machine-web']) {
      await git.createRepo({ name } as never);
    }
    const url = (name: string) => git.repos.get(name)!.cloneUrl;
    global = mdb.repos.projects.create({ slug: 'global-controller', name: 'Global', internal: true } as never);
    vm = mdb.repos.projects.create({ slug: 'vibe-machine', name: 'VibeMachine' });
    const add = (p: Project, name: string, role: string, remote: string, extra: object = {}) =>
      mdb.repos.repos.create({ provider_access: true, project_id: p.id, name, role, remote, ...extra } as never);
    add(global, 'workspace', 'workspace', url('global-controller-workspace'));
    add(vm, 'workspace', 'workspace', url('vibe-machine-workspace'));
    add(vm, 'web', 'code', url('vibe-machine-web'), { path: 'web' });
    add(vm, 'mirror', 'code', 'https://other.example.com/m.git', { path: 'mirror', credential: 'MIRROR_CRED' });
    vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
    vault.put({ name: 'COMPANION_TOKEN', value: 'companion-secret-token' });
    vault.put({ name: 'MIRROR_CRED', value: 'bot:mirror-pass' });
    nodeId = mdb.repos.nodes.create({ name: 'host', url: 'http://host', arch: 'arm64' } as never).id;
    mdb.repos.nodes.update(nodeId, { settings: { 'runtime.allow_full_access': true } } as never);
    sent = [];
    runLog = new RunLogService({ repos: mdb.repos });
    dispatcher = new NodeRunDispatcher({
      repos: mdb.repos,
      nodes: {
        startRun: (_node, run) => (sent.push(run), Promise.resolve()),
        stopRun: () => Promise.resolve(true),
      },
      runs: new RunService({ db: mdb, repos: mdb.repos, events }),
      tokens: new TokenService({ repos: mdb.repos }),
      events,
      redactor,
      git,
      vault,
      runLog,
      now: () => nowMs,
    });
  });
  afterEach(() => mdb.close());

  const danger = (on: boolean, extra: object = {}) =>
    mdb.repos.config.put({
      controllers: {
        danger_mode: on,
        danger_mode_until: on ? new Date(nowMs + 3600_000).toISOString() : null,
        danger_repos: ['vibe-machine'],
        danger_companion_remote: 'https://git.example.com/owner/companion.git',
        danger_companion_credential: 'COMPANION_TOKEN',
        ...extra,
      },
    } as never);
  const session = (over: Partial<Run> = {}) =>
    mdb.repos.runs.create({
      project_id: global.id,
      mode: 'controller',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      node_id: nodeId,
      runtime: 'host',
      full_access: true,
      ...over,
    } as never) as Run;
  const creds = (run: Run) =>
    JSON.parse(
      dispatcher.sessionEnv({ id: run.id, project_id: global.id, node_id: nodeId }).VIBEM_GIT_REMOTE_CREDS ?? '[]',
    ) as { repo: string; remote: string; username: string; password: string }[];

  it('on: the run spec lists the projects’ repos and the companion; credentials are node-only per repo', async () => {
    danger(true);
    const issue = vi.spyOn(git, 'issueScopedToken');
    const run = session();
    await dispatcher.start(run);
    expect(sent[0]!.repos.map((r) => [r.name, r.path])).toEqual([
      ['workspace', expect.any(String)],
      ['vibe-machine.workspace', 'danger/vibe-machine'],
      ['vibe-machine.mirror', 'danger/vibe-machine/mirror'],
      ['vibe-machine.web', 'danger/vibe-machine/web'],
      ['companion', 'danger/companion'],
    ]);
    // The other project's machine account issues the tokens for its repos, under the run's token names.
    const principals = issue.mock.calls.map((c) => [c[0].principal, c[0].tokenName]);
    expect(principals).toContainEqual(['vibe-machine', runGitTokenNames(run.id).push]);
    const byRepo = Object.fromEntries(creds(run).map((c) => [c.repo, c]));
    expect(Object.keys(byRepo).sort()).toEqual([
      'companion',
      'vibe-machine.mirror',
      'vibe-machine.web',
      'vibe-machine.workspace',
    ]);
    expect(byRepo['vibe-machine.workspace']).toMatchObject({ username: expect.stringContaining('vibe-machine') });
    expect(byRepo['vibe-machine.mirror']).toMatchObject({ username: 'bot', password: 'mirror-pass' });
    expect(byRepo.companion).toMatchObject({
      remote: 'https://git.example.com/owner/companion.git',
      password: 'companion-secret-token',
    });
    // Never in the run spec itself, and redacted from logs.
    expect(JSON.stringify(sent[0])).not.toContain('companion-secret-token');
    expect(redactor.redactString('companion-secret-token')).not.toContain('companion-secret-token');
    expect(
      runLog
        .list(run.id)
        .map((e) => e.detail)
        .join('\n'),
    ).toContain(
      'danger mode repos: vibe-machine.workspace, vibe-machine.mirror, vibe-machine.web, companion (under danger/)',
    );
    // The run's end revokes the other project's tokens too.
    const revoke = vi.spyOn(git, 'revokeScopedTokens');
    dispatcher.onExit(nodeId, {
      type: 'run.exit',
      run_id: run.id,
      outcome: 'succeeded',
      reason: 'done',
      exit_code: 0,
      oom: false,
      killed: false,
      at: new Date(nowMs).toISOString(),
    } as never);
    await dispatcher.gitSettled();
    expect(revoke.mock.calls.map((c) => c[0])).toContain('vibe-machine');
  });

  it('the Host admin block is in the danger session prompt only while the mode is on (VM-474)', async () => {
    danger(true, { danger_changelog_path: '/root/HOST-CHANGES.md' });
    await dispatcher.start(session());
    const prompt = sent[0]!.prompt;
    expect(prompt).toContain('## Host admin (danger mode)');
    expect(prompt).toContain('the host rules: `danger/companion/HOST-RULES.md`');
    expect(prompt).toContain('to `/root/HOST-CHANGES.md`');
    // After the global controller's own harness.
    expect(prompt.indexOf('# Global controller')).toBeGreaterThanOrEqual(0);
    expect(prompt.indexOf('## Host admin')).toBeGreaterThan(prompt.indexOf('# Global controller'));
    // Its own rules file wins over the companion's.
    danger(true, { danger_host_rules: '/srv/HOST-RULES.md' });
    await dispatcher.start(session());
    expect(sent[1]!.prompt).toContain('the host rules: `/srv/HOST-RULES.md`');
    // Off, a normal global session, a project controller: no block.
    danger(false);
    await dispatcher.start(session());
    danger(true);
    await dispatcher.start(session({ full_access: false, runtime: 'docker' } as never));
    await dispatcher.start(session({ project_id: vm.id } as never));
    for (const s of sent.slice(2)) expect(s.prompt).not.toContain('Host admin');
  });

  it('off, or not the danger session (a project controller, a normal global session): no extra repos', async () => {
    danger(false);
    await dispatcher.start(session());
    expect(sent[0]!.repos.map((r) => r.name)).toEqual(['workspace']);
    danger(true);
    await dispatcher.start(session({ full_access: false, runtime: 'docker' } as never));
    expect(sent[1]!.repos.map((r) => r.name)).toEqual(['workspace']);
    await dispatcher.start(session({ project_id: vm.id } as never));
    expect(sent[2]!.repos.map((r) => r.name)).toEqual(['workspace', 'mirror', 'web']);
  });

  it('the companion only when configured; without a credential it is cloned anonymously', async () => {
    danger(true, { danger_repos: [], danger_companion_remote: null });
    await dispatcher.start(session());
    expect(sent[0]!.repos.map((r) => r.name)).toEqual(['workspace']);
    danger(true, { danger_repos: [], danger_companion_credential: null });
    const run = session();
    await dispatcher.start(run);
    expect(sent[1]!.repos.map((r) => r.name)).toEqual(['workspace', 'companion']);
    expect(creds(run).map((c) => c.repo)).not.toContain('companion');
  });
});
