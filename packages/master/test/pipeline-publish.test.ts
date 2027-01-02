/**
 * Steps that wait for the owner in the middle of a run (VM-3119, SPEC §17.45.5) through the whole master: the card, the
 * answers, a restart and a closed project meanwhile; and one real publish step from the export to the pushed commit.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PipelineRunDetail } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { startHttpGit, type HttpGitServer } from '../../node/test/http-git.js';
import { buildApp } from '../src/app.js';
import { LocalArtifactStore } from '../src/artifacts/local-store.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import type { PipelineTargetRunner } from '../src/pipelines/targets.js';
import type { NodeTarget } from '../src/pipelines/targets/node.js';
import { SecretVault } from '../src/secrets/index.js';
import { memoryDb } from './db.js';
import { shellTarget, type ShellTarget } from './pipeline-targets.js';
import { listenOnTestPort } from './ports.js';

let db: MasterDatabase;
let app: FastifyInstance;
let dir: string;
let owner: string;
let tokens: TokenService;
let vault: SecretVault;
let shell: ShellTarget;
/** A `publish` step that asks until it was approved `asks` times. */
let asks: number;
let approvals: number;
const holding: PipelineTargetRunner = {
  run: async (ctx) => {
    ctx.log(`try ${approvals}\n`);
    return approvals < asks
      ? { exit_code: 0, hold: { title: `Send ${approvals}?`, context: `the diff ${approvals}`, approve: 'Send it' } }
      : { exit_code: 0, output: 'sha=abc\n' };
  },
  approved: () => void approvals++,
};

async function boot(targets: object = { publish: holding }) {
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master', VIBEM_DATA_DIR: dir }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    vault,
    pipelineTargets: { node: shell, ...targets },
  });
  await app.ready();
}

beforeEach(async () => {
  db = memoryDb();
  dir = mkdtempSync(join(tmpdir(), 'vibem-pipeline-publish-'));
  tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  vault = new SecretVault({ repos: db.repos, key: randomBytes(32) });
  const project = db.repos.projects.create({ slug: 'lib', name: 'Lib' });
  db.repos.repos.create({ project_id: project.id, name: 'public', remote: 'https://git.example.com/a/b.git' } as never);
  shell = shellTarget(dir);
  asks = 1;
  approvals = 0;
  await boot();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await app.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

async function call<T>(method: 'GET' | 'POST', url: string, payload?: object) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json<T>() };
}
const STEP = `{name: send, target: {publish: {to: public, author: {name: Bot, email: bot@example.com}}}, run: 'cp a "$VIBEM_EXPORT_DIR"'}`;
async function start(steps: string, more = ''): Promise<string> {
  const p = await call<object>('POST', '/pipelines', { project: 'lib', yaml: `name: out\n${more}steps:\n${steps}\n` });
  expect(p.status, JSON.stringify(p.body)).toBe(201);
  const r = await call<{ id: string }>('POST', '/pipelines/out/run?project=lib', {});
  expect(r.status, JSON.stringify(r.body)).toBe(202);
  return r.body.id;
}
const run = (id: string) => db.repos.pipelineRuns.get(id)!;
const status = (id: string, want: string) =>
  vi.waitFor(() => expect(run(id).status, run(id).error ?? '').toBe(want), { timeout: 20_000, interval: 20 });
const cards = () => db.repos.inbox.list({ status: 'open' }).filter((i) => i.gate === 'pipeline');
/** The open card of the run; the one before it was answered. */
async function card(title: string) {
  await vi.waitFor(() => expect(cards().map((c) => c.title)).toEqual([title]), { timeout: 20_000, interval: 20 });
  return cards()[0]!;
}
const answer = (id: string, option: string) => call('POST', `/inbox/${id}/answer`, { option });
const statuses = (id: string) => run(id).steps.map((s) => s.status);

