/**
 * Pipeline kubernetes steps against a real cluster (task VM-851). Needs a run's test machine (SPEC §17.43;
 * `VIBEM_IT_TEST_MACHINE=<id>`, see scripts/k8s-target-it.sh): inside it a k3d cluster with its API on
 * 127.0.0.1:6550, an admin kubeconfig in /root/vibem-kubeconfig and kubectl/helm in /root/vibem-k8s-bin. The test
 * machine is not reachable from a run's network, so the "node" of this test is the test machine itself: the fake
 * node's `script.run` executes the command the real kubernetes target built there (`vibem test-machine exec`, in a work
 * dir standing in for the checkout, with kubectl and helm on PATH like the project's tools) with the session env the
 * real node would deliver. Everything else is real: the AutomationScripts dispatch, the node and kubernetes targets,
 * kubectl, helm and k3s.
 * Scenarios: manifests with a kubeconfig (create; update, a rollout that never finishes fails the step, the rollback
 * puts the first revision back and deletes what the run created), a Helm chart with a bearer token (install
 * removed by its rollback; upgrade, a failed upgrade, rollback to the release's revision before the run).
 */
import { execFile } from 'node:child_process';
import type { Node, PipelineStep } from '@vibem/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AutomationScripts } from '../src/automations/scripts.js';
import type { MasterDatabase } from '../src/db/index.js';
import { KubernetesTarget } from '../src/pipelines/targets/kubernetes.js';
import { NodeTarget } from '../src/pipelines/targets/node.js';
import type { StepIntegration } from '../src/pipelines/targets/portainer.js';
import { exportPreamble, shellQuote } from '../src/pipelines/targets/shell.js';
import { memoryDb } from './db.js';
import { stepContext } from './pipeline-step-context.js';

const machine = process.env.VIBEM_IT_TEST_MACHINE;
const WORK = '/root/vibem-k8s-work';
const NS = 'vibem-it';
const HELM_NS = 'vibem-it-helm';
const ADMIN = `PATH=/root/vibem-k8s-bin:$PATH KUBECONFIG=/root/vibem-kubeconfig`;
const BROKEN = 'vibem-missing.invalid/none:0';

/** Runs a script as root in the test machine: exit code and output (the CLI's own `vibem:` lines dropped). */
function inMachine(script: string): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const child = execFile(
      'vibem',
      ['test-machine', 'exec', machine!],
      { maxBuffer: 16 * 1024 * 1024, timeout: 300_000 },
      (err, stdout, stderr) => {
        // The CLI's own lines (the echoed script, the header, the exit) are `vibem: ` lines on stderr.
        const own = stderr
          .split('\n')
          .filter((l) => !l.startsWith('vibem: '))
          .join('\n');
        resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, out: `${stdout}${own}` });
      },
    );
    child.stdin!.end(script);
  });
}
async function admin(cmd: string): Promise<string> {
  const r = await inMachine(`${ADMIN} ${cmd}`);
  expect(r.code, r.out).toBe(0);
  return r.out.trim();
}

const deployment = (name: string, version: string, image = 'busybox:stable') => `apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${name}
spec:
  replicas: 1
  selector: {matchLabels: {app: ${name}}}
  template:
    metadata:
      labels: {app: ${name}}
      annotations: {vibem.version: "${version}"}
    spec:
      terminationGracePeriodSeconds: 1
      containers:
        - name: main
          image: ${image}
          imagePullPolicy: IfNotPresent
          command: [sleep, "3600"]
          resources: {limits: {memory: 32Mi}}
`;
const CHART = {
  'chart/Chart.yaml': 'apiVersion: v2\nname: web\nversion: 0.1.0\n',
  'chart/values.yaml': 'version: v1\nimage: busybox:stable\n',
  'chart/templates/deployment.yaml': deployment('{{ .Release.Name }}', '{{ .Values.version }}', '{{ .Values.image }}'),
};

let db: MasterDatabase;
let target: KubernetesTarget;
let projectId: string;
const secrets: Record<string, string> = {};
const integrations: Record<string, StepIntegration> = {};

