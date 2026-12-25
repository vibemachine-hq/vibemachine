/**
 * Deploy targets as integrations (VM-2703): the `docker`, `kubernetes` and `portainer` adapters of kind `deploy`. Their
 * Test and health check log in from the master exactly as a pipeline's dry-run does (VM-2192, `dryRun` of the pipeline
 * targets) and change nothing: Docker answers its version, Kubernetes a SelfSubjectAccessReview, Portainer its
 * environments.
 *
 * Only the login counts. What a step adds (the Portainer environment, the namespace and its rights) is not part of the
 * integration and is checked by the pipeline's dry-run.
 *
 * Pipeline steps connect from a node, so a target the master cannot reach may still work: such a test is `not_tested`
 * (neither ok nor failed) and health stays `unknown`. The `ssh` provider has no adapter: pipelines do not use it yet.
 */
import {
  INTEGRATION_SETTING_FIELDS,
  type IntegrationAdapter,
  type IntegrationCapability,
  type IntegrationConfig,
  type IntegrationHealthOutcome,
  type IntegrationKind,
  type IntegrationTestOutcome,
  type PipelineCheck,
  type PipelineStep,
} from '@vibem/shared';
import type { DryRunSecret, PipelineTargetPipeline } from '../pipelines/targets.js';
import { DockerTarget, dockerEndpoint, dockerHostOf, type DockerTargetOptions } from '../pipelines/targets/docker.js';
import { HostKeys } from '../pipelines/targets/host-keys.js';
import { KubernetesTarget } from '../pipelines/targets/kubernetes.js';
import type { LoginHttp } from '../pipelines/targets/login-http.js';
import { PortainerTarget, type StepIntegration } from '../pipelines/targets/portainer.js';

export const DEPLOY_PROVIDERS = ['docker', 'kubernetes', 'portainer'] as const;
export type DeployProvider = (typeof DEPLOY_PROVIDERS)[number];

export interface DeployAdapterDeps extends Pick<DockerTargetOptions, 'sshBin' | 'tlsVersion' | 'keyscan'> {
  /** The request to Kubernetes and Portainer (a fake in tests). */
  http?: LoginHttp;
}

/** Stand-ins for the vault names a step's integration carries: the values are in the config already. */
const SECRET = '<secret>';
const extraRef = (key: string) => `<extra:${key}>`;

const NOT_CHECKED = /^not checked: /;
/** The target answered and refused the credential itself (not a TLS or address problem). */
const REFUSED = /\brefused the (?:API token|login of|.+ of integration )/;

const FROM_A_NODE = 'pipeline steps connect from a node, which may reach it';

const noNode = {
  runOnNode: () => Promise.reject(new Error('an integration test runs nothing on a node')),
};

export class DeployIntegrationAdapter implements IntegrationAdapter {
  readonly kinds: readonly IntegrationKind[] = ['deploy'];
  readonly capabilities = { dryRun: true };
  readonly authMethods: IntegrationAdapter['authMethods'];
  readonly needsUrl: boolean;
  readonly settingsFields: NonNullable<IntegrationAdapter['settingsFields']>;

  constructor(
    readonly name: DeployProvider,
    private readonly deps: DeployAdapterDeps = {},
  ) {
    this.authMethods = name === 'docker' ? ['token', 'ssh_key'] : ['token'];
    // Docker's address is its docker_host setting; a kubeconfig names its API server.
    this.needsUrl = name === 'portainer';
    this.settingsFields = INTEGRATION_SETTING_FIELDS[name] ?? [];
  }

  async detect(cfg: IntegrationConfig): Promise<readonly IntegrationCapability[]> {
    const r = await this.test(cfg);
    if (!r.ok) throw new Error(r.error ?? 'the test failed');
    return r.capabilities;
  }

  async test(cfg: IntegrationConfig): Promise<IntegrationTestOutcome> {
    const none = { ok: false, capabilities: [] };
    const problem = this.setupProblem(cfg);
    if (problem) return { ...none, reachable: false, error: problem };
    const checks = await this.login(cfg);
    // Without a pin, a host key check only fails when no SSH connection came about: no credential was tried.
    const hostKey = checks.find((c) => c.check === 'host key' && c.status !== 'ok');
    const login = checks.find((c) => c.check === 'login');
    const unreached = hostKey
      ? `the master got no SSH answer from the Docker host (${hostKey.detail}); ${FROM_A_NODE}`
      : login && NOT_CHECKED.test(login.detail)
        ? this.words(login.detail)
        : null;
    if (unreached) {
      return { ...none, reachable: false, not_tested: true, error: `not tested: ${unreached}` };
    }
    const failed = login ?? checks.find((c) => c.status === 'error');
    if (!login || login.status === 'error') {
      return {
        ...none,
        reachable: login !== undefined,
        error: this.words(failed?.detail ?? 'the login was not tried'),
      };
    }
    const detail = this.words(login.detail);
    const version = /Docker engine (\d\S*)/.exec(detail)?.[1] ?? null;
    return {
      ok: true,
      reachable: true,
      version,
      identity: null,
      capabilities: [{ name: 'deploy', ok: true, missing_scopes: [], detail }],
      error: null,
    };
  }

