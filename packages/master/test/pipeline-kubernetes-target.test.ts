/**
 * The kubernetes pipeline target (task VM-851) with a fake node: what it hands the node (kubeconfig or token + CA,
 * namespace, files, chart, the rollout timeout, tools), what it records from `previous_state` and what a rollback step
 * gets back, and the checks at save and before running. The script against a real cluster:
 * test/pipeline-kubernetes.it.test.ts (scripts/k8s-target-it.sh).
 */
import type { PipelineStep } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import type { PipelineStepContext, PipelineStepResult } from '../src/pipelines/targets.js';
import { isKubeconfig, KubernetesTarget } from '../src/pipelines/targets/kubernetes.js';
import type { StepIntegration } from '../src/pipelines/targets/portainer.js';
import type { LoginAnswer, LoginRequest } from '../src/pipelines/targets/login-http.js';
import { stepContext } from './pipeline-step-context.js';

const KUBECONFIG =
  'apiVersion: v1\nkind: Config\nclusters:\n- name: c\n  cluster: {server: "https://192.0.2.5:6443"}\n';
const SECRETS = { KUBECONFIG, K8S_TOKEN: 'fake-k8s-token-value\n', K8S_CA: 'CA PEM' };

interface Call {
  env: Record<string, string>;
  tools: boolean | undefined;
  display: string;
}

function harness(rows: Record<string, StepIntegration | undefined>, outputs: { exit: number; output: string }[] = []) {
  const calls: Call[] = [];
  const node = {
    runOnNode(
      _ctx: PipelineStepContext,
      _t: object,
      extra: { env?: Record<string, string>; tools?: boolean; command?: { script: string; display: string } } = {},
    ): Promise<PipelineStepResult> {
      calls.push({ env: extra.env ?? {}, tools: extra.tools, display: extra.command?.display ?? '' });
      const next = outputs.shift() ?? { exit: 0, output: '' };
      return Promise.resolve({ exit_code: next.exit, ...(next.output ? { output: next.output } : {}) });
    },
  };
  const target = new KubernetesTarget({ node, integration: (ref) => rows[ref] });
  return { target, calls };
}

const kubeconfigRow: StepIntegration = {
  provider: 'kubernetes',
  url: null,
  secret: 'KUBECONFIG',
  extra: {},
  enabled: true,
};
const tokenRow: StepIntegration = {
  provider: 'kubernetes',
  url: 'https://192.0.2.5:6443',
  secret: 'K8S_TOKEN',
  extra: { ca: 'K8S_CA' },
  enabled: true,
};

const step = (k: Record<string, unknown>, timeout_minutes?: number) =>
  ({
    name: 'deploy',
    target: { kubernetes: { integration: 'k8s', namespace: 'shop', ...k } },
    ...(timeout_minutes ? { timeout_minutes } : {}),
  }) as PipelineStep;
const ctxFor = (s: PipelineStep, phase: 'main' | 'rollback' = 'main', runId = '01JRUN00000000000000000000') => ({
  ...stepContext(s, { secrets: SECRETS, run: { id: runId } }),
  phase,
});