it('the run waits without a job, asks again when the step does, and goes on with the later steps', async () => {
  asks = 2;
  const id = await start(
    `  - {name: build, target: {node: {}}, run: 'echo x >> built; echo v=1 >> "$VIBEM_OUTPUT"'}\n  - ${STEP}\n  - {name: after, target: {node: {}}, run: 'echo "$VIBEM_STEP_BUILD_V $VIBEM_STEP_SEND_SHA" > after'}`,
  );
  const first = await card('Send 0?');
  expect(first).toMatchObject({ context: 'the diff 0', options: [{ key: 'approve', label: 'Send it' }, {}] });
  await status(id, 'waiting_approval');
  expect(run(id).job_id).toBeNull();
  expect(statuses(id)).toEqual(['succeeded', 'pending', 'pending']);
  // Only the owner answers it.
  const ctl = tokens.create({ scope: 'controller:global' }).secret;
  const refused = await app.inject({
    method: 'POST',
    url: `/api/v1/inbox/${first.id}/answer`,
    headers: { authorization: `Bearer ${ctl}` },
    payload: { option: 'approve' },
  });
  expect(refused.statusCode).toBe(403);
  expect(approvals).toBe(0);

  await answer(first.id, 'approve');
  await answer((await card('Send 1?')).id, 'approve');
  await status(id, 'succeeded');
  expect(readFileSync(join(dir, 'built'), 'utf8')).toBe('x\n');
  expect(readFileSync(join(dir, 'after'), 'utf8')).toBe('1 abc\n');
  const log = (await call<PipelineRunDetail>('GET', `/pipeline-runs/${id}`)).body.logs!['send']!;
  expect([...log.matchAll(/^try \d/gm)].map((m) => m[0])).toEqual(['try 0', 'try 1', 'try 2']);
  expect(cards()).toEqual([]);
});

it('rejected, cancelled or its project closed: the run ends and nothing goes on', async () => {
  const id = await start(`  - ${STEP}\n  - {name: after, target: {node: {}}, run: 'echo x > after'}`);
  await answer((await card('Send 0?')).id, 'reject');
  await status(id, 'rejected');
  expect(statuses(id)).toEqual(['skipped', 'skipped']);

  const again = async () => (await call<{ id: string }>('POST', '/pipelines/out/run?project=lib', {})).body.id;
  const second = await again();
  await card('Send 0?');
  expect((await call('POST', `/pipeline-runs/${second}/cancel`, {})).status).toBeLessThan(300);
  await status(second, 'cancelled');
  expect(cards()).toEqual([]);

  const third = await again();
  const open = await card('Send 0?');
  db.repos.projects.update(run(third).project_id!, { status: 'archived' });
  await answer(open.id, 'approve');
  await status(third, 'cancelled');
  expect([approvals, shell.calls]).toEqual([0, []]);
});

it('a master restart while it waits: the card stays and approves the run', async () => {
  const id = await start(`  - ${STEP}`);
  const open = await card('Send 0?');
  await status(id, 'waiting_approval');
  await app.close();
  await boot();
  expect(run(id).status).toBe('waiting_approval');
  await answer(open.id, 'approve');
  await status(id, 'succeeded');
});

it('a step that failed with `continue` before the card still fails the run', async () => {
  const id = await start(`  - {name: lint, target: {node: {}}, run: 'exit 3', on_failure: continue}\n  - ${STEP}`);
  await answer((await card('Send 0?')).id, 'approve');
  await status(id, 'failed');
  expect(run(id).error).toContain('step lint failed');
  expect(statuses(id)).toEqual(['failed', 'succeeded']);
});

