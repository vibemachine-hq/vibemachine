/**
 * The node pipeline target (task VM-848) on the real AutomationScripts with a fake node: its `script.run` runs the
 * command it was sent with `sh -c` here, with the session env the node would fetch (`secrets.request`) — so the
 * wrapper, the env delivery and the `$VIBEM_OUTPUT` outputs are exercised for real; nothing else of the node is.
 */
import { execFile } from 'node:child_process';
import type { Node, NodeScriptRunMessage, PipelineStep, ScriptRunResult } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AutomationScripts } from '../src/automations/scripts.js';
import type { MasterDatabase } from '../src/db/index.js';
import { NodeTarget, stepCheckout, STEP_COMMAND_ENV } from '../src/pipelines/targets/node.js';
import { memoryDb } from './db.js';
import { stepContext } from './pipeline-step-context.js';

let db: MasterDatabase;
beforeEach(() => {
  db = memoryDb();
});
afterEach(() => db.close());

function harness(opts: { result?: Partial<ScriptRunResult>; nodes?: Node[] } = {}) {
  const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  for (const name of ['app', 'web']) {
    db.repos.repos.create({
      provider_access: true,
      project_id: project.id,
      name,
      role: name === 'app' ? 'workspace' : 'code',
      remote: `http://git:3000/vibem/shop-${name}.git`,
    } as never);
  }
  const sent: { nodeId: string; script: NodeScriptRunMessage['script'] }[] = [];
  const sessions: { target: unknown; env: Record<string, string> }[] = [];
  let n = 0;
  const scripts: AutomationScripts = new AutomationScripts({
    repos: db.repos,
    git: {
      issue: () => Promise.resolve({ VIBEM_GIT_TOKEN: 'read-token' }),
      revoke: () => Promise.resolve(),
    },
    nodes: {
      connectedNodes: () =>
        opts.nodes ?? [
          { id: 'N1', name: 'pi', status: 'ready' } as Node,
          { id: 'N2', name: 'pc', status: 'ready' } as Node,
        ],
      protocolOf: () => 32,
      deployTargetsOf: (id) => (id === 'N2' ? ['web'] : []),
      runScript: (nodeId, script) => {
        sent.push({ nodeId, script });
        const env = scripts.sessionEnv(script.id);
        sessions.push({ target: scripts.sessionTarget(script.id), env });
        return new Promise((resolve) => {
          execFile('sh', ['-c', script.command], { env: { PATH: process.env.PATH, ...env } }, (err, stdout, stderr) => {
            const code = err ? ((err as { code?: number }).code ?? 1) : 0;
            resolve({
              exit_code: code,
              output: stdout + stderr,
              truncated: false,
              timed_out: false,
              oom: false,
              duration_ms: 10,
              commits: Object.fromEntries(script.repos.map((r, i) => [r.name, `${String(++n).repeat(7)}${i}`])),
              ...opts.result,
            });
          });
        });
      },
    },
  });
  let id = 0;
  const target = new NodeTarget({ scripts, newId: () => `01JSTEP000000000000000000${++id}` });
  return { project, target, sent, sessions };
}

const step = (node: Record<string, unknown>, run: string, name = 'build'): PipelineStep =>
  ({ name, target: { node }, run, timeout_minutes: 5 }) as PipelineStep;

describe('NodeTarget', () => {
  it('runs the command on the node with the step env as session env only, returns outputs, shares commits', async () => {
    const h = harness();
    const secret = 'node-step-secret-7'; // secret-scan: allow (fake)
    const ctx = stepContext(
      step(
        { repos: ['app'], memory_mb: 512 },
        `echo "building with $TOKEN in $VIBEM_PIPELINE"; echo "image=web:9" >> "$VIBEM_OUTPUT"; [ -z "$${STEP_COMMAND_ENV}" ]`,
      ),
      { env: { TOKEN: secret, VIBEM_PIPELINE: 'deploy' }, run: { project_id: h.project.id } },
    );
    const res = await h.target.run(ctx);
    expect(res).toEqual({ exit_code: 0, output: 'image=web:9\n' });
    expect(ctx.logged()).toContain(`building with ${secret} in deploy`);
    // The command shown is the step's; the message carries the wrapper, never the env.
    expect(ctx.logged()).toContain('vibem: $ echo "building with $TOKEN');
    const { script } = h.sent[0]!;
    expect(JSON.stringify(script)).not.toContain(secret);
    expect(script).toMatchObject({
      timeout_s: 300,
      resources: { mem_limit_mb: 512 },
      repos: [expect.objectContaining({ name: 'app' })],
    });
    expect(script.checkout).toBeUndefined();
    // The node fetched the step env (isolated: no other project secrets) plus the git credentials.
    expect(h.sessions[0]!.target).toMatchObject({ isolated: true, node_id: 'N2' });
    expect(h.sessions[0]!.env).toMatchObject({ TOKEN: secret, VIBEM_GIT_TOKEN: 'read-token' });
    expect(ctx.logged()).toContain('checked out app@1111111');

    // A later node step of the same run checks out the same commits.
    const deploy = stepContext(step({ node: 'pc', docker_target: 'web' }, 'exit 4', 'deploy'), {
      run: { project_id: h.project.id },
    });
    expect(await h.target.run(deploy)).toEqual({ exit_code: 4 });
    expect(h.sent[1]).toMatchObject({
      nodeId: 'N2',
      script: { deploy_target: 'web', checkout: { commits: { app: '11111110' } } },
    });
    // Another run starts fresh; cleanup forgets the run's commits.
    await h.target.cleanup(ctx.run.id);
    await h.target.run(deploy);
    expect(h.sent[2]!.script.checkout).toBeUndefined();
  });

  it('fails on a timeout or OOM; names an unknown node; refuses global pipelines', async () => {
    const timedOut = harness({ result: { timed_out: true } });
    await expect(
      timedOut.target.run(stepContext(step({}, 'true'), { run: { project_id: timedOut.project.id } })),
    ).rejects.toThrow('timed out on node pc after 300 s');
    db.close();
    db = memoryDb();
    const h = harness();
    await expect(
      h.target.run(stepContext(step({ node: 'gone' }, 'true'), { run: { project_id: h.project.id } })),
    ).rejects.toThrow('node gone is not connected');
    expect(h.target.validate(step({}, 'true'), { id: null, project_id: null, name: 'x' })[0]).toContain(
      'needs a project',
    );
  });

  it('checks out the step ref, else the trigger (tag, merge commit in its repo, branch), else the heads', () => {
    const trig = (ref: string | null, sha: string | null, data: Record<string, unknown> = {}) => ({
      type: 'merge',
      event_seq: 1,
      ref,
      sha,
      data,
    });
    expect(stepCheckout({ ref: { branch: 'rel' } }, trig('main', 'abc1234'), undefined)).toEqual({ branch: 'rel' });
    expect(stepCheckout({ ref: { commit: 'abc1234' } }, trig(null, null), ['app'])).toEqual({
      commits: { app: 'abc1234' },
    });
    expect(stepCheckout({}, trig('refs/tags/v1.2', 'abc1234'), undefined)).toEqual({ tag: 'v1.2' });
    expect(stepCheckout({}, trig('main', 'abc1234', { repo: 'web' }), undefined)).toEqual({
      commits: { web: 'abc1234' },
    });
    expect(stepCheckout({}, trig('main', 'abc1234', { repo: 'web' }), ['app'])).toEqual({ branch: 'main' });
    expect(stepCheckout({}, trig(null, null), undefined)).toBeNull();
  });
});
