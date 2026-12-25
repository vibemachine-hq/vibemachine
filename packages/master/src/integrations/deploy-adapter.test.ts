// Deploy targets as integrations (VM-2703): the shared adapter contract for docker, kubernetes and portainer with faked
// logins, what counts as not tested, and texts without vault names or pipeline fields.
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IntegrationConfig } from '@vibem/shared';
import { afterAll, describe, expect, it } from 'vitest';
import { contractConfig, describeIntegrationAdapterContract } from '../../test/integration-contract.js';
import type { LoginAnswer, LoginHttp, LoginRequest } from '../pipelines/targets/login-http.js';
import { DeployIntegrationAdapter, type DeployAdapterDeps, type DeployProvider } from './deploy-adapter.js';

const TOKEN = 'fake-deploy-credential-4711';
const HOST_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGZha2VmYWtlZmFrZWZha2VmYWtlZmFrZWZha2VmYWtl';

const http = (answer: LoginAnswer, seen: { url: string; req: LoginRequest }[] = []): LoginHttp => {
  return (url, req) => {
    seen.push({ url, req });
    return Promise.resolve(answer);
  };
};
const refusedConnection: LoginAnswer = { kind: 'unreachable', message: 'connect ECONNREFUSED 192.0.2.7:443' };

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

/** An `ssh` that prints `out`/`err` and exits with `code`. */
function fakeSsh(code: number, out: string, err = ''): string {
  const dir = mkdtempSync(join(tmpdir(), 'vibem-fake-ssh-'));
  dirs.push(dir);
  const bin = join(dir, 'ssh');
  writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' '${out}'\nprintf '%s\\n' '${err}' >&2\nexit ${code}\n`);
  chmodSync(bin, 0o755);
  return bin;
}

const make = (
  name: DeployProvider,
  deps: DeployAdapterDeps,
  over: Parameters<typeof contractConfig>[2] = {},
): { adapter: DeployIntegrationAdapter; config: IntegrationConfig } => {
  const adapter = new DeployIntegrationAdapter(name, deps);
  return { adapter, config: contractConfig(adapter, TOKEN, over) };
};
const kube = { auth: { extra: { ca: 'fake-cluster-ca-pem' } } };
const dockerSsh = { url: null, settings: { docker_host: 'ssh://deploy@docker.example.com' } };
const dockerTls = {
  url: null,
  settings: { docker_host: 'tcp://docker.example.com:2376' },
  auth: { extra: { ca: 'fake-engine-ca-pem', cert: 'fake-client-cert-pem' } },
};
const keyscan = () => Promise.resolve([HOST_KEY]);

describeIntegrationAdapterContract('portainer', {
  setup: (s) =>
    s === 'missing_scopes'
      ? null
      : make('portainer', {
          http: http(
            s === 'ok'
              ? { status: 200, body: '[{"Id":7,"Name":"prod"}]' }
              : s === 'unauthorized'
                ? { status: 401, body: '{"message":"Invalid API key"}' }
                : refusedConnection,
          ),
        }),
});

describeIntegrationAdapterContract('kubernetes', {
  setup: (s) =>
    s === 'missing_scopes'
      ? null
      : make(
          'kubernetes',
          {
            http: http(
              s === 'ok'
                ? { status: 201, body: '{"status":{"allowed":false}}' }
                : s === 'unauthorized'
                  ? { status: 401, body: '{"message":"Unauthorized"}' }
                  : refusedConnection,
            ),
          },
          kube,
        ),
});

describeIntegrationAdapterContract('docker over SSH', {
  setup: (s) =>
    s === 'missing_scopes'
      ? null
      : make(
          'docker',
          {
            keyscan: s === 'unreachable' ? () => Promise.reject(new Error('connect: connection refused')) : keyscan,
            sshBin:
              s === 'ok'
                ? fakeSsh(0, '27.3.1')
                : fakeSsh(255, '', 'deploy@docker.example.com: Permission denied (publickey).'),
          },
          dockerSsh,
        ),
});

