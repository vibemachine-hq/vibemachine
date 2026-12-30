/**
 * Session secrets for nodes (SPEC §17.30.1, task 214): a node asks over its authenticated channel (`secrets.request`)
 * right before it starts a run's session and gets the env the session needs. Rules:
 * - only for a run assigned to the asking node and still `starting`/`running` (a revoked node cannot connect at all;
 *   a node that lost the run gets nothing);
 * - only over a secure channel: TLS (or a trusted proxy that terminated it) or a loopback peer, unless the owner opts
 *   in for a trusted LAN/VPN with `VIBEM_NODE_SECRETS_INSECURE=1` (SECURITY.md G2);
 * - the env holds the project-scoped vault secrets (global ones such as the Gitea admin token never leave the master)
 *   plus what registered sources add (provider auth of the run's account, task 215).
 * Every delivery is audited with the secret names, never the values.
 */
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import type { NodeChannelInfo } from '../nodes/service.js';
import type { SecretVault } from './vault.js';
import { REMOTE_CREDS_ENV } from '../git/remote-creds.js';

/** Run statuses during which a node may fetch the session env. */
const DELIVERABLE = new Set(['starting', 'running']);

/** Extra env for a run (e.g. `CLAUDE_CODE_OAUTH_TOKEN` of the run's account); values must be registered for redaction. */
export type SessionSecretSource = (run: {
  id: string;
  project_id: string;
  node_id: string;
  /** A restarted node re-adopts the running run (VM-1661): a source must not revoke or mint what the session holds. */
  adopt?: boolean;
}) => Record<string, string>;

export interface SessionSecretsOptions {
  repos: Pick<Repositories, 'runs'>;
  vault: SecretVault;
  events?: EventBus;
  /** Owner opt-in: deliver over plain ws:// to non-loopback nodes (trusted LAN/VPN). */
  allowInsecure?: boolean;
  sources?: SessionSecretSource[];
  /** Vault secrets no session gets as a project secret (VM-3120: credentials of network devices; the holder's source adds its own). */
  withheld?: () => ReadonlySet<string>;
  /**
   * Node scripts (pipeline steps, task 356) and workspace terminals (task 481): an id the node may ask for while it prepares. Its env is built
   * like a run's (project vault secrets + sources); sources tell scripts from runs by the missing run row.
   */
  scripts?: () =>
    | {
        sessionTarget(id: string): {
          id: string;
          project_id: string;
          node_id: string;
          /** A pipeline step (VM-848): none of the project's vault secrets, only what the sources add. */
          isolated?: boolean;
        } | null;
      }
    | undefined;
  /**
   * Lost runs a restarted node salvages (task VM-155): for such a run (not active any more) the env is only what
   * {@link salvageSources} add — git credentials — never vault secrets, the run token or account credentials.
   */
  salvage?: () => { sessionTarget(id: string): { id: string; project_id: string; node_id: string } | null } | undefined;
  salvageSources?: SessionSecretSource[];
}

export class SessionSecrets {
  constructor(private readonly opts: SessionSecretsOptions) {}

