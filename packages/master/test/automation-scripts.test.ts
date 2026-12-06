// Automation scripts (task 356): the `script` action queues a job, the job runs `script.run` on a node with a
// read-only git token of the script principal, the node may fetch only that script's env while it runs, and the end
// (exit 0 / non-zero / node error) finishes the execution and reports failures like the other actions.
import { randomBytes } from 'node:crypto';
import type { ActivityEvent, Job, Node, NodeScriptRunMessage, RegistryAccess, ScriptRunResult } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AutomationService } from '../src/automations/index.js';
import { AutomationScripts, type ScriptJobParams } from '../src/automations/scripts.js';
import { GitReadProxy } from '../src/git/read-proxy.js';
import type { MasterDatabase } from '../src/db/index.js';
import type { JobContext } from '../src/jobs/index.js';
import { SessionSecrets } from '../src/secrets/session.js';
import { SecretVault } from '../src/secrets/vault.js';
import { memoryDb } from './db.js';

let db: MasterDatabase;
const t = Date.parse('2026-11-27T10:00:00.000Z');

beforeEach(() => {
  db = memoryDb();
});
afterEach(() => db.close());

const event = (projectId: string, seq = 7): ActivityEvent =>
  ({
    id: `01JEVENT0000000000000000${String(seq).padStart(2, '0')}`,
    seq,
    ts: new Date(t).toISOString(),
    type: 'run.ended',
    project_id: projectId,
    actor: 'system',
    summary: 'run x ended: succeeded',
    data: { run: { id: 'r1', mode: 'dev', status: 'succeeded' }, title: '$(rm -rf /)' },
  }) as unknown as ActivityEvent;

function setup() {
  const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  const calls: string[] = [];
  const queued: ScriptJobParams[] = [];
  const service = new AutomationService({
    repos: db.repos,
    now: () => t,
    actions: {
      createTask: () => ({ id: 'x', key: 'X-1' }),
      createInbox: (_p, input) => {
        calls.push(`inbox ${input.title}`);
        return { id: 'item' };
      },
      reportFailure: (_p, input) => {
        calls.push(`failure ${input.name}: ${input.context.split('\n').at(-1)}`);
        return { id: 'item', count: 1 };
      },
      resolveFailure: () => {
        calls.push('resolved');
        return 1;
      },
      startRun: () => Promise.resolve({ id: 'run' }),
      runScript: (projectId, input) => {
        queued.push({ ...input, project_id: projectId });
        return { job_id: '01JJOB0000000000000000000A' };
      },
    },
  });
  const rule = service.create(
    {
      project: 'shop',
      name: 'deploy dev',
      when: { events: ['run.ended'], if: { 'data.run.mode': 'dev', 'data.run.status': 'succeeded' } },
      then: { kind: 'script', command: 'scripts/deploy.sh {{data.title}}', timeout_minutes: 5 },
    },
    'owner',
  );
  return { project, service, rule, calls, queued };
}

describe('script action (task 356)', () => {
  it('queues the job with the verbatim command; the execution stays running until the job ends', async () => {
    const { project, service, rule, queued } = setup();
    await service.onEvent(event(project.id));
    await service.onEvent(event(project.id)); // redelivery: once per event
    expect(queued).toEqual([
      {
        automation_id: rule.id,
        execution_id: expect.any(String),
        project_id: project.id,
        // No placeholder filling into a shell command.
        command: 'scripts/deploy.sh {{data.title}}',
        timeout_s: 300,
        memory_mb: 1024,
      },
    ]);
    const [ex] = db.repos.automations.executions(rule.id);
    expect(ex).toMatchObject({ status: 'running', result: { job_id: '01JJOB0000000000000000000A' } });
    // What the runner and the restart recovery see (task 356).
    expect(service.scriptPending({ execution_id: ex!.id })).toBe(true);
    expect(service.runningScripts()).toEqual([
      {
        params: { automation_id: rule.id, execution_id: ex!.id, project_id: project.id },
        jobId: '01JJOB0000000000000000000A',
      },
    ]);
    service.scriptEnded(queued[0]!, '01JJOB0000000000000000000A', { ok: false, error: 'x' });
    expect(service.scriptPending({ execution_id: ex!.id })).toBe(false);
    expect(service.runningScripts()).toEqual([]);
  });

  it('a successful job finishes the execution and resolves the failure item; a failing one reports it', async () => {
    const { project, service, rule, calls, queued } = setup();
    await service.onEvent(event(project.id, 7));
    service.scriptEnded(queued[0]!, 'JOB1', { ok: true, result: { exit_code: 0 } });
    expect(db.repos.automations.executions(rule.id)[0]).toMatchObject({
      status: 'succeeded',
      result: { job_id: 'JOB1', exit_code: 0 },
    });
    expect(calls).toEqual(['resolved']);
    // Ending twice changes nothing.
    service.scriptEnded(queued[0]!, 'JOB1', { ok: false, error: 'late' });
    expect(db.repos.automations.executions(rule.id)[0]!.status).toBe('succeeded');

    await service.onEvent(event(project.id, 8));
    service.scriptEnded(queued[1]!, 'JOB2', { ok: false, error: 'the script exited with code 2:\nboom' });
    const failed = db.repos.automations.executions(rule.id).find((e) => e.event_seq === 8)!;
    expect(failed).toMatchObject({ status: 'failed', error: expect.stringContaining('exited with code 2') });
    expect(calls.at(-1)).toBe('failure deploy dev: boom');
  });

  it('fails at once when the master cannot run scripts', async () => {
    const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const calls: string[] = [];
    const service = new AutomationService({
      repos: db.repos,
      now: () => t,
      actions: {
        createTask: () => ({ id: 'x', key: 'X-1' }),
        createInbox: (_p, input) => {
          calls.push(input.title);
          return { id: 'item' };
        },
        startRun: () => Promise.resolve({ id: 'run' }),
      },
    });
    const rule = service.create(
      { project: 'shop', name: 's', when: { events: ['run.ended'] }, then: { kind: 'script', command: 'true' } },
      'owner',
    );
    await service.onEvent(event(project.id));
    expect(db.repos.automations.executions(rule.id)[0]).toMatchObject({
      status: 'failed',
      error: 'automation scripts are not available on this master',
    });
    expect(calls).toEqual(['Automation s failed']);
  });
});

