/**
 * Owner confirmations of destructive controller calls (SPEC §10 "destructive changes ask the owner", task 147).
 * Routes flagged `destructive` in the shared registry (archive a project, remove a repo or volume, apply a prune or disk
 * GC, change the MCP catalog) refuse a controller token's call with **409 `confirmation_required`** and raise an
 * `approval` inbox item (gate `confirm`, options approve/reject) that only the owner can answer — in the Inbox or in
 * the controller chat. The controller repeats exactly the same call with `X-Vibem-Confirm: <item id>`; the master runs
 * it only when the item was approved by the owner within {@link CONFIRM_TTL_MS}, belongs to the same controller, names
 * the same operation with the same params/query/body (fingerprint) and was not used before (one use). Owners and runs
 * are not affected (runs cannot call these routes at all).
 *
 * `ask` permissions (task VM-899) use the same card and the same repeat: a capability set to `ask` for the caller's role
 * (a run or a controller) makes the call answer `409 confirmation_required` with an approval item that names the role,
 * the capability and the deciding layer; the approved repeat runs once.
 */
import { createHash } from 'node:crypto';
import {
  capability as capabilityOf,
  isDestructive,
  ROLE_LABELS,
  type PermissionEntry,
  type RouteDef,
} from '@vibem/shared';
import type { Grant } from '../auth/tokens.js';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import { CONFIRM_GATE, type InboxService } from '../inbox/service.js';

/** How long an approval can be used after the owner answered it. */
export const CONFIRM_TTL_MS = 24 * 60 * 60 * 1000;
const SHOWN_JSON_MAX = 2000;

type Repos = Pick<Repositories, 'confirmations' | 'inbox' | 'projects'>;

export interface ConfirmationCheck {
  /** Marks the confirmation used and resolves its item; call after the confirmed call succeeded. */
  commit(): void;
}

/** JSON with sorted object keys (equal requests fingerprint equally regardless of key order). */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

const isEmpty = (v: unknown) =>
  v === undefined || v === null || (typeof v === 'object' && Object.keys(v as object).length === 0);

export function confirmFingerprint(
  operationId: string,
  raw: { params: unknown; query: unknown; body: unknown },
): string {
  const norm = (v: unknown) => (isEmpty(v) ? null : v);
  return createHash('sha256')
    .update(stableJson({ op: operationId, params: norm(raw.params), query: norm(raw.query), body: norm(raw.body) }))
    .digest('hex');
}

function shown(value: unknown): string {
  const text = JSON.stringify(value, null, 2) ?? 'null';
  return text.length > SHOWN_JSON_MAX ? `${text.slice(0, SHOWN_JSON_MAX - 1)}…` : text;
}

export class ConfirmationService {
  private readonly now: () => number;

  constructor(
    private readonly opts: {
      repos: Repos;
      inbox: Pick<InboxService, 'raiseConfirmation' | 'closeConfirmation'>;
      now?: () => number;
      /**
       * Extra lines for an operation's confirmation item (task VM-461: a SQL write's dry run and row count); null or
       * undefined adds nothing.
       */
      preview?: (
        operationId: string,
        raw: { params: unknown; query: unknown; body: unknown },
      ) => string | null | undefined;
    },
  ) {
    this.now = opts.now ?? Date.now;
  }

  /**
   * Checks a call before it runs. Returns undefined when no confirmation is needed (not a controller, not a
   * destructive call), a check to commit after success when the confirmation is valid, and throws otherwise.
   */
  check(
    grant: Grant | null | undefined,
    route: RouteDef,
    raw: { params: unknown; query: unknown; body: unknown },
    header: string | string[] | undefined,
    targetProject: string | null,
    opts: {
      /** A capability set to `ask` for the caller (VM-899): confirm even when the call is not destructive. */
      ask?: PermissionEntry | undefined;
      /** Skip the destructive-call rule (`controllers.allow_approvals`); an `ask` still confirms. */
      skipDestructive?: boolean;
    } = {},
  ): ConfirmationCheck | undefined {
    const subject = subjectOf(grant);
    if (!subject) return undefined;
    const destructive = grant?.kind === 'controller' && !opts.skipDestructive && isDestructive(route, raw);
    if (!destructive && !opts.ask) return undefined;
    const fingerprint = confirmFingerprint(route.operationId, raw);
    const id = (Array.isArray(header) ? header[0] : header)?.trim();
    if (!id) throw this.required(route, raw, subject.actor, fingerprint, subject.project ?? targetProject, opts.ask);
    return this.validate(id, subject.actor, route, fingerprint);
  }

