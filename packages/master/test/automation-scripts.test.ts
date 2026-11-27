// Automation scripts (task 356): the `script` action queues a job, the job runs `script.run` on a node with a
// read-only git token of the script principal, the node may fetch only that script's env while it runs, and the end
// (exit 0 / non-zero / node error) finishes the execution and reports failures like the other actions.
import { randomBytes } from 'node:crypto';
import type { ActivityEvent, Job, Node, NodeScriptRunMessage, ScriptRunResult } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AutomationService } from '../src/automations/index.js';
import { AutomationScripts, scriptPrincipal, type ScriptJobParams } from '../src/automations/scripts.js';
import type { MasterDatabase } from '../src/db/index.js';
import { FakeGitProvider } from '../src/git/fake.js';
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
      then: { kind: 'script', command: 'scripts/deploy-dev.sh {{data.title}}', timeout_minutes: 5 },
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
        command: 'scripts/deploy-dev.sh {{data.title}}',
        timeout_s: 300,
        memory_mb: 1024,
      },
    ]);
    const [ex] = db.repos.automations.executions(rule.id);
    expect(ex).toMatchObject({ status: 'running', result: { job_id: '01JJOB0000000000000000000A' } });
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

  function harness(result: ScriptRunResult | Error, nodes: Node[] = [node()], proto = 17) {
    const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    db.repos.repos.create({
      project_id: project.id,
      name: 'app',
      role: 'workspace',
      remote: 'http://git:3000/vibem/shop-app.git',
    });
    const git = new FakeGitProvider();
    void git.createRepo({ name: 'shop-app' } as never);
    const sent: { nodeId: string; script: NodeScriptRunMessage['script'] }[] = [];
    const ended: { ok: boolean; error?: string; result?: unknown }[] = [];
    let during: ReturnType<AutomationScripts['sessionTarget']> = null;
    let envDuring: Record<string, string> = {};
    const scripts: AutomationScripts = new AutomationScripts({
      repos: db.repos,
      git,
      nodes: {
        connectedNodes: () => nodes,
        protocolOf: () => proto,
        runScript: (nodeId, script) => {
          sent.push({ nodeId, script });
          during = scripts.sessionTarget(script.id);
          envDuring = scripts.sessionEnv(script.id);
          return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
        },
      },
      onEnded: (_p, _id, outcome) => ended.push(outcome),
    });
    const logs: string[] = [];
    const ctx = {
      job: { id: '01JJOB0000000000000000000B' } as Job,
      params: {
        automation_id: 'A',
        execution_id: 'E',
        project_id: project.id,
        command: 'make deploy',
        timeout_s: 60,
        memory_mb: 512,
      },
      attempt: 1,
      signal: new AbortController().signal,
      progress: () => undefined,
      log: (l: string) => logs.push(l),
    } as unknown as JobContext;
    return { project, git, sent, ended, logs, ctx, scripts, during: () => during, envDuring: () => envDuring };
  }

  const ok: ScriptRunResult = {
    exit_code: 0,
    output: 'built\ndeployed',
    truncated: false,
    timed_out: false,
    oom: false,
    duration_ms: 4200,
  };

  it('sends script.run with the repos and a read-only token of the script principal, logs the output', async () => {
    const h = harness(ok);
    const result = await h.scripts.runner()(h.ctx);
    expect(h.sent[0]).toMatchObject({
      nodeId: 'N1',
      script: {
        id: '01JJOB0000000000000000000B',
        project_slug: 'shop',
        command: 'make deploy',
        branch: 'vibem/script-01jjob0000000000000000000b',
        timeout_s: 60,
        resources: { mem_limit_mb: 512, cpus: 1, pids: 512 },
        repos: [expect.objectContaining({ name: 'app', remote: 'http://git:3000/vibem/shop-app.git' })],
      },
    });
    // While it runs the node may fetch its env: git credentials only, read access.
    expect(h.during()).toEqual({ id: '01JJOB0000000000000000000B', project_id: h.project.id, node_id: 'N1' });
    expect(h.envDuring()).toMatchObject({ VIBEM_GIT_ORIGIN: 'http://git:3000', VIBEM_GIT_TOKEN: expect.any(String) });
    expect(h.envDuring()).not.toHaveProperty('VIBEM_GIT_PUSH_TOKEN');
    const principal = [...h.git.principals.entries()].find(([u]) => u.includes(scriptPrincipal('shop')));
    expect(principal?.[1].access.get('shop-app')).toBe('read');
    // Afterwards: no session, token revoked.
    expect(h.scripts.sessionTarget('01JJOB0000000000000000000B')).toBeNull();
    await new Promise((r) => setTimeout(r, 0));
    expect(principal?.[1].tokens.size).toBe(0);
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
    db.close();
    db = memoryDb();
    const slow = harness({ ...ok, exit_code: null, timed_out: true, output: '' });
    await expect(slow.scripts.runner()(slow.ctx)).rejects.toThrow('the script timed out after 60 s');
    db.close();
    db = memoryDb();
    const broken = harness(new Error('the node could not run the script'));
    await expect(broken.scripts.runner()(broken.ctx)).rejects.toThrow('the node could not run the script');
    expect(broken.scripts.sessionTarget('01JJOB0000000000000000000B')).toBeNull();
  });

  it('needs a ready node of protocol 17', async () => {
    const old = harness(ok, [node()], 16);
    await expect(old.scripts.runner()(old.ctx)).rejects.toThrow('no connected node can run automation scripts');
    db.close();
    db = memoryDb();
    const cordoned = harness(ok, [node({ status: 'cordoned' } as never)]);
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