/** The template annotation of a deployment's running pods' ReplicaSet, i.e. what is rolled out. */
const rolledOut = (ns: string, name: string) =>
  admin(`kubectl -n ${ns} get deployment ${name} -o jsonpath='{.spec.template.metadata.annotations.vibem\\.version}'`);
const exists = async (ns: string, name: string) =>
  (await admin(`kubectl -n ${ns} get deployment ${name} --ignore-not-found -o name`)) !== '';

describe.skipIf(!machine)('pipeline kubernetes steps against k3s (VM-851)', () => {
  beforeAll(async () => {
    db = memoryDb();
    const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    projectId = project.id;
    db.repos.repos.create({
      provider_access: true,
      project_id: project.id,
      name: 'app',
      role: 'workspace',
      remote: 'http://git:3000/vibem/shop-app.git',
    } as never);
    // A kubeconfig integration (the admin's) and a token one: user `deployer`, admin of the helm namespace only.
    secrets.KUBECONFIG = await admin('cat /root/vibem-kubeconfig'); // secret-scan: allow (throwaway cluster)
    await admin(
      `sh -c 'for n in ${NS} ${HELM_NS}; do kubectl delete namespace $n --ignore-not-found --wait >/dev/null; kubectl create namespace $n >/dev/null; done
kubectl -n ${HELM_NS} create rolebinding deployer --clusterrole=admin --user=deployer >/dev/null'`,
    );
    // The token is the API server's static token of user `deployer` (scripts/k8s-target-it.sh); the CA is public.
    secrets.K8S_TOKEN = process.env.VIBEM_IT_K8S_TOKEN ?? ''; // secret-scan: allow (a throwaway cluster's token from the env)
    expect(secrets.K8S_TOKEN, 'VIBEM_IT_K8S_TOKEN').not.toBe('');
    secrets.K8S_CA = await admin(
      "kubectl config view --raw -o jsonpath='{.clusters[0].cluster.certificate-authority-data}' | base64 -d",
    );
    integrations.k3d = { provider: 'kubernetes', url: null, secret: 'KUBECONFIG', extra: {}, enabled: true };
    integrations['k3d-token'] = {
      provider: 'kubernetes',
      url: 'https://127.0.0.1:6550',
      secret: 'K8S_TOKEN',
      extra: { ca: 'K8S_CA' },
      enabled: true,
    };

    const scripts: AutomationScripts = new AutomationScripts({
      repos: db.repos,
      nodes: {
        connectedNodes: () => [{ id: 'TM', name: 'test-machine', status: 'ready' } as Node],
        protocolOf: () => 40,
        runScript: async (_nodeId, script) => {
          // What the real node does: the session env as the process env (exported), then `sh -c <command>` in the
          // checkout, the project's tools on PATH.
          const env = scripts.sessionEnv(script.id);
          const started = Date.now();
          const r = await inMachine(
            `${exportPreamble(env)}export PATH=/root/vibem-k8s-bin:$PATH; cd ${WORK} && sh -c ${shellQuote(script.command)} 2>&1`,
          );
          return {
            exit_code: r.code,
            output: r.out,
            truncated: false,
            timed_out: false,
            oom: false,
            duration_ms: Date.now() - started,
          };
        },
      },
    });
    target = new KubernetesTarget({ node: new NodeTarget({ scripts }), integration: (ref) => integrations[ref] });
  }, 300_000);
  afterAll(async () => {
    db?.close();
    if (machine)
      await inMachine(
        `${ADMIN} kubectl delete namespace ${NS} ${HELM_NS} --ignore-not-found --wait=false; rm -rf ${WORK}`,
      );
  });

  const files = async (f: Record<string, string>) => {
    const w = await inMachine(
      `rm -rf ${WORK} && mkdir -p ${WORK}/chart/templates && cd ${WORK} && ${Object.entries(f)
        .map(([p, c]) => `mkdir -p "$(dirname ${p})" && printf '%s' ${shellQuote(c)} > ${p}`)
        .join(' && ')}`,
    );
    expect(w.code, w.out).toBe(0);
  };
  const run = async (kubernetes: Record<string, unknown>, runId: string, phase: 'main' | 'rollback' = 'main') => {
    const step = { name: phase === 'main' ? 'deploy' : 'restore', target: { kubernetes }, timeout_minutes: 1 };
    const ctx = {
      ...stepContext(step as PipelineStep, { secrets, run: { id: runId, project_id: projectId } }),
      phase,
    };
    const res = await target.run(ctx);
    return { ...res, log: ctx.logged() };
  };
  const manifests = { integration: 'k3d', namespace: NS, manifests: ['k8s'] };

  it('applies manifests, waits for the rollout and rolls a failed rollout back (kubeconfig)', async () => {
    await files({ 'k8s/web.yaml': deployment('web', 'v1') });
    const first = await run(manifests, '01JRUNK1000000000000000000');
    expect(first.exit_code, first.log).toBe(0);
    expect(first.output).toContain('applied=deployment.apps/web');
    expect(first.log).toContain('successfully rolled out');
    expect(first.log).not.toContain('client-key-data');
    expect(await rolledOut(NS, 'web')).toBe('v1');

    const id = '01JRUNK2000000000000000000';
    await files({ 'k8s/web.yaml': deployment('web', 'v2'), 'k8s/extra.yaml': deployment('extra', 'v1') });
    const v2 = await run(manifests, id);
    expect(v2.exit_code, v2.log).toBe(0);
    expect(await rolledOut(NS, 'web')).toBe('v2');
    expect(await exists(NS, 'extra')).toBe(true);

    await files({ 'k8s/web.yaml': deployment('web', 'v3', BROKEN), 'k8s/extra.yaml': deployment('extra', 'v1') });
    const broken = await run(manifests, id);
    expect(broken.exit_code, broken.log).not.toBe(0);
    expect(broken.log).toContain('the rollout of deployment.apps/web did not finish within 40s');

    const back = await run(manifests, id, 'rollback');
    expect(back.exit_code, back.log).toBe(0);
    expect(back.log).toContain('deleted deployment.apps/extra, which this run created');
    expect(await rolledOut(NS, 'web')).toBe('v1');
    expect(await exists(NS, 'extra')).toBe(false);
    await target.cleanup(id);
  }, 600_000);

  it('installs and upgrades a Helm chart and rolls back to the release before the run (token)', async () => {
    const helm = { integration: 'k3d-token', namespace: HELM_NS, helm: { chart: './chart', release: 'shop' } };
    await files(CHART);
    const fresh = '01JRUNH1000000000000000000';
    const installed = await run(helm, fresh);
    expect(installed.exit_code, installed.log).toBe(0);
    expect(installed.output).toContain('revision=1');
    expect(installed.log).not.toContain(secrets.K8S_TOKEN);
    const removed = await run(helm, fresh, 'rollback');
    expect(removed.exit_code, removed.log).toBe(0);
    expect(removed.log).toContain('uninstalled release shop, which this run installed');
    expect(await exists(HELM_NS, 'shop')).toBe(false);
    await target.cleanup(fresh);

    expect((await run(helm, '01JRUNH2000000000000000000')).exit_code).toBe(0);
    const id = '01JRUNH3000000000000000000';
    await files({ ...CHART, 'chart/values.yaml': 'version: v2\nimage: busybox:stable\n' });
    const v2 = await run(helm, id);
    expect(v2.exit_code, v2.log).toBe(0);
    expect(await rolledOut(HELM_NS, 'shop')).toBe('v2');
    await files({ ...CHART, 'chart/values.yaml': `version: v3\nimage: ${BROKEN}\n` });
    const broken = await run(helm, id);
    expect(broken.exit_code, broken.log).not.toBe(0);
    expect(broken.log).toContain('helm upgrade of release shop failed or was not ready within 40s');

    const back = await run(helm, id, 'rollback');
    expect(back.exit_code, back.log).toBe(0);
    expect(back.log).toContain('release shop back at revision 1');
    expect(await rolledOut(HELM_NS, 'shop')).toBe('v1');
    await target.cleanup(id);
  }, 600_000);
});
