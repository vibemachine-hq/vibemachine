/**
 * A docker step that reaches its timeout keeps its rollback point and its output (VM-2259, after VM-1286), with
 * executor, node target and NodeScripts together. The executor's timer starts before the checkout, the node's after it,
 * so the executor stops the step first: the output the node sends after `script.stop`, with the `images_before` record
 * in it, still counts (SPEC §17.45.2 "Timeouts").
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Node, NodeScriptRunMessage, PipelineRun, ScriptRunResult } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { NodeScripts } from '../src/pipelines/node-scripts.js';
import { DockerTarget } from '../src/pipelines/targets/docker.js';
import { NodeTarget } from '../src/pipelines/targets/node.js';
import { SecretVault } from '../src/secrets/index.js';
import { memoryDb } from './db.js';

/** A step minute in this test (the executor's timer and the fake node's `timeout_s` are scaled alike). */
const MINUTE_MS = 1500;
/** What the node needs before the container (and its timer) starts: the checkout. */
const CHECKOUT_MS = 100;

let db: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let dir: string;
let state: string;

/**
 * The node's `script.run` as `packages/node/src/runs.ts` `script()` does it: the checkout first, then the container and
 * its own timer; `script.stop` (or that timer) stops the container and the result comes with the output so far.
 */
function fakeNode() {
  const stops = new Map<string, () => void>();
  const results: ScriptRunResult[] = [];
  const scripts: NodeScripts = new NodeScripts({
    repos: db.repos,
    nodes: {
      connectedNodes: () => [{ id: 'N1', name: 'pi', status: 'ready' } as Node],
      protocolOf: () => 42,
      stopScript: (_node, id) => {
        stops.get(id)?.();
        return Promise.resolve(stops.has(id));
      },
      runScript: async (_nodeId: string, script: NodeScriptRunMessage['script']) => {
        const env = scripts.sessionEnv(script.id);
        await new Promise((r) => setTimeout(r, CHECKOUT_MS));
        return new Promise<ScriptRunResult>((resolve) => {
          let output = '';
          let stopped = false;
          let timedOut = false;
          const child = spawn('sh', ['-c', script.command], {
            env: { PATH: `${dir}:${process.env.PATH}`, HOME: dir, ...env },
            cwd: dir,
            detached: true,
          });
          const kill = () => {
            try {
              process.kill(-child.pid!, 'SIGKILL');
            } catch {
              // gone
            }
          };
          stops.set(script.id, () => {
            stopped = true;
            kill();
          });
          const timer = setTimeout(
            () => {
              timedOut = true;
              kill();
            },
            (script.timeout_s / 60) * MINUTE_MS,
          );
          child.stdout.on('data', (b: Buffer) => (output += b.toString()));
          child.stderr.on('data', (b: Buffer) => (output += b.toString()));
          child.on('close', (code) => {
            clearTimeout(timer);
            const res: ScriptRunResult = {
              ...(stopped ? { stopped: true } : {}),
              exit_code: code ?? 137,
              output,
              truncated: false,
              timed_out: timedOut,
              oom: false,
              duration_ms: 1,
              commits: { app: 'abcdef1234' },
            } as ScriptRunResult;
            results.push(res);
            resolve(res);
          });
        });
      },
    },
  });
  return { scripts, results };
}

let node: ReturnType<typeof fakeNode>;