  async health(cfg: IntegrationConfig): Promise<IntegrationHealthOutcome> {
    const r = await this.test(cfg);
    if (r.ok) return { ok: true };
    const error = r.error ?? 'the login failed';
    if (r.not_tested) return { ok: false, unchecked: true, error };
    return { ok: false, error, ...(REFUSED.test(error) ? { revoked: true } : {}) };
  }

  /** What is missing before a login can be tried. */
  private setupProblem(cfg: IntegrationConfig): string | null {
    const { secret, extra } = cfg.auth;
    if (this.name === 'portainer') {
      if (!cfg.url) return 'the URL of Portainer is missing';
      return secret ? null : 'the API token is missing';
    }
    if (this.name === 'kubernetes') return secret ? null : 'the kubeconfig or service-account token is missing';
    const host = dockerHostOf(cfg.settings);
    if (!host) return 'the Docker host is missing (tcp://host:2376 or ssh://user@host)';
    let kind: 'tls' | 'ssh';
    try {
      kind = dockerEndpoint(host).kind;
    } catch (err) {
      return `Docker host ${(err as Error).message}`;
    }
    if (!secret) return kind === 'ssh' ? 'the SSH key is missing' : 'the TLS client key is missing';
    if (kind === 'tls' && (!extra.ca || !extra.cert)) {
      return 'tcp:// needs TLS: add the CA certificate and the client certificate (plain tcp is refused)';
    }
    return null;
  }

  /** The dry-run's checks of a step that names only this integration. */
  private async login(cfg: IntegrationConfig): Promise<PipelineCheck[]> {
    const row: StepIntegration = {
      provider: this.name,
      url: cfg.url,
      secret: SECRET,
      enabled: true,
      extra: Object.fromEntries(Object.keys(cfg.auth.extra).map((k) => [k, extraRef(k)])),
      settings: { ...cfg.settings },
    };
    const values = new Map<string, string | null>([
      [SECRET, cfg.auth.secret],
      ...Object.entries(cfg.auth.extra).map(([k, v]) => [extraRef(k), v] as [string, string]),
    ]);
    const secret: DryRunSecret = (name) => values.get(name) ?? null;
    const integration = () => row;
    const http = this.deps.http ? { http: this.deps.http } : {};
    const pipeline: PipelineTargetPipeline = { id: null, project_id: null, name: 'integration test' };
    const step = (target: Partial<PipelineStep['target']>) =>
      ({ name: 'integration test', target: { kind: this.name, ...target } }) as PipelineStep;
    switch (this.name) {
      case 'portainer':
        // Any environment: the one a step names is its own check, ignored here.
        return new PortainerTarget({ node: noNode, integration, ...http }).dryRun(
          step({ portainer: { integration: cfg.name, endpoint: '1', stack: 'test' } }),
          pipeline,
          undefined,
          secret,
        );
      case 'kubernetes':
        return new KubernetesTarget({ node: noNode, integration, ...http }).dryRun(
          step({ kubernetes: { integration: cfg.name, namespace: 'default' } }),
          pipeline,
          undefined,
          secret,
        );
      case 'docker': {
        const { sshBin, tlsVersion, keyscan } = this.deps;
        const pins = { get: () => null, pin: () => undefined };
        // No retries of a closed connection (up to 48 s): the owner waits for the answer.
        const hostKeys = new HostKeys({ pins, retryDelaysMs: [], ...(keyscan ? { keyscan } : {}) });
        return new DockerTarget({
          node: noNode,
          pins,
          hostKeys,
          integration,
          ...(sshBin ? { sshBin } : {}),
          ...(tlsVersion ? { tlsVersion } : {}),
        }).dryRun(step({ docker: { integration: cfg.name } }), pipeline, undefined, secret);
      }
    }
  }

  /** A dry-run's text without the step's words: no vault names, no pipeline fields. */
  private words(detail: string): string {
    return detail
      .replace(NOT_CHECKED, '')
      .replace(/; the step (?:calls it|connects) from a node$/, `; ${FROM_A_NODE}`)
      .replace(/; environment .*$/, '')
      .replace(/; it may create .*$/, '')
      .replace(' (auth.extra.ca); or store a kubeconfig as auth.secret', '; or store a kubeconfig instead')
      .replace('(auth.extra.ca, or ', '(the CA certificate field, or ')
      .replace('ca_secret, cert_secret and key_secret', 'the CA, the client certificate and the client key')
      .replace(`store it as ${SECRET}`, 'store it in this integration')
      .replace(/store (a valid .+?) as <secret>/, 'store $1 in this integration')
      .replace(`with key ${SECRET}`, 'with this key')
      .replaceAll(` ${SECRET}`, '');
  }
}