  /**
   * A valid approval of exactly this call (`X-Vibem-Confirm`) by the owner, or undefined — never throws and never
   * raises an item. For calls whose need for a confirmation only a service finds out (an `ask` capability resolved
   * inside a service, VM-899): the handler runs approved, and the check is committed after success.
   */
  approved(
    grant: Grant | null | undefined,
    route: RouteDef,
    raw: { params: unknown; query: unknown; body: unknown },
    header: string | string[] | undefined,
  ): ConfirmationCheck | undefined {
    const subject = subjectOf(grant);
    const id = (Array.isArray(header) ? header[0] : header)?.trim();
    if (!subject || !id) return undefined;
    try {
      return this.validate(id, subject.actor, route, confirmFingerprint(route.operationId, raw));
    } catch {
      return undefined;
    }
  }

  /** The 409 with an approval item for a call a service found to need an `ask` capability (VM-899). */
  askRequired(
    grant: Grant | null | undefined,
    route: RouteDef,
    raw: { params: unknown; query: unknown; body: unknown },
    entry: PermissionEntry,
    targetProject: string | null,
  ): HttpError | undefined {
    const subject = subjectOf(grant);
    if (!subject) return undefined;
    const fingerprint = confirmFingerprint(route.operationId, raw);
    return this.required(route, raw, subject.actor, fingerprint, subject.project ?? targetProject, entry);
  }

  private validate(id: string, actor: string, route: RouteDef, fingerprint: string): ConfirmationCheck {
    const repos = this.opts.repos;
    const row = repos.confirmations.get(id);
    const item = row ? repos.inbox.get(id) : undefined;
    if (!row || !item || item.gate !== CONFIRM_GATE || row.actor !== actor) {
      throw new HttpError(409, 'confirmation_invalid', `no confirmation ${id.slice(0, 64)} for this controller`);
    }
    if (row.operation_id !== route.operationId || row.fingerprint !== fingerprint) {
      throw new HttpError(
        409,
        'confirmation_invalid',
        `confirmation ${id} was given for another call (${row.operation_id}); repeat exactly the confirmed call or ask again without X-Vibem-Confirm`,
        { inbox_item_id: id, operation: row.operation_id },
      );
    }
    if (row.consumed_at) {
      throw new HttpError(409, 'confirmation_invalid', `confirmation ${id} was already used; ask again`, {
        inbox_item_id: id,
      });
    }
    const answer = item.answer;
    if (!answer) {
      if (item.status === 'open') {
        throw new HttpError(409, 'confirmation_pending', `the owner has not answered inbox item ${id} yet`, {
          inbox_item_id: id,
        });
      }
      throw new HttpError(403, 'confirmation_rejected', `inbox item ${id} was closed without approval`, {
        inbox_item_id: id,
      });
    }
    if (answer.option !== 'approve' || answer.by !== 'owner') {
      throw new HttpError(403, 'confirmation_rejected', `the owner rejected this call (inbox item ${id})`, {
        inbox_item_id: id,
        ...(answer.text ? { answer: answer.text } : {}),
      });
    }
    if (this.now() - Date.parse(answer.at) > CONFIRM_TTL_MS) {
      throw new HttpError(409, 'confirmation_invalid', `the approval in inbox item ${id} expired; ask again`, {
        inbox_item_id: id,
      });
    }
    return {
      commit: () => {
        if (!repos.confirmations.consume(id)) return;
        const current = repos.inbox.get(id);
        if (current) this.opts.inbox.closeConfirmation(current, actor);
      },
    };
  }

