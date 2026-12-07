// CLI pipeline run commands (SPEC §17.45.5, task VM-988): run --wait, runs, logs, cancel, rerun, wait against a test
// master whose steps run `sh -c` through the fake target of packages/master/test/pipeline-targets.ts.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { shellTarget } from '../../master/test/pipeline-targets.js';
import { main } from '../src/index.js';
import { fakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

let m: TestMaster;
let dir: string;
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-cli-pipeline-'));
  const target = shellTarget(dir);
  m = await startTestMaster({ pipelineTargets: { node: target } });
  m.db.repos.projects.create({ slug: 'shop', name: 'Shop' });
});
afterAll(async () => {
  await m.close();
  rmSync(dir, { recursive: true, force: true });
});

async function vibem(argv: string[], opts: { files?: Record<string, string> } = {}) {
  const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner, VIBEM_PROJECT: 'shop' } });
  // Waits poll fast in tests.
  io.sleep = (ms: number) => new Promise((r) => setTimeout(r, Math.min(ms, 50)));
  for (const [path, content] of Object.entries(opts.files ?? {})) io.files.set(path, { content, mode: undefined });
  const code = await main(argv, io);
  return { code, out: io.stdout, err: io.stderr };
}

const YAML = `name: ship
steps:
  - {name: build, target: {node: {}}, run: 'echo "building $TAG"; echo "image=web:$TAG" >> "$VIBEM_OUTPUT"'}
  - {name: deploy, target: {node: {}}, run: '[ -f ready ] && echo "deploying $VIBEM_STEP_BUILD_IMAGE"'}
`;

describe('vibem pipeline run|runs|logs|rerun|cancel|wait (VM-988)', () => {
  it('runs, lists, shows logs, reruns from the failed step and cancels', async () => {
    const add = await vibem(['pipeline', 'add', '-f', 'ship.yaml'], { files: { 'ship.yaml': YAML } });
    expect(add.code, add.err.join('\n')).toBe(0);

    const failed = await vibem(['pipeline', 'run', 'ship', '--var', 'TAG=v1', '--wait']);
    expect(failed.code).toBe(1);
    expect(failed.out.join('\n')).toMatch(/run \S+ failed: step deploy failed: exit code 1/);
    expect(failed.out.join('\n')).toMatch(/1\. build \[node\] succeeded exit 0/);
    const runId = /run (\S+) failed/.exec(failed.out.join('\n'))![1]!;

    const logs = await vibem(['pipeline', 'logs', runId]);
    expect(logs.code, logs.err.join('\n')).toBe(0);
    expect(logs.out.join('\n')).toContain('── build ──');
    expect(logs.out.join('\n')).toContain('building v1');
    const one = await vibem(['pipeline', 'logs', runId, '--step', 'deploy']);
    expect(one.out.join('\n')).not.toContain('building v1');
    expect((await vibem(['pipeline', 'logs', runId, '--step', 'nope'])).code).toBe(2);

    writeFileSync(join(dir, 'ready'), '');
    const rerun = await vibem(['pipeline', 'rerun', runId, '--wait']);
    expect(rerun.code, rerun.err.join('\n')).toBe(0);
    expect(rerun.out.join('\n')).toMatch(/1\. build \[node\] skipped/);
    expect(rerun.out.join('\n')).toMatch(/2\. deploy \[node\] succeeded exit 0/);

    const runs = await vibem(['pipeline', 'runs', 'ship']);
    expect(runs.out).toHaveLength(2);
    expect(runs.out[0]).toMatch(/ship {2}succeeded {2}manual/);
    expect(runs.out[0]).toContain(`rerun of ${runId} from deploy`);

    const started = await vibem(['pipeline', 'run', 'ship', '--from-step', '2']);
    expect(started.code, started.err.join('\n')).toBe(0);
    const id = /(?:queued|running) (\S+)/.exec(started.out[0]!)![1]!;
    const waited = await vibem(['pipeline', 'wait', id]);
    expect(waited.code).toBe(0);
    expect(waited.out[0]).toMatch(/run \S+ succeeded/);
    const cancel = await vibem(['pipeline', 'cancel', id]);
    expect(cancel.code).not.toBe(0);
    expect(cancel.err.join('\n')).toContain('cannot cancel a run that is succeeded');
  });
});
