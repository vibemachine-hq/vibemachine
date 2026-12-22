/**
 * VM-2222: the docker, kubernetes and portainer targets keep a run's rollback point (the image, revision or stack file
 * the deploy replaced) only in the memory of the master process. A run that a restart interrupts in a
 * `resume_after_restart` check goes on afterwards (VM-1025), but when the check then fails its rollback steps run
 * without the previous image: nothing is put back (kubernetes and portainer deploy the new files again).
 * Expected: SPEC §17.45.2 "so rollback redeploys the previous one" and §17.45.5 "continues on the restarted master with
 * the earlier steps' results".
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Node, NodeScriptRunMessage, ScriptRunResult } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { NodeScripts } from '../../../../packages/master/src/pipelines/node-scripts.js';
import { DockerTarget } from '../../../../packages/master/src/pipelines/targets/docker.js';
import { NodeTarget } from '../../../../packages/master/src/pipelines/targets/node.js';
import { SecretVault } from '../../../../packages/master/src/secrets/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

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
});
