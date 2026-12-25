// Manual runs (task 267): start → queued run with config profile, placement, account; stop; dispatcher.
import { randomBytes } from 'node:crypto';
import { DEFAULT_CONFIG, type Node, type Project, type Run } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { AccountService } from '../accounts/index.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { SecretVault } from '../secrets/vault.js';
import { HttpError } from '../errors.js';
import { PROVISION_AGENT_REQUESTS } from '../nodes/provision-agent.js';
import { RunLogService } from './run-log.js';
import { automaticStart, RunService, type RunDispatcher } from './service.js';
import { checkRunProfile } from '../tasks/run-profile.js';

let mdb: MasterDatabase;
let events: EventBus;
let accounts: AccountService;
let project: Project;
let connected: Set<string>;
let svc: RunService;

const node = (name: string, status: Node['status'] = 'ready') => {
  const n = mdb.repos.nodes.create({ name, url: `http://${name}`, arch: 'arm64' } as never);
  return mdb.repos.nodes.update(n.id, { status })!;
};

beforeEach(() => {
  mdb = memoryDb();
  events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  vault.put({ name: 'CLAUDE_SETUP_TOKEN', value: 'sk-ant-oat01-abcdef' });
  accounts = new AccountService({ db: mdb, repos: mdb.repos, vault, events });
  project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
  connected = new Set();
  svc = new RunService({
    db: mdb,
    repos: mdb.repos,
    accounts,
    events,
    connectedNodes: () => mdb.repos.nodes.list().filter((n) => connected.has(n.id)),
  });
});
afterEach(() => mdb.close());