describe('kubernetes target (VM-851)', () => {
  it('hands the node a kubeconfig, the files, the namespace and the rollout timeout, with the tools', async () => {
    const { target, calls } = harness({ k8s: kubeconfigRow }, [
      { exit: 0, output: 'previous_state=deployment.apps/web=3,deployment.apps/new=-\napplied=deployment.apps/web\n' },
    ]);
    const ctx = ctxFor(step({ manifests: ['k8s/', 'extra.yaml'] }, 5));
    const res = await target.run(ctx);
    expect(res).toEqual({ exit_code: 0, output: 'applied=deployment.apps/web\n' });
    expect(calls[0]).toMatchObject({
      tools: true,
      display: 'kubernetes: apply k8s/, extra.yaml',
      env: {
        VIBEM_K8S_CONFIG: KUBECONFIG,
        VIBEM_K8S_NAMESPACE: 'shop',
        VIBEM_K8S_MANIFESTS: 'k8s/\nextra.yaml',
        VIBEM_K8S_HELM_RELEASE: '',
        VIBEM_K8S_TIMEOUT: '280',
      },
    });
    expect(calls[0]!.env).not.toHaveProperty('VIBEM_K8S_TOKEN');
    expect(calls[0]!.env).not.toHaveProperty('VIBEM_K8S_RESTORE');
    expect(ctx.logged()).toBe('vibem: kubernetes k8s, namespace shop: apply k8s/, extra.yaml\n');
  });

  it('a token goes with the url and the CA; without them the step fails before running', async () => {
    const { target, calls } = harness({
      k8s: tokenRow,
      bare: { ...tokenRow, extra: {} },
      nourl: { ...tokenRow, url: null },
    });
    await target.run(ctxFor(step({ helm: { chart: './chart', release: 'web', values: 'prod.yaml' } })));
    expect(calls[0]!.env).toMatchObject({
      VIBEM_K8S_SERVER: 'https://192.0.2.5:6443',
      VIBEM_K8S_TOKEN: 'fake-k8s-token-value',
      VIBEM_K8S_CA: 'CA PEM',
      VIBEM_K8S_HELM_RELEASE: 'web',
      VIBEM_K8S_HELM_CHART: './chart',
      VIBEM_K8S_HELM_VALUES: 'prod.yaml',
      VIBEM_K8S_TIMEOUT: '880',
    });
    expect(calls[0]!.env).not.toHaveProperty('VIBEM_K8S_CONFIG');
    await expect(target.run(ctxFor(step({ integration: 'bare', manifests: ['a.yaml'] })))).rejects.toThrow(
      'integration bare has a token but no CA certificate (auth.extra.ca)',
    );
    await expect(target.run(ctxFor(step({ integration: 'nourl', manifests: ['a.yaml'] })))).rejects.toThrow(
      'integration nourl has a token but no url (the API server)',
    );
    expect(calls).toHaveLength(1);
  });

  it('a rollback step gets the first recorded revision of each object of the run, helm per release', async () => {
    const { target, calls } = harness({ k8s: kubeconfigRow }, [
      { exit: 0, output: 'previous_state=deployment.apps/web=3,deployment.apps/new=-\n' },
      // A failed second deploy: web was at 4 then; the first record (3) wins, db is new to the run.
      { exit: 1, output: 'previous_state=deployment.apps/web=4,statefulset.apps/db=7\n' },
      { exit: 0, output: 'previous_state=helm/api=2\n' },
    ]);
    const manifests = step({ manifests: ['k8s/'] });
    await target.run(ctxFor(manifests));
    expect((await target.run(ctxFor(manifests))).exit_code).toBe(1);
    await target.run(ctxFor(step({ helm: { chart: './chart', release: 'api' } })));

    await target.run(ctxFor(manifests, 'rollback'));
    expect(calls[3]!.env.VIBEM_K8S_RESTORE).toBe('deployment.apps/web=3,deployment.apps/new=-,statefulset.apps/db=7');
    expect(calls[3]!.display).toBe(
      'kubernetes: roll back deployment.apps/web, deployment.apps/new, statefulset.apps/db',
    );
    await target.run(ctxFor(step({ helm: { chart: './chart', release: 'api' } }), 'rollback'));
    expect(calls[4]!.env.VIBEM_K8S_RESTORE).toBe('helm/api=2');
    // Another namespace, another run, or after cleanup: nothing recorded, the rollback step deploys.
    await target.run(ctxFor(step({ manifests: ['k8s/'], namespace: 'other' }), 'rollback'));
    await target.run(ctxFor(manifests, 'rollback', '01JRUNOTHER000000000000000'));
    await target.cleanup('01JRUN00000000000000000000');
    await target.run(ctxFor(manifests, 'rollback'));
    for (const c of calls.slice(5)) expect(c.env).not.toHaveProperty('VIBEM_K8S_RESTORE');
  });

  it('checks the integration at save and before running', async () => {
    const pipeline = { id: 'P', project_id: 'X', name: 'deploy' };
    const rows = {
      k8s: kubeconfigRow,
      git: { ...kubeconfigRow, provider: 'gitea', secret: null },
      off: { ...kubeconfigRow, enabled: false },
    };
    const { target, calls } = harness(rows);
    expect(target.validate(step({ manifests: ['a.yaml'] }), pipeline)).toEqual([]);
    expect(
      target.validate(step({ manifests: ['a.yaml'], helm: { chart: 'c', release: 'r' } }), {
        ...pipeline,
        project_id: null,
      }),
    ).toEqual(['a kubernetes step needs a project (it deploys files of its checkout)', 'manifests or helm, not both']);
    expect(target.validate(step({ integration: 'git', manifests: ['a.yaml'] }), pipeline)).toEqual([
      'integration: git is a gitea integration, not kubernetes',
      'integration: git has no kubeconfig or token (auth.secret)',
    ]);
    await expect(target.run(ctxFor(step({ integration: 'nope', manifests: ['a'] })))).rejects.toThrow(
      'integration nope not found (or not allowed for this project)',
    );
    await expect(target.run(ctxFor(step({ integration: 'off', manifests: ['a'] })))).rejects.toThrow(
      'integration off is disabled',
    );
    expect(calls).toEqual([]);
  });

  it('tells a kubeconfig from a token', () => {
    expect(isKubeconfig(KUBECONFIG)).toBe(true);
    expect(isKubeconfig('eyJhbGciOiJSUzI1NiJ9.e30.sig')).toBe(false);
    expect(isKubeconfig('clusters: []')).toBe(false);
  });
});

