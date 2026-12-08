// Timed-out kubernetes deploys (VM-1286, found by the VM-1223 bug hunt): the rollout waits of a step share one deadline
// (two stuck workloads used to get the whole budget each and outlast the step), and the revisions recorded before the
// apply reach the rollback step even when the node kills the step before `$VIBEM_OUTPUT` is printed (the record line
// on the log stream).
//
// The script runs for real under `sh` with a fake kubectl; time is scaled 1:20 (a fake `rollout status --timeout=40s`
// sleeps 2 s and moves the fake `date` clock on by 40 s, the fake node kills the step after timeout_s / 20).
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PipelineStep } from '@vibem/shared';
import { afterAll, describe, expect, it } from 'vitest';
import type { PipelineStepContext, PipelineStepResult } from '../src/pipelines/targets.js';
import { KubernetesTarget } from '../src/pipelines/targets/kubernetes.js';
import { MarkerSplitter, outputMarker, wrapCommand } from '../src/pipelines/targets/shell.js';
import { stepContext } from './pipeline-step-context.js';

const SCALE = 20;
const KUBECONFIG =
  'apiVersion: v1\nkind: Config\nclusters:\n- name: c\n  cluster: {server: "https://192.0.2.5:6443"}\n';
const dir = mkdtempSync(join(tmpdir(), 'vibem-k8s-repro-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const bin = join(dir, 'bin');
const log = join(dir, 'kubectl.log');
const clock = join(dir, 'clock');

/** `hang`: `kubectl apply` hangs past the step's timeout (the node kills the step). */
function setup(hang = false) {
  rmSync(bin, { recursive: true, force: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(dir, 'web.yaml'), 'kind: Deployment\n');
  writeFileSync(join(dir, 'api.yaml'), 'kind: Deployment\n');
  writeFileSync(log, '');
  writeFileSync(clock, '1000000\n');
  writeFileSync(join(bin, 'date'), `#!/bin/sh\ncat ${clock}\n`);
  chmodSync(join(bin, 'date'), 0o755);
  writeFileSync(
    join(bin, 'kubectl'),
    `#!/bin/sh
echo "$*" >> ${log}
shift 2 # --namespace ns
case "$1 $2" in
  "apply --dry-run=client") printf 'deployment.apps/web\\ndeployment.apps/api\\n';;
  "get "*) echo "$2";; # the object exists (get --ignore-not-found -o name)
  "rollout history") printf 'REVISION  CHANGE-CAUSE\\n1         <none>\\n2         <none>\\n';;
  "rollout status") s="\${4#--timeout=}"; s="\${s%s}"; echo $(( $(cat ${clock}) + s )) > ${clock}; sleep $((s / ${SCALE})); exit 1;;
  "apply -f") ${hang ? 'sleep 10' : 'exit 0'};;
  "apply "*) exit 0;;
esac
`,
  );
  chmodSync(join(bin, 'kubectl'), 0o755);
}

/** Like NodeTarget.runOnNode: the wrapper with $VIBEM_OUTPUT, killed at the step timeout ("timed out" thrown). */
const node = {
  runOnNode(
    ctx: PipelineStepContext,
    _t: object,
    extra: { env?: Record<string, string>; command?: { script: string } } = {},
  ): Promise<PipelineStepResult> {
    const timeoutS = (ctx.step.timeout_minutes ?? 15) * 60;
    const marker = outputMarker();
    const wrapper = wrapCommand(
      'vibem_cmd="$VIBEM_STEP_COMMAND"; unset VIBEM_STEP_COMMAND; sh -c "$vibem_cmd"',
      marker,
    );
    return new Promise((resolve, reject) => {
      const child = spawn('sh', ['-c', wrapper], {
        cwd: dir,
        env: { PATH: `${bin}:${process.env.PATH}`, ...extra.env, VIBEM_STEP_COMMAND: extra.command!.script },
      });
      let out = '';
      child.stdout.on('data', (d) => (out += String(d)));
      child.stderr.on('data', (d) => ctx.log(String(d)));
      let timedOut = false;
      const timer = setTimeout(
        () => {
          timedOut = true;
          child.kill('SIGKILL');
        },
        (timeoutS / SCALE) * 1000,
      );
      child.on('close', (code) => {
        clearTimeout(timer);
        const split = new MarkerSplitter(marker, (t) => ctx.log(t));
        split.write(out);
        const output = split.end();
        if (timedOut) return reject(new Error(`timed out on node test after ${timeoutS} s`));
        resolve({ exit_code: code ?? 1, ...(output ? { output } : {}) });
      });
    });
  },
};

function harness() {
  const calls: Record<string, string>[] = [];
  const recording = {
    runOnNode: (ctx: PipelineStepContext, t: object, extra: { env?: Record<string, string> } = {}) => {
      calls.push(extra.env ?? {});
      return node.runOnNode(ctx, t, extra as never);
    },
  };
  const target = new KubernetesTarget({
    node: recording,
    integration: () => ({ provider: 'kubernetes', url: null, secret: 'KUBECONFIG', extra: {}, enabled: true }),
  });
  const step = {
    name: 'deploy',
    timeout_minutes: 1,
    target: { kubernetes: { integration: 'k8s', namespace: 'shop', manifests: ['web.yaml', 'api.yaml'] } },
  } as PipelineStep;
  const ctx = (phase: 'main' | 'rollback') => ({ ...stepContext(step, { secrets: { KUBECONFIG } }), phase });
  return { calls, target, ctx };
}

const waits = () =>
  readFileSync(log, 'utf8')
    .split('\n')
    .filter((l) => l.includes('rollout status'))
    .map((l) => Number(/--timeout=(\d+)s/.exec(l)?.[1]));

describe('kubernetes target: stuck rollouts and timeouts (VM-1286)', () => {
  it('two stuck rollouts share the wait budget; the rollback gets the revisions recorded before the apply', async () => {
    setup();
    const { calls, target, ctx } = harness();
    // The deploy: 40 s of a 60 s step for every rollout wait together, so the step ends (failed) before its timeout.
    const deploy = ctx('main');
    expect((await target.run(deploy)).exit_code).toBe(1);
    // SPEC §17.45.2: the wait's timeout is the step's timeout less 20 s.
    expect(waits()).toEqual([40]);
    expect(deploy.logged()).toContain('no time left in the step to wait for the rollout of deployment.apps/api');
    expect(deploy.logged()).not.toContain('previous_state'); // the record line stays out of the log
    await target.run(ctx('rollback')).catch(() => undefined);
    expect(calls[1]).toHaveProperty('VIBEM_K8S_RESTORE', 'deployment.apps/web=2,deployment.apps/api=2');
  }, 30_000);

  it('a step the node kills at its timeout still records the revisions for the rollback', async () => {
    setup(true);
    const { calls, target, ctx } = harness();
    const deploy = ctx('main');
    await expect(target.run(deploy)).rejects.toThrow(/timed out/);
    expect(deploy.logged()).not.toContain('previous_state');
    await target.run(ctx('rollback')).catch(() => undefined);
    expect(calls[1]).toHaveProperty('VIBEM_K8S_RESTORE', 'deployment.apps/web=2,deployment.apps/api=2');
  }, 30_000);
});
