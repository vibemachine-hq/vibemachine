// The recommended build as a pipeline input (VM-3142, SPEC §17.45.11) over the real node channel: the node streams the
// file from the master's artifact store, checks it and hands its path to the step; the installation shows at the build.
import { createHash } from 'node:crypto';
import type { Artifact, Build, Pipeline, PipelineRun, PipelineRunDetail, Task } from '@vibem/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { createWorld, until, type World } from './scenarios/world.js';

let world: World | undefined;
afterEach(async () => {
  await world?.close();
  world = undefined;
});

describe('pipeline input builds on a node (VM-3142)', () => {
  it('a step reads the file and version; the install shows at the build', { timeout: 120_000 }, async () => {
    world = await createWorld({ providers: ['claude'] });
    const w = world;
    // Several chunks of the channel.
    const content = Buffer.from('build line\n'.repeat(100_000));
    const sha256 = createHash('sha256').update(content).digest('hex');
    const task: Task = await w.addTask('Release');
    const files = await w.api<{ items: Artifact[] }>('POST', `/tasks/${task.key}/attachments`, {
      attachments: [{ name: 'app.txt', mime: 'text/plain', data: content.toString('base64') }],
    });
    expect(files.status, JSON.stringify(files.body)).toBe(201);
    const build = await w.api<Build>('POST', '/builds', {
      project: 'demo',
      package: 'app',
      channel: 'stable',
      artifact_id: files.body.items[0]!.id,
      build_version: '1.4.2',
      recommended: true,
    });
    expect(build.status, JSON.stringify(build.body)).toBe(201);
    const pipeline = await w.api<Pipeline>('POST', '/pipelines', {
      project: 'demo',
      yaml: `name: deploy
builds: [{name: app, package: app, channel: stable}]
steps:
  - name: install
    target: {node: {}}
    run: 'echo "version $VIBEM_BUILD_APP_VERSION"; sha256sum < "$VIBEM_BUILD_APP_FILE"; git status --porcelain'
  - name: check
    target: {node: {}}
    run: 'wc -c < "$VIBEM_BUILD_APP_FILE"'
    record_installs: [{build: app, kind: server, target: web-1}]
`,
    });
    expect(pipeline.status, JSON.stringify(pipeline.body)).toBe(201);
    const started = await w.api<PipelineRun>('POST', `/pipelines/${pipeline.body.id}/run`, {});
    expect(started.status, JSON.stringify(started.body)).toBe(202);
    await until(
      () => ['succeeded', 'failed'].includes(w.db.repos.pipelineRuns.get(started.body.id)?.status ?? ''),
      60_000,
      'the pipeline run to end',
    );
    const run = (await w.api<PipelineRunDetail>('GET', `/pipeline-runs/${started.body.id}`)).body;
    expect(run.status, JSON.stringify([run.error, run.steps, run.logs])).toBe('succeeded');
    expect(run.logs.install).toContain('version 1.4.2');
    expect(run.logs.install).toContain(sha256);
    expect(run.logs.check).toContain(String(content.length));
    const shown = (await w.api<Build>('GET', `/builds/${build.body.id}`)).body;
    expect(shown.installs).toEqual([
      expect.objectContaining({ kind: 'server', target: 'web-1', current: true, pipeline_run_id: run.id }),
    ]);
  });

  it(
    'a file a step built becomes a build, which a later run gets as input (VM-3148)',
    { timeout: 120_000 },
    async () => {
      world = await createWorld({ providers: ['claude'] });
      const w = world;
      const runOf = async (yaml: string) => {
        const p = await w.api<Pipeline>('POST', '/pipelines', { project: 'demo', yaml });
        expect(p.status, JSON.stringify(p.body)).toBe(201);
        const started = await w.api<PipelineRun>('POST', `/pipelines/${p.body.id}/run`, {});
        expect(started.status, JSON.stringify(started.body)).toBe(202);
        await until(
          () => ['succeeded', 'failed'].includes(w.db.repos.pipelineRuns.get(started.body.id)?.status ?? ''),
          60_000,
          'the pipeline run to end',
        );
        return (await w.api<PipelineRunDetail>('GET', `/pipeline-runs/${started.body.id}`)).body;
      };
      const made = await runOf(`name: build
steps:
  - name: build
    target: {node: {}}
    run: 'mkdir -p dist && seq 1 300000 > dist/app-2.0.txt && echo version=2.0 >> "$VIBEM_OUTPUT"'
    record_build:
      package: app
      file: dist/app-*.txt
      version: '{{steps.build.outputs.version}}'
      channel: stable
      recommended: true
  - name: nothing
    target: {node: {}}
    run: 'true'
    record_build: {package: other, file: dist/*.zip}
`);
      expect(made.status, JSON.stringify([made.error, made.steps, made.logs])).toBe('succeeded');
      expect(made.steps.map((s) => s.error)).toEqual([null, 'build of other not recorded: no file matches dist/*.zip']);
      const content = Array.from({ length: 300_000 }, (_, i) => `${i + 1}\n`).join('');
      const sha256 = createHash('sha256').update(content).digest('hex');
      const { items } = (await w.api<{ items: Build[] }>('GET', '/builds?project=demo')).body;
      expect(items).toEqual([
        expect.objectContaining({
          package: 'app',
          build_version: '2.0',
          pipeline_run_id: made.id,
          file: { name: 'app-2.0.txt', size: content.length, sha256 },
        }),
      ]);
      const used = await runOf(`name: deploy
builds: [{name: app, package: app, channel: stable}]
steps: [{name: check, target: {node: {}}, run: 'sha256sum < "$VIBEM_BUILD_APP_FILE"'}]
`);
      expect(used.status, JSON.stringify([used.error, used.logs])).toBe('succeeded');
      expect(used.logs.check).toContain(sha256);
    },
  );
});
