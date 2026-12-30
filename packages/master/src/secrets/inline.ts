/**
 * Inline secrets (task VM-65, VM-43): every field that takes a secret accepts the name of a vault secret or a value
 * pasted in place. A pasted value is stored in the vault under a generated name scoped to its user
 * (`created_for = <kind>:<id>`), the user keeps only the name, and a new value for the same field rotates that secret.
 * Users register a {@link SecretUseSource}, so the secrets list shows who uses each secret and removing a user can
 * offer to delete the auto-created secret it leaves unused.
 */
import {
  parseExternalSecretRef,
  SECRET_NAME_PATTERN,
  SETTINGS_META,
  type Secret,
  type SecretInput,
  type SecretUse,
} from '@vibem/shared';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/bus.js';
import type { SecretVault } from './vault.js';

/** One reference to a secret by a user. */
export interface SecretReference extends SecretUse {
  secret: string;
  /** Why a rename cannot rewrite this reference (e.g. it comes from the master's environment); the rename is refused. */
  fixed?: string;
}

/** Lists the current references of one kind of user (git providers, accounts, …). */
export type SecretUseSource = () => Iterable<SecretReference>;

/**
 * Rewrites this kind of user's references from one secret name to another (task VM-105). Runs inside the rename's
 * transaction; a source without one blocks renaming the secrets it uses.
 */
export type SecretRenameTarget = (from: string, to: string) => void;

/** The user a field belongs to. */
export interface SecretOwner {
  kind: string;
  id: string;
  /** Name to generate for a pasted value, e.g. `GITEA_TOKEN_GITEA_LAN`; sanitised, suffixed `_2`, `_3`… when taken. */
  suggest: string;
  /** The secret the field references now (rotated when it was auto-created for this owner). */
  current?: string | null;
  /** Projects a new auto-created secret is scoped to (default: none — used by name only). */
  projectIds?: string[];
  /** Audit actor of the write. */
  actor: string;
}

/** `<kind>:<id>` stored in `secrets.created_for`. */
export const ownerKey = (kind: string, id: string): string => `${kind}:${id}`;

/** A valid secret name from free text: upper case, `[A-Z0-9_]`, starting with a letter or `_`, ≤ 100 chars. */
export function secretNameFrom(text: string): string {
  let name = text
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/_{2,}/g, '_');
  if (!name) name = 'SECRET';
  if (/^[0-9]/.test(name)) name = `S_${name}`;
  return name.slice(0, 100).replace(/_+$/, '');
}

/** Name of the secret a field input refers to, or undefined for a pasted value. */
export function secretInputName(input: SecretInput): string | undefined {
  if (typeof input === 'string') return input;
  return 'secret' in input ? input.secret : undefined;
}

export class InlineSecrets {
  private readonly sources: {
    list: SecretUseSource;
    rename?: SecretRenameTarget;
    external?: () => Iterable<string>;
  }[] = [];

  constructor(
    private readonly vault: Pick<SecretVault, 'get' | 'put' | 'delete' | 'list'> & Partial<Pick<SecretVault, 'rename'>>,
    private readonly events?: Pick<EventBus, 'publish'>,
    /** The current name of a secret renamed away from `name` (newest `secret.renamed`), for named inputs. */
    private readonly renamedTo?: (name: string) => string | undefined,
  ) {}

  /**
   * Adds a kind of user to the `used_by` lists; with `rename`, its references follow a secret's rename. `external`: the
   * external refs it holds that its list leaves out; they follow the rename of their integration (VM-2322).
   */
  addSource(source: SecretUseSource, rename?: SecretRenameTarget, external?: () => Iterable<string>): void {
    this.sources.push({ list: source, ...(rename ? { rename } : {}), ...(external ? { external } : {}) });
  }

  /**
   * A secrets integration was renamed (VM-2322): every stored external ref `<from>:<mount>/<path>#<key>` names it by
   * `to`. Call inside the rename's transaction. A new name no ref can hold (it has a space) leaves them as they are: they
   * resolve through the former name.
   */
  renameIntegration(from: string, to: string): void {
    for (const { list, rename, external } of this.sources) {
      if (!rename) continue;
      const refs = new Set<string>(external?.() ?? []);
      for (const { secret } of list()) refs.add(secret);
      for (const ref of refs) {
        const named = parseExternalSecretRef(ref)?.integration;
        if (named?.toLowerCase() !== from.toLowerCase()) continue;
        const next = `${to}${ref.slice(named.length)}`;
        if (parseExternalSecretRef(next)?.integration === to) rename(ref, next);
      }
    }
  }

