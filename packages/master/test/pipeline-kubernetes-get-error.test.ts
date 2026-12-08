// What a kubernetes step records before the apply when it cannot read an object (VM-1287, found by the VM-1223 bug
// hunt): only a real NotFound counts as "created" (`<obj>=-`, deleted or uninstalled by the rollback). An API error or
// a missing get permission used to be recorded as created too, so the rollback of a failed deploy deleted the
// production Deployment that existed before the run (or uninstalled its Helm release).
// The script runs for real under `sh` with fake kubectl, helm and jq.
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PipelineStep } from '@vibem/shared';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { PipelineStepContext, PipelineStepResult } from '../src/pipelines/targets.js';
import { KubernetesTarget } from '../src/pipelines/targets/kubernetes.js';
import { MarkerSplitter, outputMarker, wrapCommand } from '../src/pipelines/targets/shell.js';
import { stepContext } from './pipeline-step-context.js';

const KUBECONFIG =
  'apiVersion: v1\nkind: Config\nclusters:\n- name: c\n  cluster: {server: "https://192.0.2.5:6443"}\n';
const dir = mkdtempSync(join(tmpdir(), 'vibem-k8s-get-error-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const bin = join(dir, 'bin');
const log = join(dir, 'calls.log');

const GET_TIMEOUT = `echo 'Error from server (Timeout): the server was unable to return a response in the time allotted' >&2; exit 1`;

/** Fake CLIs; `get` is what `kubectl get` does, `history` what `kubectl rollout history` does, `status` helm's. */
function tools(o: { get: string; history?: string; helmStatus?: string }) {
  rmSync(bin, { recursive: true, force: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(log, '');
  const script = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> ${log}\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  script(
    'kubectl',
    `shift 2
case "$1 $2" in
  "apply --dry-run=client") echo deployment.apps/web;;
  "get "*) ${o.get};;
  "rollout history") ${o.history ?? "printf 'REVISION  CHANGE-CAUSE\\n3 <none>\\n4 <none>\\n'"};;
  "rollout status") echo 'error: deployment "web" exceeded its progress deadline' >&2; exit 1;;
  "rollout undo"|"delete "*) exit 0;;
  "apply "*) exit 0;;
esac`,
  );
  script(
    'helm',
    `case "$1" in
  status) ${o.helmStatus ?? 'exit 0'};;
  history) echo '[]';;
  upgrade) echo 'Error: UPGRADE FAILED: timed out waiting for the condition' >&2; exit 1;;
  *) exit 0;;
esac`,
  );
  script('jq', `cat >/dev/null; echo 5`);
}

const node = {
  runOnNode(
    ctx: PipelineStepContext,
    _t: object,
    extra: { env?: Record<string, string>; command?: { script: string } } = {},
  ): Promise<PipelineStepResult> {
    const marker = outputMarker();
    const wrapper = wrapCommand(
      'vibem_cmd="$VIBEM_STEP_COMMAND"; unset VIBEM_STEP_COMMAND; sh -c "$vibem_cmd"',
      marker,
    );
    return new Promise((resolve) => {
      const child = spawn('sh', ['-c', wrapper], {
        cwd: dir,
        env: { PATH: `${bin}:${process.env.PATH}`, ...extra.env, VIBEM_STEP_COMMAND: extra.command!.script },
      });
      let out = '';
      child.stdout.on('data', (d) => (out += String(d)));
      child.stderr.on('data', (d) => ctx.log(String(d)));
      child.on('close', (code) => {
        const split = new MarkerSplitter(marker, (t) => ctx.log(t));
        split.write(out);
        const output = split.end();
        resolve({ exit_code: code ?? 1, ...(output ? { output } : {}) });
      });
    });
  },
};

function harness(kubernetes: Record<string, unknown>) {
  const target = new KubernetesTarget({
    node,
    integration: () => ({ provider: 'kubernetes', url: null, secret: 'KUBECONFIG', extra: {}, enabled: true }),
  });
  const step = { name: 'deploy', target: { kubernetes: { integration: 'k8s', namespace: 'shop', ...kubernetes } } };
  const ctx = (phase: 'main' | 'rollback') => ({
    ...stepContext(step as PipelineStep, { secrets: { KUBECONFIG } }),
    phase,
  });
  return { target, ctx };
}

const calls = () => readFileSync(log, 'utf8');

beforeEach(() => writeFileSync(join(dir, 'web.yaml'), 'kind: Deployment\n'));

describe('kubernetes target: an object it cannot read before the apply (VM-1287)', () => {
  // The bug hunt's repro: the Deployment exists at revision 4, `get` fails with a transient API error, the new rollout
  // never gets ready.
  it('a failed `kubectl get` does not record an existing Deployment as created (the rollback must not delete it)', async () => {
    tools({ get: GET_TIMEOUT });
    const { target, ctx } = harness({ manifests: ['web.yaml'] });
    expect((await target.run(ctx('main'))).exit_code).toBe(1); // the rollout failed
    await target.run(ctx('rollback'));
    expect(calls()).toContain('apply -f web.yaml'); // the apply changed the existing Deployment
    expect(calls()).not.toMatch(/delete deployment\.apps\/web/);
    expect(calls()).toContain('rollout undo deployment.apps/web --to-revision=4');
  }, 30_000);

  it('neither get nor its history readable: the step fails before it changes anything', async () => {
    tools({ get: GET_TIMEOUT, history: 'echo forbidden >&2; exit 1' });
    const { target, ctx } = harness({ manifests: ['web.yaml'] });
    const deploy = ctx('main');
    expect((await target.run(deploy)).exit_code).toBe(1);
    expect(deploy.logged()).toContain('could not tell whether deployment.apps/web exists');
    expect(calls()).not.toContain('apply -f web.yaml');
  }, 30_000);

  it('a real NotFound is still recorded as created and removed by the rollback', async () => {
    tools({ get: 'exit 0' }); // get --ignore-not-found prints nothing
    const { target, ctx } = harness({ manifests: ['web.yaml'] });
    expect((await target.run(ctx('main'))).exit_code).toBe(1);
    await target.run(ctx('rollback'));
    expect(calls()).toMatch(/delete deployment\.apps\/web --ignore-not-found/);
  }, 30_000);

  it('helm: a failed `helm status` other than "not found" fails the step; "not found" is created', async () => {
    tools({ get: 'exit 0', helmStatus: `echo 'Error: Kubernetes cluster unreachable' >&2; exit 1` });
    const chart = { helm: { release: 'web', chart: 'charts/web' } };
    const first = harness(chart);
    const deploy = first.ctx('main');
    expect((await first.target.run(deploy)).exit_code).toBe(1);
    expect(deploy.logged()).toContain('could not read release web before changing it');
    expect(calls()).not.toContain('helm upgrade');
    await first.target.run(first.ctx('rollback'));
    expect(calls()).not.toContain('helm uninstall');

    tools({ get: 'exit 0', helmStatus: `echo 'Error: release: not found' >&2; exit 1` });
    const second = harness(chart);
    expect((await second.target.run(second.ctx('main'))).exit_code).toBe(1); // the upgrade failed
    await second.target.run(second.ctx('rollback'));
    expect(calls()).toContain('helm uninstall web --namespace shop --wait');
  }, 30_000);
});