describe('AutomationScripts runner (task 356)', () => {
  const node = (over: Partial<Node> = {}): Node => ({ id: 'N1', name: 'pi', status: 'ready', ...over }) as Node;
  const JOB = '01JJOB0000000000000000000B';

  function harness(
    result: ScriptRunResult | Error | 'hang',
    opts: {
      nodes?: Node[];
      proto?: number;
      pending?: boolean;
      signal?: AbortSignal;
      registry?: { access: RegistryAccess | null; reason: string | null };
      readProxy?: GitReadProxy;
    } = {},
  ) {
    const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    db.repos.repos.create({
      provider_access: true,
      project_id: project.id,
      name: 'app',
      role: 'workspace',
      remote: 'http://git:3000/vibem/shop-app.git',
    });
    const sent: { nodeId: string; script: NodeScriptRunMessage['script'] }[] = [];
    const ended: { ok: boolean; error?: string; result?: unknown }[] = [];
    const gitCalls: string[] = [];
    let during: ReturnType<AutomationScripts['sessionTarget']> = null;
    let envDuring: Record<string, string> = {};
    const scripts: AutomationScripts = new AutomationScripts({
      repos: db.repos,
      git: {
        issue: (_projectId, slug, repos, tokenName) => {
          gitCalls.push(`issue ${slug} ${repos.map((r) => r.name).join(',')} ${tokenName}`);
          return Promise.resolve({ VIBEM_GIT_TOKEN: 'read-token', VIBEM_GIT_ORIGIN: 'http://git:3000' });
        },
        revoke: (slug, tokenName) => {
          gitCalls.push(`revoke ${slug} ${tokenName}`);
          return Promise.resolve();
        },
      },
      nodes: {
        connectedNodes: () => opts.nodes ?? [node()],
        protocolOf: () => opts.proto ?? 17,
        runScript: (nodeId, script) => {
          sent.push({ nodeId, script });
          during = scripts.sessionTarget(script.id);
          envDuring = scripts.sessionEnv(script.id);
          if (result === 'hang') return new Promise(() => undefined);
          return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
        },
      },
      pending: () => opts.pending ?? true,
      onEnded: (_p, _id, outcome) => ended.push(outcome),
      ...(opts.registry ? { registryAccess: () => opts.registry! } : {}),
      ...(opts.readProxy ? { readProxy: opts.readProxy } : {}),
    });
    const logs: string[] = [];
    const ctx = {
      job: { id: JOB } as Job,
      params: {
        automation_id: 'A',
        execution_id: 'E',
        project_id: project.id,
        command: 'make deploy',
        timeout_s: 60,
        memory_mb: 512,
      },
      attempt: 1,
      signal: opts.signal ?? new AbortController().signal,
      progress: () => undefined,
      log: (l: string) => logs.push(l),
    } as unknown as JobContext;
    return { project, sent, ended, logs, ctx, scripts, gitCalls, during: () => during, envDuring: () => envDuring };
  }

  const ok: ScriptRunResult = {
    exit_code: 0,
    output: 'built\ndeployed',
    truncated: false,
    timed_out: false,
    oom: false,
    duration_ms: 4200,
  };
  const fresh = () => {
    db.close();
    db = memoryDb();
  };

  it('a deployment hands the project registry access to a protocol-31 node, node-only (VM-208)', async () => {
    const access: RegistryAccess = {
      registry: 'registry.example.com',
      prefix: 'registry.example.com/team/shop-',
      base_image: 'registry.example.com/team/vibemachine-run:0.9.0',
      username: 'ci',
      password: 'reg-s3cret',
    };
    const h = harness(ok, { proto: 31, registry: { access, reason: null } });
    await h.scripts.execute(h.ctx, h.ctx.params as unknown as ScriptJobParams, 'deployments', { registry: true });
    expect(JSON.parse(h.envDuring().VIBEM_REGISTRY_AUTH!)).toEqual(access);
    expect(h.logs).toContain('registry images: registry.example.com/team/shop-<image>:<tag> (login by the node)');
    expect(h.logs.join('\n')).not.toContain('reg-s3cret');
    // The message itself never carries it.
    expect(JSON.stringify(h.sent)).not.toContain('reg-s3cret');
    fresh();

    // A plain automation script never gets it.
    const plain = harness(ok, { proto: 31, registry: { access, reason: null } });
    await plain.scripts.runner()(plain.ctx);
    expect(plain.envDuring().VIBEM_REGISTRY_AUTH).toBeUndefined();
    fresh();

    // An older node would hand it to the container: it is left out, with a note.
    const old = harness(ok, { proto: 30, registry: { access, reason: null } });
    await old.scripts.execute(old.ctx, old.ctx.params as unknown as ScriptJobParams, 'deployments', { registry: true });
    expect(old.envDuring().VIBEM_REGISTRY_AUTH).toBeUndefined();
    expect(old.logs).toContain(
      'registry images: node pi speaks protocol 30; update it to 31 to push and pull through the registry',
    );
    fresh();

    // Kind none: nothing added, nothing said; an incomplete setting says why.
    const none = harness(ok, { proto: 31, registry: { access: null, reason: 'not_configured' } });
    await none.scripts.execute(none.ctx, none.ctx.params as unknown as ScriptJobParams, 'deployments', {
      registry: true,
    });
    expect(none.envDuring()).toEqual({ VIBEM_GIT_TOKEN: 'read-token', VIBEM_GIT_ORIGIN: 'http://git:3000' });
    expect(none.logs.filter((l) => l.startsWith('registry'))).toEqual([]);
    fresh();
    const missing = harness(ok, { proto: 31, registry: { access: null, reason: 'credentials_missing' } });
    await missing.scripts.execute(missing.ctx, missing.ctx.params as unknown as ScriptJobParams, 'deployments', {
      registry: true,
    });
    expect(missing.logs).toContain('registry images: not available (credentials_missing)');
  });

  it("a script gets a read-only proxy token for its project's repos while it runs (VM-971)", async () => {
    const readProxy = new GitReadProxy();
    const h = harness(ok, { readProxy });
    await h.scripts.runner()(h.ctx);
    expect(h.envDuring()).toMatchObject({
      VIBEM_GIT_TOKEN: 'read-token',
      VIBEM_GIT_READ_PROXY: '/git-proxy',
      VIBEM_GIT_READ_PROXY_SSH: '1',
    });
    const token = h.envDuring().VIBEM_GIT_READ_TOKEN!;
    expect(token).toMatch(/^vgr_/);
    // Revoked with the script's end.
    expect(readProxy.access(token)).toBeUndefined();
  });

  it('sends script.run with the repos and its own git token, logs the output, revokes the token', async () => {
    const h = harness(ok);
    const result = await h.scripts.runner()(h.ctx);
    expect(h.sent[0]).toMatchObject({
      nodeId: 'N1',
      script: {
        id: JOB,
        project_slug: 'shop',
        command: 'make deploy',
        branch: 'vibem/script-01jjob0000000000000000000b',
        timeout_s: 60,
        resources: { mem_limit_mb: 512, cpus: 1, pids: 512 },
        repos: [expect.objectContaining({ name: 'app', remote: 'http://git:3000/vibem/shop-app.git' })],
      },
    });
    // While it runs the node may fetch its env (git credentials).
    expect(h.during()).toEqual({ id: JOB, project_id: h.project.id, node_id: 'N1' });
    expect(h.envDuring()).toEqual({ VIBEM_GIT_TOKEN: 'read-token', VIBEM_GIT_ORIGIN: 'http://git:3000' });
    expect(h.scripts.sessionTarget(JOB)).toBeNull();
    expect(h.gitCalls).toEqual([
      `issue shop app vibem-script-${JOB.toLowerCase()}`,
      `revoke shop vibem-script-${JOB.toLowerCase()}`,
    ]);
    expect(h.logs).toEqual(expect.arrayContaining(['$ make deploy', 'built', 'deployed', 'exit 0 after 4.2 s']));
    expect(result).toMatchObject({ exit_code: 0, node_id: 'N1' });
    expect(h.ended).toEqual([{ ok: true, result: expect.objectContaining({ exit_code: 0 }) }]);
  });

  it('a non-zero exit, a timeout or a node error fails the job with the output tail', async () => {
    const failing = harness({ ...ok, exit_code: 2, output: 'step 1\nerror: no space left' });
    await expect(failing.scripts.runner()(failing.ctx)).rejects.toThrow(
      'the script exited with code 2:\nstep 1\nerror: no space left',
    );
    expect(failing.ended[0]).toMatchObject({ ok: false });
    fresh();
    const slow = harness({ ...ok, exit_code: null, timed_out: true, output: '' });
    await expect(slow.scripts.runner()(slow.ctx)).rejects.toThrow('the script timed out after 60 s');
    fresh();
    const broken = harness(new Error('the node could not run the script'));
    await expect(broken.scripts.runner()(broken.ctx)).rejects.toThrow('the node could not run the script');
    expect(broken.scripts.sessionTarget(JOB)).toBeNull();
    expect(broken.gitCalls.at(-1)).toMatch(/^revoke shop /);
  });

  it('cancel or shutdown ends a waiting script as failed once; a requeued attempt after it ended does not run', async () => {
    const abort = new AbortController();
    const h = harness('hang', { signal: abort.signal });
    const running = h.scripts.runner()(h.ctx);
    await new Promise((r) => setTimeout(r, 0));
    abort.abort('shutdown');
    await expect(running).rejects.toThrow('the master shut down while the script ran');
    expect(h.ended).toEqual([{ ok: false, error: expect.stringContaining('master shut down') }]);
    expect(h.scripts.sessionTarget(JOB)).toBeNull();
    fresh();
    const again = harness(ok, { pending: false });
    expect(await again.scripts.runner()(again.ctx)).toEqual({ skipped: true });
    expect(again.sent).toEqual([]);
    expect(again.ended).toEqual([]);
  });

  it('recover: executions whose job a restart ended fail and their token is revoked; live jobs are left', async () => {
    const h = harness(ok);
    const failedJob = db.repos.jobs.create({ kind: 'automation_script', scope: 'project', created_by: 'x' });
    db.repos.jobs.update(failedJob.id, { status: 'failed', error: 'interrupted by a master restart' });
    const liveJob = db.repos.jobs.create({ kind: 'automation_script', scope: 'project', created_by: 'x' });
    const params = (execution_id: string) => ({
      automation_id: 'A',
      execution_id,
      project_id: h.project.id,
      command: '',
      timeout_s: 0,
      memory_mb: 0,
    });
    h.scripts.recover([
      { params: params('E1'), jobId: failedJob.id },
      { params: params('E2'), jobId: liveJob.id },
      { params: params('E3'), jobId: '01JGONE000000000000000000Z' },
    ]);
    expect(h.ended).toEqual([
      { ok: false, error: 'the script did not report its end: interrupted by a master restart' },
      { ok: false, error: 'the script did not report its end: the job is gone' },
    ]);
    await new Promise((r) => setTimeout(r, 0));
    expect(h.gitCalls).toEqual([
      `revoke shop vibem-script-${failedJob.id.toLowerCase()}`,
      'revoke shop vibem-script-01jgone000000000000000000z',
    ]);
  });

  it('needs a ready node of protocol 17', async () => {
    const old = harness(ok, { proto: 16 });
    await expect(old.scripts.runner()(old.ctx)).rejects.toThrow('no connected node can run automation scripts');
    fresh();
    const cordoned = harness(ok, { nodes: [node({ status: 'cordoned' } as never)] });
    expect(() => cordoned.scripts.pickNode()).toThrow('needs a ready node');
  });
});

describe('session secrets of a script (task 356)', () => {
  it('only the node the script runs on gets its env, only while it runs, without a run token', () => {
    const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const vault = new SecretVault({ repos: db.repos, key: randomBytes(32) });
    const active = new Map([['S1', { id: 'S1', project_id: project.id, node_id: 'N1' }]]);
    const sessions = new SessionSecrets({
      repos: db.repos,
      vault,
      scripts: () => ({ sessionTarget: (id) => active.get(id) ?? null }),
      sources: [
        (r): Record<string, string> =>
          db.repos.runs.get(r.id) ? { VIBEM_TOKEN: 'run-token' } : { VIBEM_GIT_TOKEN: 'read' },
      ],
    });
    const secure = { secure: true };
    expect(sessions.forRun('N1', 'S1', secure)).toEqual({ VIBEM_GIT_TOKEN: 'read' });
    expect(() => sessions.forRun('N2', 'S1', secure)).toThrow('not assigned to this node');
    active.clear();
    expect(() => sessions.forRun('N1', 'S1', secure)).toThrow('not assigned to this node');
  });
});
