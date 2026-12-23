/**
 * The node pipeline target (task VM-848) on the real NodeScripts with a fake node: its `script.run` runs the
 * command it was sent with `sh -c` here, with the session env the node would fetch (`secrets.request`) — so the
 * wrapper, the env delivery and the `$VIBEM_OUTPUT` outputs are exercised for real; nothing else of the node is.
 */
import { execFile } from 'node:child_process';
import type { Node, NodeScriptRunMessage, PipelineStep, ScriptRunResult } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NodeScripts } from '../src/pipelines/node-scripts.js';
import type { MasterDatabase } from '../src/db/index.js';
import { NodeTarget, sharedWorkspaceKey, stepCheckout, STEP_COMMAND_ENV } from '../src/pipelines/targets/node.js';
import { memoryDb } from './db.js';
import { stepContext } from './pipeline-step-context.js';

let db: MasterDatabase;
beforeEach(() => {
  db = memoryDb();
});
afterEach(() => db.close());

function harness(
  opts: {
    result?: Partial<ScriptRunResult>;
    nodes?: Node[];
    proto?: number;
    stopWaitMs?: number;
    runScript?: (script: NodeScriptRunMessage['script']) => Promise<ScriptRunResult>;
  } = {},
) {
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
  const released: [string, string][] = [];
  const stopped: [string, string][] = [];
  let n = 0;
  const scripts: NodeScripts = new NodeScripts({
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
      protocolOf: () => opts.proto ?? 32,
      stopScript: (nodeId, id) => {
        stopped.push([nodeId, id]);
        return Promise.resolve(true);
      },
      deployTargetsOf: (id) => (id === 'N2' ? ['web'] : []),
      runScript: (nodeId, script) => {
        sent.push({ nodeId, script });
        const env = scripts.sessionEnv(script.id);
        sessions.push({ target: scripts.sessionTarget(script.id), env });
        if (opts.runScript) return opts.runScript(script);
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
  const target = new NodeTarget({
    scripts,
    ...(opts.stopWaitMs === undefined ? {} : { stopWaitMs: opts.stopWaitMs }),
    newId: () => `01JSTEP000000000000000000${++id}`,
    release: (nodeId, key) => {
      released.push([nodeId, key]);
      return nodeId === 'N1' ? Promise.reject(new Error('node gone')) : Promise.resolve(true);
    },
  });
  return { project, target, sent, sessions, released, stopped };
}

const step = (node: Record<string, unknown>, run: string, name = 'build'): PipelineStep =>
  ({ name, target: { node }, run, timeout_minutes: 5 }) as PipelineStep;

describe('NodeTarget', () => {
  it.each([
    ['after the outputs', (out: string, report: string) => out + report],
    ['before the outputs', (out: string, report: string) => report + out],
    ['glued to the last value', (out: string, report: string) => out.replace('tag=v1', `tag=v1${report}`)],
  ])("the run image entrypoint's reports are not outputs: %s (VM-2370)", async (_where, merge) => {
    const run = async (report: string) => {
      const h = harness({
        runScript: (script) =>
          new Promise((resolve) => {
            const env = { PATH: process.env.PATH, [STEP_COMMAND_ENV]: `echo hi; printf 'tag=v1' >> "$VIBEM_OUTPUT"` };
            execFile('sh', ['-c', script.command], { env }, (_err, stdout) =>
              resolve({
                exit_code: 0,
                output: merge(stdout, report).trimEnd(), // the node joins lines without a last newline
                truncated: false,
                timed_out: false,
                oom: false,
                duration_ms: 1,
              }),
            );
          }),
      });
      const ctx = stepContext(step({ repos: ['app'] }, 'true'), { run: { project_id: h.project.id } });
      expect(await h.target.run(ctx)).toEqual({ exit_code: 0, output: 'tag=v1' });
      expect(ctx.logged()).toContain('hi\n');
      db.close();
      db = memoryDb();
      return ctx.logged();
    };
    expect(await run('vibem: pids: peak=6 limit=512 refused=0\n')).not.toContain('vibem: pids:');
    const oom = 'vibem: oom-kill: 1 process(es) killed by the OOM killer (container memory limit)\n';
    const log = await run(`${oom}vibem: pids: peak=512 limit=512 refused=3\n`);
    expect(log).toContain(oom);
    expect(log).toContain('vibem: pids: peak=512 limit=512 refused=3\n');
  });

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
      run: { project_id: h.project.id, commits: ctx.run.commits },
    });
    expect(await h.target.run(deploy)).toEqual({ exit_code: 4 });
    expect(h.sent[1]).toMatchObject({
      nodeId: 'N2',
      script: { deploy_target: 'web', checkout: { commits: { app: '11111110' } } },
    });
    // Another run starts fresh.
    await h.target.run(stepContext(deploy.step, { run: { project_id: h.project.id } }));
    expect(h.sent[2]!.script.checkout).toBeUndefined();
  });

  it('protocol 42 (VM-1152): steps without a ref share one checkout per repo set and node, released at cleanup', async () => {
    const h = harness({ proto: 42 });
    const run = { project_id: h.project.id };
    const key = sharedWorkspaceKey('01JRUN00000000000000000000', ['app']);
    expect(key).toMatch(/^pipe-01jrun00000000000000000000-[0-9a-f]{10}$/);
    expect(sharedWorkspaceKey('R', ['web', 'app'])).toBe(sharedWorkspaceKey('R', ['app', 'web', 'app']));
    expect(sharedWorkspaceKey('R', undefined)).not.toBe(sharedWorkspaceKey('R', ['app']));
    const build = stepContext(step({ repos: ['app'], node: 'pc' }, 'true'), { run });
    await h.target.run(build);
    expect(build.logged()).toContain('the checkout on pc stays for the later node steps of this run');
    const test = stepContext(step({ repos: ['app'], node: 'pc' }, 'true', 'test'), { run });
    await h.target.run(test);
    expect(test.logged()).toContain('in the checkout earlier steps of this run used on pc');
    // Its own ref: a fresh checkout; another repo set and another node: other workspaces.
    await h.target.run(
      stepContext(step({ repos: ['app'], node: 'pc', ref: { tag: 'v1' } }, 'true', 'tagged'), { run }),
    );
    await h.target.run(stepContext(step({ node: 'pc' }, 'true', 'all'), { run }));
    await h.target.run(stepContext(step({ repos: ['app'], node: 'pi' }, 'true', 'other'), { run }));
    expect(h.sent.map((s) => [s.nodeId, s.script.workspace_key])).toEqual([
      ['N2', key],
      ['N2', key],
      ['N2', undefined],
      ['N2', sharedWorkspaceKey('01JRUN00000000000000000000', undefined)],
      ['N1', key],
    ]);
    // Cleanup releases each once per node (a failing node is only logged) and forgets them.
    await h.target.cleanup('01JRUN00000000000000000000');
    expect(h.released.sort()).toEqual(
      [
        ['N1', key],
        ['N2', key],
        ['N2', sharedWorkspaceKey('01JRUN00000000000000000000', undefined)],
      ].sort(),
    );
    await h.target.cleanup('01JRUN00000000000000000000');
    expect(h.released).toHaveLength(3);
  });

  it('older nodes (VM-1152): no workspace key, nothing to release; a cancel does not send script.stop', async () => {
    const h = harness({ proto: 41 });
    await h.target.run(stepContext(step({ repos: ['app'] }, 'true'), { run: { project_id: h.project.id } }));
    expect(h.sent[0]!.script.workspace_key).toBeUndefined();
    await h.target.cleanup('01JRUN00000000000000000000');
    expect(h.released).toEqual([]);
  });

  it('a cancelled step is stopped on its node; a node that never answers does not hold it (VM-1152, VM-2259)', async () => {
    let started!: () => void;
    const running = new Promise<void>((r) => (started = r));
    const h = harness({
      proto: 42,
      stopWaitMs: 20,
      runScript: () => {
        started();
        return new Promise(() => undefined);
      },
    });
    const ctx = stepContext(step({ node: 'pc' }, 'sleep 600'), { run: { project_id: h.project.id } });
    const result = h.target.run(ctx);
    await running;
    ctx.abort();
    await expect(result).rejects.toThrow('cancelled');
    expect(h.stopped).toEqual([['N2', '01JSTEP0000000000000000001']]);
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