  /** Every reference, by secret name. */
  uses(): Map<string, SecretUse[]> {
    const out = new Map<string, SecretUse[]>();
    for (const source of this.sources) {
      for (const { secret, kind, id, label } of source.list()) {
        const list = out.get(secret) ?? [];
        if (!list.some((u) => u.kind === kind && u.id === id)) list.push({ kind, id, label });
        out.set(secret, list);
      }
    }
    return out;
  }

  /**
   * Renames a secret and every reference to it (task VM-105). Call inside a transaction: the vault row moves (value
   * re-encrypted under the new name), then each source rewrites its references. Refused (409, `reason: 'in_use'`)
   * before anything changes when a reference cannot follow — its users are listed in the message and `details.used_by`.
   * The audit event carries names and users only, never the value.
   */
  rename(from: string, to: string, actor: string): Secret {
    if (!this.vault.rename) throw new HttpError(503, 'unavailable', 'this vault cannot rename secrets');
    const blocked: SecretUse[] = [];
    const users: string[] = [];
    for (const source of this.sources) {
      for (const ref of source.list()) {
        if (ref.secret !== from) continue;
        const { kind, id, label } = ref;
        if (!users.includes(label)) users.push(label);
        if (!source.rename || ref.fixed) {
          if (!blocked.some((u) => u.kind === kind && u.id === id)) {
            blocked.push({ kind, id, label: ref.fixed ? `${label} (${ref.fixed})` : label });
          }
        }
      }
    }
    if (blocked.length) {
      throw HttpError.conflict(
        `secret ${from} cannot be renamed: ${blocked.map((u) => u.label).join('; ')} cannot follow the new name`,
        { reason: 'in_use', field: 'name', used_by: blocked },
      );
    }
    const moved = this.vault.rename(from, to);
    for (const source of this.sources) source.rename?.(from, to);
    this.events?.publish({
      type: 'secret.renamed',
      actor,
      summary: `secret renamed ${from} → ${to}${users.length ? ` (${users.join(', ')} follow)` : ''}`,
      data: { from, name: to, used_by: users },
    });
    return moved;
  }

  /** Secret metadata with `used_by` filled in. */
  withUses(secrets: readonly Secret[]): Secret[] {
    const uses = this.uses();
    return secrets.map((s) => ({ ...s, used_by: uses.get(s.name) ?? [] }));
  }

  /**
   * Resolves a field input to the secret name to store. A name must exist in the vault (404); a value creates the
   * owner's secret, or rotates it when the field already references a secret auto-created for this owner. A secret
   * created by hand is never overwritten by a pasted value (it may be shared): a new auto-named one is created.
   */
  resolve(input: SecretInput, owner: SecretOwner): string {
    const named = secretInputName(input);
    if (named !== undefined) {
      if (this.vault.get(named)) return named;
      // A former name keeps working while its rename is the newest one (DECISIONS 2026-11-29, task VM-105).
      const current = this.renamedTo?.(named);
      if (current && this.vault.get(current)) return current;
      throw HttpError.notFound(`vault secret ${named} not found (vibem secret set ${named})`);
    }
    const value = (input as { value: string }).value;
    const key = ownerKey(owner.kind, owner.id);
    const rotate = this.rotates(owner);
    const name = this.nameFor(owner);
    const stored = this.vault.put({
      name,
      value,
      // A rotated one is this owner's from now on (it may name the id the owner had on another master).
      created_for: key,
      ...(rotate ? {} : { project_ids: owner.projectIds ?? [] }),
    });
    this.events?.publish({
      type: 'secret.put',
      actor: owner.actor,
      summary: rotate ? `secret ${name} rotated (${owner.kind} ${owner.id})` : `secret ${name} created for ${key}`,
      data: { name: stored.name, created_for: key, rotated: rotate },
    });
    return name;
  }