describe('kubernetes dry-run login (VM-2192)', () => {
  const pipeline = { id: 'P1', project_id: 'PRJ', name: 'x' };
  const signal = () => new AbortController().signal;
  const b64 = (v: string) => Buffer.from(v).toString('base64');
  const kubeconfig = (user: string, cluster = `certificate-authority-data: ${b64('CA FROM CONFIG')}`) =>
    [
      'apiVersion: v1',
      'kind: Config',
      'current-context: prod',
      'clusters:',
      '- name: other',
      '  cluster: {server: "https://192.0.2.9:6443"}',
      '- name: c',
      '  cluster:',
      '    server: https://192.0.2.5:6443',
      `    ${cluster}`,
      'users:',
      '- name: u',
      '  user:',
      `    ${user}`,
      'contexts:',
      '- name: prod',
      '  context: {cluster: c, user: u}',
    ].join('\n');
  const read =
    (extra: Record<string, string> = {}) =>
    (name: string) => {
      const all: Record<string, string> = { ...SECRETS, ...extra };
      if (!(name in all)) throw new Error(`secret ${name} not found`);
      return all[name]!;
    };
  function target(row: StepIntegration, answer: LoginAnswer = { status: 201, body: '{"status":{"allowed":true}}' }) {
    const calls: { url: string; req: LoginRequest }[] = [];
    const t = new KubernetesTarget({
      node: { runOnNode: () => Promise.reject(new Error('the dry-run runs nothing')) },
      integration: () => row,
      http: (url, req) => {
        calls.push({ url, req });
        return Promise.resolve(answer);
      },
    });
    return { t, calls };
  }

  it('a token: a SelfSubjectAccessReview of the step namespace with the bearer token and the CA', async () => {
    const { t, calls } = target(tokenRow);
    expect(await t.dryRun(step({ manifests: ['k8s/'] }), pipeline, signal(), read())).toEqual([
      {
        check: 'login',
        status: 'ok',
        detail: 'https://192.0.2.5:6443 accepts the token; it may create Deployments in namespace shop',
      },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://192.0.2.5:6443/apis/authorization.k8s.io/v1/selfsubjectaccessreviews');
    expect(calls[0]!.req).toMatchObject({
      method: 'POST',
      headers: { authorization: 'Bearer fake-k8s-token-value' },
      ca: 'CA PEM',
    });
    expect(JSON.parse(calls[0]!.req.body!)).toEqual({
      apiVersion: 'authorization.k8s.io/v1',
      kind: 'SelfSubjectAccessReview',
      spec: { resourceAttributes: { namespace: 'shop', verb: 'create', group: 'apps', resource: 'deployments' } },
    });
    // Helm keeps its releases in Secrets.
    const helm = target(tokenRow);
    await helm.t.dryRun(step({ helm: { release: 'shop', chart: 'charts/shop' } }), pipeline, signal(), read());
    expect(JSON.parse(helm.calls[0]!.req.body!).spec.resourceAttributes).toMatchObject({
      group: '',
      resource: 'secrets',
    });
    // Without a secret reader (the old callers) there is no login.
    expect(await t.dryRun(step({}), pipeline, signal())).toEqual([]);
  });

  it('a kubeconfig: its current context, inline CA, a token or a client certificate; plugins are not checked', async () => {
    const row = { ...kubeconfigRow, secret: 'KC' };
    const tok = target(row);
    const ok = await tok.t.dryRun(step({}), pipeline, signal(), read({ KC: kubeconfig('token: kc-token') }));
    expect(ok[0]).toMatchObject({
      status: 'ok',
      detail: expect.stringContaining('accepts the token of the kubeconfig'),
    });
    expect(tok.calls[0]!.url).toMatch(/^https:\/\/192\.0\.2\.5:6443\//);
    expect(tok.calls[0]!.req).toMatchObject({ headers: { authorization: 'Bearer kc-token' }, ca: 'CA FROM CONFIG' });

    const cert = target(row);
    const certConfig = kubeconfig(
      `client-certificate-data: ${b64('CERT')}\n    client-key-data: ${b64('KEY')}`,
      'insecure-skip-tls-verify: true',
    );
    await cert.t.dryRun(step({}), pipeline, signal(), read({ KC: certConfig }));
    expect(cert.calls[0]!.req).toMatchObject({ cert: 'CERT', key: 'KEY', insecure: true });
    expect(cert.calls[0]!.req.ca).toBeUndefined();

    const plugin = target(row);
    const viaExec = await plugin.t.dryRun(
      step({}),
      pipeline,
      signal(),
      read({ KC: kubeconfig('exec: {command: aws, apiVersion: client.authentication.k8s.io/v1beta1}') }),
    );
    expect(viaExec).toMatchObject([{ status: 'warn', detail: expect.stringContaining('through a plugin') }]);
    expect(plugin.calls).toHaveLength(0);

    const none = await target(row).t.dryRun(step({}), pipeline, signal(), read({ KC: kubeconfig('{}') }));
    expect(none).toMatchObject([
      { status: 'error', detail: expect.stringContaining('has no credential for its user') },
    ]);
    // A broken kubeconfig names the line, never its text.
    const broken = await target(row).t.dryRun(
      step({}),
      pipeline,
      signal(),
      read({ KC: 'apiVersion: v1\nclusters:\n- name: c\n  token: "leaked-2192\n  x: [' }),
    );
    expect(broken[0]).toMatchObject({ status: 'error', detail: expect.stringContaining('is not valid YAML') });
    expect(broken[0]!.detail).not.toContain('leaked-2192');
  });

  it('a refused credential, missing rights, a bad CA and an unreachable API server', async () => {
    const refused = await target(tokenRow, {
      status: 401,
      body: '{"kind":"Status","message":"Unauthorized"}',
    }).t.dryRun(step({}), pipeline, signal(), read());
    expect(refused).toMatchObject([{ check: 'login', status: 'error' }]);
    expect(refused[0]!.detail).toContain('refused the token of integration k8s (HTTP 401: Unauthorized)');
    expect(refused[0]!.detail).toContain('Fix: store a valid kubeconfig or service-account token as K8S_TOKEN');

    const denied = { status: 201, body: '{"status":{"allowed":false,"reason":"no RBAC policy matched"}}' };
    const manifests = await target(tokenRow, denied).t.dryRun(step({}), pipeline, signal(), read());
    expect(manifests[1]).toMatchObject({ check: 'rights', status: 'warn' });
    expect(manifests[1]!.detail).toContain('may not create Deployments in namespace shop (no RBAC policy matched)');
    const helm = await target(tokenRow, denied).t.dryRun(
      step({ helm: { release: 'r', chart: 'c' } }),
      pipeline,
      signal(),
      read(),
    );
    expect(helm[1]).toMatchObject({ check: 'rights', status: 'error' });

    const tls = await target(tokenRow, { kind: 'tls', message: 'self-signed certificate' }).t.dryRun(
      step({}),
      pipeline,
      signal(),
      read(),
    );
    expect(tls[0]).toMatchObject({ status: 'error', detail: expect.stringContaining("Fix: give the cluster's CA") });
    const away = await target(tokenRow, { kind: 'unreachable', message: 'connect ECONNREFUSED' }).t.dryRun(
      step({}),
      pipeline,
      signal(),
      read(),
    );
    expect(away[0]).toMatchObject({ status: 'warn', detail: expect.stringContaining('the step calls it from a node') });
    expect(await target(tokenRow).t.dryRun(step({}), pipeline, signal(), () => null)).toMatchObject([
      { status: 'warn', detail: expect.stringContaining('external ref') },
    ]);
  });
});
