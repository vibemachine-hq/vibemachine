/**
 * A minimal OCI registry adapter, **test-only** (task VM-822): the worked example of the integration test kit — it
 * passes the contract suite live against `registry:2` from `scripts/it-services.mjs` and on the fixtures recorded
 * there (`fixtures/integrations/registry2-*.json`), in the normal gate. The real registry adapters (`oci`, `harbor`,
 * `ghcr`, …) come with M16 and replace this example as the suite's first real subject.
 */
import type {
  IntegrationAdapter,
  IntegrationCapability,
  IntegrationConfig,
  IntegrationHealthOutcome,
  IntegrationTestOutcome,
} from '@vibem/shared';
import { fetchFailure, type FetchLike } from '../src/git/fetch.js';

const TIMEOUT_MS = 5000;

type Answer = { status: number; headers: Headers } | { error: string };

export class ExampleOciAdapter implements IntegrationAdapter {
  readonly name = 'oci';
  readonly kinds = ['registry'] as const;
  readonly authMethods = ['basic', 'none'] as const;
  readonly capabilities = { dryRun: true };
  readonly needsUrl = true;

  constructor(private readonly fetchFn: FetchLike) {}

  private async get(cfg: IntegrationConfig, path: string): Promise<Answer> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (cfg.auth.method === 'basic' && cfg.auth.secret) {
      headers.authorization = `Basic ${Buffer.from(`${cfg.auth.username ?? ''}:${cfg.auth.secret}`).toString('base64')}`;
    }
    try {
      const res = await this.fetchFn(`${(cfg.url ?? '').replace(/\/$/, '')}${path}`, {
        method: 'GET',
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      await res.arrayBuffer(); // drain
      return { status: res.status, headers: res.headers };
    } catch (err) {
      return { error: fetchFailure(err, TIMEOUT_MS) };
    }
  }

  private async probe(cfg: IntegrationConfig): Promise<IntegrationTestOutcome> {
    const base = await this.get(cfg, '/v2/');
    if ('error' in base) return { ok: false, reachable: false, capabilities: [], error: base.error };
    if (base.status === 401 || base.status === 403) {
      return { ok: false, reachable: true, capabilities: [], error: `credential rejected (${base.status})` };
    }
    if (base.status !== 200) {
      return { ok: false, reachable: true, capabilities: [], error: `registry answered ${base.status}` };
    }
    const catalog = await this.get(cfg, '/v2/_catalog?n=1');
    const catalogOk = !('error' in catalog) && catalog.status === 200;
    const caps: IntegrationCapability[] = [
      { name: 'registry.pull', ok: true, missing_scopes: [], detail: null },
      { name: 'registry.push', ok: true, missing_scopes: [], detail: 'assumed: the login grants push' },
      {
        name: 'registry.delete',
        ok: false,
        missing_scopes: [],
        detail: 'not detectable without deleting a manifest',
      },
      {
        name: 'registry.catalog',
        ok: catalogOk,
        missing_scopes: catalogOk ? [] : ['registry:catalog:*'],
        detail: catalogOk ? null : 'the catalog endpoint was refused',
      },
    ];
    return {
      ok: true,
      reachable: true,
      version: base.headers.get('docker-distribution-api-version'),
      identity: cfg.auth.username,
      capabilities: caps,
    };
  }

  test(cfg: IntegrationConfig): Promise<IntegrationTestOutcome> {
    return this.probe(cfg);
  }

  async detect(cfg: IntegrationConfig): Promise<readonly IntegrationCapability[]> {
    const r = await this.probe(cfg);
    if (!r.reachable) throw new Error(r.error ?? 'unreachable');
    return r.capabilities;
  }

  async health(cfg: IntegrationConfig): Promise<IntegrationHealthOutcome> {
    const r = await this.get(cfg, '/v2/');
    if ('error' in r) return { ok: false, error: r.error };
    if (r.status === 401 || r.status === 403) {
      return { ok: false, error: `credential rejected (${r.status})`, revoked: true };
    }
    return r.status === 200 ? { ok: true } : { ok: false, error: `registry answered ${r.status}` };
  }
}
