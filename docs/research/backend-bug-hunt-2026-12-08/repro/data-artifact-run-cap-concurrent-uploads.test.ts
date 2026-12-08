// VM-1223 repro (data): the per-run artifact cap (SPEC §17.5 "capped per object and per run", ARTIFACT_RUN_MAX_BYTES)
// is computed from the bytes already recorded *before* the upload streams; overlapping uploads of one run each see the
// same remaining budget, so together they store far more than the cap.
import type { Run } from '../../../../packages/shared/src/index.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { memoryDb } from '../../../../packages/master/test/db.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { ArtifactService } from '../../../../packages/master/src/artifacts/service.js';

let mdb: MasterDatabase;
beforeEach(() => {
  mdb = memoryDb();
});
afterEach(() => mdb.close());

it('overlapping uploads of one run stay within the per-run cap', async () => {
  const p = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  const run = mdb.repos.runs.create({
    project_id: p.id,
    mode: 'dev',
    provider: 'claude',
    model: 'claude-sonnet-5-5',
    effort: 'low',
  } as never) as Run;
  let n = 0;
  // A store whose put takes a while (streaming a request body to disk); it honours maxBytes like the real one.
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
    async delete() {
      return true;
    },
  };
  const service = new ArtifactService({ repos: mdb.repos, store: store as never, runMaxBytes: 1000 });
  const upload = (name: string) =>
    service.upload({
      runId: run.id,
      name,
      kind: 'other' as never,
      mime: 'text/plain',
      tasks: [],
      data: (async function* () {
        yield new Uint8Array(800);
      })(),
      length: 800,
      grant: { kind: 'run', run: run.id } as never,
      actor: `run:${run.id}`,
    });
  const results = await Promise.allSettled([upload('a.txt'), upload('b.txt'), upload('c.txt')]);
  expect(results.filter((r) => r.status === 'fulfilled').length).toBeLessThanOrEqual(1);
  expect(mdb.repos.artifacts.runBytes(run.id)).toBeLessThanOrEqual(1000);
});