  /** 409 with the (new or still open) approval item for this exact call. */
  private required(
    route: RouteDef,
    raw: { params: unknown; query: unknown; body: unknown },
    actor: string,
    fingerprint: string,
    projectId: string | null,
    ask?: PermissionEntry,
  ): HttpError {
    const repos = this.opts.repos;
    // The same call asked again while its item is open (or approved and unused): the same item, no duplicate.
    const reuse = repos.confirmations
      .findOpen(actor, fingerprint)
      .map((r) => repos.inbox.get(r.inbox_item_id))
      .find((i) => i && (i.status === 'open' || (i.status === 'answered' && i.answer?.option === 'approve')));
    const item =
      reuse ??
      this.opts.inbox.raiseConfirmation(
        {
          projectId: projectId && repos.projects.get(projectId) ? projectId : null,
          title: `${ask ? 'Allow once' : 'Confirm'}: ${route.summary.split(/[.;(]/)[0]!.trim()}${this.subject(raw)}`,
          context: this.context(route, raw, actor, projectId ? repos.projects.get(projectId)?.name : undefined, ask),
          actor,
        },
        (created) =>
          repos.confirmations.create({
            inbox_item_id: created.id,
            actor,
            operation_id: route.operationId,
            fingerprint,
          }),
      );
    const approved = item.status === 'answered';
    return new HttpError(
      409,
      'confirmation_required',
      approved
        ? `the owner already approved this call: repeat it with confirm ${item.id}`
        : `this call needs the owner's confirmation: inbox item ${item.id} asks for it — tell the owner, wait for the approval, then repeat exactly this call with confirm ${item.id} (MCP argument \`confirm\`, CLI --confirm, header X-Vibem-Confirm)`,
      {
        inbox_item_id: item.id,
        operation: route.operationId,
        status: item.status,
        ...(ask ? { reason: 'permission_ask', capability: ask.capability, role: ask.role } : {}),
      },
    );
  }

  /** Path params (`shop / lib`), else the body's `name` (`probe` of a new MCP server). */
  private subject(raw: { params: unknown; body: unknown }): string {
    const params = raw.params && typeof raw.params === 'object' ? Object.values(raw.params) : [];
    const name = (raw.body as { name?: unknown } | null | undefined)?.name;
    const vals = (params.length ? params : [name]).filter((v): v is string => typeof v === 'string');
    return vals.length ? ` (${vals.join(' / ').slice(0, 80)})` : '';
  }

  private context(
    route: RouteDef,
    raw: { params: unknown; query: unknown; body: unknown },
    actor: string,
    projectName: string | undefined,
    ask?: PermissionEntry,
  ): string {
    const who = actor.startsWith('run:')
      ? `${ask ? `A run (${ROLE_LABELS[ask.role]})` : 'A run'} of ${projectName ?? 'the project'}`
      : actor === 'controller:global'
        ? 'The global controller'
        : `The controller of ${projectName ?? 'the project'}`;
    const lines = [
      `${who} (\`${actor}\`) wants to: **${route.summary}**.`,
      '',
      `- Call: \`${route.method} ${route.path}\` (\`${route.operationId}\`)`,
    ];
    if (ask) {
      const label = capabilityOf(ask.capability)?.label ?? ask.capability;
      lines.push(
        `- Permission: ${label} (\`${ask.capability}\`) is set to **ask** for ${ROLE_LABELS[ask.role]} ` +
          `(\`permissions.${ask.role}\` ${ask.key ?? ask.capability}, ${ask.source} layer)`,
      );
    }
    if (!isEmpty(raw.params)) lines.push(`- Target: \`${stableJson(raw.params).slice(0, 300)}\``);
    if (!isEmpty(raw.query)) lines.push(`- Query: \`${stableJson(raw.query).slice(0, 300)}\``);
    if (!isEmpty(raw.body)) lines.push('', '```json', shown(raw.body), '```');
    const preview = this.opts.preview?.(route.operationId, raw);
    if (preview) lines.push('', preview);
    lines.push(
      '',
      `**Approve** lets ${actor.startsWith('run:') ? 'the run' : 'the controller'} make exactly this call once (within ${CONFIRM_TTL_MS / 3_600_000} h). **Reject** refuses it.`,
    );
    return lines.join('\n');
  }
}

/** The audit actor and own project of a confirmable caller: controllers and runs (VM-899); null otherwise. */
function subjectOf(grant: Grant | null | undefined): { actor: string; project: string | null } | null {
  if (grant?.kind === 'controller') return { actor: `controller:${grant.project ?? 'global'}`, project: grant.project };
  if (grant?.kind === 'run') return { actor: `run:${grant.run}`, project: grant.project };
  return null;
}
