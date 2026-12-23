/**
 * Per-run tokens for MCP servers inside run containers (SPEC §17.44.6 "Exception", task VM-1205). An integration whose
 * "MCP for agents" toggle uses the `container` form (confirmed by the owner) gets its server rendered into the run's
 * MCP config as a stdio command with `token_env` = `${VIBEM_MCP_TOKEN_<id>}`; this service mints that token when the
 * run's node asks for the session secrets — scoped to the project's repos on the integration, read-only unless the
 * toggle's `write_tools` is on and the run may write (`integrations.ops_write`) — records how to revoke it and revokes
 * it when the run ends (and, for tokens a stopped master missed, on start and every sweep). The integration's own
 * credential never enters the run. A failed mint leaves the variable out: the node skips that server.
 */
import type { RunMode } from '@vibem/shared';
import type { Grant } from '../auth/tokens.js';
import type { Repositories } from '../db/index.js';
import type { IntegrationRow } from '../db/repositories/integrations.js';
import { runTokenEnv, toggleOf } from './mcp-proxy.js';
import type { IntegrationOpsService } from './ops.js';
import type { IntegrationService } from './service.js';

/**
 * Run states that still use their tokens. An `idle` interactive session's container is gone: its token is revoked and a
 * resumed session gets a new one when its node asks for the secrets again.
 */
const ACTIVE = new Set(['queued', 'starting', 'running']);

export interface McpRunTokenDeps {
  integrations: Pick<IntegrationService, 'rows' | 'get' | 'prepare' | 'adapterConfig' | 'adapter' | 'scrubFor'>;
  ops: Pick<IntegrationOpsService, 'may' | 'hostedName'>;
  repos: Pick<Repositories, 'runs' | 'repos' | 'integrationRunTokens'>;
  /** Registers a minted token with the redactor (logs, transcripts). */
  registerSecret?: (value: string) => void;
  /** Audit (`integration.token_minted` / `integration.token_revoked`), no values. */
  publish?: (type: string, row: IntegrationRow | null, data: Record<string, unknown>) => void;
  log?: (message: string) => void;
  now?: () => number;
}

export class McpRunTokens {
  constructor(private readonly deps: McpRunTokenDeps) {}

  /** Container-form integrations that serve runs of `projectId` in `mode` (the generated entry's rule). */
  private serving(projectId: string, mode: RunMode): IntegrationRow[] {
    return this.deps.integrations.rows().filter((row) => {
      const t = toggleOf(row);
      if (!row.enabled || !t.enabled || t.server?.transport !== 'container') return false;
      if (!(row.mcp as { token_in_runs?: unknown }).token_in_runs) return false;
      if (row.allowed_projects.length > 0 && !row.allowed_projects.includes(projectId)) return false;
      return t.modes.includes(mode);
    });
  }

  /**
   * Provider names of the project's repos the integration may act on ({@link IntegrationOpsService.hostedName}), the workspace repo first (a provider that scopes a
   * token to one repo, like GitLab, takes the first).
   */
  private async reposOn(row: IntegrationRow, projectId: string): Promise<string[]> {
    const repos = this.deps.repos.repos
      .list(projectId)
      .sort((a, b) => Number(b.role === 'workspace') - Number(a.role === 'workspace'));
    const names: string[] = [];
    for (const repo of repos) {
      const name = await this.deps.ops.hostedName(row, projectId, repo);
      if (name) names.push(name);
    }
    return names;
  }