it('a real publish step: export, scan, card with the diff, push with the repo’s credential', async () => {
  await app.close();
  const bin = join(dir, 'gitleaks');
  writeFileSync(bin, '#!/bin/sh\n[ "$1" = version ] && echo 8.30.1 || echo "[]"\n');
  chmodSync(bin, 0o755);
  vi.stubEnv('VIBEM_GITLEAKS', bin);
  const root = join(dir, 'remote');
  const bare = join(root, 'public.git');
  mkdirSync(root);
  execFileSync('git', ['init', '--quiet', '--bare', '-b', 'main', bare]);
  let server!: HttpGitServer;
  await listenOnTestPort(async (port) => {
    server = await startHttpGit(root, port, { username: 'u', password: 'pw' });
  });
  try {
    const project = db.repos.projects.list()[0]!;
    vault.put({ name: 'GIT', value: 'u:pw', project_ids: [] });
    db.repos.repos.create({
      project_id: project.id,
      name: 'site',
      remote: `${server.url}/public.git`,
      merge_to: 'main',
      credential: 'GIT',
    } as never);
    const store = new LocalArtifactStore(join(dir, 'artifacts'), { maxBytes: 1e8 });
    const checkout = join(dir, 'checkout');
    mkdirSync(join(checkout, 'docs'), { recursive: true });
    writeFileSync(join(checkout, 'docs/index.md'), 'hello\n');
    const runOnNode: NodeTarget['runOnNode'] = async (ctx, _on, extra) => {
      const res = spawnSync('sh', ['-c', extra!.command!.script], {
        cwd: checkout,
        env: { PATH: process.env.PATH, ...extra!.env },
      });
      const put = await store.put({ data: readFileSync(join(checkout, extra!.collect!)) } as never);
      const a = db.repos.artifacts.create({
        project_id: ctx.run.project_id!,
        run_id: null,
        task_ids: [],
        kind: 'build',
        name: 'x',
        mime: 'application/octet-stream',
        size: put.size,
        sha256: put.sha256,
        store_ref: put.storeRef,
        created_by: 'x',
        expires_at: '2099-01-01T00:00:00.000Z',
      } as never);
      return { exit_code: res.status!, file: { artifact_id: a.id } };
    };
    await boot({ node: Object.assign(shell, { runOnNode }) });
    const id = await start(
      `  - {name: send, target: {publish: {to: site, dir: docs, author: {name: Bot, email: bot@example.com}}}}`,
    );
    const open = await card('Publish to site main?');
    expect(open.context).toContain('+hello');
    const link = /\/api\/v1(\/artifacts\/[^/]+\/content)/.exec(open.context)![1]!;
    const diff = await app.inject({ url: `/api/v1${link}`, headers: { authorization: `Bearer ${owner}` } });
    expect(diff.body).toContain('+hello');
    expect(execFileSync('git', ['-C', bare, 'for-each-ref'], { encoding: 'utf8' })).toBe('');
    await answer(open.id, 'approve');
    await status(id, 'succeeded');
    const log = execFileSync('git', ['-C', bare, 'log', '--format=%an %ae', 'main'], { encoding: 'utf8' });
    expect(log).toBe('Bot bot@example.com\n');
    expect(run(id).steps[0]!.outputs).toMatchObject({ branch: 'main', changed: 'true' });
  } finally {
    await server.close();
  }
});

it('the example definition is valid, and a publish step is refused where it cannot work', async () => {
  const yaml = readFileSync(new URL('../../../docs/pipelines/publish.yaml', import.meta.url), 'utf8');
  const add = (text: string) =>
    call<{ error?: { details: { problems: string[] } } }>('POST', '/pipelines', { project: 'lib', yaml: text });
  expect((await add(yaml)).body.error!.details.problems.join()).toContain('the project has no repo public-docs');
  const project = db.repos.projects.list()[0]!;
  db.repos.repos.create({
    project_id: project.id,
    name: 'public-docs',
    remote: 'https://git.example.com/a/c.git',
  } as never);
  const ok = await add(yaml);
  expect(ok.status, JSON.stringify(ok.body)).toBe(201);
  const bad = async (publish: string, rest = '') =>
    (
      await add(
        `name: bad\nsteps:\n  - {name: s, target: {publish: {to: public, author: {name: B, email: b@example.com}${publish}}}${rest}}\n`,
      )
    ).body.error!.details.problems.join();
  expect(await bad('')).toContain('needs run (the export command) or dir');
  expect(await bad(", dir: x, tag: '{{vars.nope}}'")).toContain('nope');
  expect(await bad(", dir: x, message: 'Co-authored-by: X <x@example.com>'")).toContain('co-author');
});
