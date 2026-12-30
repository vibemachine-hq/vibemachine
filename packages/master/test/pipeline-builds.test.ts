// Builds in pipelines (SPEC §17.45.11, task VM-3142): the recommended build of a package as input, fixed when the run is
// created; builds and installations recorded by steps; the file on its way to a node.
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Build, PipelineRunDetail, Project } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { buildFiles } from '../src/pipelines/targets/node.js';
import { memoryDb } from './db.js';
import { shellTarget } from './pipeline-targets.js';

const DIGEST = `sha256:${'a'.repeat(64)}`;
let db: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let dir: string;
let project: Project;
let n = 0;

beforeAll(async () => {
  db = memoryDb();
  dir = mkdtempSync(join(tmpdir(), 'vibem-pipeline-builds-'));
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  const target = shellTarget(dir);
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master', VIBEM_DATA_DIR: dir }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    pipelineTargets: { node: target, ssh: target },
  });
  await app.ready();
});
afterAll(async () => {
  await app.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  project = db.repos.projects.create({ slug: `shop-${++n}`, name: 'Shop' });
});

async function call<T>(method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json<T>() };
}
const record = async (body: object) => {
  const r = await call<Build>('POST', '/builds', {
    project: project.slug,
    package: 'com.example.app',
    channel: 'stable',
    ...body,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
};
const artifact = () =>
  db.repos.artifacts.create({
    project_id: project.id,
    run_id: null,
    task_ids: [],
    kind: 'build',
    name: 'größe app.apk',
    mime: 'application/zip',
    size: 7,
    sha256: 'b'.repeat(64),
    store_ref: `2026-12/${randomUUID()}`,
    created_by: 'owner',
    expires_at: '2099-01-01T00:00:00.000Z',
  });
const add = (yaml: string) =>
  call<{ message?: string; error?: unknown }>('POST', '/pipelines', { project: project.slug, yaml });
async function ended(id: string): Promise<PipelineRunDetail> {
  await expect
    .poll(async () => (await call<PipelineRunDetail>('GET', `/pipeline-runs/${id}`)).body.status, { timeout: 15_000 })
    .toMatch(/succeeded|failed/);
  return (await call<PipelineRunDetail>('GET', `/pipeline-runs/${id}`)).body;
}
const run = async () => {
  const r = await call<{ id: string }>('POST', `/pipelines/deploy/run?project=${project.slug}`, {});
  expect(r.status, JSON.stringify(r.body)).toBe(202);
  return ended(r.body.id);
};
const INPUT = 'builds: [{name: my-app, package: com.example.app, channel: stable}]';

describe('builds in pipelines (VM-3142)', () => {
  it('gives steps the recommended build, records the installation at it, and keeps the build for a rerun', async () => {
    const file = artifact();
    const one = await record({ artifact_id: file.id, build_version: '1.4.2', commit: 'abcdef1', recommended: true });
    expect(
      (
        await add(`
name: deploy
${INPUT}
steps:
  - name: install
    target: {node: {}}
    run: echo "got $VIBEM_BUILD_MY_APP_VERSION $VIBEM_BUILD_MY_APP_COMMIT $VIBEM_BUILD_MY_APP_SHA256"
    record_installs: [{build: my-app, kind: server, target: web-1, note: "{{builds.my-app.version}}"}]
`)
      ).status,
    ).toBe(201);
    const first = await run();
    expect(first.status, first.error ?? '').toBe('succeeded');
    expect(first.logs.install).toContain(`got 1.4.2 abcdef1 ${'b'.repeat(64)}`);
    // What a node step's container gets: the file under a plain name.
    expect(buildFiles(first)).toEqual([
      {
        env: 'VIBEM_BUILD_MY_APP_FILE',
        name: expect.stringMatching(/^[A-Za-z0-9 ._-]+\.apk$/) as string,
        artifact_id: file.id,
        size: 7,
        sha256: 'b'.repeat(64),
      },
    ]);
    const shown = (await call<Build>('GET', `/builds/${one.id}`)).body;
    expect(shown.installs).toEqual([
      expect.objectContaining({
        kind: 'server',
        target: 'web-1',
        note: '1.4.2',
        current: true,
        pipeline_run_id: first.id,
      }),
    ]);

    await record({ image: { ref: 'registry.example.com/app:2', digest: DIGEST }, recommended: true });
    const again = await call<{ id: string }>('POST', `/pipeline-runs/${first.id}/rerun`, { from_step: 'install' });
    expect((await ended(again.body.id)).builds).toEqual(first.builds);
    expect((await run()).builds?.[0]?.build).toMatchObject({ number: 2, image: { digest: DIGEST } });
  });

  it('records a build a step made and its installation by a later step', async () => {
    const res = await add(`
name: deploy
steps:
  - name: build
    target: {node: {}}
    run: printf 'digest=${DIGEST}\\nversion=2.0\\n' >> "$VIBEM_OUTPUT"
    record_build:
      package: web
      image: registry.example.com/web:2.0
      digest: "{{steps.build.outputs.digest}}"
      version: "{{steps.build.outputs.version}}"
      recommended: true
  - name: deploy
    target: {node: {}}
    run: "true"
    record_installs: [{package: web, kind: deploy_target, target: web}]
`);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const r = await run();
    expect(r.steps.map((s) => s.error)).toEqual([null, null]);
    const { items } = (await call<{ items: Build[] }>('GET', `/builds?project=${project.slug}`)).body;
    expect(items).toEqual([
      expect.objectContaining({
        package: 'web',
        build_version: '2.0',
        recommended: true,
        pipeline_run_id: r.id,
        image: { ref: 'registry.example.com/web:2.0', digest: DIGEST },
        installs: [expect.objectContaining({ target: 'web', pipeline_run_id: r.id })],
      }),
    ]);
  });

  it('a record that fails is said at the step, which stays succeeded', async () => {
    await add(`
name: deploy
steps:
  - name: build
    target: {node: {}}
    run: "true"
    record_build: {package: web, image: "{{steps.build.outputs.image}}"}
`);
    const r = await run();
    expect(r.status).toBe('succeeded');
    expect(r.steps[0]).toMatchObject({ status: 'succeeded', error: expect.stringContaining('not recorded') as string });
  });

  it('fails before the first step without a recommended build or without its file', async () => {
    await add(`name: deploy\n${INPUT}\nsteps: [{name: install, target: {node: {}}, run: "true"}]`);
    const none = await run();
    expect(none).toMatchObject({ status: 'failed', steps: [{ status: 'skipped' }] });
    expect(none.error).toContain('no recommended build of com.example.app in channel stable');
    const file = artifact();
    await record({ artifact_id: file.id, recommended: true });
    db.repos.artifacts.delete(file.id);
    expect((await run()).error).toContain('was removed');
  });

  it('takes a file only from the checkout of a node or docker step (VM-3148)', async () => {
    const step = (target: string, record: string) =>
      add(
        `{name: deploy, steps: [{name: a, target: ${target}, run: "true", record_build: {package: web, ${record}}}]}`,
      );
    for (const [record, why] of [
      ['file: /etc/passwd', 'inside the checkout'],
      ['file: dist/../../x', 'inside the checkout'],
      ['file: "*/app.zip"', 'inside the checkout'],
      ['file: "{{vars.x}}"', 'no placeholders'],
      ['file: a.zip, image: "registry.example.com/a:1"', 'exactly one of'],
    ]) {
      const res = await step('{node: {}}', record!);
      expect(res.status, record).toBe(400);
      expect(JSON.stringify(res.body)).toContain(why);
    }
    const ssh = await step('{ssh: {host: 192.0.2.10, user: deploy, key_secret: K}}', 'file: a.zip');
    expect(JSON.stringify(ssh.body)).toContain('only node and docker steps');
    expect((await step('{node: {}}', 'file: "dist/app-*.zip"')).status).toBe(201);
    // This master's fake target stores nothing: said at the step.
    expect((await run()).steps[0]).toMatchObject({
      status: 'succeeded',
      error: 'build of web not recorded: the step stored no file',
    });
  });

  it('refuses names that lead nowhere', async () => {
    const res = await add(`
name: deploy
${INPUT}
steps:
  - name: a
    target: {http: {url: "https://example.com/{{builds.other.version}}/{{builds.my-app.size}}"}}
    record_installs:
      - {build: nope, kind: server, target: web-1}
      - {package: web, kind: node, target: no-such-node}
`);
    expect(res.status).toBe(400);
    const text = JSON.stringify(res.body);
    for (const part of [
      "names none of the pipeline's builds",
      'is not builds.<name>',
      "nope is none of the pipeline's builds",
      'records a build of web',
      'node no-such-node not found',
    ]) {
      expect(text).toContain(part);
    }
  });
});