  /**
   * The session env of a run's per-run tokens (session secrets source, asked when the node starts the session). A run
   * that already has open tokens of an integration (the node asked again) gets a fresh one; the old one is revoked.
   */
  async forRun(runId: string): Promise<Record<string, string>> {
    const run = this.deps.repos.runs.get(runId);
    if (!run || !ACTIVE.has(run.status)) return {};
    const rows = this.serving(run.project_id, run.mode as RunMode);
    const env: Record<string, string> = {};
    for (const row of rows) {
      const adapter = this.deps.integrations.adapter(row.provider);
      if (!adapter?.runTokens) continue;
      const t = toggleOf(row);
      const server = t.server as { transport: 'container'; ttl_minutes?: number };
      // A controller session acts with its project controller's rights; other runs with their mode's.
      const grant: Grant =
        run.mode === 'controller'
          ? { kind: 'controller', project: run.project_id }
          : { kind: 'run', run: run.id, project: run.project_id };
      const write = t.write_tools && this.deps.ops.may({ grant }, true, run.project_id);
      let cfg;
      try {
        await this.deps.integrations.prepare(row);
        cfg = this.deps.integrations.adapterConfig(row);
        const previous = this.deps.repos.integrationRunTokens
          .forRun(run.id)
          .filter((x) => x.integration_id === row.id && !x.revoked_at);
        const minted = await adapter.runTokens.mint(cfg, {
          run_id: run.id,
          repos: await this.reposOn(row, run.project_id),
          write,
          ttl_s: (server.ttl_minutes ?? 120) * 60,
        });
        this.deps.registerSecret?.(minted.token);
        this.deps.repos.integrationRunTokens.create({
          integration_id: row.id,
          run_id: run.id,
          token_ref: minted.ref,
          expires_at: minted.expires_at,
        });
        env[runTokenEnv(row.id)] = minted.token;
        this.deps.publish?.('integration.token_minted', row, {
          run_id: run.id,
          write,
          expires_at: minted.expires_at,
        });
        for (const old of previous) await this.revokeOne(old.id, old.integration_id, old.token_ref);
      } catch (err) {
        const message = this.deps.integrations.scrubFor(String((err as Error)?.message ?? err), cfg);
        this.deps.log?.(`per-run token of ${row.name} for run ${run.id} not minted: ${message}`);
        this.deps.publish?.('integration.token_failed', row, { run_id: run.id, error: message.slice(0, 300) });
      }
    }
    return env;
  }

  /** Revokes the open tokens of an ended run. */
  async revokeRun(runId: string): Promise<number> {
    let done = 0;
    for (const t of this.deps.repos.integrationRunTokens.forRun(runId)) {
      if (t.revoked_at) continue;
      if (await this.revokeOne(t.id, t.integration_id, t.token_ref, t.expires_at)) done++;
    }
    return done;
  }

  /**
   * Revokes open tokens whose run ended or is gone (a master that was down at run end; failed revokes); tokens past
   * their expiry are closed without a call when the revoke keeps failing.
   */
  async sweep(): Promise<number> {
    let done = 0;
    for (const t of this.deps.repos.integrationRunTokens.open()) {
      const run = this.deps.repos.runs.get(t.run_id);
      if (run && ACTIVE.has(run.status)) continue;
      if (await this.revokeOne(t.id, t.integration_id, t.token_ref, t.expires_at)) done++;
    }
    return done;
  }

  private async revokeOne(id: string, integrationId: string, ref: string, expiresAt?: string | null): Promise<boolean> {
    const repo = this.deps.repos.integrationRunTokens;
    const row = this.deps.integrations.rows().find((r) => r.id === integrationId) ?? null;
    const adapter = row ? this.deps.integrations.adapter(row.provider) : undefined;
    const expired = !!expiresAt && Date.parse(expiresAt) <= (this.deps.now ?? Date.now)();
    if (!row || !adapter?.runTokens) {
      // Nothing can revoke it any more (integration removed, provider gone): close it, the audit says why.
      repo.markRevoked(id);
      this.deps.publish?.('integration.token_revoked', row, { ref_id: id, revoked: false, reason: 'integration_gone' });
      return true;
    }
    let cfg;
    try {
      await this.deps.integrations.prepare(row);
      cfg = this.deps.integrations.adapterConfig(row);
      await adapter.runTokens.revoke(cfg, ref);
      repo.markRevoked(id);
      this.deps.publish?.('integration.token_revoked', row, { ref_id: id, revoked: true });
      return true;
    } catch (err) {
      const message = this.deps.integrations.scrubFor(String((err as Error)?.message ?? err), cfg);
      if (expired) {
        repo.markRevoked(id);
        this.deps.publish?.('integration.token_revoked', row, { ref_id: id, revoked: false, reason: 'expired' });
        return true;
      }
      repo.noteRevokeError(id, message);
      this.deps.log?.(`per-run token ${id} of ${row.name} not revoked yet: ${message}`);
      return false;
    }
  }
}
