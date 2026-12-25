/**
 * What a run's deploy steps replaced is kept with the run (VM-2264, SPEC §17.45.2): a run that goes on after a master
 * restart (VM-1025) and a rerun from a later step roll back to it, and a kubernetes or portainer rollback step that does
 * not know it fails instead of deploying the new version again.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Node, NodeScriptRunMessage, PipelineStep, ScriptRunResult } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { NodeScripts } from './node-scripts.js';
import { DockerTarget } from './targets/docker.js';
import { KubernetesTarget } from './targets/kubernetes.js';
import { NodeTarget } from './targets/node.js';
import { PortainerTarget } from './targets/portainer.js';
import { SecretVault } from '../secrets/index.js';
import { memoryDb } from '../../test/db.js';
import { stepContext } from '../../test/pipeline-step-context.js';
import { ReplacedVersions } from './replaced.js';

let db: MasterDatabase;
let app: FastifyInstance | undefined;
let owner: string;
let tokens: TokenService;
let vault: SecretVault;
let dir: string;
let state: string;

/** A node that runs a script with sh and answers with its output when it ends (or is stopped). */
function nodeScripts(): NodeScripts {
  const stops = new Map<string, () => void>();
  const scripts: NodeScripts = new NodeScripts({
    repos: db.repos,
    nodes: {
      connectedNodes: () => [{ id: 'N1', name: 'pi', status: 'ready' } as Node],
      protocolOf: () => 42,
      stopScript: (_node, id) => {
        stops.get(id)?.();
        return Promise.resolve(stops.has(id));
      },
      runScript: (_nodeId: string, script: NodeScriptRunMessage['script']) => {
        const env = scripts.sessionEnv(script.id);
        return new Promise<ScriptRunResult>((resolve) => {
          let output = '';
          let stopped = false;
          const child = spawn('sh', ['-c', script.command], {
            env: { PATH: `${dir}:${process.env.PATH}`, HOME: dir, ...env },
            cwd: dir,
            detached: true,
          });
          stops.set(script.id, () => {
            stopped = true;
            try {
              process.kill(-child.pid!, 'SIGKILL');
            } catch {
              // gone
            }
          });
          child.stdout.on('data', (b: Buffer) => (output += b.toString()));
          child.stderr.on('data', (b: Buffer) => (output += b.toString()));
          child.on('close', (code) =>
            resolve({
              ...(stopped ? { stopped: true } : {}),
              exit_code: code ?? 137,
              output,
              truncated: false,
              timed_out: false,
              oom: false,
              duration_ms: 1,
              commits: { app: 'abcdef1234' },
            } as ScriptRunResult),
          );
        });
      },
    },
  });
  return scripts;
}

/** A master on the same database, as after a restart. */
async function boot(): Promise<FastifyInstance> {
  const node = new NodeTarget({ scripts: nodeScripts() });
  const a = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    vault,
    pipelineTargets: { docker: new DockerTarget({ node, pins: { get: () => null, pin: () => undefined } }) },
  });
  await a.ready();
  return a;
}

