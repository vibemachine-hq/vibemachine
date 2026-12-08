// VM-1223 repro: before applying manifests, the kubernetes step records each workload as "created" (`<obj>=-`)
// whenever `kubectl get <obj>` fails — for ANY reason (an API hiccup, a timeout, RBAC without get on that kind), not
// only NotFound. The apply then succeeds against the existing workload, the rollout fails, and the rollback step
// gets `deployment.apps/web=-` and runs `kubectl delete deployment.apps/web`: the production Deployment that existed
// before the run is deleted instead of rolled back. (Script run for real under `sh` with a fake kubectl.)
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PipelineStep } from '../../../../packages/shared/src/index.js';
import { afterAll, describe, expect, it } from 'vitest';
import type { PipelineStepContext, PipelineStepResult } from '../../../../packages/master/src/pipelines/targets.js';
import { KubernetesTarget } from '../../../../packages/master/src/pipelines/targets/kubernetes.js';
import { MarkerSplitter, outputMarker, wrapCommand } from '../../../../packages/master/src/pipelines/targets/shell.js';
import { stepContext } from '../../../../packages/master/test/pipeline-step-context.js';

const KUBECONFIG = 'apiVersion: v1\nkind: Config\nclusters:\n- name: c\n  cluster: {server: "https://192.0.2.5:6443"}\n';
const dir = mkdtempSync(join(tmpdir(), 'vibem-k8s-repro-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const bin = join(dir, 'bin');
const log = join(dir, 'kubectl.log');
mkdirSync(bin, { recursive: true });
writeFileSync(join(dir, 'web.yaml'), 'kind: Deployment\n');
// The Deployment exists at revision 4; one `get` fails with a transient API error; the new rollout never gets ready.
writeFileSync(
  join(bin, 'kubectl'),
  `#!/bin/sh
echo "$*" >> ${log}
shift 2
case "$1 $2" in
  "apply --dry-run=client") echo deployment.apps/web;;
  "get "*) echo 'Error from server (Timeout): the server was unable to return a response in the time allotted' >&2; exit 1;;
  "rollout history") printf 'REVISION  CHANGE-CAUSE\\n3 <none>\\n4 <none>\\n';;
  "rollout status") echo 'error: deployment "web" exceeded its progress deadline' >&2; exit 1;;
  "rollout undo"|"delete "*) exit 0;;
  "apply "*) exit 0;;
esac
`,
);
chmodSync(join(bin, 'kubectl'), 0o755);

const node = {
  runOnNode(
    ctx: PipelineStepContext,
    _t: object,
    extra: { env?: Record<string, string>; command?: { script: string } } = {},
  ): Promise<PipelineStepResult> {
    const marker = outputMarker();
    const wrapper = wrapCommand('vibem_cmd="$VIBEM_STEP_COMMAND"; unset VIBEM_STEP_COMMAND; sh -c "$vibem_cmd"', marker);
    return new Promise((resolve) => {
      const child = spawn('sh', ['-c', wrapper], {
        cwd: dir,
        env: { PATH: `${bin}:${process.env.PATH}`, ...extra.env, VIBEM_STEP_COMMAND: extra.command!.script },
      });
      let out = '';
      child.stdout.on('data', (d) => (out += String(d)));
      child.on('close', (code) => {
        const split = new MarkerSplitter(marker, (t) => ctx.log(t));
        split.write(out);
        const output = split.end();
        resolve({ exit_code: code ?? 1, ...(output ? { output } : {}) });
      });
    });
  },
};

describe('kubernetes target: a failed `kubectl get` before the apply', () => {
  it('does not record an existing Deployment as created (the rollback must not delete it)', async () => {
    const target = new KubernetesTarget({
      node,
      integration: () => ({ provider: 'kubernetes', url: null, secret: 'KUBECONFIG', extra: {}, enabled: true }),
    });
    const step = {
      name: 'deploy',
      target: { kubernetes: { integration: 'k8s', namespace: 'shop', manifests: ['web.yaml'] } },
    } as PipelineStep;
    const ctx = (phase: 'main' | 'rollback') => ({ ...stepContext(step, { secrets: { KUBECONFIG } }), phase });
    expect((await target.run(ctx('main'))).exit_code).toBe(1); // the rollout failed
    await target.run(ctx('rollback'));
    const calls = readFileSync(log, 'utf8');
    expect(calls).toContain('apply -f web.yaml'); // the apply changed the existing Deployment
    expect(calls).not.toMatch(/delete deployment\.apps\/web/);
  }, 30_000);
});