describe('RunService.start', () => {
  it('refuses when no node fits and says why per node', async () => {
    await expect(svc.start(project, {}, 'owner')).rejects.toThrow(/no nodes have joined/);
    const pi = node('pi');
    node('old', 'cordoned');
    await expect(svc.start(project, {}, 'owner')).rejects.toThrow(/old: cordoned; pi: not connected/);
    connected.add(pi.id);
    await expect(svc.start(project, {}, 'owner')).rejects.toThrow(/pi: no usable claude account/);
    expect(mdb.repos.runs.list()).toHaveLength(0);
  });

  it('refuses to queue a second run for a held task (VM-2021)', async () => {
    const task = mdb.repos.tasks.create({ project_id: project.id, title: 'held', status: 'in_progress' } as never);
    const holder = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
      task_ids: [task.id],
    } as never);
    await expect(svc.start(project, { task: task.key }, 'owner')).rejects.toMatchObject({
      statusCode: 409,
      code: 'taken_by_run',
      details: { run_id: holder.id },
    });
    expect(mdb.repos.runs.list({ project_id: project.id })).toHaveLength(1);
  });

  it('creates a queued run with the mode profile, task, node and the first usable account', async () => {
    const pi = node('pi');
    connected.add(pi.id);
    const acc = accounts.create(
      { provider: 'claude', name: 'claude-main', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' },
      'owner',
    );
    const task = mdb.repos.tasks.create({ project_id: project.id, title: 'Do it' } as never);
    const run = await svc.start(project, { mode: 'test', task: task.key }, 'owner');
    expect(run).toMatchObject({
      status: 'queued',
      mode: 'test',
      provider: 'claude',
      model: 'claude-sonnet-5-6',
      effort: 'low',
      node_id: pi.id,
      account_id: acc.id,
      task_ids: [task.id],
      as_root: false,
    });
    // The model policy's reason is stamped on the run (task 175).
    expect(run.stamps.model_reason).toBe('model table (test, claude)');
    const [ev] = mdb.repos.events.list({ type: 'run.queued' });
    expect(ev?.summary).toBe('test run queued on pi (claude claude-sonnet-5-6, account claude-main; forced test)');
    await expect(svc.start(project, { task: 'NOPE-1' }, 'owner')).rejects.toThrow(/task not found/);
    await expect(svc.start(project, { node: 'x86' }, 'owner')).rejects.toThrow(/node not found/);
  });

  it('without a mode chooses like SPEC §6.2: the selector, else the task’s mode, else dev (task 47)', async () => {
    const pi = node('pi');
    connected.add(pi.id);
    accounts.create({ provider: 'claude', name: 'c', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' }, 'o');
    let choice: { mode: 'test' | null; reason: string } = { mode: 'test', reason: '5 tasks in review (threshold 5)' };
    const auto = new RunService({
      db: mdb,
      repos: mdb.repos,
      accounts,
      events,
      connectedNodes: () => mdb.repos.nodes.list().filter((n) => connected.has(n.id)),
      selectMode: () => choice,
    });
    expect((await auto.start(project, {}, 'owner')).mode).toBe('test');
    expect(mdb.repos.events.list({ type: 'run.queued' }).at(-1)?.summary).toMatch(
      /; 5 tasks in review \(threshold 5\)\)$/,
    );
    choice = { mode: null, reason: 'no work in any mode' };
    expect((await auto.start(project, {}, 'owner')).mode).toBe('dev');
    const review = mdb.repos.tasks.create({ project_id: project.id, title: 'R', status: 'review' } as never);
    expect((await auto.start(project, { task: review.key }, 'owner')).mode).toBe('test');
    expect(auto.nextMode(project)).toEqual({ mode: null, reason: 'no work in any mode' });
  });

  it('stamps why the account was chosen and logs it (VM-968)', async () => {
    const pi = node('pi');
    connected.add(pi.id);
    const runLog = new RunLogService({ repos: mdb.repos });
    svc = new RunService({
      db: mdb,
      repos: mdb.repos,
      accounts,
      events,
      runLog,
      connectedNodes: () => mdb.repos.nodes.list().filter((n) => connected.has(n.id)),
    });
    const full = accounts.create(
      { provider: 'claude', name: 'claude-full', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' },
      'owner',
    );
    const free = accounts.create(
      { provider: 'claude', name: 'claude-free', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' },
      'owner',
    );
    const resetsAt = new Date(Date.now() + 3_600_000).toISOString();
    accounts.recordProviderLimits(full.id, [{ name: 'five_hour', utilization: 0.7, resetsAt }]);
    accounts.recordProviderLimits(free.id, [{ name: 'five_hour', utilization: 0.2, resetsAt }]);
    const run = await svc.start(project, { mode: 'dev' }, 'owner');
    expect(run.account_id).toBe(free.id);
    const why = 'claude-free by balanced: claude-free 0.20 (5h 20%, 7d ?) · claude-full 0.70 (5h 70%, 7d ?)';
    expect(run.stamps.account_reason).toBe(why);
    expect(mdb.repos.runLog.list(run.id).map((e) => e.detail)).toContain(`account choice: ${why}`);
  });

  it("a task's run profile pins its account: waits while it is limited, no silent fallback (VM-1911)", async () => {
    const pi = node('pi');
    connected.add(pi.id);
    const a = accounts.create(
      { provider: 'claude', name: 'claude-a', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' },
      'owner',
    );
    const b = accounts.create(
      { provider: 'claude', name: 'claude-b', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' },
      'owner',
    );
    const resetsAt = new Date(Date.now() + 3_600_000).toISOString();
    accounts.recordProviderLimits(b.id, [{ name: 'five_hour', utilization: 1, resetsAt }]);
    const task = mdb.repos.tasks.create({
      project_id: project.id,
      title: 'Hard one',
      run_profile: { account: 'claude-b', effort: 'max', allow_fallback: false },
    } as never);
    const refused = await svc.start(project, { task: task.key }, 'owner').catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(HttpError);
    expect((refused as HttpError).details).toMatchObject({ reason: 'run_profile_wait', task: task.key });
    expect((refused as HttpError).message).toMatch(
      new RegExp(`^task ${task.key} waits: account claude-b \\(task ${task.key} run profile\\) cannot take the run`),
    );
    expect((refused as HttpError).message).toMatch(/claude-b/);
    expect(mdb.repos.runs.list()).toHaveLength(0);
    const waiting = mdb.repos.tasks.get(task.id)!;
    expect(waiting.run_wait?.reason).toBe((refused as HttpError).message);
    // A second refusal with the same reason does not rewrite the task.
    await expect(svc.start(project, { task: task.key }, 'owner')).rejects.toThrow(/waits/);
    expect(mdb.repos.tasks.get(task.id)!.version).toBe(waiting.version);

    // The limit ends: the run starts on the pinned account with the profile's effort, the wait is cleared.
    accounts.recordProviderLimits(b.id, [{ name: 'five_hour', utilization: 0.1, resetsAt }]);
    const run = await svc.start(project, { task: task.key }, 'owner');
    expect(run).toMatchObject({ account_id: b.id, provider: 'claude', effort: 'max' });
    expect(run.stamps.model_profile).toBe(`task ${task.key} run profile: account claude-b, effort max`);
    expect(run.stamps.model_reason).toMatch(
      new RegExp(`^task ${task.key} run profile: account claude-b, effort max; under it: model table`),
    );
    expect(run.stamps.account_reason).toBe('claude-b: pinned by the run profile');
    expect(mdb.repos.tasks.get(task.id)!.run_wait ?? null).toBeNull();
    expect(a.id).not.toBe(b.id);
  });

  it('an effort-only ultra profile runs on Codex, and waits with the reason while only Claude can run (VM-1965)', async () => {
    const pi = node('pi');
    connected.add(pi.id);
    accounts.create({ provider: 'claude', name: 'a', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' }, 'owner');
    const run_profile = checkRunProfile({ effort: 'ultra' }, mdb.repos.accounts);
    const t = mdb.repos.tasks.create({ project_id: project.id, title: 'Deep', status: 'ready', run_profile } as never);
    const refused = await svc.start(project, { task: t.key }, 'owner').catch((e: unknown) => e);
    expect((refused as HttpError).details).toMatchObject({ reason: 'run_profile_wait', task: t.key });
    expect((refused as HttpError).message).toMatch(
      new RegExp(
        `^task ${t.key} waits: task ${t.key} run profile asks for effort ultra: Claude does not accept effort ultra`,
      ),
    );
    expect(mdb.repos.runs.list()).toHaveLength(0);
    accounts.create({ provider: 'codex', name: 'c', kind: 'subscription' }, 'owner');
    mdb.repos.accounts.update(accounts.load('c').id, { nodes: [pi.id] });
    const run = await svc.start(project, { task: t.key }, 'owner');
    expect(run).toMatchObject({ provider: 'codex', effort: 'ultra' });
    expect(run.model).toMatch(/^gpt-/);
  });

  it('allow_fallback lets a limited pinned account fall back to another account of its provider (VM-1911)', async () => {
    const pi = node('pi');
    connected.add(pi.id);
    const a = accounts.create(
      { provider: 'claude', name: 'claude-a', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' },
      'owner',
    );
    const b = accounts.create(
      { provider: 'claude', name: 'claude-b', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' },
      'owner',
    );
    accounts.recordProviderLimits(b.id, [
      { name: 'five_hour', utilization: 1, resetsAt: new Date(Date.now() + 3_600_000).toISOString() },
    ]);
    const task = mdb.repos.tasks.create({
      project_id: project.id,
      title: 'Either',
      run_profile: { account: 'claude-b', allow_fallback: true },
    } as never);
    const run = await svc.start(project, { task: task.key }, 'owner');
    expect(run.account_id).toBe(a.id);
    expect(run.stamps.model_reason).toMatch(
      /account claude-b cannot take the run: another claude account \(allow_fallback\)/,
    );
    // An unknown account name waits (it cannot take any run).
    const gone = mdb.repos.tasks.create({
      project_id: project.id,
      title: 'Gone',
      run_profile: { account: 'claude-old', allow_fallback: false },
    } as never);
    await expect(svc.start(project, { task: gone.key }, 'owner')).rejects.toThrow(
      /waits: account claude-old .*no claude account claude-old/,
    );
  });

  it('a run that fell back never takes a strictly pinned task of the same profile; one on the pin shares (VM-1960)', async () => {
    const { TaskService } = await import('../tasks/service.js');
    const tasks = new TaskService({ db: mdb });
    connected.add(node('pi').id);
    const add = (name: string) =>
      accounts.create({ provider: 'claude', name, kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' }, 'owner');
    const a = add('claude-a');
    const b = add('claude-b');
    accounts.recordProviderLimits(b.id, [
      { name: 'five_hour', utilization: 1, resetsAt: new Date(Date.now() + 3_600_000).toISOString() },
    ]);
    const make = (title: string, allow_fallback: boolean) =>
      mdb.repos.tasks.create({
        project_id: project.id,
        title,
        status: 'ready',
        run_profile: { account: 'claude-b', allow_fallback },
      } as never);
    const first = make('Flexible', true);
    const strict = make('Strict', false);
    const run = await svc.start(project, { task: first.key }, 'owner');
    expect(run.account_id).toBe(a.id);
    mdb.repos.tasks.update(first.id, { status: 'done' } as never);
    const as = { kind: 'run', actor: `run:${run.id}`, runId: run.id, mode: 'dev' } as const;
    // Selection skips it with the reason; an explicit start is refused.
    const next = tasks.next(project.id, 'dev', { runId: run.id, explain: true });
    expect(next.task).toBeNull();
    expect(next.reason).toContain(`${strict.key} runs only on its pinned account (no allow_fallback)`);
    expect(() => tasks.act(mdb.repos.tasks.get(strict.id)!, 'start', as)).toThrow(/allows no fallback/);
    expect(mdb.repos.tasks.get(strict.id)?.status).toBe('ready');
    // Another flexible task of the profile still rides along on the fallback run.
    const flexible = make('Flexible too', true);
    expect(tasks.next(project.id, 'dev', { runId: run.id }).task?.key).toBe(flexible.key);
    mdb.repos.tasks.update(flexible.id, { status: 'done' } as never);
    // A run that got the pinned account satisfies both kinds.
    const onPin = mdb.repos.runs.update(run.id, { account_id: b.id } as never)!;
    expect(onPin.account_id).toBe(b.id);
    expect(tasks.next(project.id, 'dev', { runId: run.id }).task?.key).toBe(strict.key);
    expect(tasks.act(mdb.repos.tasks.get(strict.id)!, 'start', as).status).toBe('in_progress');
  });

  it('a switched-off account does not stop its active run; force cannot place another run until it is re-enabled (VM-739)', async () => {
    const pi = node('pi');
    connected.add(pi.id);
    const acc = accounts.create(
      { provider: 'claude', name: 'claude-main', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' },
      'owner',
    );
    const active = await svc.start(project, { mode: 'dev' }, 'owner');
    mdb.repos.runs.update(active.id, { status: 'running' });

    accounts.update(accounts.load(acc.id), { enabled: false }, 'owner');
    expect(mdb.repos.runs.get(active.id)?.status).toBe('running');
    for (const body of [{ mode: 'dev' }, { mode: 'dev', force: true }] as const) {
      await expect(svc.start(project, body, 'owner')).rejects.toMatchObject({ statusCode: 409 });
    }
    expect(accounts.explain({ provider: 'claude', projectId: project.id, nodeId: pi.id })).toContain(
      'claude-main disabled',
    );

    accounts.update(accounts.load(acc.id), { enabled: true }, 'owner');
    const next = await svc.start(project, { mode: 'dev' }, 'owner');
    expect(next.account_id).toBe(acc.id);
  });

  it('only the owner can force a run past an allocatable request refusal; the run records the overcommit (VM-177)', async () => {
    const pi = node('pi');
    connected.add(pi.id);
    accounts.create(
      { provider: 'claude', name: 'claude-main', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' },
      'owner',
    );
    mdb.repos.nodes.update(pi.id, { resources: { allocatable: { cpus: 3, memory_mb: 4096 } } } as never);
    project = mdb.repos.projects.update(project.id, {
      config_overrides: {
        modes: { dev: { model: 'claude-sonnet-5-6', effort: 'low' } },
        resources: { limits: { memory_mb: 2048, cpus: 1 }, requests: { memory_mb: 1536 } },
      },
    })!;
    mdb.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      node_id: pi.id,
      status: 'running',
      resources: {
        limits: { cpus: 1, memory_mb: 3072, pids: 1024, disk_gb: 20 },
        requests: { cpus: 1, memory_mb: 3000, pids: 1024, disk_gb: 20 },
      },
    } as never);

    await expect(svc.start(project, { mode: 'dev' }, 'owner')).rejects.toMatchObject({
      statusCode: 409,
      details: { forceable: true, force_node: 'pi' },
    });
    await expect(svc.start(project, { mode: 'dev', force: true }, 'controller:alpha')).rejects.toMatchObject({
      statusCode: 403,
    });
    const forced = await svc.start(project, { mode: 'dev', force: true }, 'owner');
    expect(forced.stamps.overcommit).toContain('not enough allocatable resources');
    expect(mdb.repos.events.list({ type: 'run.queued', run_id: forced.id })[0]?.summary).toContain(
      'started anyway by owner, node overcommitted: not enough allocatable resources',
    );
  });

  it('reserves the smaller provisioning-agent request while active dev requests fill the node (VM-179, VM-303)', async () => {
    const pi = node('pi');
    connected.add(pi.id);
    accounts.create(
      { provider: 'claude', name: 'claude-main', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' },
      'owner',
    );
    mdb.repos.nodes.update(pi.id, { resources: { allocatable: { memory_mb: 6014 } } } as never);
    for (let i = 0; i < 2; i++) {
      mdb.repos.runs.create({
        project_id: project.id,
        mode: 'dev',
        provider: 'claude',
        model: 'm',
        effort: 'low',
        node_id: pi.id,
        status: 'running',
        resources: {
          limits: { cpus: 2, memory_mb: 3072, pids: 1024, disk_gb: 20 },
          requests: { cpus: 1, memory_mb: 2048, pids: 1024, disk_gb: 20 },
        },
      } as never);
    }
    await expect(svc.startChat(project, { text: 'hi' }, 'owner')).rejects.toMatchObject({ statusCode: 409 });
    const light = await svc.startChat(project, { text: 'provision it' }, 'owner', {
      requests: PROVISION_AGENT_REQUESTS,
    });
    expect(light.resources?.requests).toMatchObject({ cpus: 0.5, memory_mb: 512 });
    expect(light.resources?.limits.memory_mb).toBe(6014);
    expect(light.stamps.overcommit ?? null).toBeNull();
  });

  it('preview (task VM-499): mode and why, profile, node and lane of the start; nothing created; same refusals', async () => {
    await expect(svc.preview(project, {}, 'owner')).rejects.toThrow(/no nodes have joined/);
    const pi = node('pi');
    connected.add(pi.id);
    accounts.create({ provider: 'claude', name: 'c', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' }, 'o');
    const review = mdb.repos.tasks.create({ project_id: project.id, title: 'R', status: 'review' } as never);
    const p = await svc.preview(project, { task: review.key }, 'owner');
    expect(p).toMatchObject({
      mode: 'test',
      mode_reason: 'task in review',
      provider: 'claude',
      model: 'claude-sonnet-5-6',
      effort: 'low',
      model_reason: 'model table (test, claude)',
      node: { id: pi.id, name: 'pi' },
      lane: null,
      runtime: 'docker',
      overcommit: null,
    });
    expect(p.placement.join('\n')).toMatch(/pi/);
    const merge = mdb.repos.tasks.create({ project_id: project.id, title: 'M', type: 'merge' } as never);
    expect((await svc.preview(project, { task: merge.key }, 'owner')).mode_reason).toBe('merge task');
    const ready = mdb.repos.tasks.create({ project_id: project.id, title: 'D', status: 'ready' } as never);
    expect(await svc.preview(project, { task: ready.key }, 'owner')).toMatchObject({
      mode: 'dev',
      mode_reason: 'task',
    });
    await expect(svc.preview(project, { task: 'NOPE-1' }, 'owner')).rejects.toThrow(/task not found/);
    await expect(svc.preview(project, { force: true }, 'controller:x')).rejects.toThrow(/only the owner/);
    expect(mdb.repos.runs.list()).toHaveLength(0);
    expect(mdb.repos.events.list({ type: 'run.queued' })).toHaveLength(0);
  });

  it('a master with only a Codex account runs dev, test and controller sessions on Codex (VM-1850, VM-1906)', async () => {
    const pi = node('pi');
    connected.add(pi.id);
    accounts.create({ provider: 'codex', name: 'codex-only', kind: 'subscription' }, 'owner');
    mdb.repos.accounts.update(accounts.load('codex-only').id, { nodes: [pi.id] });
    const codex = accounts.load('codex-only').id;
    for (const mode of ['dev', 'test'] as const) {
      const run = await svc.start(project, { mode }, 'owner');
      expect(run, mode).toMatchObject({ mode, provider: 'codex', account_id: codex });
      expect(run.model, mode).toMatch(/^gpt-/);
    }
    const controller = await svc.controllerSay(project, 'What is open?', 'owner');
    expect(controller).toMatchObject({ mode: 'controller', provider: 'codex', account_id: codex });
  });

  it('honours project config (provider/model, run_as root) and project status', async () => {
    const pi = node('pi');
    connected.add(pi.id);
    accounts.create({ provider: 'codex', name: 'codex-pi', kind: 'subscription' }, 'owner');
    mdb.repos.accounts.update(accounts.load('codex-pi').id, { nodes: [pi.id] });
    mdb.repos.projects.update(project.id, {
      config_overrides: {
        modes: { dev: { model: 'gpt-6-luna', effort: 'low' } },
        run_as: { dev: 'root' },
      },
    } as never);
    const p = mdb.repos.projects.get(project.id)!;
    const run = await svc.start(p, {}, 'owner');
    expect(run).toMatchObject({ provider: 'codex', model: 'gpt-6-luna', as_root: true });
    // The prompt builder forbidding sudo keeps the run non-root (task 309).
    mdb.repos.projects.update(project.id, {
      config_overrides: {
        modes: { dev: { model: 'gpt-6-luna', effort: 'low' } },
        run_as: { dev: 'root' },
        prompt_builder: { dev: { forbid: ['sudo'] } },
      },
    } as never);
    expect((await svc.start(mdb.repos.projects.get(project.id)!, {}, 'owner')).as_root).toBe(false);
    mdb.repos.projects.update(project.id, { status: 'paused' } as never);
    // Paused refuses only automatic starts (VM-939).
    await expect(svc.start(mdb.repos.projects.get(project.id)!, {}, 'scheduler')).rejects.toThrow(/is paused/);
  });

  it('runtime host (task 467): only nodes that offer it, only with network policy full; recorded on the run', async () => {
    const pi = node('pi');
    const x86 = node('x86');
    connected.add(pi.id);
    connected.add(x86.id);
    accounts.create({ provider: 'codex', name: 'codex-any', kind: 'subscription' }, 'owner');
    mdb.repos.accounts.update(accounts.load('codex-any').id, { nodes: [pi.id, x86.id] });
    const set = (overrides: object) => {
      mdb.repos.projects.update(project.id, {
        config_overrides: { modes: { dev: { model: 'gpt-6-luna', effort: 'low' } }, ...overrides },
      } as never);
      return mdb.repos.projects.get(project.id)!;
    };
    // Default docker: nodes without a runtimes report count as docker.
    expect((await svc.start(set({}), {}, 'owner')).runtime).toBe('docker');
    // Host wanted with an egress allowlist: refused before placement.
    await expect(
      svc.start(set({ runtime: { dev: 'host' }, network: { dev: { policy: 'allowlist' } } }), {}, 'owner'),
    ).rejects.toThrow(/runtime host, which cannot enforce the network policy allowlist/);
    const host = set({ runtime: { dev: 'host' }, network: { dev: { policy: 'full' } } });
    await expect(svc.start(host, {}, 'owner')).rejects.toThrow(/pi: no host runtime; x86: no host runtime/);
    mdb.repos.nodes.recordHeartbeat(x86.id, { runtimes: ['docker', 'host'] });
    const run = await svc.start(host, {}, 'owner');
    expect(run).toMatchObject({ runtime: 'host', node_id: x86.id });
  });

  it('placement (task 91): config require/prefer and task requirements; the explanation is on run.queued', async () => {
    const pi = node('pi');
    const x86 = mdb.repos.nodes.update(
      mdb.repos.nodes.create({ name: 'x86', url: 'http://x86', arch: 'amd64' } as never).id,
      { status: 'ready', labels: { speed: 'fast' } },
    )!;
    connected.add(pi.id);
    connected.add(x86.id);
    accounts.create({ provider: 'codex', name: 'codex-any', kind: 'subscription' }, 'owner');
    mdb.repos.accounts.update(accounts.load('codex-any').id, { nodes: [pi.id, x86.id] });
    mdb.repos.projects.update(project.id, {
      config_overrides: {
        modes: { dev: { model: 'gpt-6-luna', effort: 'low' } },
        placement: { dev: { prefer: { speed: 'fast' } } },
      },
    } as never);
    const p = mdb.repos.projects.get(project.id)!;
    expect((await svc.start(p, {}, 'owner')).node_id).toBe(x86.id);
    const ev = mdb.repos.events.list({ type: 'run.queued' }).at(-1)!;
    expect((ev.data as { placement: string[] }).placement).toEqual([
      'pi: eligible, score 0',
      'x86: chosen, score 10 (prefer speed=fast +10)',
    ]);
    // A task that needs arm64 goes to the Pi whatever the preference says.
    const task = mdb.repos.tasks.create({
      project_id: project.id,
      title: 'Pi only',
      requirements: { labels: { arch: 'arm64' } },
    } as never);
    expect((await svc.start(p, { task: task.key, mode: 'dev' }, 'owner')).node_id).toBe(pi.id);
    // Nothing fits: every node says why.
    const none = mdb.repos.tasks.create({
      project_id: project.id,
      title: 'GPU',
      requirements: { labels: { gpu: 'yes' } },
    } as never);
    await expect(svc.start(p, { task: none.key, mode: 'dev' }, 'owner')).rejects.toThrow(
      'no node can take the run: pi: labels: needs gpu=yes; x86: labels: needs gpu=yes',
    );
  });

  it('hands the run to the dispatcher; a dispatch failure ends it failed', async () => {
    const pi = node('pi');
    connected.add(pi.id);
    accounts.create({ provider: 'claude', name: 'c', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' }, 'o');
    const started: Run[] = [];
    let fail = false;
    const dispatcher: RunDispatcher = {
      start: (run) => {
        started.push(run);
        return fail ? Promise.reject(new Error('node went away')) : Promise.resolve();
      },
      stop: () => Promise.resolve(true),
    };
    svc.setDispatcher(dispatcher);
    const ok = await svc.start(project, {}, 'owner');
    expect(started.map((r) => r.id)).toEqual([ok.id]);
    fail = true;
    const bad = await svc.start(project, {}, 'owner');
    expect(bad).toMatchObject({ status: 'failed', reason: 'dispatch failed: node went away' });
    expect(bad.ended_at).not.toBeNull();
  });
});

describe('paused projects (task VM-160, VM-939)', () => {
  it('a paused project refuses only automatic starts; the owner and controllers start every mode, controller and chats; archived refuses all', async () => {
    const pi = node('pi');
    connected.add(pi.id);
    accounts.create({ provider: 'claude', name: 'c', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' }, 'o');
    mdb.repos.projects.update(project.id, { status: 'paused' } as never);
    const paused = mdb.repos.projects.get(project.id)!;
    for (const actor of ['scheduler', 'system', 'schedule:01SCHED', 'automation:01RULE']) {
      const err = await svc.start(paused, { mode: 'dev' }, actor).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err, actor).toMatchObject({ statusCode: 409, code: 'project_paused' });
    }
    for (const [mode, actor] of [
      ['dev', 'owner'],
      ['test', 'owner'],
      ['merge', 'controller:global'],
      ['dev', `controller:${project.id}`],
    ] as const) {
      const run = await svc.start(paused, { mode, force: actor === 'owner' }, actor);
      expect(run, `${mode} by ${actor}`).toMatchObject({ mode });
      expect(run.status, `${mode} by ${actor}: ${run.reason}`).not.toBe('failed');
    }
    // Research and design are task types of dev runs (VM-1905): a caller naming them as the mode is refused.
    await expect(svc.start(paused, { mode: 'research' as never }, 'owner')).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('research is a task type, not a run mode'),
    });
    expect(automaticStart('owner')).toBe(false);
    expect(automaticStart('run:01RUN')).toBe(false);
    const controller = await svc.controllerSay(paused, 'What is open?', 'owner');
    expect(controller).toMatchObject({ mode: 'controller' });
    const chat = await svc.startChat(paused, { text: 'Explain the build' }, 'owner');
    expect(chat).toMatchObject({ mode: 'chat' });

    mdb.repos.projects.update(project.id, { status: 'archived' } as never);
    const archived = mdb.repos.projects.get(project.id)!;
    await expect(svc.startChat(archived, { text: 'hi' }, 'owner')).rejects.toThrow(/is archived; unarchive it/);
    await expect(svc.start(archived, {}, 'owner')).rejects.toThrow(/is archived; unarchive it/);
  });
});

describe('manual chats (task 80)', () => {
  it('start a chat session with the first message; provider/model/effort as chosen, the rest from config', async () => {
    const pi = node('pi');
    connected.add(pi.id);
    accounts.create({ provider: 'claude', name: 'c', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' }, 'o');
    accounts.create({ provider: 'codex', name: 'codex-pi', kind: 'subscription' }, 'owner');
    mdb.repos.accounts.update(accounts.load('codex-pi').id, { nodes: [pi.id] });
    const plain = await svc.startChat(project, { text: 'Explain the build' }, 'owner');
    expect(plain).toMatchObject({ mode: 'chat', provider: 'claude', model: 'claude-opus-5-6', effort: 'medium' });
    const input = mdb.repos.events.list({ type: 'run.input', run_id: plain.id });
    expect(input.map((e) => (e.data as { text: string }).text)).toEqual(['Explain the build']);
    // Another provider: its model_policy.providers profile unless a model is given.
    const codex = await svc.startChat(project, { text: 'hi', provider: 'codex' }, 'owner');
    expect(codex.provider).toBe('codex');
    expect(codex.model).not.toMatch(/^claude/);
    expect(codex.stamps.model_reason).toContain('chat: owner chose codex');
    const pinned = await svc.startChat(project, { text: 'hi', model: 'claude-haiku-5-5', effort: 'low' }, 'owner');
    expect(pinned).toMatchObject({ provider: 'claude', model: 'claude-haiku-5-5', effort: 'low' });
    // A model of the other provider is replaced, never handed to the CLI.
    const fitted = await svc.startChat(project, { text: 'hi', provider: 'codex', model: 'claude-haiku-5-5' }, 'owner');
    expect(fitted.model).not.toMatch(/^claude/);
  });

  it('a chat that cannot be placed leaves a dormant workshop dormant (task 445)', async () => {
    const ws = mdb.repos.projects.update(project.id, { kind: 'workshop', dormant_since: '2026-11-01T00:00:00.000Z' })!;
    await expect(svc.startChat(ws, { text: 'wake up' }, 'owner')).rejects.toThrow();
    expect(mdb.repos.projects.get(project.id)!.dormant_since).toBe('2026-11-01T00:00:00.000Z');
    expect(mdb.repos.events.list({ type: 'project.woke' })).toHaveLength(0);
  });

  it('a chat in a dormant workshop wakes it (task 441)', async () => {
    connected.add(node('pi').id);
    accounts.create({ provider: 'claude', name: 'c', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' }, 'o');
    const ws = mdb.repos.projects.update(project.id, { kind: 'workshop', dormant_since: '2026-11-01T00:00:00.000Z' })!;
    await svc.startChat(ws, { text: 'Back to the TV' }, 'owner');
    expect(mdb.repos.projects.get(project.id)!.dormant_since).toBeNull();
    expect(mdb.repos.events.list({ type: 'project.woke' })).toHaveLength(1);
  });

  it('stopping an idle session merges what it pushed before going idle', async () => {
    const pi = node('pi');
    const merged: string[] = [];
    const stops: string[] = [];
    svc.setDispatcher({
      start: () => Promise.resolve(),
      stop: (run, reason) => {
        stops.push(`${run.id}:${reason}`);
        return Promise.resolve(false);
      },
      mergeEnded: (run) => merged.push(`${run.id}:${run.status}`),
    });
    const mk = () =>
      mdb.repos.runs.create({
        project_id: project.id,
        mode: 'chat',
        provider: 'claude',
        model: 'm',
        effort: 'low',
        node_id: pi.id,
      } as never) as Run;
    const idle = mk();
    mdb.repos.runs.update(idle.id, { status: 'idle' } as never);
    await svc.stop(mdb.repos.runs.get(idle.id) as Run, 'owner');
    expect(merged).toEqual([`${idle.id}:stopped`]);
    // Its node is told so it drops the kept worktree (task 493); the run is ended either way.
    expect(stops).toEqual([`${idle.id}:stopped by owner`]);
    expect(mdb.repos.runs.get(idle.id)!.status).toBe('stopped');
    const queued = mk();
    await svc.stop(queued, 'owner');
    expect(merged).toHaveLength(1);
    expect(stops).toHaveLength(1);
  });
});

describe('RunService.stop and list', () => {
  it('stops queued runs at once, asks the node for active ones, refuses ended runs', async () => {
    const pi = node('pi');
    const mk = (status: Run['status']) =>
      mdb.repos.runs.create({
        project_id: project.id,
        mode: 'dev',
        provider: 'claude',
        model: 'm',
        effort: 'low',
        node_id: pi.id,
        status,
      }) as Run;
    const queued = mk('queued');
    expect(await svc.stop(queued, 'owner')).toMatchObject({ status: 'stopped', reason: 'stopped by owner' });
    expect(mdb.repos.events.list({ type: 'run.ended' })).toHaveLength(1);
    await expect(svc.stop(svc.load(queued.id), 'owner')).rejects.toThrow(/already ended/);

    const stops: string[] = [];
    let reachable = true;
    let connected = false;
    svc.setDispatcher({
      start: () => Promise.resolve(),
      stop: (run, reason) => {
        stops.push(`${run.id}:${reason}`);
        return Promise.resolve(reachable);
      },
      nodeConnected: () => connected,
    });
    const running = mk('running');
    expect(await svc.stop(running, 'owner')).toMatchObject({ status: 'running', reason: 'stopped by owner' });
    expect(stops).toEqual([`${running.id}:stopped by owner`]);
    reachable = false;
    // The node is disconnected (VM-2014): the stop waits for it, the run keeps running.
    const away = mk('running');
    const pending = await svc.stop(away, 'owner');
    expect(pending).toMatchObject({ status: 'running', reason: 'stopped by owner' });
    expect(pending.stamps.stop_pending).toMatchObject({ reason: 'stopped by owner', actor: 'owner', kill: false });
    // Connected, but the node has no such session: it ends at once.
    connected = true;
    const lost = mk('running');
    expect(await svc.stop(lost, 'owner')).toMatchObject({
      status: 'stopped',
      reason: 'stopped by owner (node unreachable)',
    });

    expect(
      svc
        .list({ status: 'running' }, null)
        .map((r) => r.id)
        .sort(),
    ).toEqual([running.id, away.id].sort());
    expect(svc.list({ node: 'pi' }, null)).toHaveLength(4);
    const beta = mdb.repos.projects.create({ slug: 'beta', name: 'Beta' });
    expect(svc.list({}, beta.id)).toEqual([]);
    expect(() => svc.list({ project: 'alpha' }, beta.id)).toThrow(/confined/);
  });
});

describe('stop racing the session going idle (task VM-93)', () => {
  it('a controller session that reports idle while its refresh stop is on the way ends; the next message starts anew', async () => {
    const pi = node('pi');
    connected.add(pi.id);
    accounts.create(
      { provider: 'claude', name: 'claude-main', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' },
      'owner',
    );
    const run = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'controller',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
      node_id: pi.id,
    } as never);
    mdb.repos.runs.update(run.id, { session_ref: 'S1' } as never);
    let started = 0;
    svc.setDispatcher({
      start: () => {
        started++;
        return Promise.resolve();
      },
      // The node's turn ends before it acts on the stop: it reports idle while the stop is still awaited.
      stop: (r) => {
        svc.idle(mdb.repos.runs.get(r.id) as Run, 'idle after its turn', 'node:pi');
        return Promise.resolve(true);
      },
      input: () => Promise.resolve(),
      resume: () => Promise.resolve(),
    } as RunDispatcher);
    const refreshed = await svc.controllerRefresh(project, 'owner');
    expect(refreshed).toMatchObject({ id: run.id, status: 'stopped', reason: 'refreshed (by owner)' });
    expect(svc.controllerOf(project)).toBeNull();
    const next = await svc.controllerSay(project, 'still there?', 'owner');
    expect(next.id).not.toBe(run.id);
    expect(started).toBe(1);
  });

  it('a session that went idle with work its node could not push is stopped there once more, after its end (VM-2869)', async () => {
    const pi = node('pi');
    connected.add(pi.id);
    const run = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'chat',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
      node_id: pi.id,
    } as never) as Run;
    const seen: string[] = [];
    svc.setDispatcher({
      start: () => Promise.resolve(),
      stop: (r) => {
        const now = mdb.repos.runs.get(r.id) as Run;
        seen.push(now.status);
        if (now.status === 'running') {
          mdb.repos.runs.update(r.id, { stamps: { work_kept: { at: new Date().toISOString() } } });
          svc.idle(now, 'idle after its turn', 'node:pi');
        }
        return Promise.resolve(false);
      },
    } as RunDispatcher);
    expect(await svc.stop(run, 'owner')).toMatchObject({ status: 'stopped' });
    expect(seen).toEqual(['running', 'stopped']);
  });

  it('an idle report with a stale copy of the run still sees the refresh and ends it', () => {
    const run = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'controller',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    } as never) as Run;
    mdb.repos.runs.update(run.id, { reason: 'refreshed (by owner)' });
    svc.idle(run, 'idle after its turn', 'node:pi');
    expect(mdb.repos.runs.get(run.id)).toMatchObject({ status: 'stopped', reason: 'refreshed (by owner)' });
  });
});

describe('a resume the provider cannot find continues in a fresh session (task VM-252)', () => {
  const NOT_FOUND = 'No conversation found with session ID: 6972dedd-0000-4000-8000-000000000000';
  function idleSession(mode: 'controller' | 'chat') {
    const pi = node('pi');
    connected.add(pi.id);
    accounts.create(
      { provider: 'claude', name: 'claude-main', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' },
      'owner',
    );
    const run = mdb.repos.runs.create({
      project_id: project.id,
      mode,
      provider: 'claude',
      model: 'claude-sonnet-5-6',
      effort: 'medium',
      status: 'idle',
      node_id: pi.id,
    } as never) as Run;
    mdb.repos.runs.update(run.id, { session_ref: '6972dedd-0000-4000-8000-000000000000' } as never);
    const starts: { run: Run; message?: string; files: number }[] = [];
    let failStart = false;
    svc.setDispatcher({
      start: (r, opts) => {
        if (failStart) return Promise.reject(new Error('the node refused the start'));
        starts.push({
          run: r,
          ...(opts?.message !== undefined ? { message: opts.message } : {}),
          files: opts?.attachments?.length ?? 0,
        });
        return Promise.resolve();
      },
      stop: () => Promise.resolve(true),
      input: () => Promise.resolve(),
      resume: () => Promise.resolve(),
    } as RunDispatcher);
    return { run, starts, failStart: () => (failStart = true) };
  }
  const lostEvents = () => mdb.repos.events.list({ type: 'run.resume_lost' });
  const settle = () => new Promise((r) => setTimeout(r, 20));

  it('controller: the old session ends refreshed, a fresh one gets the same message; nothing is lost', async () => {
    const { run, starts } = idleSession('controller');
    const resumed = await svc.input(mdb.repos.runs.get(run.id) as Run, 'перевилив прод', 'owner');
    expect(resumed.status).toBe('starting');
    // The node reports the adapter's events, then the failed exit.
    svc.onRunEvents(run.id, [
      { kind: 'error', message: NOT_FOUND, reason: 'resume_not_found' },
      { kind: 'result', ok: false } as never,
    ]);
    svc.end(mdb.repos.runs.get(run.id) as Run, 'failed', NOT_FOUND, 'node:pi');
    expect(mdb.repos.runs.get(run.id)).toMatchObject({
      status: 'stopped',
      reason: 'refreshed (the provider lost the session; the message went to a new session)',
    });
    await settle();
    expect(starts).toHaveLength(1);
    expect(starts[0]!.message).toContain('перевилив прод');
    expect(starts[0]!.run).toMatchObject({ mode: 'controller', project_id: project.id });
    expect(starts[0]!.run.id).not.toBe(run.id);
    expect(lostEvents()).toHaveLength(1);
    expect(lostEvents()[0]!.data).toMatchObject({ continued_in: starts[0]!.run.id });
  });

  it('chat: the fresh chat keeps provider/model/effort and is told what happened', async () => {
    const { run, starts } = idleSession('chat');
    await svc.input(mdb.repos.runs.get(run.id) as Run, 'clean up the TV', 'owner');
    svc.onRunEvents(run.id, [{ kind: 'error', message: NOT_FOUND, reason: 'resume_not_found' }]);
    svc.end(mdb.repos.runs.get(run.id) as Run, 'failed', NOT_FOUND, 'node:pi');
    await settle();
    expect(starts).toHaveLength(1);
    expect(starts[0]!.run).toMatchObject({ mode: 'chat', model: 'claude-sonnet-5-6', effort: 'medium' });
    expect(starts[0]!.message).toMatch(
      /could not be resumed: the provider lost its conversation[\s\S]*clean up the TV$/,
    );
  });

  it('a failed fresh start is reported once, not retried; other failures end the session as before', async () => {
    const { run, starts, failStart } = idleSession('controller');
    await svc.input(mdb.repos.runs.get(run.id) as Run, 'status?', 'owner');
    failStart();
    svc.onRunEvents(run.id, [{ kind: 'error', message: NOT_FOUND, reason: 'resume_not_found' }]);
    svc.end(mdb.repos.runs.get(run.id) as Run, 'failed', NOT_FOUND, 'node:pi');
    await settle();
    expect(starts).toHaveLength(0);
    expect(lostEvents()).toHaveLength(1);
    // The fresh session was created and its start failed on the node: it ends failed with the reason — once; nothing
    // starts again by itself.
    const fresh = (lostEvents()[0]!.data as { continued_in: string }).continued_in;
    expect(mdb.repos.runs.get(fresh)).toMatchObject({ mode: 'controller', status: 'failed' });
    expect(mdb.repos.runs.list({ project_id: project.id, mode: 'controller' })).toHaveLength(2);

    // A resume that worked (a turn started) and then failed for another reason: failed, nothing restarted.
    const other = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'controller',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'idle',
      node_id: run.node_id,
    } as never) as Run;
    mdb.repos.runs.update(other.id, { session_ref: 'S2' } as never);
    await svc.input(mdb.repos.runs.get(other.id) as Run, 'go on', 'owner');
    svc.onRunEvents(other.id, [{ kind: 'text' }, { kind: 'error', message: 'Tool crashed' }]);
    svc.end(mdb.repos.runs.get(other.id) as Run, 'failed', 'Tool crashed', 'node:pi');
    await settle();
    expect(mdb.repos.runs.get(other.id)).toMatchObject({ status: 'failed', reason: 'Tool crashed' });
    expect(lostEvents()).toHaveLength(1);
  });
});

describe('waking a sleeping session whose node or account is unavailable (VM-959)', () => {
  function sleeping(mode: 'controller' | 'chat' | 'dev', opts: { accountId?: string } = {}) {
    const pi = node('pi');
    const run = mdb.repos.runs.create({
      project_id: project.id,
      mode,
      provider: 'claude',
      model: 'claude-sonnet-5-6',
      effort: 'medium',
      status: 'idle',
      node_id: pi.id,
      ...(opts.accountId ? { account_id: opts.accountId } : {}),
    } as never) as Run;
    mdb.repos.runs.update(run.id, { session_ref: 'S1' } as never);
    const starts: Run[] = [];
    const resumed: string[] = [];
    const stopped: string[] = [];
    svc.setDispatcher({
      start: (r) => {
        starts.push(r);
        return Promise.resolve();
      },
      stop: (r) => {
        stopped.push(r.id);
        return Promise.resolve(true);
      },
      input: () => Promise.resolve(),
      resume: (r) => {
        resumed.push(r.id);
        return Promise.resolve();
      },
    } as RunDispatcher);
    return { pi, run, starts, resumed, stopped };
  }
  const account = (name: string) =>
    accounts.create({ provider: 'claude', name, kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' }, 'owner');
  const lost = () => mdb.repos.events.list({ type: 'run.resume_lost' });
  const settle = () => new Promise((r) => setTimeout(r, 20));

  it('controller on an unreachable node: ends with its summary, the message starts a fresh session elsewhere', async () => {
    const summaries: string[] = [];
    svc = new RunService({
      db: mdb,
      repos: mdb.repos,
      accounts,
      events,
      connectedNodes: () => mdb.repos.nodes.list().filter((n) => connected.has(n.id)),
      controllerRefreshSummary: (_r, why) => summaries.push(why),
    });
    account('claude-main');
    const { pi, run, starts, resumed, stopped } = sleeping('controller');
    mdb.repos.nodes.update(pi.id, { status: 'unreachable' });
    const deck = node('deck');
    connected.add(deck.id);
    const out = await svc.input(mdb.repos.runs.get(run.id) as Run, 'how is the gate?', 'owner');
    expect(out).toMatchObject({
      id: run.id,
      status: 'stopped',
      reason:
        'refreshed (it slept and could not wake on its node: its node pi is unreachable; the message went to a new session)',
    });
    expect(summaries).toEqual(['it slept and could not wake on its node: its node pi is unreachable']);
    await settle();
    expect(resumed).toEqual([]);
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ mode: 'controller', node_id: deck.id });
    // Its node drops the kept worktree when it is back (best effort).
    expect(stopped).toEqual([run.id]);
    expect(lost()).toHaveLength(1);
    expect(lost()[0]!.summary).toMatch(/its node pi is unreachable; the message went to a new session/);
    expect(lost()[0]!.data).toMatchObject({ continued_in: starts[0]!.id });
  });

  it('chat whose account hit its limit: a fresh chat on another account, told what happened', async () => {
    const a = account('claude-a');
    account('claude-b');
    mdb.repos.accounts.update(a.id, { state: 'limited', limited_until: '2099-01-01T00:00:00.000Z' } as never);
    const { pi, run, starts, resumed } = sleeping('chat', { accountId: a.id });
    connected.add(pi.id);
    await svc.input(mdb.repos.runs.get(run.id) as Run, 'clean up the TV', 'owner');
    await settle();
    expect(resumed).toEqual([]);
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ mode: 'chat', model: 'claude-sonnet-5-6', effort: 'medium' });
    expect(mdb.repos.accounts.get(starts[0]!.account_id!)?.name).toBe('claude-b');
    expect(lost()[0]!.summary).toMatch(/account claude-a is at its usage limit until 2099-01-01/);
  });

  it('nothing else can take it: stays asleep with 409 resume_blocked; a usable node and account resume as before', async () => {
    account('claude-main');
    const { pi, run, starts, resumed } = sleeping('controller');
    // Its node is gone from the connection list and no other node is connected.
    await expect(svc.input(mdb.repos.runs.get(run.id) as Run, 'status?', 'owner')).rejects.toMatchObject({
      statusCode: 409,
      details: { reason: 'resume_blocked', blocker: 'its node pi is not connected' },
    });
    expect(mdb.repos.runs.get(run.id)?.status).toBe('idle');
    expect(starts).toEqual([]);
    expect(lost()).toEqual([]);
    connected.add(pi.id);
    const out = await svc.input(mdb.repos.runs.get(run.id) as Run, 'status?', 'owner');
    expect(out.status).toBe('starting');
    expect(resumed).toEqual([run.id]);
  });

  it.each([
    ['its account is at the usage limit', /^account claude-a is at its usage limit until 2099-01-01/],
    ['its node is not connected', /^its node pi is not connected$/],
  ])(
    'a taken-over run is never replaced: %s, 409 resume_blocked and it stays taken over (VM-2424)',
    async (why, blocker) => {
      const a = account('claude-a');
      account('claude-b');
      const { pi, run, starts, resumed, stopped } = sleeping('dev', { accountId: a.id });
      mdb.repos.runs.update(run.id, { takeover: true, reason: 'taken over by owner' });
      // Another node and account could take a fresh session.
      connected.add(node('deck').id);
      if (why.startsWith('its account')) {
        connected.add(pi.id);
        mdb.repos.accounts.update(a.id, { state: 'limited', limited_until: '2099-01-01T00:00:00.000Z' } as never);
      }
      const say = () => svc.input(mdb.repos.runs.get(run.id) as Run, 'now fix the test', 'owner');
      await expect(say()).rejects.toMatchObject({
        statusCode: 409,
        details: { reason: 'resume_blocked', blocker: expect.stringMatching(blocker) },
      });
      await settle();
      expect(mdb.repos.runs.get(run.id)).toMatchObject({
        status: 'idle',
        takeover: true,
        reason: 'taken over by owner',
      });
      // No fresh chat, its node keeps the worktree, and the refused message is not recorded as sent.
      expect([starts, stopped, resumed, lost()]).toEqual([[], [], [], []]);
      expect(mdb.repos.events.list({ type: 'run.input' })).toEqual([]);
      // Its node and account are back: the same session resumes.
      connected.add(pi.id);
      mdb.repos.accounts.update(a.id, { state: 'ok', limited_until: null } as never);
      await say();
      expect(resumed).toEqual([run.id]);
      expect(starts).toEqual([]);
    },
  );

  it('a wake-up does not resume a session of an archived, done or deleted project; a paused one it does (VM-2331)', async () => {
    account('claude-main');
    const { pi, run, starts, resumed } = sleeping('chat');
    connected.add(pi.id);
    const wake = () => svc.input(mdb.repos.runs.get(run.id) as Run, 'Scheduled wake-up', 'system');
    for (const status of ['archived', 'done', 'deleted'] as const) {
      mdb.repos.projects.update(run.project_id, { status });
      await expect(wake()).rejects.toMatchObject({ statusCode: 409, details: { reason: 'resume_blocked' } });
    }
    expect(mdb.repos.runs.get(run.id)?.status).toBe('idle');
    expect([starts, resumed]).toEqual([[], []]);
    mdb.repos.projects.update(run.project_id, { status: 'paused' });
    await wake();
    expect(resumed).toEqual([run.id]);
  });

  it('wakeBlocker names removed, draining and refused-login causes; a cordoned node still resumes', () => {
    const a = account('claude-main');
    const { pi, run } = sleeping('chat', { accountId: a.id });
    connected.add(pi.id);
    const blocker = () => svc.wakeBlocker(mdb.repos.runs.get(run.id) as Run);
    expect(blocker()).toBeNull();
    mdb.repos.nodes.update(pi.id, { status: 'cordoned' });
    expect(blocker()).toBeNull();
    mdb.repos.nodes.update(pi.id, { status: 'draining' });
    expect(blocker()).toBe('its node pi is draining');
    mdb.repos.nodes.update(pi.id, { status: 'cordoned', cordon_reason: 'drain' });
    expect(blocker()).toBe('its node pi is drained');
    mdb.repos.nodes.update(pi.id, { status: 'ready' });
    mdb.repos.accounts.update(a.id, { node_states: { [pi.id]: { state: 'invalid' } } } as never);
    expect(blocker()).toBe('the login of account claude-main on its node was refused');
    mdb.repos.accounts.update(a.id, { node_states: {}, enabled: false } as never);
    expect(blocker()).toBe('its account claude-main is switched off');
    mdb.repos.accounts.update(a.id, { enabled: true } as never);
    accounts.delete(mdb.repos.accounts.get(a.id)!, 'owner');
    expect(blocker()).toBe('its account claude-main was removed');
    mdb.repos.nodes.delete(pi.id);
    expect(blocker()).toBe('its node was removed');
  });

  it('sessions asleep for 14 days end; a controller writes its summary first', async () => {
    let clock = Date.now();
    const summaries: string[] = [];
    svc = new RunService({
      db: mdb,
      repos: mdb.repos,
      accounts,
      events,
      now: () => clock,
      controllerRefreshSummary: (r, why) => summaries.push(`${r.id}: ${why}`),
    });
    const stopped: string[] = [];
    svc.setDispatcher({
      start: () => Promise.resolve(),
      stop: (r) => {
        stopped.push(r.id);
        return Promise.resolve(true);
      },
      input: () => Promise.resolve(),
      resume: () => Promise.resolve(),
    } as RunDispatcher);
    const pi = node('pi');
    const mk = (mode: 'controller' | 'chat') => {
      const r = mdb.repos.runs.create({
        project_id: project.id,
        mode,
        provider: 'claude',
        model: 'm',
        effort: 'low',
        status: 'running',
        node_id: pi.id,
      } as never) as Run;
      return svc.idle(r, 'idle after its turn', 'node:pi');
    };
    const controller = mk('controller');
    const chat = mk('chat');
    // The test database has its own clock: count from when they went to sleep.
    clock = Date.parse(mdb.repos.events.list({ run_id: chat.id, types: ['run.idle'], limit: 1 })[0]!.ts);
    clock += 13 * 86_400_000;
    expect(await svc.expireSleeping()).toEqual([]);
    clock += 2 * 86_400_000;
    const ended = await svc.expireSleeping();
    expect(ended.map((r) => r.id).sort()).toEqual([controller.id, chat.id].sort());
    expect(mdb.repos.runs.get(controller.id)).toMatchObject({ status: 'stopped' });
    expect(mdb.repos.runs.get(controller.id)?.reason).toMatch(
      /^expired \(asleep since .+; sleeping sessions end after 14 days\)$/,
    );
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatch(new RegExp(`^${controller.id}: expired`));
    expect(stopped.sort()).toEqual([controller.id, chat.id].sort());
  });
});

describe('push on demand (VM-154)', () => {
  it('running runs only; once a minute per run (429 with retry_after_s); refused requests do not count; audited', async () => {
    let clock = Date.parse('2026-12-01T10:00:00.000Z');
    svc = new RunService({ db: mdb, repos: mdb.repos, events, now: () => clock });
    const pi = node('pi');
    const mk = (status: Run['status']) =>
      mdb.repos.runs.create({
        project_id: project.id,
        mode: 'dev',
        provider: 'claude',
        model: 'm',
        effort: 'low',
        status,
        node_id: pi.id,
      } as never) as Run;
    const run = mk('running');
    const other = mk('running');
    // No dispatcher (a master without nodes): 503.
    await expect(svc.push(run, 'owner')).rejects.toMatchObject({ statusCode: 503 });
    const asked: string[] = [];
    let fail: Error | null = new HttpError(409, 'conflict', 'the run is not running on this node', {
      reason: 'failed',
    });
    svc.setDispatcher({
      start: () => Promise.resolve(),
      stop: () => Promise.resolve(true),
      push: (r: Run) => {
        asked.push(r.id);
        if (fail) return Promise.reject(fail);
        return Promise.resolve([
          {
            repo: 'workspace',
            branch: `vibem/run-${r.id}`,
            status: 'pushed',
            sha: 'a'.repeat(40),
            commits: 2,
            error: null,
          },
          {
            repo: 'lib',
            branch: `vibem/run-${r.id}`,
            status: 'error',
            sha: null,
            commits: 1,
            error: 'git push failed',
          },
        ] as const);
      },
    } as unknown as RunDispatcher);
    // A node refusal does not use up the minute.
    await expect(svc.push(run, `run:${run.id}`)).rejects.toThrow(/not running on this node/);
    fail = null;
    const res = await svc.push(run, `run:${run.id}`);
    expect(res).toEqual({
      run_id: run.id,
      at: '2026-12-01T10:00:00.000Z',
      repos: [
        expect.objectContaining({ repo: 'workspace', status: 'pushed', commits: 2 }),
        expect.objectContaining({ repo: 'lib', status: 'error', error: 'git push failed' }),
      ],
    });
    // Per-repo errors count: the next request within the minute is refused without reaching the node.
    clock += 45_000;
    await expect(svc.push(run, 'owner')).rejects.toMatchObject({
      statusCode: 429,
      details: { retry_after_s: 15 },
    });
    // Another run has its own minute.
    await svc.push(other, `run:${other.id}`);
    clock += 15_000;
    await svc.push(run, 'owner');
    expect(asked).toEqual([run.id, run.id, other.id, run.id]);
    // Ended or queued runs: 409 not_running, nothing asked.
    await expect(svc.push(mk('succeeded'), 'owner')).rejects.toMatchObject({
      statusCode: 409,
      details: { reason: 'not_running' },
    });
    await expect(svc.push(mk('queued'), 'owner')).rejects.toMatchObject({ statusCode: 409 });
    expect(asked).toHaveLength(4);
    const audit = mdb.repos.events.list({ type: 'run.pushed', run_id: run.id });
    expect(audit.map((e) => e.actor).sort()).toEqual(['owner', `run:${run.id}`]);
    expect(audit.find((e) => e.actor !== 'owner')!.summary).toMatch(
      /pushed on demand by run:\S+: workspace pushed, lib error$/,
    );
  });
});

describe('run branch status (VM-944)', () => {
  it('asks the node at most every 20 s per run (callers share one request), falls back to the recorded state, asks again after a push', async () => {
    let clock = Date.parse('2026-12-01T10:00:00.000Z');
    svc = new RunService({ db: mdb, repos: mdb.repos, events, now: () => clock });
    const pi = node('pi');
    const run = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
      node_id: pi.id,
    } as never) as Run;
    const branch = `vibem/run-${run.id}`;
    const [s1, s2] = ['1'.repeat(40), '2'.repeat(40)];
    // No dispatcher: the recorded state with why.
    expect(await svc.gitStatus(run)).toMatchObject({ source: 'none', error: expect.stringMatching(/cannot reach/) });
    let asked = 0;
    let shas = [s1];
    let fail: Error | null = null;
    svc.setDispatcher({
      start: () => Promise.resolve(),
      stop: () => Promise.resolve(true),
      push: () =>
        Promise.resolve([
          { repo: 'workspace', branch, status: 'pushed', sha: shas[0], commits: shas.length, error: null },
        ]),
      gitStatus: () => {
        asked++;
        if (fail) throw fail;
        return Promise.resolve([
          { repo: 'workspace', branch, commits: shas.length, sha: shas[0], message: 'w', shas: [...shas], error: null },
        ]);
      },
    } as unknown as RunDispatcher);
    const [a, b] = await Promise.all([svc.gitStatus(run), svc.gitStatus(run)]);
    expect(asked).toBe(1);
    expect(a).toEqual(b);
    expect(a).toMatchObject({ source: 'node', at: '2026-12-01T10:00:00.000Z' });
    expect(a.repos[0]).toMatchObject({ commits: 1, sha: s1, pushed: null, unpushed: 1 });
    shas = [s2, s1];
    clock += 19_000;
    expect((await svc.gitStatus(run)).repos[0]!.sha).toBe(s1);
    expect(asked).toBe(1);
    // A push on demand records the tip and makes the next read ask the node again.
    await svc.push(run, 'owner');
    expect((mdb.repos.runs.get(run.id) as Run).pushed).toEqual({
      workspace: { branch, sha: s2, at: '2026-12-01T10:00:19.000Z', by: 'node' },
    });
    const after = await svc.gitStatus(mdb.repos.runs.get(run.id) as Run);
    expect(asked).toBe(2);
    expect(after.repos[0]).toMatchObject({ commits: 2, sha: s2, pushed: { sha: s2 }, unpushed: 0 });
    // A node that cannot answer (even synchronously): the recorded pushes with the error, still an answer.
    clock += 20_000;
    fail = new HttpError(409, 'conflict', 'the node speaks protocol 38; update it for the run branch status');
    const failed = await svc.gitStatus(run);
    expect(failed).toMatchObject({ source: 'run', error: expect.stringMatching(/speaks protocol 38/) });
    expect(failed.repos[0]).toMatchObject({ sha: s2, pushed: { sha: s2 }, unpushed: 0 });
    // Ended runs never ask the node.
    const ended = { ...(mdb.repos.runs.get(run.id) as Run), status: 'succeeded' as const };
    clock += 20_000;
    await svc.gitStatus(ended);
    expect(asked).toBe(3);
  });
});

describe('per-mode memory from measured peaks (task VM-974)', () => {
  const setup = () => {
    const pi = node('pi');
    mdb.repos.nodes.update(pi.id, {
      last_heartbeat: {
        at: new Date().toISOString(), // a live node (a stale heartbeat refuses it, VM-1042)
        cpus: 8,
        load: [0, 0, 0],
        ram: { total_mb: 32_000, free_mb: 30_000 },
      },
    } as never);
    connected.add(pi.id);
    accounts.create(
      { provider: 'claude', name: 'claude-main', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' },
      'owner',
    );
    return mdb.repos.nodes.get(pi.id)!;
  };
  const measured = (mode: string, peaks: number[], status = 'succeeded') => {
    for (const peak of peaks) {
      const r = mdb.repos.runs.create({
        project_id: project.id,
        mode,
        provider: 'claude',
        model: 'm',
        effort: 'low',
        status,
      } as never);
      mdb.repos.runs.update(r.id, {
        ...(status === 'idle' ? {} : { ended_at: '2026-12-01T00:00:00.000Z' }),
        resources_used: { peak_memory_mb: peak, limit_mb: 8192, oom: false },
      } as never);
    }
  };

  it('a dev run gets p50/p95 × 1.25 of measured dev runs; too few runs or a project setting keep the config', async () => {
    const pi = setup();
    expect(pi.effective_resources.limits_per_run_max.memory_mb).toBeGreaterThan(8000);
    // Four measured dev runs: too few, the config's fallback request and the automatic limit stay.
    measured('dev', [2000, 2400, 2800, 3200]);
    const few = await svc.start(project, { mode: 'dev' }, 'owner');
    expect(few.resources?.requests.memory_mb).toBe(2048);
    expect(few.resources?.auto).toContain('memory_mb');
    svc.end(few, 'stopped', 'test', 'owner');
    // Five measured (few has no peak): p50 2800 × 1.25 = 3500 → 3584; p95 5000 × 1.25 = 6250 → 6272.
    measured('dev', [5000]);
    const run = await svc.start(project, { mode: 'dev' }, 'owner');
    expect(run.resources).toMatchObject({ requests: { memory_mb: 3584 }, limits: { memory_mb: 6272 } });
    expect(run.resources?.auto ?? []).not.toContain('memory_mb');
    expect(run.resources?.notes).toContain(
      'memory request 3584 MB, limit 6272 MB measured from 5 dev runs (p50 2800 / p95 5000 MB × 1.25)',
    );
    svc.end(run, 'stopped', 'test', 'owner');
    // The project sets the request: it wins; the limit is still measured.
    project = mdb.repos.projects.update(project.id, {
      config_overrides: { resources: { requests: { memory_mb: 1024 } } },
    })!;
    const own = await svc.start(project, { mode: 'dev' }, 'owner');
    expect(own.resources).toMatchObject({ requests: { memory_mb: 1024 }, limits: { memory_mb: 6272 } });
    svc.end(own, 'stopped', 'test', 'owner');
    // Both set: nothing measured applies.
    project = mdb.repos.projects.update(project.id, {
      config_overrides: { resources: { requests: { memory_mb: 1024 }, limits: { memory_mb: 2048 } } },
    })!;
    const set = await svc.start(project, { mode: 'dev' }, 'owner');
    expect(set.resources).toMatchObject({ requests: { memory_mb: 1024 }, limits: { memory_mb: 2048 } });
    expect(set.resources?.notes ?? []).toEqual([]);
  });

  it('controllers are measured on their own (idle sessions count), not with the dev runs', async () => {
    setup();
    measured('dev', [6000, 6000, 6000, 6000, 6000]);
    measured('controller', [300, 350, 400], 'idle');
    measured('controller', [450, 500]);
    const ctl = await svc.start(project, {}, 'owner', { interactive: { mode: 'controller', message: 'hello' } });
    expect(ctl.mode).toBe('controller');
    // p50 400 × 1.25 = 500 → 512; p95 500 × 1.25 = 625 → 640.
    expect(ctl.resources).toMatchObject({ requests: { memory_mb: 512 }, limits: { memory_mb: 640 } });
  });
});

describe('automatic retry after an OOM kill (task VM-322)', () => {
  const OOM = 'oom: the run exceeded its memory limit';
  const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  };
  const setup = () => {
    const pi = node('pi');
    mdb.repos.nodes.update(pi.id, {
      last_heartbeat: {
        at: new Date().toISOString(), // a live node (a stale heartbeat refuses it, VM-1042)
        cpus: 4,
        load: [0, 0, 0],
        ram: { total_mb: 16_000, free_mb: 12_000 },
      },
    } as never);
    connected.add(pi.id);
    accounts.create(
      { provider: 'claude', name: 'claude-main', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' },
      'owner',
    );
    project = mdb.repos.projects.update(project.id, {
      config_overrides: { resources: { limits: { memory_mb: 4096 } } },
    })!;
    const task = mdb.repos.tasks.create({ project_id: project.id, title: 'Heavy build' } as never);
    return { pi: mdb.repos.nodes.get(pi.id)!, task };
  };
  const killedRun = async (taskId: string) => {
    const run = await svc.start(project, { mode: 'dev', task: taskId }, 'owner');
    mdb.repos.tasks.update(taskId, { status: 'in_progress' });
    return run;
  };

  it('retries once with 1.5× the limit on the same node; the task keeps its attempts; the retry does not retry', async () => {
    const { pi, task } = setup();
    const max = pi.effective_resources.limits_per_run_max.memory_mb!;
    expect(max).toBeGreaterThan(4096);
    const run = await killedRun(task.id);
    expect(run.resources?.limits.memory_mb).toBe(4096);
    svc.end(run, 'failed', OOM, 'node');
    await settle();
    expect(mdb.repos.tasks.get(task.id)).toMatchObject({ status: 'ready', attempts: 0 });
    const retry = mdb.repos.runs.list({ project_id: project.id }).find((r) => r.id !== run.id)!;
    expect(retry).toMatchObject({ status: 'queued', mode: 'dev', node_id: pi.id, task_ids: [task.id] });
    expect(retry.resources).toMatchObject({
      limits: { memory_mb: Math.min(6144, max) },
      limit_source: 'oom_retry',
      oom_retry_of: run.id,
    });
    const [ev] = mdb.repos.events.list({ type: 'run.oom_retry' });
    expect(ev?.data).toEqual({
      run_id: run.id,
      retry_run_id: retry.id,
      old_limit_mb: 4096,
      new_limit_mb: Math.min(6144, max),
      node: 'pi',
    });
    const ended = mdb.repos.events.list({ type: 'run.ended' }).find((e) => e.run_id === run.id);
    expect(ended?.data).toMatchObject({ oom_retry: { retry: true, node: 'pi', old_limit_mb: 4096 } });
    // The project setting is untouched.
    expect(mdb.repos.projects.get(project.id)?.config_overrides).toEqual({
      resources: { limits: { memory_mb: 4096 } },
    });

    // The retry is killed too: no third run; the task's attempt counts this time.
    mdb.repos.tasks.update(task.id, { status: 'in_progress' });
    svc.end(retry, 'failed', OOM, 'node');
    await settle();
    expect(mdb.repos.runs.list({ project_id: project.id })).toHaveLength(2);
    expect(mdb.repos.tasks.get(task.id)?.attempts).toBe(1);
    const second = mdb.repos.events.list({ type: 'run.ended' }).find((e) => e.run_id === retry.id);
    expect(second?.data).toMatchObject({
      oom_retry: { retry: false, reason: expect.stringContaining('already the automatic retry') },
    });
  });

  it('an OOM-killed research run (recorded before VM-1839) is retried as a dev run (VM-1275, VM-1905)', async () => {
    const { pi, task } = setup();
    const started = await svc.start(project, { mode: 'dev', task: task.id }, 'owner');
    const run = mdb.repos.runs.update(started.id, { mode: 'research' } as never)!;
    mdb.repos.tasks.update(task.id, { status: 'in_progress' });
    svc.end(run, 'failed', OOM, 'node');
    await settle();
    const retry = mdb.repos.runs.list({ project_id: project.id }).find((r) => r.id !== run.id);
    expect(retry).toMatchObject({ status: 'queued', mode: 'dev', node_id: pi.id, task_ids: [task.id] });
    expect(retry?.resources).toMatchObject({ limit_source: 'oom_retry', oom_retry_of: run.id });
    const ended = mdb.repos.events.list({ type: 'run.ended' }).find((e) => e.run_id === run.id);
    expect(ended?.data).toMatchObject({ oom_retry: { retry: true, node: 'pi', old_limit_mb: 4096 } });
  });

  it('resources.oom_retry off: no retry, the attempt counts; other failures never retry', async () => {
    const { task } = setup();
    project = mdb.repos.projects.update(project.id, {
      config_overrides: { resources: { limits: { memory_mb: 4096 }, oom_retry: 'off' } },
    })!;
    const run = await killedRun(task.id);
    svc.end(run, 'failed', OOM, 'node');
    await settle();
    expect(mdb.repos.runs.list({ project_id: project.id })).toHaveLength(1);
    expect(mdb.repos.tasks.get(task.id)?.attempts).toBe(1);
    project = mdb.repos.projects.update(project.id, { config_overrides: {} })!;
    const other = await killedRun(task.id);
    svc.end(other, 'failed', 'exit 1', 'node');
    await settle();
    expect(mdb.repos.runs.list({ project_id: project.id })).toHaveLength(2);
    expect(mdb.repos.events.list({ type: 'run.oom_retry' })).toEqual([]);
  });
});

describe('placement with live memory (VM-973, VM-947)', () => {
  const NOW = Date.parse('2026-12-06T13:07:00.000Z');
  const setup = (freeMb: number, stats: Record<string, number>, idle: Set<string>) => {
    const master = node('master');
    connected.add(master.id);
    accounts.create(
      { provider: 'claude', name: 'claude-main', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' },
      'owner',
    );
    // Two controller sessions holding 2048 + 3072 MB of requests.
    const session = (memory_mb: number) => {
      const r = mdb.repos.runs.create({
        project_id: project.id,
        mode: 'controller',
        node_id: master.id,
        provider: 'claude',
        model: 'm',
        effort: 'low',
        resources: {
          limits: { cpus: 2, memory_mb: 6000, pids: 1024, disk_gb: 10 },
          requests: { cpus: 0.5, memory_mb, pids: 256, disk_gb: 1 },
        },
      } as never);
      return mdb.repos.runs.update(r.id, { status: 'running' })!;
    };
    const g = session(2048);
    const p = session(3072);
    const ids: Record<string, string> = { G: g.id, P: p.id };
    mdb.repos.nodes.update(master.id, {
      resources: { allocatable: { memory_mb: 6200 } },
      last_heartbeat: {
        at: new Date(NOW - 20_000).toISOString(),
        cpus: 4,
        load: [0, 0, 0],
        ram: { total_mb: 8062, free_mb: freeMb },
        run_stats: Object.fromEntries(Object.entries(stats).map(([k, mb]) => [ids[k]!, { cpu_pct: 0, memory_mb: mb }])),
      },
    } as never);
    project = mdb.repos.projects.update(project.id, {
      config_overrides: { resources: { requests: { memory_mb: 3072 } } },
    })!;
    svc = new RunService({
      db: mdb,
      repos: mdb.repos,
      accounts,
      events,
      now: () => NOW,
      turnEnded: (id) => [...idle].some((k) => ids[k] === id),
      connectedNodes: () => mdb.repos.nodes.list().filter((n) => connected.has(n.id)),
    });
    return { master };
  };

  it('idle controller sessions do not block the node: the run is placed', async () => {
    const { master } = setup(5600, { G: 231, P: 196 }, new Set(['G', 'P']));
    const run = await svc.start(project, { mode: 'dev' }, 'owner');
    expect(run.node_id).toBe(master.id);
  });

  it('a session in a turn holds its request; the refusal shows reserved vs used', async () => {
    setup(5600, { G: 231, P: 196 }, new Set(['G']));
    await expect(svc.start(project, { mode: 'dev' }, 'owner')).rejects.toThrow(
      'master: not enough allocatable resources (memory: 3584 MB held by 2 active runs (reserved 5120 / used 427 MB) + 3072 MB > 6200 MB)',
    );
  });

  it('tight live memory refuses although the reservations fit; running runs are left alone', async () => {
    setup(3500, { G: 231, P: 196 }, new Set(['G', 'P']));
    await expect(svc.start(project, { mode: 'dev' }, 'owner')).rejects.toThrow(
      /master: not enough free memory now \(free 3500 MB − 3072 MB < capacity\.min_free_ram_mb 1024 MB\)/,
    );
    expect(mdb.repos.runs.list({ status: 'running' })).toHaveLength(2);
  });
});

describe('placement memory mode used (VM-1311)', () => {
  const NOW = Date.parse('2026-12-08T10:00:00.000Z');
  let clock = NOW;
  const setup = (
    opts: { mode?: 'reserved' | 'used'; nodeMode?: string; swapFreeMb?: number; psiFull?: number | null } = {},
  ) => {
    clock = NOW;
    const deck = node('steamdeck');
    connected.add(deck.id);
    accounts.create(
      { provider: 'claude', name: 'claude-main', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' },
      'owner',
    );
    const ids = ['A', 'B', 'C', 'D'].map((k) => {
      const r = mdb.repos.runs.create({
        project_id: project.id,
        mode: 'dev',
        node_id: deck.id,
        provider: 'claude',
        model: 'm',
        effort: 'low',
        resources: {
          limits: { cpus: 2, memory_mb: 6000, pids: 1024, disk_gb: 10 },
          requests: { cpus: 1, memory_mb: 3072, pids: 256, disk_gb: 1 },
        },
      } as never);
      mdb.repos.runs.update(r.id, { status: 'running' });
      return [k, r.id] as const;
    });
    const id = Object.fromEntries(ids) as Record<string, string>;
    const heartbeat = (at: number, mb: Record<string, number>) => ({
      at: new Date(at).toISOString(),
      cpus: 8,
      load: [0, 0, 0],
      ram: { total_mb: 16000, free_mb: 12000 },
      system: { swap: opts.swapFreeMb === undefined ? null : { total_mb: 1000, free_mb: opts.swapFreeMb } },
      ...(opts.psiFull === undefined
        ? {}
        : { memory_pressure: { some_avg10: 40, some_avg60: 20, full_avg10: opts.psiFull, full_avg60: 5 } }),
      run_stats: Object.fromEntries(Object.entries(mb).map(([k, m]) => [id[k]!, { cpu_pct: 0, memory_mb: m }])),
    });
    mdb.repos.nodes.update(deck.id, {
      capacity: { max_runs: 8, min_free_ram_mb: 1024, max_temp_c: 85 },
      resources: { allocatable: { memory_mb: 14066, cpus: 8 } },
      ...(opts.nodeMode ? { settings: { 'placement.memory_mode': opts.nodeMode } } : {}),
      last_heartbeat: heartbeat(NOW - 20_000, { A: 300, B: 250, C: 200, D: 114 }),
    } as never);
    project = mdb.repos.projects.update(project.id, {
      config_overrides: {
        resources: { requests: { memory_mb: 3072 } },
        ...(opts.mode ? { placement: { memory_mode: opts.mode } } : {}),
      },
    })!;
    svc = new RunService({
      db: mdb,
      repos: mdb.repos,
      accounts,
      events,
      now: () => clock,
      connectedNodes: () => mdb.repos.nodes.list().filter((n) => connected.has(n.id)),
    });
    // Heartbeats reach the service through the bus: 5 minutes ago run A peaked at 2000 MB.
    const beat = (at: number, mb: Record<string, number>) => {
      clock = at;
      events.publish({
        type: 'node.heartbeat',
        actor: `node:${deck.id}`,
        node_id: deck.id,
        data: { node_id: deck.id, heartbeat: heartbeat(at, mb) } as never,
      });
      clock = NOW;
    };
    return { deck, id, beat };
  };

  it('reserved (the default) refuses the 5th run as today', async () => {
    setup();
    await expect(svc.start(project, { mode: 'dev' }, 'owner')).rejects.toThrow(
      /steamdeck: not enough allocatable resources \(memory: 12288 MB held by 4 active runs \(reserved 12288 \/ used 864 MB\) \+ 3072 MB > 14066 MB\)/,
    );
  });

  it('used mode places the 5th run and the run log says how it counted', async () => {
    const { deck } = setup({ mode: 'used' });
    const run = await svc.start(project, { mode: 'dev' }, 'owner');
    expect(run.node_id).toBe(deck.id);
    expect(run.resources?.notes).toContain(
      'memory on steamdeck, used mode: held 2 GB by 4 active runs (peak 864 MB + 30 %, reserved 12 GB) + 3 GB ≤ 13.7 GB',
    );
  });

  it('counts the peak over the window, not the last sample; older peaks fall out of it', async () => {
    const { beat, id, deck } = setup({ mode: 'used' });
    beat(NOW - 5 * 60_000, { A: 2000 });
    const counted = svc.nodeMemoryAccount(mdb.repos.nodes.get(deck.id)!, []);
    expect(counted.mode).toBe('reserved'); // the global config stays reserved
    const live = svc.liveMemory(mdb.repos.nodes.get(deck.id)!, {
      placement: { ...DEFAULT_CONFIG.placement, memory_mode: 'used' },
    });
    expect(live.counting?.peakMb(id.A!)).toBe(2000);
    const run = await svc.start(project, { mode: 'dev' }, 'owner');
    expect(run.resources?.notes?.at(-1)).toMatch(/held 4 GB by 4 active runs \(peak 2564 MB \+ 30 %/);
    // 11 minutes later the 2000 MB sample is out of the 10-minute window.
    beat(NOW - 11 * 60_000, { A: 2000 });
    expect(svc.memoryWindow.peakMb(id.B!, 10 * 60_000)).toBeNull();
  });

  it('a node setting reserved overrides a used project', async () => {
    setup({ mode: 'used', nodeMode: 'reserved' });
    await expect(svc.start(project, { mode: 'dev' }, 'owner')).rejects.toThrow(/12288 MB held by 4 active runs/);
  });

  it('a node in used mode counts by use under a reserved project', async () => {
    const { deck } = setup({ nodeMode: 'used' });
    expect((await svc.start(project, { mode: 'dev' }, 'owner')).node_id).toBe(deck.id);
  });

  it('after an OOM kill on the node it counts reserved for the window and says so', async () => {
    const { deck } = setup({ mode: 'used' });
    const killed = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      node_id: deck.id,
      provider: 'claude',
      model: 'm',
      effort: 'low',
    } as never);
    mdb.repos.runs.update(killed.id, {
      status: 'failed',
      reason: 'oom: the run exceeded its memory limit',
      ended_at: new Date(NOW - 10 * 60_000).toISOString(),
    });
    await expect(svc.start(project, { mode: 'dev' }, 'owner')).rejects.toThrow(
      `reserved mode: OOM kill of run ${killed.id} on steamdeck at 09:50 UTC (placement.memory_oom_fallback_min 30: until 10:20 UTC)`,
    );
    expect(svc.nodeMemoryAccount(mdb.repos.nodes.get(deck.id)!, []).fallback).toBeNull(); // global: reserved anyway
    // 31 minutes after the kill the window has passed.
    clock = NOW + 21 * 60_000;
    mdb.repos.nodes.update(deck.id, {
      last_heartbeat: { ...mdb.repos.nodes.get(deck.id)!.last_heartbeat!, at: new Date(clock).toISOString() },
    } as never);
    const placed = await svc.start(project, { mode: 'dev' }, 'owner');
    expect(placed.node_id).toBe(deck.id);
  });

  it('swap pressure keeps new runs off the node in used mode', async () => {
    setup({ mode: 'used', swapFreeMb: 200 });
    await expect(svc.start(project, { mode: 'dev' }, 'owner')).rejects.toThrow(
      'steamdeck: memory pressure (used mode): swap 80 % used > placement.memory_swap_max_pct 50 %',
    );
  });

  it('memory PSI above placement.memory_psi_max keeps new runs off the node in used mode (VM-1317)', async () => {
    setup({ mode: 'used', psiFull: 23.5 });
    await expect(svc.start(project, { mode: 'dev' }, 'owner')).rejects.toThrow(
      'steamdeck: memory pressure (used mode): memory PSI full avg10 23.5 % > placement.memory_psi_max 10 %',
    );
  });

  it('memory PSI at the limit does not refuse (VM-1317)', async () => {
    const { deck } = setup({ mode: 'used', psiFull: 10 });
    expect((await svc.start(project, { mode: 'dev' }, 'owner')).node_id).toBe(deck.id);
  });

  it('a kernel without a full PSI line is not checked (VM-1317)', async () => {
    const { deck } = setup({ mode: 'used', psiFull: null });
    expect((await svc.start(project, { mode: 'dev' }, 'owner')).node_id).toBe(deck.id);
  });

  it('memory PSI does not refuse in reserved mode or on a stale heartbeat (VM-1317)', async () => {
    const { deck } = setup({ psiFull: 80 });
    // Reserved mode refuses by the requests, never for pressure.
    await expect(svc.start(project, { mode: 'dev' }, 'owner')).rejects.toThrow(/steamdeck: not enough allocatable/);
    const used = { placement: { ...DEFAULT_CONFIG.placement, memory_mode: 'used' as const } };
    expect(svc.memoryCounting(mdb.repos.nodes.get(deck.id)!, used).pressure).toMatch(/memory PSI full avg10 80 %/);
    clock = NOW + 5 * 60_000; // the heartbeat is no longer fresh
    expect(svc.memoryCounting(mdb.repos.nodes.get(deck.id)!, used).pressure).toBeNull();
  });
});

describe('test services of a runbook (VM-860)', () => {
  const heavy = { reservation: { memory_mb: 6144, pids: 4096 }, source: 'runbook nightly-heavy' };
  const sized = (name: string, memory_mb: number, pids: number) => {
    const n = node(name);
    connected.add(n.id);
    return mdb.repos.nodes.update(n.id, { resources: { allocatable: { memory_mb, pids } } } as never)!;
  };
  beforeEach(() => {
    accounts.create(
      { provider: 'claude', name: 'claude-main', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' },
      'owner',
    );
  });

  it('adds the reservation to the requests and places the run only on a node that holds it', async () => {
    sized('pi', 7000, 8192);
    const big = sized('big', 30000, 16384);
    const run = await svc.startChat(project, { text: 'Run the heavy suites' }, 'owner', { services: heavy });
    expect(run.node_id).toBe(big.id);
    expect(run.resources?.services).toEqual({ memory_mb: 6144, pids: 4096, cpus: 0 });
    // On top of the run's own (capped) requests, not capped by its limits.
    const plain = (await svc.startChat(project, { text: 'hi' }, 'owner')).resources!;
    expect(run.resources!.requests.memory_mb).toBe(plain.requests.memory_mb + 6144);
    expect(run.resources!.requests.pids).toBe(plain.requests.pids + 4096);
    expect(run.resources!.notes).toContain(
      "requests include runbook nightly-heavy's test services: 6144 MB, 4096 pids",
    );
  });

  it('refuses when no node holds it, naming what is short', async () => {
    sized('pi', 7000, 8192);
    await expect(
      svc.startChat(project, { text: 'Run the heavy suites' }, 'owner', { services: heavy }),
    ).rejects.toThrow(
      /pi: not enough allocatable resources \(memory: 0 MB requested by 0 active runs \+ \d+ MB > 7000 MB\)/,
    );
    // An empty reservation reserves nothing.
    const run = await svc.startChat(project, { text: 'hi' }, 'owner', {
      services: { reservation: { memory_mb: 0 }, source: 'runbook x' },
    });
    expect(run.resources?.services).toBeUndefined();
  });
});

describe('outcomes of approved calls reach a controller only with the owner next message (VM-1035)', () => {
  it('prefixes the notes to the owner message once; other senders do not take them', async () => {
    const pi = node('pi');
    connected.add(pi.id);
    accounts.create(
      { provider: 'claude', name: 'claude-main', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' },
      'owner',
    );
    const run = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'controller',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
      node_id: pi.id,
    } as never);
    mdb.repos.runs.update(run.id, { session_ref: 'S1' } as never);
    const inputs: string[] = [];
    svc.setDispatcher({
      start: () => Promise.resolve(),
      stop: () => Promise.resolve(true),
      input: (_r: Run, text: string) => {
        inputs.push(text);
        return Promise.resolve();
      },
      resume: () => Promise.resolve(),
    } as RunDispatcher);
    const asked: string[] = [];
    let pending: string | null = '[VibeMachine context] inbox I1 (POST /nodes/pi/exec): approved and executed';
    svc.setControllerNotes((actor, chat) => {
      expect(chat).toBeNull();
      asked.push(actor);
      const out = pending;
      pending = null;
      return out;
    });
    await svc.controllerSay(project, 'what happened?', 'owner');
    expect(inputs).toEqual([
      '[VibeMachine context] inbox I1 (POST /nodes/pi/exec): approved and executed\n\nwhat happened?',
    ]);
    // Other senders never take them (nothing is said to the session on their behalf); the next owner message asks again.
    await svc.controllerSay(project, 'a note from the system', 'system');
    expect(asked).toEqual([`controller:${project.id}`]);
    await svc.controllerSay(project, 'and now?', 'owner');
    expect(asked).toEqual([`controller:${project.id}`, `controller:${project.id}`]);
  });
});
