// The per-run artifact cap under parallel uploads (VM-1294, from the VM-1223 bug hunt): overlapping uploads of one run
// must not each see the same remaining quota, with or without a declared length.
import type { Run } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { ArtifactService } from './service.js';

let mdb: MasterDatabase;
beforeEach(() => {
  mdb = memoryDb();
});
afterEach(() => mdb.close());

/** A store whose put takes a while (streaming a request body to disk); it honours maxBytes like the real one. */
function slowStore() {
  let n = 0;
  const deleted: string[] = [];
  const store = {
    name: 'slow',
    capabilities: { maxBytes: 1_000_000 },
    async put(input: { maxBytes: number; data: AsyncIterable<Uint8Array> }) {
      let size = 0;
      for await (const c of input.data) size += c.length;
      await new Promise((r) => setTimeout(r, 20));
      if (size > input.maxBytes) throw new Error('too large');
      return { storeRef: `ref-${++n}`, size, sha256: 'x' };
    },
    async get() {
      return null;
    },
    async delete(ref: string) {
      deleted.push(ref);
      return true;
    },
  };
  return { store, deleted };
}

function setup() {
  const p = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  const run = mdb.repos.runs.create({
    project_id: p.id,
    mode: 'dev',
    provider: 'claude',
    model: 'claude-sonnet-5-5',
    effort: 'low',
  } as never) as Run;
  const { store, deleted } = slowStore();
  const service = new ArtifactService({ repos: mdb.repos, store: store as never, runMaxBytes: 1000 });
  const upload = (name: string, declared: boolean, size = 800) =>
    service.upload({
      runId: run.id,
      name,
      kind: 'other' as never,
      mime: 'text/plain',
      tasks: [],
      data: (async function* () {
        yield new Uint8Array(size);
      })(),
      ...(declared ? { length: size } : {}),
      grant: { kind: 'run', run: run.id } as never,
      actor: `run:${run.id}`,
    });
  return { run, upload, deleted };
}

it('overlapping uploads with a declared length stay within the per-run cap (refused before streaming)', async () => {
  const { run, upload, deleted } = setup();
  const results = await Promise.allSettled([upload('a.txt', true), upload('b.txt', true), upload('c.txt', true)]);
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  const refused = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
  expect(refused.map((r) => (r.reason as { statusCode?: number }).statusCode)).toEqual([413, 413]);
  expect(String(refused[0]!.reason)).toMatch(/uploads in progress|larger than/);
  expect(mdb.repos.artifacts.runBytes(run.id)).toBe(800);
  expect(deleted).toEqual([]);
  // The reservations are released: the 200 bytes left take one more upload, nothing beyond.
  await expect(upload('d.txt', true, 200)).resolves.toMatchObject({ size: 200 });
  await expect(upload('e.txt', true, 1)).rejects.toMatchObject({ statusCode: 413 });
});

it('overlapping uploads without a length are re-checked after the store and the extra objects removed', async () => {
  const { run, upload, deleted } = setup();
  const results = await Promise.allSettled([upload('a.txt', false), upload('b.txt', false), upload('c.txt', false)]);
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(mdb.repos.artifacts.runBytes(run.id)).toBe(800);
  expect(deleted).toHaveLength(2);
});

it("a pipeline step's file belongs to the project, within the pipeline run's total (VM-3148)", async () => {
  const { run } = setup();
  const service = new ArtifactService({ repos: mdb.repos, store: slowStore().store as never, runMaxBytes: 1000 });
  const pipelineRunId = '01MB2J8Q13XYY2R5WF8PT0ECMZ';
  const store = (size: number) =>
    service.storeStepFile({
      projectId: run.project_id,
      pipelineRunId,
      name: 'app.zip',
      mime: undefined,
      data: (async function* () {
        yield new Uint8Array(size);
      })(),
      length: size,
      actor: 'pipeline:X',
    });
  const a = await store(800);
  expect(a).toMatchObject({ project_id: run.project_id, run_id: null, kind: 'build', size: 800 });
  mdb.repos.builds.create({
    project_id: run.project_id,
    package: 'app',
    build_version: null,
    repo: null,
    commit: null,
    run_id: null,
    pipeline_run_id: pipelineRunId,
    artifact_id: a.id,
    file: { name: a.name, size: a.size, sha256: a.sha256 },
    image: null,
    facts: null,
    task_ids: [],
    tests: 'unknown',
    channel: 'dev',
    recommended: false,
    notes: '',
    created_by: 'pipeline:X',
  });
  await expect(store(201)).rejects.toMatchObject({ statusCode: 413 });
  expect((await store(200)).size).toBe(200);
});
