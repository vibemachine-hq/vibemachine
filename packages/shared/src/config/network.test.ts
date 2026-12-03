import { describe, expect, it } from 'vitest';
import { ConfigOverridesSchema, ConfigSchema, DEFAULT_CONFIG } from './schema.js';
import { egressHost, MASTER_TLS_NAME, planRunNetwork, PROVIDER_ENDPOINTS } from './network.js';

const runId = '01JRUNAAAAAAAAAAAAAAAAAAAA';

describe('run network policy (task 178)', () => {
  it('defaults to full for every mode and validates allow rules', () => {
    expect(ConfigSchema.parse(DEFAULT_CONFIG).network.dev).toMatchObject({ policy: 'full' });
    expect(DEFAULT_CONFIG.network.test.allow).toContain('registry.npmjs.org');
    const ok = ConfigOverridesSchema.safeParse({
      network: { dev: { policy: 'allowlist', allow: ['*.example.com', '10.0.0.0/8', '1.2.3.4', 'pypi.org'] } },
    });
    expect(ok.success).toBe(true);
    for (const bad of ['http://x.com', 'Example.com', '*example.com', '10.0.0.0/33', 'a b']) {
      expect(ConfigOverridesSchema.safeParse({ network: { dev: { allow: [bad] } } }).success, bad).toBe(false);
    }
    expect(ConfigOverridesSchema.safeParse({ network: { dev: { policy: 'some' } } }).success).toBe(false);
  });

  it('full: the project network (task 364; the bridge without a project), no proxy', () => {
    expect(planRunNetwork({ runId, policy: 'full', allow: ['x.com'], provider: 'claude' })).toEqual({
      network: 'bridge',
      env: {},
    });
    expect(planRunNetwork({ runId, projectId: '01JPROJ', policy: 'full', allow: [], provider: 'claude' })).toEqual({
      network: 'vibem-proj-01jproj',
      env: {},
    });
  });

  it('allowlist: the list plus provider, git provider and master; proxy env and the master through the sidecar', () => {
    const plan = planRunNetwork({
      runId,
      policy: 'allowlist',
      allow: ['Registry.npmjs.org'],
      provider: 'codex',
      masterUrl: 'http://10.0.1.10:3100/',
      gitUrls: ['http://gitea.lan:8085', 'not a url'],
    });
    const host = egressHost(runId);
    expect(host).toBe('vibem-egress-01jrunaaaaaaaaaaaaaaaaaaaa');
    expect(plan.network).toBeUndefined();
    expect(plan.egress?.allow).toEqual([...PROVIDER_ENDPOINTS.codex, 'registry.npmjs.org', 'gitea.lan'].sort());
    expect(plan.egress?.forwards).toEqual([{ port: 3100, target: '10.0.1.10:3100' }]);
    expect(plan.env).toMatchObject({
      HTTPS_PROXY: `http://${host}:3128`,
      http_proxy: `http://${host}:3128`,
      NO_PROXY: `localhost,127.0.0.1,${host}`,
      VIBEM_API: `http://${host}:3100`,
    });
  });

  it('none: required endpoints only; an https master is allowed through the proxy instead of forwarded', () => {
    const plan = planRunNetwork({
      runId,
      policy: 'none',
      allow: ['registry.npmjs.org'],
      provider: 'claude',
      masterUrl: 'https://vibe.example.org',
    });
    expect(plan.egress).toEqual({ allow: [...PROVIDER_ENDPOINTS.claude, 'vibe.example.org'].sort() });
    expect(plan.env.NO_PROXY).not.toContain(MASTER_TLS_NAME);
    expect(plan.env.VIBEM_API).toBeUndefined();
  });

  it('an https master with the pinned internal CA (VM-34) is forwarded too, still over TLS', () => {
    const plan = planRunNetwork({
      runId,
      policy: 'allowlist',
      allow: [],
      provider: 'codex',
      masterUrl: 'https://10.0.1.10:3100',
      masterCaPinned: true,
    });
    const host = egressHost(runId);
    expect(plan.egress?.forwards).toEqual([{ port: 3100, target: '10.0.1.10:3100' }]);
    expect(plan.env.VIBEM_API).toBe(`https://${host}:3100`);
    // git reaches the read proxy as the certificate's fixed name, the sidecar's alias, never through the proxy (VM-580).
    expect(plan.egress?.aliases).toEqual([MASTER_TLS_NAME]);
    expect(plan.env.NO_PROXY).toBe(`localhost,127.0.0.1,${host},vibem-master`);
    expect(plan.env.no_proxy).toBe(plan.env.NO_PROXY);
    // Without a port the TLS default applies.
    const dflt = planRunNetwork({
      runId,
      policy: 'none',
      allow: [],
      provider: 'codex',
      masterUrl: 'https://master.example',
      masterCaPinned: true,
    });
    expect(dflt.egress?.forwards).toEqual([{ port: 3100, target: 'master.example:443' }]);
  });

  it('a browser session (task 358): direct on full, a sidecar forward on restricted networks', () => {
    const browser = { host: '172.17.0.9', port: 9222 };
    expect(planRunNetwork({ runId: 'R1', policy: 'full', allow: [], provider: 'claude', browser })).toEqual({
      network: 'bridge',
      env: { VIBEM_BROWSER_CDP: 'http://172.17.0.9:9222' },
    });
    const plan = planRunNetwork({ runId: 'R1', policy: 'none', allow: [], provider: 'codex', browser });
    expect(plan.egress?.forwards).toEqual([{ port: 9222, target: '172.17.0.9:9222' }]);
    expect(plan.env.VIBEM_BROWSER_CDP).toBe('http://vibem-egress-r1:9222');
    expect(planRunNetwork({ runId: 'R1', policy: 'none', allow: [], provider: 'codex' }).env.VIBEM_BROWSER_CDP).toBe(
      undefined,
    );
  });
});
