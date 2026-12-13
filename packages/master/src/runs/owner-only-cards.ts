/**
 * Owner-only refusals become `owner_action` cards by themselves (task VM-1767): when a controller or chat session's
 * call answers 403 `owner_only` with an offerable call (`owner_action: true`, see `ownerOnlyDetails`), the master
 * files the card in that session's chat — the exact call, the session's why and a diff — and names it in the 403
 * (`details.owner_action_request`). On Apply the master runs the call once with the owner's credentials and the session
 * gets the result as a message (ChatRequests `applyOwnerAction`); Reject sends the reason. One card per call: the same
 * call (method, path, body) while its card is pending answers that card again. The session's CLI (`--why`, its
 * command line) and `vibem-mcp` (a tool's `why`) say what the owner reads through the `x-vibem-call-context` header.
 *
 * Not offered: refused kinds, credentials and danger switches (`owner_action: false` in the details), reads, callers
 * that are not a live controller or chat session (an owner-made controller token, a dev run) — their 403 stands.
 */
import {
  OWNER_ACTION_DIFF_MAX,
  OWNER_ACTION_METHODS,
  valueAtPath,
  type CallContext,
  type ChatRequest,
  type ChatRequestOwnerActionSpec,
  type JsonObject,
} from '@vibem/shared';
import type { Principal } from '../auth/routes.js';
import { TERMINAL_RUN_STATUSES } from '../auth/tokens.js';
import type { Repositories } from '../db/index.js';
import type { ChatRequests } from './chat-requests.js';

/** The refused call as `ownerOnlyDetails` names it. */
export interface RefusedCall {
  operation: string;
  method: string;
  path: string;
  body?: unknown;
  owner_action: boolean;
  actor?: string;
  /** Config keys or fields the refusal named (field-level refusals). */
  paths?: unknown;
  fields?: unknown;
}

export interface OwnerOnlyCardsDeps {
  repos: Pick<Repositories, 'runs' | 'chatRequests' | 'config' | 'projects'>;
  requests: Pick<ChatRequests, 'create'>;
}

/** The session run a token belongs to: a run token's run, a session controller token's (`name: run <id>`). */
function sessionRunId(principal: Principal | null): string | undefined {
  if (!principal || principal.via !== 'token') return undefined;
  const grant = principal.grant;
  if (grant.kind === 'run') return grant.run;
  if (grant.kind === 'controller') return /^run (\S+)$/.exec(principal.token.name)?.[1];
  return undefined;
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

const shown = (v: unknown) => (v === undefined ? '(not set)' : JSON.stringify(v));

/** Dotted paths of a merge patch's leaves (arrays, scalars, null and `{"$null": true}` are leaves). */
function leafPaths(doc: unknown, prefix = ''): string[] {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || '$null' in doc) return prefix ? [prefix] : [];
  const out = Object.entries(doc).flatMap(([k, v]) => leafPaths(v, prefix ? `${prefix}.${k}` : k));
  return out.length > 0 || !prefix ? out : [prefix];
}

/**
 * A preview of the effect: for a config patch each key it sets, the stored value against the proposed one (`-`/`+`
 * lines); else the refused fields (or the whole body) as `+` lines, a DELETE its path.
 */
export function refusedCallDiff(call: RefusedCall, current: (key: string) => unknown): string | undefined {
  const keys = [call.paths, call.fields].flatMap((v) => (Array.isArray(v) ? v.map(String) : []));
  const body = call.body;
  if (call.operation === 'patchConfig' || call.operation === 'patchProjectConfig') {
    // The keys the patch sets (a legacy key the master maps elsewhere shows as written); the refused ones without.
    const leaves = leafPaths(body);
    const changed = leaves.length > 0 ? leaves : keys;
    const lines = changed.flatMap((k) => [`- ${k}: ${shown(current(k))}`, `+ ${k}: ${shown(valueAtPath(body, k))}`]);
    return lines.length > 0 ? lines.join('\n').slice(0, OWNER_ACTION_DIFF_MAX) : undefined;
  }
  if (body === undefined || body === null) return call.method === 'DELETE' ? `- ${call.path}` : undefined;
  const lines =
    typeof body === 'object' && !Array.isArray(body)
      ? (keys.length > 0 ? keys : Object.keys(body)).map((k) => `+ ${k}: ${shown(valueAtPath(body, k))}`)
      : [`+ ${JSON.stringify(body)}`];
  return lines.join('\n').slice(0, OWNER_ACTION_DIFF_MAX);
}

export class OwnerOnlyCards {
  constructor(private readonly deps: OwnerOnlyCardsDeps) {}

  /**
   * Files (or finds) the card of a refused owner-only call; undefined when it is not offerable or the caller is not a
   * live controller or chat session. Never throws: a card that cannot be filed leaves the plain 403.
   */
  offer(principal: Principal | null, call: RefusedCall, context: CallContext = {}): ChatRequest | undefined {
    if (call.owner_action !== true || !(OWNER_ACTION_METHODS as readonly string[]).includes(call.method)) {
      return undefined;
    }
    const runId = sessionRunId(principal);
    const run = runId ? this.deps.repos.runs.get(runId) : undefined;
    if (!run || (run.mode !== 'controller' && run.mode !== 'chat') || TERMINAL_RUN_STATUSES.has(run.status)) {
      return undefined;
    }
    const same = this.deps.repos.chatRequests.listByRun(run.id, ['pending']).find((r) => {
      if (r.kind !== 'owner_action') return false;
      const s = r.spec as ChatRequestOwnerActionSpec;
      return s.method === call.method && s.path === call.path && sameJson(s.body, call.body);
    });
    if (same) return same;
    const diff = refusedCallDiff(call, (key) => this.stored(call, run.project_id, key));
    const what = context.command
      ? `\`${context.command}\` (${call.operation}, owner only)`
      : `\`${call.method} ${call.path}\` (${call.operation}, owner only)`;
    const spec = {
      title: `${context.title ? `${context.title}: ` : ''}${call.method} ${call.path}`.slice(0, 200),
      method: call.method,
      path: call.path,
      ...(call.body !== undefined ? { body: call.body } : {}),
      what,
      why:
        context.why ??
        `My session's token may not make this owner-only call (${call.operation}); no reason was given with it.`,
      ...(diff ? { diff } : {}),
    } as ChatRequestOwnerActionSpec;
    try {
      return this.deps.requests.create(
        run.id,
        { kind: 'owner_action', spec },
        principal?.grant,
        call.actor ?? `run:${run.id}`,
      );
    } catch {
      return undefined;
    }
  }

  /** The stored value of a config key in the layer the call patches (global, or the project's overrides). */
  private stored(call: RefusedCall, sessionProject: string, key: string): unknown {
    if (call.operation === 'patchConfig') return valueAtPath(this.deps.repos.config.get()?.data ?? {}, key);
    const ref = decodeURIComponent(/^\/projects\/([^/?]+)\/config/.exec(call.path)?.[1] ?? '');
    const project = ref
      ? (this.deps.repos.projects.get(ref) ?? this.deps.repos.projects.getBySlug(ref))
      : this.deps.repos.projects.get(sessionProject);
    return valueAtPath((project?.config_overrides ?? {}) as JsonObject, key);
  }
}