describe('deploy targets as integrations (VM-2703)', () => {
  it('portainer: sends the token to the environments list; the answer names no environment of a step', async () => {
    const seen: { url: string; req: LoginRequest }[] = [];
    const { adapter, config } = make('portainer', { http: http({ status: 200, body: '[]' }, seen) });
    const r = await adapter.test(config);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      url: 'https://provider.example.com/api/endpoints',
      req: { headers: { 'X-API-Key': TOKEN } },
    });
    expect(r).toMatchObject({ ok: true, error: null });
    expect(r.capabilities[0]?.detail).toBe('Portainer https://provider.example.com accepts the token');
  });

  it('a target only a node may reach is not tested: neither ok nor a failed health check', async () => {
    const { adapter, config } = make('portainer', { http: http(refusedConnection) });
    expect(await adapter.test(config)).toMatchObject({
      ok: false,
      not_tested: true,
      error:
        'not tested: the master cannot reach https://provider.example.com (connect ECONNREFUSED 192.0.2.7:443); ' +
        'pipeline steps connect from a node, which may reach it',
    });
    expect(await adapter.health(config)).toMatchObject({ unchecked: true });
  });

  it('refusals read without vault names', async () => {
    const no = http({ status: 401, body: '{"message":"nope"}' });
    const p = make('portainer', { http: no });
    expect((await p.adapter.test(p.config)).error).toBe(
      'Portainer refused the API token (HTTP 401: nope). Fix: create an access token in Portainer (My account › Access tokens) and store it in this integration',
    );
    const k = make('kubernetes', { http: no }, kube);
    const kubeError = (await k.adapter.test(k.config)).error;
    expect(kubeError).toMatch(/refused the token of integration kubernetes-contract \(HTTP 401: nope\)/);
    expect(kubeError).toMatch(/store a valid kubeconfig or service-account token in this integration/);
    const d = make('docker', { keyscan, sshBin: fakeSsh(255, '', 'Permission denied (publickey).') }, dockerSsh);
    expect((await d.adapter.test(d.config)).error).toMatch(
      /refused the login of deploy with this key: Permission denied \(publickey\)\. Fix: /,
    );
    for (const s of [p, k, d]) expect((await s.adapter.test(s.config)).error).not.toMatch(/<secret>|<extra/);
  });

  it('kubernetes: a kubeconfig that logs in through a plugin is not tested; a token without a CA is an error', async () => {
    const config = `apiVersion: v1
kind: Config
current-context: c
clusters: [{ name: c, cluster: { server: 'https://k8s.example.com' } }]
contexts: [{ name: c, context: { cluster: c, user: u } }]
users: [{ name: u, user: { exec: { command: aws } } }]
`;
    const plugin = make('kubernetes', { http: http(refusedConnection) }, { url: null, auth: { secret: config } });
    expect(await plugin.adapter.test(plugin.config)).toMatchObject({
      not_tested: true,
      error: expect.stringMatching(/^not tested: the kubeconfig logs in through a plugin/) as string,
    });
    const noCa = make('kubernetes', { http: http(refusedConnection) });
    const r = await noCa.adapter.test(noCa.config);
    expect(r.not_tested).toBeUndefined();
    expect(r.error).toBe(
      'integration kubernetes-contract has a token but no CA certificate; or store a kubeconfig instead',
    );
    const tls = http({ kind: 'tls', message: 'self-signed certificate' });
    const badCa = make('kubernetes', { http: tls }, kube);
    expect((await badCa.adapter.test(badCa.config)).error).toMatch(
      /give the cluster's CA certificate \(the CA certificate field, /,
    );
  });

  it('docker: the engine version over SSH and TLS; a missing certificate or host is said before any login', async () => {
    const ssh = make('docker', { keyscan, sshBin: fakeSsh(0, '27.3.1') }, dockerSsh);
    expect(await ssh.adapter.test(ssh.config)).toMatchObject({ ok: true, version: '27.3.1' });
    const silent = make('docker', { keyscan: () => Promise.resolve([]) }, dockerSsh);
    expect(await silent.adapter.test(silent.config)).toMatchObject({
      not_tested: true,
      error: expect.stringMatching(/^not tested: the master got no SSH answer from the Docker host /) as string,
    });
    const creds: unknown[] = [];
    const tls = make(
      'docker',
      {
        tlsVersion: (_h, _p, c) => {
          creds.push(c);
          return Promise.resolve({ version: '27.3.1 (API 1.47)' });
        },
      },
      dockerTls,
    );
    expect(await tls.adapter.test(tls.config)).toMatchObject({ ok: true, version: '27.3.1' });
    expect(creds).toEqual([{ ca: 'fake-engine-ca-pem', cert: 'fake-client-cert-pem', key: TOKEN }]);
    const bad = make(
      'docker',
      { tlsVersion: () => Promise.resolve({ kind: 'refused', message: 'bad certificate' }) },
      dockerTls,
    );
    expect((await bad.adapter.test(bad.config)).error).toMatch(
      /check the CA, the client certificate and the client key/,
    );
    // A TLS problem may be the engine's certificate: not proof of a revoked credential.
    expect((await bad.adapter.health(bad.config)).revoked).toBeUndefined();
    const plain = make('docker', {}, { settings: { docker_host: 'tcp://docker.example.com' } });
    expect((await plain.adapter.test(plain.config)).error).toMatch(/needs TLS/);
    const none = make('docker', {});
    expect((await none.adapter.test(none.config)).error).toMatch(/Docker host is missing/);
  });
});