  /** The session env of `runId` for `nodeId`, or a thrown HttpError (`not_found`, `forbidden`). */
  forRun(
    nodeId: string,
    runId: string,
    channel: NodeChannelInfo,
    opts: { adopt?: boolean } = {},
  ): Record<string, string> {
    if (!channel.secure && !this.opts.allowInsecure) {
      throw new HttpError(
        403,
        'forbidden',
        'secrets are only delivered over TLS or loopback; connect the node with an https:// master URL or set ' +
          'VIBEM_NODE_SECRETS_INSECURE=1 on the master for a trusted network',
      );
    }
    const row = this.opts.repos.runs.get(runId);
    const salvage =
      row && !DELIVERABLE.has(row.status) && !opts.adopt ? (this.opts.salvage?.()?.sessionTarget(runId) ?? null) : null;
    if (salvage) return this.forSalvage(nodeId, salvage);
    // Re-adoption (VM-1661) is for runs only: the master must still list the run as active on this node.
    if (opts.adopt && !row) throw HttpError.notFound(`run ${runId} is not assigned to this node`);
    const script = row ? null : (this.opts.scripts?.()?.sessionTarget(runId) ?? null);
    const run = script ? { ...script, status: 'running' } : this.opts.repos.runs.get(runId);
    if (!run || run.node_id !== nodeId) throw HttpError.notFound(`run ${runId} is not assigned to this node`);
    if (!DELIVERABLE.has(run.status)) {
      throw new HttpError(403, 'forbidden', `run ${runId} is ${run.status}; secrets are only delivered to active runs`);
    }
    // A pipeline step (VM-848) gets none of the project's vault secrets, only what the sources add.
    const isolated = script !== null && 'isolated' in script && script.isolated === true;
    const { values, unreadable } = isolated
      ? { values: {}, unreadable: [] as string[] }
      : this.opts.vault.valuesForProject(run.project_id);
    const withheld = this.opts.withheld?.();
    const env: Record<string, string> = Object.fromEntries(
      Object.entries(values).filter(([name]) => !withheld?.has(name)),
    );
    for (const source of this.opts.sources ?? []) {
      const add = source({
        id: run.id,
        project_id: run.project_id,
        node_id: nodeId,
        ...(opts.adopt ? { adopt: true } : {}),
      });
      // Node-only repo credentials from several sources (provider fallback, repo credentials; task VM-178) add up;
      // a later source's entry for the same repo wins on the node.
      const remotes = mergeRemoteCreds(env[REMOTE_CREDS_ENV], add[REMOTE_CREDS_ENV]);
      Object.assign(env, add, remotes ? { [REMOTE_CREDS_ENV]: remotes } : {});
    }
    this.opts.events?.publish({
      type: 'secrets.delivered',
      actor: 'system',
      project_id: run.project_id,
      ...(script ? {} : { run_id: run.id }),
      node_id: nodeId,
      summary: `${Object.keys(env).length} secrets delivered to ${script ? 'session' : 'run'} ${run.id}${opts.adopt ? ' (re-adopted after a node restart)' : ''}`,
      data: {
        run_id: run.id,
        names: Object.keys(env).sort(),
        unreadable,
        ...(script ? { script: true } : {}),
        ...(opts.adopt ? { adopt: true } : {}),
      },
    });
    return env;
  }

  /** Git credentials of a lost run its node salvages (task VM-155). */
  private forSalvage(
    nodeId: string,
    target: { id: string; project_id: string; node_id: string },
  ): Record<string, string> {
    if (target.node_id !== nodeId) throw HttpError.notFound(`run ${target.id} is not assigned to this node`);
    const env: Record<string, string> = {};
    for (const source of this.opts.salvageSources ?? []) {
      const add = source({ id: target.id, project_id: target.project_id, node_id: nodeId });
      const remotes = mergeRemoteCreds(env[REMOTE_CREDS_ENV], add[REMOTE_CREDS_ENV]);
      Object.assign(env, add, remotes ? { [REMOTE_CREDS_ENV]: remotes } : {});
    }
    this.opts.events?.publish({
      type: 'secrets.delivered',
      actor: 'system',
      project_id: target.project_id,
      run_id: target.id,
      node_id: nodeId,
      summary: `${Object.keys(env).length} git secrets delivered to salvage lost run ${target.id}`,
      data: { run_id: target.id, names: Object.keys(env).sort(), unreadable: [], salvage: true },
    });
    return env;
  }
}

/** Two {@link REMOTE_CREDS_ENV} values (JSON arrays) as one; undefined when neither is set. */
function mergeRemoteCreds(a: string | undefined, b: string | undefined): string | undefined {
  if (!a || !b) return b ?? a;
  const list = (v: string): unknown[] => {
    try {
      const parsed: unknown = JSON.parse(v);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  };
  return JSON.stringify([...list(a), ...list(b)]);
}