  /**
   * Whether a pasted value rotates the secret the field references: auto-created for this owner, or auto-created and
   * used by this owner alone. The second covers a vault moved from another master, where `created_for` holds the id the
   * integration or automation had there (VM-2458).
   */
  private rotates({ current, kind, id }: Pick<SecretOwner, 'kind' | 'id' | 'current'>): boolean {
    if (!current) return false;
    if (this.isCreatedFor(current, kind, id)) return true;
    if (!this.vault.get(current)?.created_for) return false;
    const users = this.uses().get(current) ?? [];
    return users.length === 1 && users[0]!.kind === kind && users[0]!.id === id;
  }

  /** The secret a pasted value of `owner` is stored in: the rotated one, else a free name that is not in `taken`. */
  nameFor(owner: Omit<SecretOwner, 'actor'>, taken?: ReadonlySet<string>): string {
    return this.rotates(owner) ? owner.current! : this.freeName(owner.suggest, taken);
  }

  /** Whether `name` is a secret auto-created for the user `<kind>:<id>`. */
  isCreatedFor(name: string, kind: string, id: string): boolean {
    return this.vault.get(name)?.created_for === ownerKey(kind, id);
  }

  /** Of `names`, the auto-created secrets nothing references any more. */
  unused(names: readonly (string | null | undefined)[]): string[] {
    const uses = this.uses();
    const out: string[] = [];
    for (const name of new Set(names)) {
      if (!name || uses.has(name)) continue;
      if (this.vault.get(name)?.created_for) out.push(name);
    }
    return out;
  }

  /** Every auto-created secret nothing references. */
  allUnused(): string[] {
    return this.unused(this.vault.list().map((s) => s.name));
  }

  /** Deletes the given auto-created, unused secrets (re-checked here) and returns the deleted names. */
  deleteUnused(names: readonly string[], actor: string): string[] {
    const deleted: string[] = [];
    for (const name of this.unused(names)) {
      if (!this.vault.delete(name)) continue;
      deleted.push(name);
      this.events?.publish({
        type: 'secret.deleted',
        actor,
        summary: `secret ${name} deleted (auto-created, no longer used)`,
        data: { name },
      });
    }
    return deleted;
  }

  /** A free secret name from `suggest` (`_2`, `_3`… when taken). */
  private freeName(suggest: string, taken?: ReadonlySet<string>): string {
    const base = secretNameFrom(suggest);
    let candidate = base;
    for (let i = 2; this.vault.get(candidate) || taken?.has(candidate); i++) candidate = `${base}_${i}`;
    if (!SECRET_NAME_PATTERN.test(candidate)) throw new Error(`generated secret name is invalid: ${candidate}`);
    return candidate;
  }
}

/**
 * Body fields that take a {@link SecretInput}, per route (Fastify route URL → dotted paths, `*` = every key of a map).
 * The stored-text redaction (task 246) skips a `{"value": …}` there: a pasted secret must reach the vault intact even
 * when the same value is already registered (two providers sharing a token). Every other field is still redacted.
 */
/**
 * Settings whose value is a vault secret name (task VM-67): control `secret` (Telegram bot token, ntfy token) and the
 * HMAC secret of each gate hook; `*` = every key of that map.
 */
export const SECRET_SETTING_PATHS: readonly string[] = [
  ...Object.entries(SETTINGS_META)
    .filter(([path, m]) => m.control.kind === 'secret' && !path.includes('*'))
    .map(([path]) => path),
  'gate_hooks.*.secret',
];

/** The concrete paths of `doc` matching {@link SECRET_SETTING_PATHS} (only those present). */
export function secretSettingPaths(doc: unknown): string[] {
  const out: string[] = [];
  const walk = (node: unknown, segments: string[], at: string[]): void => {
    if (typeof node !== 'object' || node === null || Array.isArray(node)) return;
    const [head, ...rest] = segments;
    const obj = node as Record<string, unknown>;
    for (const key of head === '*' ? Object.keys(obj) : [head!]) {
      if (!Object.hasOwn(obj, key)) continue;
      if (rest.length) walk(obj[key], rest, [...at, key]);
      else out.push([...at, key].join('.'));
    }
  };
  for (const pattern of SECRET_SETTING_PATHS) walk(doc, pattern.split('.'), []);
  return out;
}