beforeEach(async () => {
  db = memoryDb();
  dir = mkdtempSync(join(tmpdir(), 'vibem-pipe-restart-'));
  state = join(dir, 'state');
  writeFileSync(state, 'web=app:v1\n');
  // `docker ps` lists the state, `docker deploy <name> <image>` replaces a container.
  writeFileSync(
    join(dir, 'docker'),
    `#!/bin/sh
case "$1" in
  ps) cat '${state}';;
  deploy) [ -n "$3" ] || { echo "no image for $2"; exit 1; }
    grep -v "^$2=" '${state}' > '${state}.n'; echo "$2=$3" >> '${state}.n'; mv '${state}.n' '${state}';;
esac
`,
  );
  chmodSync(join(dir, 'docker'), 0o755);
  const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  db.repos.repos.create({
    provider_access: true,
    project_id: project.id,
    name: 'app',
    role: 'workspace',
    remote: 'http://git:3000/vibem/shop-app.git',
  } as never);
  tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  vault = new SecretVault({ repos: db.repos, key: randomBytes(32) });
  for (const name of ['CA', 'CERT', 'KEY']) vault.put({ name, value: `${name}-pem-text`, project_ids: [project.id] });
  app = await boot();
});
afterEach(async () => {
  await app?.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const call = async (method: string, url: string, payload?: object) => {
  const res = await app!.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as Record<string, unknown> };
};
async function until<T>(probe: () => T | undefined, what: string): Promise<T> {
  for (const end = Date.now() + 20_000; Date.now() < end; await new Promise((r) => setTimeout(r, 25))) {
    const v = probe();
    if (v !== undefined) return v;
  }
  throw new Error(`timed out waiting for ${what}`);
}

const TARGET = '{docker: {url: "tcp://192.0.2.20:2376", ca_secret: CA, cert_secret: CERT, key_secret: KEY}}';
/** Deploys v2, waits for the health check's verdict (the file `verdict`), which is bad. */
const YAML = `
name: deploy-web
triggers: [{type: manual}]
steps:
  - {name: deploy, target: ${TARGET}, run: 'docker deploy web app:v2'}
  - name: healthy
    target: ${TARGET}
    run: 'echo checking > ${'$'}HOME/checking; while [ ! -f ${'$'}HOME/verdict ]; do sleep 0.05; done; exit 1'
    resume_after_restart: true
    on_failure: rollback
rollback_steps:
  - {name: restore, target: ${TARGET}, run: 'docker deploy web "$VIBEM_PREVIOUS_IMAGE_WEB"'}
`;

describe('a deploy whose health check fails', () => {
  it.each([
    ['control: without a restart', false],
    ['after a master restart during the check', true],
  ])('is rolled back to the image before it: %s', async (_name, restart) => {
    const p = await call('POST', '/pipelines', { project: 'shop', yaml: YAML });
    expect(p.status, JSON.stringify(p.body)).toBe(201);
    const id = (await call('POST', '/pipelines/deploy-web/run?project=shop', {})).body.id as string;
    await until(() => (existsSync(join(dir, 'checking')) ? true : undefined), 'the check to start');
    expect(readFileSync(state, 'utf8')).toBe('web=app:v2\n');
    if (restart) {
      await app!.close(); // the graceful shutdown of an update
      app = undefined;
      expect(db.repos.pipelineRuns.get(id)!.status).toBe('queued');
      app = await boot();
    }
    writeFileSync(join(dir, 'verdict'), 'bad');
    const run = await until(() => {
      const r = db.repos.pipelineRuns.get(id)!;
      return r.ended_at ? r : undefined;
    }, 'the run to end');
    expect(run.steps.slice(0, 2).map((s) => [s.name, s.status])).toEqual([
      ['deploy', 'succeeded'],
      ['healthy', 'failed'],
    ]);
    expect(readFileSync(state, 'utf8')).toBe('web=app:v1\n');
    expect(run.steps[2]).toMatchObject({ name: 'restore', status: 'succeeded' });
  });

  const ended = (id: string) =>
    until(() => {
      const r = db.repos.pipelineRuns.get(id)!;
      return r.ended_at ? r : undefined;
    }, `run ${id} to end`);

  it('a rerun from the check still knows the image before it, unless another run came between', async () => {
    writeFileSync(join(dir, 'verdict'), 'bad');
    expect((await call('POST', '/pipelines', { project: 'shop', yaml: YAML })).status).toBe(201);
    const start = async (url: string, body: object) => ended((await call('POST', url, body)).body.id as string);
    const first = await start('/pipelines/deploy-web/run?project=shop', {});
    expect(readFileSync(state, 'utf8')).toBe('web=app:v1\n');
    const rerun = await start(`/pipeline-runs/${first.id}/rerun`, { from_step: 'healthy' });
    expect(rerun.steps[2]).toMatchObject({ name: 'restore', status: 'succeeded' });
    // A rerun of the rerun is in the same chain.
    const again = await start(`/pipeline-runs/${rerun.id}/rerun`, { from_step: 'healthy' });
    expect(again.steps[2]).toMatchObject({ name: 'restore', status: 'succeeded' });

    writeFileSync(state, 'web=app:v5\n');
    await start('/pipelines/deploy-web/run?project=shop', {});
    expect(readFileSync(state, 'utf8')).toBe('web=app:v5\n');
    const late = await start(`/pipeline-runs/${first.id}/rerun`, { from_step: 'healthy' });
    expect(late.steps[2]).toMatchObject({ name: 'restore', status: 'failed' });
    expect(readFileSync(state, 'utf8')).toBe('web=app:v5\n');
  });
});

describe('the record of a run', () => {
  const newRun = () =>
    db.repos.pipelineRuns.create({
      pipeline_id: 'P',
      pipeline_name: 'deploy',
      pipeline_version: 1,
      project_id: null,
      trigger: { type: 'manual', event_seq: null, ref: null, sha: null, data: {} },
      vars: {},
      status: 'running',
      steps: [],
      rerun_of: null,
      from_step: null,
      created_by: 'owner',
    });

  it('keeps the first version, tells empty from unknown and is sealed', () => {
    const { id } = newRun();
    const kept = new ReplacedVersions(db.repos.pipelineRuns, vault.pipelineReplaced).of(id);
    expect(kept.get('stack')).toBeUndefined();
    kept.keep('stack', []);
    expect(kept.get('stack')).toEqual(new Map());
    kept.keep('stack', [['web', 'PASSWORD=x']]);
    kept.keep('stack', [['web', 'later']]);
    // Another process with the same master key reads it, one with another key does not know it.
    const read = new ReplacedVersions(db.repos.pipelineRuns, vault.pipelineReplaced).of(id);
    expect(read.get('stack')).toEqual(new Map([['web', 'PASSWORD=x']]));
    expect(new ReplacedVersions(db.repos.pipelineRuns).of(id).get('stack')).toBeUndefined();
    expect(JSON.stringify(db.repos.pipelineRuns.replaced(id))).not.toContain('PASSWORD');
  });

  const integration = (provider: string) => () => ({
    provider,
    url: 'http://192.0.2.9',
    enabled: true,
    settings: {},
    secret: 'TOKEN',
    extra: { ca: 'CA' },
  });
  const cases = [
    {
      kind: 'portainer',
      target: { portainer: { integration: 'i', endpoint: 1, stack: 'web' } },
      other: { portainer: { integration: 'i', endpoint: 1, stack: 'api' } },
      line: 'previous_stack_b64=djE=',
      env: ['VIBEM_PORTAINER_RESTORE', 'djE='],
    },
    {
      kind: 'kubernetes',
      target: { kubernetes: { integration: 'i', namespace: 'shop', manifests: ['k8s/'] } },
      other: { kubernetes: { integration: 'i', namespace: 'shop', helm: { chart: './c', release: 'api' } } },
      line: 'previous_state=deployment.apps/web=3',
      env: ['VIBEM_K8S_RESTORE', 'deployment.apps/web=3'],
    },
  ] as const;

  it.each(cases)('$kind: a restarted master restores it; without a record the rollback fails', async (c) => {
    const seen: Record<string, string>[] = [];
    // A new target object each time, as after a restart.
    const target = () => {
      const node = {
        runOnNode: (_ctx: unknown, _t: object, extra: { env?: Record<string, string> } = {}) => {
          seen.push(extra.env ?? {});
          return Promise.resolve({ exit_code: 0, output: `${c.line}\n` });
        },
      };
      const opts = { node, integration: integration(c.kind) };
      return c.kind === 'portainer' ? new PortainerTarget(opts) : new KubernetesTarget(opts);
    };
    const ctxOf = (runId: string, phase: 'main' | 'rollback', deploy: object = c.target) => {
      const deployStep = { name: 'deploy', target: deploy } as unknown as PipelineStep;
      const ctx = stepContext({ name: 'restore', target: c.target } as unknown as PipelineStep, {
        secrets: { TOKEN: 'fake-token', CA: 'pem' }, // secret-scan: allow (fake)
        run: { id: runId, steps: [{ name: 'deploy', phase: 'main', status: 'succeeded', exit_code: 0 }] as never },
      });
      ctx.pipeline.steps = [deployStep];
      return { ...ctx, phase, replaced: new ReplacedVersions(db.repos.pipelineRuns, vault.pipelineReplaced).of(runId) };
    };
    const run = newRun();
    await target().run(ctxOf(run.id, 'main'));
    await target().run(ctxOf(run.id, 'rollback'));
    expect(seen[1]![c.env[0]]).toBe(c.env[1]);

    const unknown = newRun();
    await expect(target().run(ctxOf(unknown.id, 'rollback'))).rejects.toThrow(/not known, nothing was rolled back/);
    expect(seen).toHaveLength(2);
    // Nothing on this target was deployed by the run: the rollback step deploys its own files, as documented.
    await target().run(ctxOf(unknown.id, 'rollback', c.other));
    expect(seen[2]).not.toHaveProperty(c.env[0]);
  });
});
