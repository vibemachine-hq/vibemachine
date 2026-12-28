import { randomBytes } from 'node:crypto';
import {
  ApiTokenCreate,
  parseTokenScope,
  TOKEN_SECRET_PREFIX,
  type ApiToken,
  type ApiTokenCreated,
  type RunStatus,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import { hashSecret } from './service.js';
import type { Principal } from './routes.js';

/** What a caller may do, independent of how it authenticated. Run grants carry their run's project. */
export type Grant =
  | { kind: 'owner' }
  | { kind: 'join' }
  /** `project: null` = global controller. */
  | { kind: 'controller'; project: string | null }
  | { kind: 'run'; run: string; project: string }
  | { kind: 'node'; node: string };

/** A valid API token and what it grants. */
export interface TokenGrant {
  token: ApiToken;
  grant: Grant;
}

/** Run states after which the run's token is dead ("expires at run end", SPEC §12). */
export const TERMINAL_RUN_STATUSES: ReadonlySet<RunStatus> = new Set([
  'succeeded',
  'failed',
  'stopped',
  'lost',
  'yielded',
  'limited',
]);

/** The name of a controller session's token (`run <id>`, task 76). */
const SESSION_TOKEN_NAME = /^run (\S+)$/;

/** The session run a caller's token belongs to: a run token's run, a session controller token's (`name: run <id>`). */
export function sessionRunId(principal: Principal | null): string | undefined {
  if (!principal || principal.via !== 'token') return undefined;
  const grant = principal.grant;
  if (grant.kind === 'run') return grant.run;
  if (grant.kind === 'controller') return SESSION_TOKEN_NAME.exec(principal.token.name)?.[1];
  return undefined;
}

/**
 * Deletes the tokens of a run: its `run:<id>` tokens and the `controller:<project>` session token of a controller run
 * (named `run <id>`). Returns how many were removed. Every terminal transition calls it (RunService, VM-2008).
 */
export function revokeRunTokenRows(apiTokens: Repositories['apiTokens'], runId: string): number {
  let n = 0;
  for (const t of apiTokens.list({ scope: `run:${runId}` })) if (apiTokens.delete(t.id)) n++;
  for (const t of apiTokens.list()) {
    if (t.scope.startsWith('controller:') && t.name === `run ${runId}` && apiTokens.delete(t.id)) n++;
  }
  return n;
}

/** `last_used_at` is written at most this often per token. */
export const TOKEN_TOUCH_INTERVAL_MS = 60_000;

export interface TokenServiceOptions {
  repos: Pick<Repositories, 'apiTokens' | 'projects' | 'runs' | 'nodes'>;
  now?: () => number;
}

/** Scoped API tokens (SPEC §12): hashed storage, subject validation, expiry and run-end checks. */
export class TokenService {
  private readonly repos: TokenServiceOptions['repos'];
  private readonly now: () => number;

  constructor(opts: TokenServiceOptions) {
    this.repos = opts.repos;
    this.now = opts.now ?? Date.now;
  }

  /**
   * Creates a token and returns its secret once. `controller:<project>` accepts a ULID or slug and is stored with the
   * project's ULID; run and node subjects must exist. Throws HttpError (400/404) for invalid input.
   */
  create(input: ApiTokenCreate): ApiTokenCreated {
    const parsed = ApiTokenCreate.safeParse(input);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => ({ path: i.path.map(String).join('.'), message: i.message }));
      throw new HttpError(400, 'validation_failed', 'invalid token request', issues);
    }
    const { name, expires_at } = parsed.data;
    const scope = this.canonicalScope(parsed.data.scope);
    if (expires_at && Date.parse(expires_at) <= this.now()) {
      throw HttpError.badRequest('expires_at is in the past');
    }
    const secret = TOKEN_SECRET_PREFIX + randomBytes(32).toString('base64url');
    const token = this.repos.apiTokens.create({
      name: name ?? '',
      hash: hashSecret(secret),
      scope,
      expires_at: expires_at ?? null,
    });
    return { token, secret };
  }

  list(): ApiToken[] {
    return this.repos.apiTokens.list();
  }

  delete(id: string): boolean {
    return this.repos.apiTokens.delete(id);
  }

  /**
   * Deletes the tokens of a run (called when the run ends or goes idle): its `run:<id>` tokens and the
   * `controller:<project>` session token of a controller run (named `run <id>`, task 76). Returns how many were removed.
   */
  revokeRunTokens(runId: string): number {
    return revokeRunTokenRows(this.repos.apiTokens, runId);
  }

  /** Recheck a stream's original token without retaining its secret or updating last_used_at. */
  active(id: string): boolean {
    const token = this.repos.apiTokens.get(id);
    return !!token && !!this.liveGrant(token, this.now());
  }

  private liveGrant(token: ApiToken, now: number): Grant | undefined {
    if (token.expires_at && Date.parse(token.expires_at) <= now) return undefined;
    return this.grantFor(token.scope, token.name);
  }

  /** Resolves a bearer secret to its grant, or undefined if unknown, expired, or its run/project/node is gone. */
  resolve(secret: string | undefined): TokenGrant | undefined {
    if (!secret || !secret.startsWith(TOKEN_SECRET_PREFIX)) return undefined;
    const token = this.repos.apiTokens.findByHash(hashSecret(secret));
    if (!token) return undefined;
    const now = this.now();
    const grant = this.liveGrant(token, now);
    if (!grant) return undefined;
    if (!token.last_used_at || now - Date.parse(token.last_used_at) >= TOKEN_TOUCH_INTERVAL_MS) {
      this.repos.apiTokens.touch(token.id, new Date(now).toISOString());
    }
    return { token, grant };
  }

  /**
   * The live grant of a stored scope; undefined when its subject no longer exists or the run has ended. A controller
   * session token (named `run <id>`, task 76) dies with its session too: ended or idle (VM-2008), whether or not the
   * path that ended it revoked it.
   */
  private grantFor(scope: string, name: string | null = null): Grant | undefined {
    const parsed = parseTokenScope(scope);
    switch (parsed?.kind) {
      case 'owner':
      case 'join':
        return { kind: parsed.kind };
      case 'controller': {
        const session = name ? SESSION_TOKEN_NAME.exec(name)?.[1] : undefined;
        const run = session ? this.repos.runs.tokenSubject(session) : undefined;
        if (run && (TERMINAL_RUN_STATUSES.has(run.status) || run.status === 'idle')) return undefined;
        if (parsed.project === null) return { kind: 'controller', project: null };
        return this.repos.projects.get(parsed.project) ? { kind: 'controller', project: parsed.project } : undefined;
      }
      case 'run': {
        const run = this.repos.runs.tokenSubject(parsed.run);
        if (!run || TERMINAL_RUN_STATUSES.has(run.status)) return undefined;
        return { kind: 'run', run: run.id, project: run.project_id };
      }
      case 'node':
        return this.repos.nodes.exists(parsed.node) ? { kind: 'node', node: parsed.node } : undefined;
      default:
        return undefined;
    }
  }

  private canonicalScope(scope: string): string {
    const parsed = parseTokenScope(scope);
    switch (parsed?.kind) {
      case 'controller': {
        if (parsed.project === null) return scope;
        const project = this.repos.projects.resolve(parsed.project);
        if (!project) throw HttpError.notFound('project not found');
        return `controller:${project.id}`;
      }
      case 'run': {
        const run = this.repos.runs.get(parsed.run);
        if (!run) throw HttpError.notFound('run not found');
        if (TERMINAL_RUN_STATUSES.has(run.status)) throw HttpError.conflict('run has already ended');
        return scope;
      }
      case 'node':
        if (!this.repos.nodes.get(parsed.node)) throw HttpError.notFound('node not found');
        return scope;
      default:
        return scope;
    }
  }
}