beforeEach(async () => {
  db = memoryDb();
  dir = mkdtempSync(join(tmpdir(), 'vibem-pipe-timeout-'));
  state = join(dir, 'state');
  writeFileSync(state, 'web=app:v1\n');
  // `docker ps` lists the state, `docker deploy <name> <image>` replaces a container.
  writeFileSync(
    join(dir, 'docker'),
    `#!/bin/sh
case "$1" in
  ps) cat '${state}';;
  deploy) grep -v "^$2=" '${state}' > '${state}.n'; echo "$2=$3" >> '${state}.n'; mv '${state}.n' '${state}';;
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
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  const vault = new SecretVault({ repos: db.repos, key: randomBytes(32) });
  for (const name of ['CA', 'CERT', 'KEY']) vault.put({ name, value: `${name}-pem-text`, project_ids: [project.id] });
  node = fakeNode();
  const nodeTarget = new NodeTarget({ scripts: node.scripts });
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    vault,
    pipelineTargets: {
      docker: new DockerTarget({ node: nodeTarget, pins: { get: () => null, pin: () => undefined } }),
    },
    pipelineTiming: { minuteMs: MINUTE_MS },
  });
  await app.ready();
});
afterEach(async () => {
  await app.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const call = async (method: string, url: string, payload?: object) => {
  const res = await app.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as Record<string, unknown> };
};

const TARGET = '{docker: {url: "tcp://192.0.2.20:2376", ca_secret: CA, cert_secret: CERT, key_secret: KEY}}';
const definition = (after: string) => `
name: deploy-web
triggers: [{type: manual}]
steps:
  - name: deploy
    target: ${TARGET}
    run: 'docker deploy web app:v2; echo "waiting for container $((40 + 2))"; ${after}'
    timeout_minutes: 1
    on_failure: rollback
rollback_steps:
  - name: restore
    target: ${TARGET}
    run: 'docker deploy web "$VIBEM_PREVIOUS_IMAGE_WEB"'
`;

async function deploy(
  after: string,
  during?: (runId: string) => Promise<void>,
): Promise<PipelineRun & { logs: Record<string, string> }> {
  const p = await call('POST', '/pipelines', { project: 'shop', yaml: definition(after) });
  expect(p.status, JSON.stringify(p.body)).toBe(201);
  const started = await call('POST', '/pipelines/deploy-web/run?project=shop', {});
  const id = started.body.id as string;
  await during?.(id);
  for (const until = Date.now() + 20_000; Date.now() < until;) {
    if (db.repos.pipelineRuns.get(id)!.ended_at) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  return (await call('GET', `/pipeline-runs/${id}`)).body as unknown as PipelineRun & { logs: Record<string, string> };
}

describe('a docker step that hits its timeout (executor, node target and NodeScripts together)', () => {
  it('control: a deploy that fails on its own is rolled back to the image before it and its output is logged', async () => {
    const run = await deploy('exit 1');
    expect(run.logs.deploy).toContain('waiting for container 42');
    expect(run.steps.map((s) => [s.name, s.status])).toEqual([
      ['deploy', 'failed'],
      ['restore', 'succeeded'],
    ]);
    expect(readFileSync(state, 'utf8')).toBe('web=app:v1\n');
  });

  it('a deploy that hangs until its timeout is rolled back to the image before it', async () => {
    const run = await deploy('sleep 60');
    expect(run.steps[0]).toMatchObject({ status: 'failed', error: 'timed out after 1 min' });
    // The node sent the record line with the output of the stopped step.
    expect(node.results[0]!.output).toMatch(/images_before=web=app:v1/);
    expect(readFileSync(state, 'utf8')).toBe('web=app:v1\n');
  });

  it('the log of a step that timed out shows what the step printed', async () => {
    const run = await deploy('sleep 60');
    // Not the command's own text (`$((40 + 2))`): what the container printed.
    expect(run.logs.deploy).toContain('waiting for container 42');
    // The record line itself stays out of it.
    expect(run.logs.deploy).not.toContain('images_before');
  });

  it('a cancelled step keeps its output', async () => {
    const run = await deploy('sleep 60', async (id) => {
      await new Promise((r) => setTimeout(r, CHECKOUT_MS + 300));
      expect((await call('POST', `/pipeline-runs/${id}/cancel`)).status).toBe(200);
    });
    expect(run.status).toBe('cancelled');
    expect(run.logs.deploy).toContain('waiting for container 42');
  });
});