/**
 * Routes whose body carries a credential the route itself checks or passes on, exempt from the request-body redaction:
 * a registered value there must arrive intact. The provisioning exec command carries the node's join token to the
 * machine (task 510); `/nodes/join` and `/probes/register` take their single-use token in the body — the provisioning
 * join token is registered with the redactor so transcripts never show it, and redacting it here made every
 * provisioned machine fail to join (task VM-296). Every public route with a body must be listed (guard test).
 */
export const CREDENTIAL_BODY_ROUTES: readonly string[] = [
  '/api/v1/provisions/:id/exec',
  '/api/v1/nodes/join',
  '/api/v1/probes/register',
];

export const SECRET_INPUT_FIELDS: Readonly<Record<string, readonly string[]>> = {
  '/api/v1/config': SECRET_SETTING_PATHS,
  '/api/v1/projects/:id/config': SECRET_SETTING_PATHS,
  '/api/v1/git/providers': ['token_secret'],
  '/api/v1/git/providers/:name': ['token_secret'],
  '/api/v1/git/remote-access': ['credential'],
  '/api/v1/projects': ['repos.*.credential', 'repos.*.mirrors.*.credential'],
  '/api/v1/projects/:id/repos': ['credential', 'mirrors.*.credential'],
  '/api/v1/projects/:id/repos/:repo': ['credential', 'mirrors.*.credential'],
  '/api/v1/network-devices': ['credential'],
  '/api/v1/network-devices/:dev': ['credential'],
  '/api/v1/mcp': ['env.*', 'headers.*'],
  '/api/v1/mcp/:name': ['env.*', 'headers.*'],
  '/api/v1/automations': ['then.secret'],
  '/api/v1/automations/:id': ['then.secret'],
  '/api/v1/integrations': ['auth.secret', 'auth.extra.*'],
  '/api/v1/integrations/:ref': ['auth.secret', 'auth.extra.*'],
  '/api/v1/integrations/test': ['auth.secret', 'auth.extra.*'],
  // The secret widget (VM-995): a value the owner pastes into a chat's secret window.
  '/api/v1/chat-requests/:id/answer': ['answer.secret'],
};

/**
 * Text fields the owner pastes secrets into together with other text; the route takes the known values out itself, after
 * parsing (VM-2870). Only for the owner: a controller's call may wait on a confirmation card, which stores and shows it.
 */
export const OWNER_SNIPPET_FIELDS: Readonly<Record<string, string>> = { '/api/v1/mcp/import': 'text' };

const isValueInput = (v: unknown): v is { value: unknown } =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && Object.keys(v).length === 1 && 'value' in v;

/**
 * `redact(body)` with the `{"value"}` secret inputs at `paths` left intact (taken out first, put back afterwards).
 * Only those exact positions are exempt, so a value smuggled into any other field is still redacted.
 */
export function redactExceptSecretInputs<T>(body: T, paths: readonly string[], redact: (v: T) => T): T {
  const kept: { at: string[]; input: unknown }[] = [];
  const walk = (node: unknown, segments: string[], at: string[]): void => {
    if (typeof node !== 'object' || node === null || Array.isArray(node)) return;
    const obj = node as Record<string, unknown>;
    const [head, ...rest] = segments;
    if (head === undefined) return;
    for (const key of head === '*' ? Object.keys(obj) : [head]) {
      if (!Object.hasOwn(obj, key)) continue;
      if (rest.length) walk(obj[key], rest, [...at, key]);
      else if (isValueInput(obj[key])) {
        kept.push({ at: [...at, key], input: obj[key] });
        obj[key] = null;
      }
    }
  };
  for (const path of paths) walk(body, path.split('.'), []);
  const out = redact(body);
  // `redact` copies only what it changed: set the inputs back along the same keys in its result.
  for (const { at, input } of kept) {
    let node = out as Record<string, unknown>;
    for (const key of at.slice(0, -1)) node = node[key] as Record<string, unknown>;
    node[at[at.length - 1]!] = input;
  }
  return out;
}
