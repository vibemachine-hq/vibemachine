// VM-2222: with `--json` two commands exit 0 although the work failed, while the same call without `--json` exits 1.
// `node update-packages --wait` (nodes.ts followPackageJobs) sets `failed` only inside the ctx.print() line callback,
// which --json never calls; `container prune --apply` (ops.ts) returns before it looks at `result.failed`.
// Expected: the exit code does not depend on the output format (API.md "Exit codes: 0 ok, 1 error from the master").
import type { FetchLike } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { main } from '../../../../packages/cli/src/index.js';
import { fakeIO } from '../../../../packages/cli/test/io.js';

const NODE = '01MAAAAAAAAAAAAAAAAAAAAAAA';
const JOB = '01MABBBBBBBBBBBBBBBBBBBBBB';

/** A master that answers by method and path (the first match). */
function master(routes: [RegExp, unknown][]): FetchLike {
  return ((url: string, init?: { method?: string }) => {
    const key = `${init?.method ?? 'GET'} ${new URL(url).pathname.replace('/api/v1', '')}`;
    const hit = routes.find(([re]) => re.test(key));
    const body = hit ? hit[1] : { error: { code: 'not_found', message: `no route ${key}` } };
    return Promise.resolve({
      ok: !!hit,
      status: hit ? 200 : 404,
      statusText: '',
      headers: new Headers(),
      text: () => Promise.resolve(JSON.stringify(body)),
    });
  }) as unknown as FetchLike;
}
const env = { VIBEM_API: 'http://127.0.0.1:3119', VIBEM_TOKEN: 'fake' }; // secret-scan: allow (fake)
const run = async (fetch: FetchLike, argv: string[]) => {
  const io = fakeIO({ env, fetch });
  const code = await main(argv, io);
  return { code, out: io.stdout.join('\n'), err: io.stderr.join('\n') };
};

const failedUpdate = {
  id: JOB,
  kind: 'packages_update',
  status: 'failed',
  progress: { percent: null, message: null },
  node_id: NODE,
  error: 'node agent restarted',
  result: null,
};
const updateMaster = master([
  [/^POST \/nodes\/[^/]+\/packages\/update$/, { job_id: JOB, job: { ...failedUpdate, status: 'queued' } }],
  [/^GET \/jobs\//, failedUpdate],
]);

const pruned = {
  id: JOB,
  kind: 'docker.prune',
  status: 'succeeded',
  progress: { percent: 100, message: null },
  node_id: NODE,
  error: null,
  result: {
    dry_run: false,
    removed: [],
    failed: [{ kind: 'image', name: 'vibemachine-run:old', error: 'image is being used by a stopped container' }],
  },
};
const pruneMaster = master([
  [/^POST \/nodes\/[^/]+\/prune$/, { job_id: JOB, job: pruned }],
  [/^GET \/jobs\//, pruned],
]);

describe('VM-2222 --json and the exit code', () => {
  it('control: node update-packages --wait exits 1 when the job failed', async () => {
    const r = await run(updateMaster, ['node', 'update-packages', NODE, '--wait']);
    expect(r.out + r.err).toContain('failed');
    expect(r.code).toBe(1);
  });
  it('node update-packages --wait --json exits 1 when the job failed', async () => {
    const r = await run(updateMaster, ['node', 'update-packages', NODE, '--wait', '--json']);
    expect(r.out).toContain('"status": "failed"');
    expect(r.code).toBe(1);
  });
  it('control: container prune --apply exits 1 when an object could not be removed', async () => {
    const r = await run(pruneMaster, ['container', 'prune', '--node', NODE, '--apply']);
    expect(r.out, r.err).toContain('failed  image');
    expect(r.code).toBe(1);
  });
  it('container prune --apply --json exits 1 when an object could not be removed', async () => {
    const r = await run(pruneMaster, ['container', 'prune', '--node', NODE, '--apply', '--json']);
    expect(r.out, r.err).toContain('image is being used');
    expect(r.code).toBe(1);
  });
});
