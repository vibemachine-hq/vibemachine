/**
 * Config API (SPEC §5): the global layer (single row) and per-project overrides, changed by JSON Merge Patch,
 * validated on write (unknown keys and bad values → 400 with paths), effective config with provenance, `If-Match`,
 * entity history (by the repositories) and `config.changed` audit events with the changed paths.
 */
import { migrateDangerSwitches } from './danger-migration.js';
import {
  applyMergePatch,
  pruneEmptyObjects,
  changedConfigPaths,
  ConfigValidationError,
  DANGER_BANNER,
  DANGER_DEFAULT_MINUTES,
  DANGER_MODE_DEFAULT_MINUTES,
  DANGER_MODE_MAX_MINUTES,
  DANGER_SWITCHES,
  DANGER_WARNING,
  PRESET_SWITCH_NAMES,
  SECURITY_CONFIG_PATHS,
  type Config,
  type DangerState,
  type DangerSwitch,
  type DangerSwitchRequest,
  type PermissionEntry,
  type PermissionLayers,
  type PermissionRoleDoc,
  type PermissionsDoc,
  type PermissionsUntilDoc,
  type DangerousGrant,
  dangerousGrants,
  expiredKeys,
  PERMISSION_ROLES,
  roleDocHas,
  expandModeDefaults,
  migrateConfigLayer,
  resolveConfig,
  retiredModelNotices,
  RUNTIME_MAPPED_FORBID,
  MASTER_ONLY_REASON,
  SECRET_VALUE_MAX,
  settingScope,
  validateConfigOverrides,
  valueAtPath,
  WORK_MODES,
  type ConfigDocument,
  type ConfigOverrides,
  type JsonObject,
  type Project,
  NOTIFY_EVENTS,
  type NotifyEvent,
} from '@vibem/shared';
import { isDeepStrictEqual } from 'node:util';
import type { MasterDatabase, Repositories } from '../db/index.js';
import { checkVersion, HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import { askApproved } from '../auth/ask-context.js';
import { AskRequired } from '../auth/permissions.js';
import { isPresetSwitch, PRESET_MAX_MINUTES, presetKeysMissing, syncPresetKeys } from '../auth/presets.js';
import { secretNameFrom, secretSettingPaths, type InlineSecrets } from '../secrets/inline.js';
import { checkRefs, danglingRefs, type ConfigRef, type DanglingRef } from './refs.js';

/** `doc` with `value` set at the dotted `path` (objects created on the way). */
function setAtPath(doc: JsonObject, path: string, value: string): JsonObject {
  const parts = path.split('.');
  let node = doc as Record<string, unknown>;
  for (const key of parts.slice(0, -1)) {
    if (typeof node[key] !== 'object' || node[key] === null) node[key] = {};
    node = node[key] as Record<string, unknown>;
  }
  node[parts[parts.length - 1]!] = value;
  return doc;
}

export interface ConfigServiceOptions {
  db: Pick<MasterDatabase, 'transaction'> & {
    repos: Pick<Repositories, 'config' | 'projects'> & Partial<Pick<Repositories, 'history'>>;
  };
  events?: EventBus;
  /** Clock for danger-switch auto-revert (ms). */
  now?: () => number;
  /** Verifies the owner password for turning a danger switch on (rate-limited by the auth service). */
  verifyOwnerPassword?: (password: string, ip?: string) => Promise<boolean>;
  /** Config paths an environment variable overrides at runtime (task 530): path → variable and effective value. */
  envOverrides?: Record<string, { name: string; value: unknown }>;
  /** Resolves `{"value"}` / `{"secret"}` at secret-name settings (inline secrets, task VM-67). */
  inline?: InlineSecrets;
  /**
   * Why no online node could take a run with these effective run limits (task VM-117), or null when one can (or no
   * node is online to judge). Checked when a patch changes `resources.*`.
   */
  checkRunLimits?: (effective: Config) => string | null;
  /** Settings that name other entities (task VM-120): a patch writing an unknown name there is refused (400). */
  refs?: () => readonly ConfigRef[];
  /**
   * Run modes of ai integrations (VM-903): config paths that point a mode at a provider none of whose enabled ai
   * integrations serves that mode, each with its message. Only problems under the paths a patch changes refuse it
   * (400, reason `mode_not_allowed`), so a narrowed integration never blocks unrelated config writes.
   */
  checkModeProviders?: (effective: Config) => { path: string; message: string }[];
  /**
   * Integration roles (task VM-818): throws 400 when a patch adds a name that is unknown, of the wrong kind, disabled
   * or (project layer) not allowed for the project. Checked when a patch changes `integrations.roles`.
   */
  checkIntegrationRoles?: (before: JsonObject | null | undefined, next: JsonObject, projectId?: string) => void;
  /**
   * Settings a role switches (task VM-1354): the patch extended with what a changed `integrations.roles.*` implies
   * on the global layer (the notify role → `notifications.routes`, which only the global layer holds). `effective` = the layer's effective config before
   * the patch (null when it does not resolve).
   */
  rolePatch?: (patch: JsonObject, effective: Config | null) => JsonObject;
  /** A node by id or name (danger mode's host node, task VM-471). */
  resolveNode?: (ref: string) => { id: string; name: string } | null;
}

/** `?force=1` on a config patch (task VM-117): save run limits no node fits, with a warning. */
export interface ConfigPatchOptions {
  force?: boolean;
  /** Optional explanation recorded alongside this layer's history version. */
  reason?: string;
  /** The owner confirmed dangerous permission grants (task VM-900, `?confirm_danger=1`). */
  confirmDanger?: boolean;
  /** A history snapshot replaces the layer, including explicit nulls. Restore project metadata in the same version. */
  restore?: {
    summary: string;
    projectFields?: Partial<Pick<Project, 'name' | 'description' | 'priority' | 'definition_of_done'>>;
    /** Run every check, write nothing (the plan of a history undo, VM-2859). */
    checkOnly?: boolean;
  };
}

/** The warning of a patch that grants dangerous permissions (VM-900). */
export const DANGEROUS_GRANT_WARNING =
  'This lets an agent act as you would: run commands on hosts, read secret values, push to main, change gates or ' +
  'danger switches. A prompt injection in that role could use it. Grant it only for as long as needed (an expiry).';

type PermissionLayerDocs = { permissions?: PermissionsDoc; permissions_until?: PermissionsUntilDoc };

/** The permission layers of config layers, for `dangerousGrants` and the audit (VM-900). */
function permissionLayersOf(layers: Layers, nowMs: number): PermissionLayers {
  const g = layers.global as PermissionLayerDocs;
  const p = layers.project as PermissionLayerDocs | undefined;
  return {
    global: g.permissions,
    project: p?.permissions,
    until: { global: g.permissions_until, project: p?.permissions_until },
    now: nowMs,
  };
}

/** Per role, the keys of `permissions.<role>` and their expiries that a change set or removed (for the audit). */
function permissionChanges(before: JsonObject, next: JsonObject): JsonObject[] {
  const out: JsonObject[] = [];
  const b = (before as PermissionLayerDocs).permissions ?? {};
  const n = (next as PermissionLayerDocs).permissions ?? {};
  const bu = (before as PermissionLayerDocs).permissions_until ?? {};
  const nu = (next as PermissionLayerDocs).permissions_until ?? {};
  const flat = (doc: PermissionRoleDoc | undefined): Record<string, string> => {
    const o: Record<string, string> = {};
    for (const [k, v] of Object.entries(doc ?? {})) {
      if (typeof v === 'string') o[k] = v;
      else for (const [a, x] of Object.entries(v)) o[`${k}.${a}`] = x;
    }
    return o;
  };
  for (const role of PERMISSION_ROLES) {
    const was = flat(b[role]);
    const now = flat(n[role]);
    for (const key of new Set([...Object.keys(was), ...Object.keys(now), ...Object.keys(nu[role] ?? {})])) {
      const until = nu[role]?.[key] ?? null;
      if (was[key] === now[key] && (bu[role]?.[key] ?? null) === until) continue;
      out.push({ role, key, from: was[key] ?? null, to: now[key] ?? null, until });
    }
  }
  return out;
}

export { SECRET_SETTING_PATHS, secretSettingPaths } from '../secrets/inline.js';

/**
 * The auto-created secret's name for a setting: `gate_hooks.deploy.secret` → `GATE_DEPLOY_HMAC`.
 */
export function settingSecretName(path: string): string {
  const parts = path.split('.');
  if (parts[0] === 'gate_hooks') return secretNameFrom(`GATE_${parts[1] ?? ''}_HMAC`);
  const tail = (parts.length > 1 ? parts.slice(1) : parts).join('_').replace(/_secret$/i, '');
  return secretNameFrom(tail);
}

export interface ConfigView {
  effective?: boolean | undefined;
  explain?: boolean | undefined;
  /** `flat`: `data` with every per-mode group's `default` expanded (VM-1683, for one release). */
  form?: 'stored' | 'flat' | undefined;
}

/** A stored layer as the client asked for it: as stored, or with its per-mode defaults expanded (VM-1683). */
function layerData(data: JsonObject, view: ConfigView): JsonObject {
  return view.form === 'flat' ? (expandModeDefaults(data) as JsonObject) : data;
}

function validationError(where: string, errors: { path: string; message: string }[]): HttpError {
  return new HttpError(
    400,
    'validation_failed',
    `invalid ${where} config`,
    errors.map((e) => ({ path: `body.${e.path}`, message: e.message })),
  );
}

/**
 * Security policy only the owner changes (task 306): a controller token that patches one of these paths gets 403 —
 * otherwise a controller could lift the gates, let agents install any package, open the run network or run as root.
 * The owner's danger preset `allow_security_changes` opens them to controllers (decision 51).
 */
export const OWNER_ONLY_CONFIG_PATHS = SECURITY_CONFIG_PATHS;

/** The danger switches themselves: never writable by controllers or runs, not even with a switch on. */
const DANGER_PATH = 'controllers';
/** The danger presets' markers (VM-1929): switch → expiry. */
const PRESETS_PATH = 'permissions_presets';

/**
 * Owner-only keys the danger switch does not open either: `workflow.*` (decision 57, VM-1723: was `parallel.dev_runs` — only the owner decides
 * how many dev runs of a project may spend limits at once); `host_root_setup` (decision 66, task VM-35 — it runs as
 * root on the nodes, so no agent may change it); `full_access` (decision 67, task VM-36 — sudo/root for every run);
 * `test_machines` (task VM-534 — privileged machines for runs).
 */
const STRICT_OWNER_PATHS = [
  DANGER_PATH,
  PRESETS_PATH,
  'workflow',
  'host_root_setup',
  'full_access',
  'test_machines',
  // Where backups go and how many stay (task VM-6): a controller must not redirect or thin out the owner's backups.
  'backups',
  // What every run type and controller may do (task VM-864/VM-897): no agent widens its own or another role's rights,
  // whatever config-write capability or danger switch it has — one prompt injection must not be enough.
  'permissions',
  // When those grants expire (task VM-900): extending one is widening it.
  'permissions_until',
  // Public mirror pre-push scan (task VM-869): limits and accepted findings decide what becomes public.
  'mirrors',
  // Secret scan before merges (task VM-1133): an agent must not turn off or widen the check of its own work.
  'security',
  // Limits of agent pushes through the git proxy (task VM-806): an agent must not raise its own.
  'git.push_max_blob_mb',
  'git.push_max_mb',
  // Git proxy load limits (task VM-857): master-wide, an agent must not take the whole proxy.
  'git.proxy_max_active',
  'git.proxy_max_queued',
  'git.proxy_queue_wait_s',
  'git.proxy_op_timeout_min',
  // Commit identity (task VM-1337): the author of platform merges on protected branches; no agent rewrites it.
  'git.identity',
  // Integrations (task VM-817, SPEC §17.44.5): health checks and project roles route credentials and approvals.
  'integrations',
] as const;

/** A danger-switch change applied through a config patch (audit summary + event data). */
interface DangerChange {
  summary: string;
  data: { switch: DangerSwitch; on: boolean; until: string | null; auto_reverted: boolean };
}

/** Who writes a config patch; internal callers (setup, deploy) act as the owner. */
export interface ConfigWriter {
  /** A history write must also respect an explicit decision on the PATCH route's capability. */
  layer?: boolean | PermissionEntry;
  owner: boolean;
  /**
   * The global controller writing the global layer (task VM-346, owner 2026-12-02): it passes the security keys
   * without a switch, except those {@link GLOBAL_CONTROLLER_KEPT} keeps for the owner; the strict keys stay closed.
   */
  globalController?: boolean;
  /**
   * A config layer's explicit `config.write_security` for the writer's role (task VM-898): true opens the security
   * keys (not gates or approval channels), false closes them even under standing rights or a danger switch.
   */
  security?: boolean | PermissionEntry;
  /** Explicit `safety.gates_edit` (VM-898): true opens `gates`/`gate_hooks`, false closes them. */
  gates?: boolean | PermissionEntry;
  /**
   * Explicit `safety.approval_channels` (VM-1928): true opens where approvals are answered (`notifications.approvals`,
   * the UI URL in links), false closes them.
   */
  channels?: boolean | PermissionEntry;
  /** Explicit `config.write_workflow` (VM-1928): true opens `workflow.*`, false closes it. */
  workflow?: boolean | PermissionEntry;
  /** The danger preset behind the writer's explicit allow of a capability, for the audit (VM-1928). */
  presetOf?: (capability: string) => DangerSwitch | null;
}

/**
 * A writer's explicit value with `ask` (an entry, VM-899) resolved: approved for this call → true, else the owner is
 * asked (AskRequired → confirmation card).
 */
function decided(v: boolean | PermissionEntry | undefined): boolean | undefined {
  if (v === undefined || typeof v === 'boolean') return v;
  if (askApproved()) return true;
  throw new AskRequired(v);
}

/** Config paths behind `safety.gates_edit` (task VM-898). */
const GATE_PATHS = ['gates', 'gate_hooks'] as const;

/**
 * Security keys the global controller's standing rights leave to the owner (task VM-346): which actions need the
 * owner's approval and where approvals are answered (decision 51; channels carry approve buttons, decision 66), and
 * where channel credentials and approve links go (the ntfy/Telegram destinations and secrets, the UI URL in links).
 */
const GLOBAL_CONTROLLER_KEPT = [
  'gates',
  'gate_hooks',
  'notifications.approvals',
  // Retired into `notifications.approvals` (VM-1734); kept so raw patches of old clients stay owner-only.
  'notifications.allow_approvals',
  'notifications.allow_approvals_channels',
  // The channels' destinations and credentials live on their integration rows since VM-1693: url, settings and auth
  // there are the owner's unless permissions open `integrations.edit` (api/integrations.ts).
  'notifications.ui_url',
  // How long its own calls may wait for the owner's approval (VM-3111).
  'inbox.confirmation_minutes',
] as const;

export type Layers = { global: ConfigOverrides; project?: ConfigOverrides };

/**
 * Runtime-mapped forbid values (`prompt_builder.<mode>.forbid`: network, sudo, system_packages) that the effective
 * config loses between `before` and `after` — removing them widens the run network or lets `run_as: root` take
 * effect, so it is owner-only like the keys they map to (task 312). Adding them only narrows and stays allowed.
 */
function liftedRuntimeForbids(before: Layers, after: Layers): string[] {
  const forbids = (layers: Layers) => resolveConfig(layers).config.prompt_builder;
  const was = forbids(before);
  const now = forbids(after);
  const lifted: string[] = [];
  for (const mode of WORK_MODES) {
    for (const value of RUNTIME_MAPPED_FORBID) {
      if (was[mode].forbid.includes(value) && !now[mode].forbid.includes(value)) {
        lifted.push(`prompt_builder.${mode}.forbid[${value}]`);
      }
    }
  }
  return lifted;
}

function underAny(p: string, prefixes: readonly string[]): boolean {
  return prefixes.some((o) => p === o || p.startsWith(`${o}.`));
}

function effectiveOf(layers: Layers): Config | null {
  try {
    return resolveConfig(layers).config;
  } catch {
    return null;
  }
}

/**
 * Owner-only keys `config.write_workflow` opens (the allow_all preset; task VM-264, owner 2026-12-01: decision 57
 * opened on request; VM-1928).
 */
const WORKFLOW_PATHS = ['workflow'] as const;

/**
 * Who may write which paths (VM-1928: permissions only): controllers never touch `controllers.*` or `host_root_setup`;
 * `workflow.*` needs the owner or an explicit `config.write_workflow`; the security keys (and lifting runtime-mapped
 * forbids) need the owner or an explicit `config.write_security` (gates: `safety.gates_edit`; approval channels:
 * `safety.approval_channels`). Danger mode opens them to the global controller through its `allow_all` preset
 * (VM-1929). Returns the danger preset a controller's change used, for the audit.
 */
function checkOwnerOnly(
  paths: readonly string[],
  writer: ConfigWriter,
  layers: () => [Layers, Layers],
): DangerSwitch | null {
  if (writer.owner) return null;
  if (paths.length && decided(writer.layer) === false)
    throw new HttpError(403, 'forbidden', 'config writes are denied for this role');
  const [before, after] = layers();
  const strict = paths.filter((p) => underAny(p, STRICT_OWNER_PATHS));
  const workflow = paths.filter((p) => underAny(p, WORKFLOW_PATHS));
  const opened = workflow.length > 0 && decided(writer.workflow) === true ? workflow : [];
  const guarded = [...paths.filter((p) => underAny(p, OWNER_ONLY_CONFIG_PATHS))];
  if (paths.some((p) => underAny(p, ['prompt_builder']))) guarded.push(...liftedRuntimeForbids(before, after));
  // permissions.<role> (VM-898): an explicit false closes its keys whatever standing right or switch would open them.
  const capOf = (p: string) =>
    underAny(p, GATE_PATHS)
      ? 'safety.gates_edit'
      : underAny(p, GLOBAL_CONTROLLER_KEPT)
        ? 'safety.approval_channels'
        : 'config.write_security';
  const decide = (p: string) =>
    underAny(p, GATE_PATHS)
      ? decided(writer.gates)
      : underAny(p, GLOBAL_CONTROLLER_KEPT)
        ? decided(writer.channels)
        : decided(writer.security);
  const closed = guarded.filter((p) => decide(p) === false);
  if (writer.globalController) {
    // Standing rights (task VM-346): only the approval keys stay guarded; permissions (presets) widen them.
    const kept = guarded.filter((p) => underAny(p, GLOBAL_CONTROLLER_KEPT));
    guarded.splice(0, guarded.length, ...kept);
  }
  // An explicit true opens its keys like the owner's write.
  const grantedPaths = guarded.filter((p) => decide(p) === true);
  guarded.splice(0, guarded.length, ...guarded.filter((p) => !grantedPaths.includes(p)));
  const denied = [
    ...strict.filter((p) => !opened.includes(p)),
    ...guarded,
    ...closed.filter((p) => !guarded.includes(p)),
  ];
  if (denied.length > 0) {
    throw new HttpError(403, 'forbidden', `only the owner can change ${denied.join(', ')}`, {
      paths: denied,
    });
  }
  const used = [...(opened.length > 0 ? ['config.write_workflow'] : []), ...grantedPaths.map(capOf)];
  for (const cap of used) {
    const sw = writer.presetOf?.(cap);
    if (sw) return sw;
  }
  return null;
}

/**
 * A layer after a patch with the danger presets' permission keys following its switches (VM-1928): only when the patch
 * changes `controllers` (a switch turned on, off or auto-reverted), so a preset key the owner edits stays as edited.
 */
function withPresets(before: JsonObject, merged: JsonObject, layer: 'global' | 'project', nowMs: number): JsonObject {
  if (
    isDeepStrictEqual(before[DANGER_PATH] ?? null, merged[DANGER_PATH] ?? null) &&
    isDeepStrictEqual(before[PRESETS_PATH] ?? null, merged[PRESETS_PATH] ?? null)
  )
    return merged;
  return syncPresetKeys(before, merged, layer, nowMs);
}

/** A switch as a layer stores it: danger mode in `controllers`, a preset in `permissions_presets` (VM-1929). */
function switchOf(data: JsonObject, sw: DangerSwitch): { on: boolean; until: string | null } {
  if (sw === 'danger_mode') {
    const c = (data[DANGER_PATH] ?? {}) as Record<string, unknown>;
    return { on: c.danger_mode === true, until: typeof c.danger_mode_until === 'string' ? c.danger_mode_until : null };
  }
  const until = ((data[PRESETS_PATH] ?? {}) as Record<string, unknown>)[sw];
  return { on: typeof until === 'string', until: typeof until === 'string' ? until : null };
}

/** ` (controller under allow_all)` for the audit summary of a change a danger switch allowed. */
const underSwitch = (sw: DangerSwitch | null) => (sw ? ` (controller under ${sw})` : '');

/**
 * A plain config patch may only turn danger switches off (or clear them): turning one on or setting its auto-revert
 * goes through `POST /config/danger` with the owner password (decision 51).
 */
function checkDangerPatch(before: JsonObject, next: JsonObject, what = 'a config patch'): void {
  const was = (before[DANGER_PATH] ?? {}) as Record<string, unknown>;
  const now = (next[DANGER_PATH] ?? {}) as Record<string, unknown>;
  const raised: string[] = [];
  if (now.danger_mode === true && was.danger_mode !== true) raised.push('controllers.danger_mode');
  if (
    now.danger_mode_until !== undefined &&
    now.danger_mode_until !== null &&
    now.danger_mode_until !== was.danger_mode_until
  )
    raised.push('controllers.danger_mode_until');
  // A preset (VM-1929) is set only with the password; a patch may clear it.
  const wasP = (before[PRESETS_PATH] ?? {}) as Record<string, unknown>;
  const nowP = (next[PRESETS_PATH] ?? {}) as Record<string, unknown>;
  for (const sw of PRESET_SWITCH_NAMES) {
    if (nowP[sw] !== undefined && nowP[sw] !== null && nowP[sw] !== wasP[sw]) raised.push(`${PRESETS_PATH}.${sw}`);
  }
  // The danger mode's host node is chosen with the switch (task VM-471).
  if (
    now.danger_mode_node !== undefined &&
    now.danger_mode_node !== null &&
    now.danger_mode_node !== was.danger_mode_node
  )
    raised.push('controllers.danger_mode_node');
  if (raised.length > 0) {
    throw new HttpError(
      403,
      'forbidden',
      `${raised.join(', ')}: danger switches are turned on only with the owner password (vibem config danger on …, ` +
        `POST /config/danger); ${what} may only turn them off`,
      { paths: raised },
    );
  }
}

/**
 * A project patch may not set a key that only works for the whole master (VM-2840): it would be stored without any
 * effect. Values stored before stay until they are removed.
 */
function checkMasterOnly(paths: readonly string[], next: JsonObject): void {
  const set = new Set(changedConfigPaths({}, next));
  const refused = paths.filter((p) => set.has(p) && settingScope(p) === 'master');
  if (refused.length === 0) return;
  throw new HttpError(
    400,
    'validation_failed',
    `${refused.slice(0, 5).join(', ')}${refused.length > 5 ? ', …' : ''}: ${MASTER_ONLY_REASON} ` +
      '(vibem config set --global)',
    refused.map((p) => ({ path: `body.${p}`, message: MASTER_ONLY_REASON })),
  );
}

export class ConfigService {
  private readonly now: () => number;

  constructor(private readonly opts: ConfigServiceOptions) {
    this.now = opts.now ?? Date.now;
  }

  private get repos() {
    return this.opts.db.repos;
  }

  private atomic<T>(fn: () => T): T {
    return this.opts.events
      ? this.opts.events.atomic(() => this.opts.db.transaction(fn))
      : this.opts.db.transaction(fn);
  }

  private globalData(): JsonObject {
    return this.repos.config.get()?.data ?? {};
  }

  private view(layers: { global: JsonObject; project?: JsonObject }, view: ConfigView) {
    if (!view.effective && !view.explain) return {};
    try {
      const resolved = resolveConfig(layers as { global: ConfigOverrides; project?: ConfigOverrides });
      return {
        effective: resolved.config as unknown as JsonObject,
        ...(view.explain ? { explain: this.markEnv(resolved.explain) } : {}),
      };
    } catch (err) {
      if (err instanceof ConfigValidationError) {
        throw new HttpError(500, 'internal', `stored ${err.layer} config is invalid: ${err.message}`);
      }
      throw err;
    }
  }

  /** Marks the leaves an environment variable overrides at runtime (task 530, e.g. `VIBEM_SCHEDULER_LOCK`). */
  private markEnv<T extends { path: string }>(explain: T[]): T[] {
    const env = this.opts.envOverrides ?? {};
    return explain.map((e) => (env[e.path] ? { ...e, env_override: env[e.path] } : e));
  }

  /**
   * A patch with the `{"value"}` / `{"secret"}` inputs at secret settings replaced by secret names (task VM-67): a
   * pasted value becomes (or rotates) the vault secret `<SETTING>` created for this setting — owner only.
   */
  private resolveSecrets(
    patch: JsonObject,
    before: JsonObject,
    layer: string,
    actor: string,
    writer: ConfigWriter,
  ): JsonObject {
    let out = patch;
    for (const path of secretSettingPaths(patch)) {
      const input = valueAtPath(patch, path);
      if (typeof input !== 'object' || input === null || Array.isArray(input)) continue;
      const keys = Object.keys(input);
      const isValue = keys.length === 1 && typeof (input as { value?: unknown }).value === 'string';
      const isSecret = keys.length === 1 && typeof (input as { secret?: unknown }).secret === 'string';
      if (!isValue && !isSecret) continue; // e.g. {"$null": true}: left to the merge patch
      let name: string;
      if (isSecret) name = (input as { secret: string }).secret;
      else {
        if (!writer.owner) throw new HttpError(403, 'forbidden', `only the owner can store a secret value (${path})`);
        if (!this.opts.inline) throw new HttpError(503, 'unavailable', 'no secret vault on this master');
        const value = (input as { value: string }).value.trim();
        if (!value || value.length > SECRET_VALUE_MAX) throw HttpError.badRequest(`${path}: empty or too long value`);
        const current = valueAtPath(before, path);
        name = this.opts.inline.resolve(
          { value },
          {
            kind: 'setting',
            id: layer === 'global' ? path : `${layer}:${path}`,
            suggest: settingSecretName(path),
            current: typeof current === 'string' ? current : null,
            actor,
          },
        );
      }
      out = setAtPath(out === patch ? structuredClone(patch) : out, path, name);
    }
    return out;
  }

  global(view: ConfigView = {}): ConfigDocument {
    const stored = this.repos.config.get();
    const data = stored?.data ?? {};
    return {
      layer: 'global',
      project_id: null,
      data: layerData(data, view),
      version: stored?.version ?? 0,
      updated_at: stored?.updated_at ?? null,
      ...this.view({ global: data }, view),
    };
  }

  project(project: Project, view: ConfigView = {}): ConfigDocument {
    return {
      layer: 'project',
      project_id: project.id,
      data: layerData(project.config_overrides, view),
      version: project.version,
      updated_at: null,
      ...this.view({ global: this.globalData(), project: project.config_overrides }, view),
    };
  }

  /**
   * Audits a change of the effective `full_access` (decision 67, task VM-36) as `project.full_access` — its own event
   * next to `config.changed`, so the activity log shows who gave the machine away and when.
   */
  private auditFullAccess([before, after]: [Layers, Layers], actor: string, where: string, projectId?: string): void {
    const was = effectiveOf(before)?.full_access ?? false;
    const now = effectiveOf(after)?.full_access ?? false;
    if (was === now) return;
    this.opts.events?.publish({
      type: 'project.full_access',
      ...(projectId ? { project_id: projectId } : {}),
      actor,
      summary: `full machine access ${now ? 'turned ON' : 'turned off'} for ${where}`,
      data: { on: now, layer: projectId ? 'project' : 'global' },
    });
  }

  /** History stores complete layers. Keep missing keys absent and explicit nulls intact while applying the
   * same validation, permission checks, audit and notifications as PATCH (VM-2025). `checkOnly` runs the checks (they
   * throw as in PATCH) and writes nothing (VM-2859). */
  restoreLayer(
    snapshot: JsonObject,
    actor: string,
    writer: ConfigWriter,
    confirmDanger: boolean,
    why: string,
    project?: Project,
    projectFields?: NonNullable<ConfigPatchOptions['restore']>['projectFields'],
    checkOnly = false,
  ): void {
    const layer = project ? 'project' : 'global';
    const doc = migrateDangerSwitches(snapshot, layer, this.now()).doc as JsonObject;
    const opts: ConfigPatchOptions = {
      confirmDanger: writer.owner && confirmDanger,
      restore: {
        summary: project ? `config of ${project.name} ${why}` : `global config ${why}`,
        ...(projectFields ? { projectFields } : {}),
        ...(checkOnly ? { checkOnly } : {}),
      },
    };
    if (project) this.patchProject(project, doc, actor, undefined, {}, writer, undefined, opts);
    else this.patchGlobal(doc, actor, undefined, {}, writer, undefined, opts);
  }

  /** Refuses (400, with the paths) an archived project layer this version cannot read, before an import writes (VM-2248). */
  checkImported(layer: JsonObject): void {
    this.importedLayer(layer);
  }

  private importedLayer(layer: JsonObject): JsonObject {
    try {
      return this.validated('project', pruneEmptyObjects(layer), (doc) => ({
        global: this.globalData(),
        project: doc,
      }));
    } catch (err) {
      const errors = err instanceof HttpError && Array.isArray(err.details) ? err.details : null;
      if (!errors) throw err;
      const list = (errors as { path: string; message: string }[])
        .slice(0, 5)
        .map((e) => `${e.path.replace(/^body\./, '')}: ${e.message}`);
      throw new HttpError(
        400,
        'validation_failed',
        `the archived settings do not fit this version (${list.join('; ')}); nothing was imported`,
        errors,
      );
    }
  }

  /**
   * The settings an import gives a project (VM-2248): one new version with its history entry, the change event and the
   * audits of a patch. `layer` replaces the project's (undefined = unchanged) and must be valid. What it names and this
   * master lacks (secrets, integrations, nodes) does not refuse it: the import reports that and the project waits.
   */
  importProject(
    project: Project,
    layer: JsonObject | undefined,
    fields: Partial<Pick<Project, 'status' | 'priority' | 'definition_of_done'>>,
    actor: string,
  ): Project {
    return this.atomic(() => {
      const current = this.repos.projects.get(project.id) ?? project;
      const before = current.config_overrides;
      const next = layer ? this.importedLayer(layer) : before;
      const paths = changedConfigPaths(before, next);
      const updated =
        this.repos.projects.update(project.id, { ...fields, config_overrides: next }, 'project import') ?? current;
      if (paths.length === 0) return updated;
      this.opts.events?.publish({
        type: 'config.changed',
        project_id: project.id,
        actor,
        summary: `config of ${project.name} imported: ${paths.slice(0, 10).join(', ')}${paths.length > 10 ? ', …' : ''}`,
        data: { layer: 'project', paths },
      });
      const global = this.globalData() as ConfigOverrides;
      const layers: [Layers, Layers] = [
        { global, project: before as ConfigOverrides },
        { global, project: next as ConfigOverrides },
      ];
      this.auditFullAccess(layers, actor, project.name, project.id);
      const grants = this.permissionsCheck(paths, layers, { confirmDanger: true });
      if (grants) this.auditPermissions(before, next, grants, actor, { id: project.id, name: project.name });
      return updated;
    });
  }

  /** Applies a merge patch to the global layer; `ifMatch` against the config row version (0 = not yet stored). */
  patchGlobal(
    patch: JsonObject,
    actor: string,
    ifMatch?: number[],
    view: ConfigView = {},
    writer: ConfigWriter = { owner: true },
    danger?: DangerChange,
    opts: ConfigPatchOptions = {},
  ): ConfigDocument {
    return this.atomic(() => {
      const stored = this.repos.config.get();
      checkVersion({ version: stored?.version ?? 0 }, ifMatch);
      const before = stored?.data ?? {};
      // Retired keys are applied as their mapping for one release and named in the answer (VM-1601).
      const migrated = deprecatedKeys(patch, () => effectiveOf({ global: before as ConfigOverrides }));
      patch = migrated.patch;
      patch = this.resolveSecrets(patch, before, 'global', actor, writer);
      if (this.opts.rolePatch) patch = this.opts.rolePatch(patch, effectiveOf({ global: before as ConfigOverrides }));
      const merged = withPresets(
        before,
        opts.restore ? patch : (applyMergePatch(before, patch) as JsonObject),
        'global',
        this.now(),
      );
      const next = this.validated('global', pruneEmptyObjects(merged), (doc) => ({
        global: doc,
      }));
      const paths = changedConfigPaths(before, next);
      const under = checkOwnerOnly(paths, writer, () => [
        { global: before as ConfigOverrides },
        { global: next as ConfigOverrides },
      ]);
      if (!danger) checkDangerPatch(before, next, opts.restore ? 'a revert' : undefined);
      const permissionAudit = this.permissionsCheck(
        paths,
        [{ global: before as ConfigOverrides }, { global: next as ConfigOverrides }],
        opts,
      );
      const refWarnings = checkRefs(before as JsonObject, next, paths, this.opts.refs?.() ?? []);
      this.rolesCheck(paths, before as JsonObject, next);
      this.modeProvidersCheck(paths, { global: next as ConfigOverrides });
      const warnings = [
        ...refWarnings,
        ...this.limitsCheck(paths, { global: next as ConfigOverrides }, opts),
        ...retiredModelNotices(next),
      ];
      if (opts.restore?.checkOnly) return this.global(view);
      if (paths.length > 0 || opts.restore) {
        this.repos.config.put(next, opts.reason);
        const event = this.opts.events?.publish({
          type: 'config.changed',
          actor,
          summary:
            opts.restore?.summary ??
            danger?.summary ??
            `global config changed: ${paths.slice(0, 10).join(', ')}${paths.length > 10 ? ', …' : ''}${underSwitch(under)}`,
          data: {
            layer: 'global',
            paths,
            ...(opts.restore ? { reverted: true } : {}),
            ...(danger ? { danger: danger.data } : {}),
            ...(under ? { under_switch: under } : {}),
          },
        });
        if (opts.restore && event) this.repos.history?.linkEvent('config', 'global', event.seq);
        this.auditFullAccess(
          [{ global: before as ConfigOverrides }, { global: next as ConfigOverrides }],
          actor,
          'global config (every project without its own value)',
        );
        if (permissionAudit) this.auditPermissions(before as JsonObject, next, permissionAudit, actor, null);
      }
      const doc = this.global(view);
      return withNotes(doc, warnings, migrated.deprecated);
    });
  }

  /**
   * A patch of `permissions*` (task VM-900): the dangerous capabilities it newly allows to any role need the owner's
   * confirmation (409 `dangerous_grant` with the warning, unless `confirmDanger`); returns them for the audit, or null
   * when the patch does not touch permissions.
   */
  private permissionsCheck(
    paths: string[],
    [before, after]: [Layers, Layers],
    opts: ConfigPatchOptions,
  ): DangerousGrant[] | null {
    if (!paths.some((p) => p === 'permissions' || p.startsWith('permissions'))) return null;
    const nowMs = this.now();
    const grants = dangerousGrants(permissionLayersOf(before, nowMs), permissionLayersOf(after, nowMs));
    if (grants.length > 0 && !opts.confirmDanger) {
      const list = grants.slice(0, 12).map((g) => `${g.role}: ${g.capability}`);
      throw new HttpError(
        409,
        'conflict',
        `this grants dangerous permissions (${list.join(', ')}${grants.length > 12 ? ', …' : ''}). ` +
          `${DANGEROUS_GRANT_WARNING} Confirm with confirm_danger (CLI --yes).`,
        { reason: 'dangerous_grant', warning: DANGEROUS_GRANT_WARNING, grants },
      );
    }
    return grants;
  }

  /** `permissions.changed`: who changed which role's keys, with expiries and the dangerous grants (VM-900). */
  private auditPermissions(
    before: JsonObject,
    next: JsonObject,
    grants: DangerousGrant[],
    actor: string,
    project: { id: string; name: string } | null,
  ): void {
    const changes = permissionChanges(before, next);
    if (changes.length === 0) return;
    const where = project ? `project ${project.name}` : 'global';
    const keys = changes.map((c) => `${String(c.role)}.${String(c.key)}=${String(c.to ?? 'default')}`);
    this.opts.events?.publish({
      type: 'permissions.changed',
      ...(project ? { project_id: project.id } : {}),
      actor,
      summary:
        `permissions changed (${where})${grants.length ? ' — DANGEROUS' : ''}: ` +
        `${keys.slice(0, 8).join(', ')}${keys.length > 8 ? ', …' : ''}`,
      data: {
        layer: project ? 'project' : 'global',
        changes,
        dangerous: grants as unknown as JsonObject[],
        danger: grants.length > 0,
      },
    });
  }

  /**
   * Removes `permissions.<role>` keys whose `permissions_until` has passed, with their expiry (periodic sweep, VM-900);
   * the resolver already ignores them from that moment. Audited as `permissions.expired`. Returns how many keys.
   */
  revertExpiredPermissions(): number {
    const nowMs = this.now();
    const revert = (data: JsonObject): JsonObject | null => {
      const until = (data as PermissionLayerDocs).permissions_until ?? {};
      const docs = (data as PermissionLayerDocs).permissions ?? {};
      const perms: Record<string, unknown> = {};
      const untils: Record<string, unknown> = {};
      for (const role of PERMISSION_ROLES) {
        const gone = expiredKeys(until[role], nowMs);
        if (gone.length === 0) continue;
        const rolePatch: Record<string, unknown> = {};
        for (const key of gone) {
          if (!roleDocHas(docs[role], key)) continue;
          if (key === '*') rolePatch['*'] = null;
          else {
            const [group, action] = key.split('.', 2) as [string, string];
            rolePatch[group] = { ...((rolePatch[group] as object | undefined) ?? {}), [action]: null };
          }
        }
        if (Object.keys(rolePatch).length) perms[role] = rolePatch;
        untils[role] = Object.fromEntries(gone.map((k) => [k, null]));
      }
      if (Object.keys(untils).length === 0) return null;
      return {
        ...(Object.keys(perms).length ? { permissions: perms } : {}),
        permissions_until: untils,
      } as JsonObject;
    };
    let count = 0;
    const announce = (patch: JsonObject, project: { id: string; name: string } | null) => {
      const keys = Object.entries((patch.permissions_until ?? {}) as Record<string, Record<string, unknown>>).flatMap(
        ([role, ks]) => Object.keys(ks).map((k) => `${role}.${k}`),
      );
      count += keys.length;
      this.opts.events?.publish({
        type: 'permissions.expired',
        ...(project ? { project_id: project.id } : {}),
        actor: 'system',
        summary: `permissions expired (${project ? `project ${project.name}` : 'global'}): ${keys.join(', ')}`,
        data: { layer: project ? 'project' : 'global', keys },
      });
    };
    const g = revert(this.globalData());
    if (g) {
      this.patchGlobal(g, 'system');
      announce(g, null);
    }
    for (const p of this.repos.projects.list()) {
      const patch = revert(p.config_overrides);
      if (!patch) continue;
      this.patchProject(p, patch, 'system');
      announce(patch, { id: p.id, name: p.name });
    }
    return count;
  }

  /**
   * Run limits no online node fits (task VM-117): 422 `no_node_fits`, or with `force` a warning in the answer.
   */
  private limitsCheck(
    paths: string[],
    layers: { global: ConfigOverrides; project?: ConfigOverrides },
    opts: ConfigPatchOptions,
  ): string[] {
    if (!this.opts.checkRunLimits || !paths.some((p) => p.startsWith('resources.'))) return [];
    const refusal = this.opts.checkRunLimits(resolveConfig(layers).config);
    if (!refusal) return [];
    if (opts.force) return [refusal];
    throw new HttpError(422, 'no_node_fits', `${refusal} — lower the limits, or save anyway with force`, {
      reason: 'no_node_fits',
    });
  }

  /** Integration roles (VM-818): see {@link ConfigServiceOptions.checkIntegrationRoles}. */
  private rolesCheck(paths: string[], before: JsonObject, next: JsonObject, projectId?: string): void {
    const relevant = (p: string) =>
      p === 'integrations' || p === 'integrations.roles' || p.startsWith('integrations.roles.');
    if (this.opts.checkIntegrationRoles && paths.some(relevant)) {
      this.opts.checkIntegrationRoles(before, next, projectId);
    }
  }

  /** Run modes of ai integrations (VM-903): see {@link ConfigServiceOptions.checkModeProviders}. */
  private modeProvidersCheck(paths: string[], layers: { global: ConfigOverrides; project?: ConfigOverrides }): void {
    const check = this.opts.checkModeProviders;
    if (!check || paths.length === 0) return;
    const under = (problem: string) =>
      paths.some((c) => c === problem || problem.startsWith(`${c}.`) || c.startsWith(`${problem}.`));
    const problems = check(resolveConfig(layers).config).filter((p) => under(p.path));
    if (problems.length) {
      throw new HttpError(400, 'validation_failed', problems.map((p) => p.message).join('; '), {
        reason: 'mode_not_allowed',
        paths: problems.map((p) => p.path),
      });
    }
  }

  /** Applies a merge patch to a project's overrides; `ifMatch` against the project version. */
  patchProject(
    project: Project,
    patch: JsonObject,
    actor: string,
    ifMatch?: number[],
    view: ConfigView = {},
    writer: ConfigWriter = { owner: true },
    danger?: DangerChange,
    opts: ConfigPatchOptions = {},
  ): ConfigDocument {
    return this.atomic(() => {
      const current = this.repos.projects.get(project.id) ?? project;
      checkVersion(current, ifMatch);
      const before = current.config_overrides;
      const global = this.globalData();
      // Retired keys are applied as their mapping for one release and named in the answer (VM-1601).
      const migrated = deprecatedKeys(patch, () =>
        effectiveOf({ global: global as ConfigOverrides, project: before as ConfigOverrides }),
      );
      patch = migrated.patch;
      patch = this.resolveSecrets(patch, before, `project:${current.slug}`, actor, writer);
      const merged = withPresets(
        before,
        opts.restore ? patch : (applyMergePatch(before, patch) as JsonObject),
        'project',
        this.now(),
      );
      const next = this.validated('project', pruneEmptyObjects(merged), (doc) => ({
        global,
        project: doc,
      }));
      const paths = changedConfigPaths(before, next);
      const under = checkOwnerOnly(paths, writer, () => [
        { global: global as ConfigOverrides, project: before as ConfigOverrides },
        { global: global as ConfigOverrides, project: next as ConfigOverrides },
      ]);
      if (!danger) checkDangerPatch(before, next, opts.restore ? 'a revert' : undefined);
      // The internal project is the Controller's own (its layer holds e.g. `context_limits.global_controller`); a revert
      // brings a layer back as it was.
      if (!current.internal && !opts.restore) checkMasterOnly(paths, next);
      const permissionAudit = this.permissionsCheck(
        paths,
        [
          { global: global as ConfigOverrides, project: before as ConfigOverrides },
          { global: global as ConfigOverrides, project: next as ConfigOverrides },
        ],
        opts,
      );
      const refWarnings = checkRefs(before as JsonObject, next, paths, this.opts.refs?.() ?? [], current.id);
      this.rolesCheck(paths, before as JsonObject, next, current.id);
      this.modeProvidersCheck(paths, { global: global as ConfigOverrides, project: next as ConfigOverrides });
      const warnings = [
        ...refWarnings,
        ...this.limitsCheck(paths, { global: global as ConfigOverrides, project: next as ConfigOverrides }, opts),
        // A layer that still names a retired model says so on every save (VM-1725).
        ...retiredModelNotices(next),
      ];
      if (opts.restore?.checkOnly) return this.project(current, view);
      let updated = current;
      if (paths.length > 0 || opts.restore) {
        updated =
          this.repos.projects.update(
            project.id,
            { ...opts.restore?.projectFields, config_overrides: next },
            opts.reason,
          ) ?? current;
      }
      if (paths.length > 0) {
        this.opts.events?.publish({
          type: 'config.changed',
          project_id: project.id,
          actor,
          summary:
            opts.restore?.summary ??
            danger?.summary ??
            `config of ${project.name} changed: ${paths.slice(0, 10).join(', ')}${paths.length > 10 ? ', …' : ''}${underSwitch(under)}`,
          data: {
            layer: 'project',
            paths,
            ...(opts.restore ? { reverted: true } : {}),
            ...(danger ? { danger: danger.data } : {}),
            ...(under ? { under_switch: under } : {}),
          },
        });
        this.auditFullAccess(
          [
            { global: global as ConfigOverrides, project: before as ConfigOverrides },
            { global: global as ConfigOverrides, project: next as ConfigOverrides },
          ],
          actor,
          project.name,
          project.id,
        );
        if (permissionAudit) {
          this.auditPermissions(before as JsonObject, next, permissionAudit, actor, {
            id: project.id,
            name: project.name,
          });
        }
      }
      const doc = this.project(updated, view);
      return withNotes(doc, warnings, migrated.deprecated);
    });
  }

  /**
   * Turns a danger switch on or off (decision 51, task 319). On needs the owner password and sets the auto-revert
   * (default 60 min, null = until turned off); off needs nothing. Audited as `config.changed` with `data.danger`.
   */
  async setDanger(req: DangerSwitchRequest, actor: string, ip?: string): Promise<DangerState> {
    const project = req.project ? this.repos.projects.resolve(req.project) : null;
    if (req.project && !project) throw HttpError.notFound('project not found');
    const mode = req.switch === 'danger_mode';
    let node: { id: string; name: string } | null = null;
    if (mode || req.node !== undefined) {
      // Danger mode (task VM-471): global only, always timed (≤ 24 h), the host node chosen with it.
      const bad = (path: string, message: string) =>
        new HttpError(400, 'validation_failed', message, [{ path, message }]);
      if (!mode) throw bad('body.node', 'node is only for danger_mode');
      if (project) throw bad('body.project', 'danger mode is global only');
      if (req.on && req.revert_after_minutes === null) {
        throw bad('body.revert_after_minutes', 'danger mode always turns itself off: at most 24 hours');
      }
      if (req.on && (req.revert_after_minutes ?? 0) > DANGER_MODE_MAX_MINUTES) {
        throw bad('body.revert_after_minutes', `danger mode lasts at most ${DANGER_MODE_MAX_MINUTES / 60} hours`);
      }
      if (req.on && req.node !== undefined) {
        node = this.opts.resolveNode?.(req.node) ?? null;
        if (!node) throw HttpError.notFound(`node ${req.node} not found`);
      }
    }
    if (req.on) {
      if (!req.password) {
        throw new HttpError(400, 'validation_failed', 'turning a danger switch on needs the owner password', [
          { path: 'body.password', message: 'required when on is true' },
        ]);
      }
      if (!this.opts.verifyOwnerPassword || !(await this.opts.verifyOwnerPassword(req.password, ip))) {
        throw new HttpError(401, 'unauthorized', 'wrong password');
      }
    }
    const fallback = mode ? DANGER_MODE_DEFAULT_MINUTES : DANGER_DEFAULT_MINUTES;
    // A preset is always time-boxed (VM-1928): "until turned off" is its longest window.
    const minutes =
      req.revert_after_minutes === undefined
        ? fallback
        : req.revert_after_minutes === null && isPresetSwitch(req.switch)
          ? PRESET_MAX_MINUTES
          : req.revert_after_minutes;
    const until = req.on && minutes !== null ? new Date(this.now() + minutes * 60_000).toISOString() : null;
    const where = project ? `project ${project.name}` : 'all projects';
    const summary = req.on
      ? `DANGER ON (${where}): ${DANGER_BANNER[req.switch]}${until ? ` until ${until}` : ' until turned off'}` +
        (mode ? ` on ${node ? `node ${node.name}` : "the master's host"}` : '')
      : `danger switch off (${where}): ${mode ? 'controllers.danger_mode' : `${PRESETS_PATH}.${req.switch}`}`;
    const wasOn = mode && this.dangerState().active.some((a) => a.switch === 'danger_mode');
    // Danger mode keeps its switch; a preset is its marker in `permissions_presets` (VM-1929).
    const patch = mode
      ? {
          [DANGER_PATH]: {
            danger_mode: req.on ? true : null,
            danger_mode_until: until,
            danger_mode_node: req.on ? (node?.id ?? null) : null,
          },
        }
      : { [PRESETS_PATH]: { [req.switch]: until } };
    const change: DangerChange = { summary, data: { switch: req.switch, on: req.on, until, auto_reverted: false } };
    // The preset's permission keys follow the switch in the same write (VM-1928); the password was the confirmation.
    const confirmed = { confirmDanger: true };
    if (project) this.patchProject(project, patch, actor, undefined, {}, { owner: true }, change, confirmed);
    else this.patchGlobal(patch, actor, undefined, {}, { owner: true }, change, confirmed);
    if (mode && req.on) {
      this.publishDanger(
        'danger.started',
        actor,
        `danger mode ON until ${until} on ${node ? `node ${node.name}` : "the master's host"}`,
        {
          until,
          node,
        },
      );
    } else if (mode && wasOn) {
      this.publishDanger('danger.ended', actor, 'danger mode turned off', { reason: 'off' });
    }
    return this.dangerState();
  }

  /** `danger.started` / `danger.ended` (task VM-471): the audit trail of danger mode, beside `config.changed`. */
  private publishDanger(
    type: 'danger.started' | 'danger.ended',
    actor: string,
    summary: string,
    data: JsonObject,
  ): void {
    this.opts.events?.publish({ type, actor, summary, data: { switch: 'danger_mode', ...data } });
  }

  /** Every switch that is on now, per layer where it is set (for the UI banner). */
  dangerState(): DangerState {
    const nowMs = this.now();
    const active: DangerState['active'] = [];
    const layers: { layer: 'global' | 'project'; project: Project | null; data: JsonObject }[] = [
      { layer: 'global', project: null, data: this.globalData() },
      ...this.repos.projects
        .list()
        .filter((p) => p.config_overrides[PRESETS_PATH] !== undefined)
        .map((p) => ({ layer: 'project' as const, project: p, data: p.config_overrides })),
    ];
    for (const l of layers) {
      const c = (l.data[DANGER_PATH] ?? {}) as Record<string, unknown>;
      for (const sw of DANGER_SWITCHES) {
        const { on, until } = switchOf(l.data, sw);
        if (!on) continue;
        if (until !== null && Date.parse(until) <= nowMs) continue;
        if (sw === 'danger_mode' && l.layer !== 'global') continue;
        const nodeId = sw === 'danger_mode' && typeof c.danger_mode_node === 'string' ? c.danger_mode_node : null;
        const node = nodeId ? (this.opts.resolveNode?.(nodeId) ?? { id: nodeId, name: nodeId }) : null;
        active.push({
          switch: sw,
          layer: l.layer,
          project_id: l.project?.id ?? null,
          project_name: l.project?.name ?? null,
          until,
          banner:
            `${DANGER_BANNER[sw]}${l.project ? ` (${l.project.name})` : ''}` +
            (sw === 'danger_mode' ? ` (${node ? `node ${node.name}` : "the master's host"})` : ''),
          ...(sw === 'danger_mode' ? { node } : {}),
        });
      }
    }
    return { active, warning: DANGER_WARNING };
  }

  /** Turns off every switch whose auto-revert time has passed (periodic sweep); returns how many. */
  revertExpiredDanger(): number {
    const nowMs = this.now();
    let count = 0;
    const expired = (data: JsonObject): DangerSwitch[] =>
      DANGER_SWITCHES.filter((sw) => {
        const { on, until } = switchOf(data, sw);
        return on && until !== null && Date.parse(until) <= nowMs;
      });
    const off = (sw: DangerSwitch, where: string): [JsonObject, DangerChange] => [
      sw === 'danger_mode'
        ? { [DANGER_PATH]: { danger_mode: null, danger_mode_until: null, danger_mode_node: null } }
        : { [PRESETS_PATH]: { [sw]: null } },
      {
        summary: `danger switch auto-reverted (${where}): ${sw === 'danger_mode' ? DANGER_PATH : PRESETS_PATH}.${sw}`,
        data: { switch: sw, on: false, until: null, auto_reverted: true },
      },
    ];
    for (const sw of expired(this.globalData())) {
      this.patchGlobal(...withActor(off(sw, 'all projects')));
      if (sw === 'danger_mode')
        this.publishDanger('danger.ended', 'system', 'danger mode expired', { reason: 'expired' });
      count++;
    }
    for (const p of this.repos.projects.list()) {
      for (const sw of expired(p.config_overrides)) {
        const [patch, change] = off(sw, `project ${p.name}`);
        this.patchProject(p, patch, 'system', undefined, {}, { owner: true }, change);
        count++;
      }
    }
    this.writeMissingPresetKeys(nowMs);
    return count;
  }

  /**
   * A switch that was on before VM-1928 has no preset keys: its permissions are written once, audited as
   * `permissions.changed` by `system` (the owner turned it on with the password then).
   */
  private writeMissingPresetKeys(nowMs: number): void {
    const fill = (data: JsonObject, layer: 'global' | 'project'): JsonObject | null => {
      if (!presetKeysMissing(data, nowMs, layer)) return null;
      const next = syncPresetKeys(data, data, layer, nowMs);
      if (next === data) return null;
      return {
        permissions: replaceDoc(data.permissions, next.permissions),
        permissions_until: replaceDoc(data.permissions_until, next.permissions_until),
      };
    };
    const confirmed = { confirmDanger: true };
    const g = fill(this.globalData(), 'global');
    if (g) this.patchGlobal(g, 'system', undefined, {}, { owner: true }, undefined, confirmed);
    for (const p of this.repos.projects.list()) {
      const patch = fill(p.config_overrides, 'project');
      if (patch) this.patchProject(p, patch, 'system', undefined, {}, { owner: true }, undefined, confirmed);
    }
  }

  /** Validates a layer on its own and as part of the effective config (400 with dotted paths). */
  /** Names in any layer that no entity answers to (task VM-124, `GET /config/check`). */
  dangling(): DanglingRef[] {
    return danglingRefs(this.repos, this.opts.refs?.() ?? []);
  }

  private validated(
    layer: 'global' | 'project',
    doc: unknown,
    layers: (doc: ConfigOverrides) => { global: unknown; project?: unknown },
  ): JsonObject {
    const v = validateConfigOverrides(doc);
    if (!v.ok) throw validationError(layer, v.errors);
    try {
      resolveConfig(layers(v.value) as Parameters<typeof resolveConfig>[0]);
    } catch (err) {
      if (err instanceof ConfigValidationError) throw validationError(layer, err.errors);
      throw err;
    }
    return doc as JsonObject;
  }
}

/**
 * A patch with its retired keys mapped (VM-1601) and what the answer names for them. `effective` = the layer's
 * effective config before the patch: a retired `notifications.channels` in a patch (an older client) narrows the
 * layer's current notification table, not the defaults (VM-1734), and only the rows it changes are written.
 */
function deprecatedKeys(
  patch: JsonObject,
  effective?: () => Config | null,
): {
  patch: JsonObject;
  deprecated: NonNullable<ConfigDocument['deprecated']>;
} {
  const n = isJsonObject(patch.notifications) ? patch.notifications : undefined;
  const current = n && Array.isArray(n.channels) ? effective?.()?.notifications.routes : undefined;
  const own = n && isJsonObject(n.routes) ? n.routes : {};
  let input = patch;
  if (n && current) {
    const routes: JsonObject = { ...own };
    for (const e of NOTIFY_EVENTS) if (!(e in own)) routes[e] = [...current[e]];
    input = { ...patch, notifications: { ...n, routes } };
  }
  const migrated = migrateConfigLayer(input);
  let doc = migrated.doc as JsonObject;
  if (current) {
    // Rows the patch did not set and the narrowing left as they are stay out of the layer.
    const { routes: all, ...rest } = doc.notifications as JsonObject;
    const routes = Object.fromEntries(
      Object.entries((all ?? {}) as JsonObject).filter(
        ([e, v]) => e in own || !isDeepStrictEqual(v, current[e as NotifyEvent]),
      ),
    );
    doc = { ...doc, notifications: Object.keys(routes).length ? { ...rest, routes } : rest };
  }
  const { changes } = migrated;
  return { patch: doc as JsonObject, deprecated: changes.map((c) => ({ key: c.key, use: c.use, note: c.note })) };
}

function isJsonObject(v: unknown): v is JsonObject {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** A patch answer with its warnings and deprecated keys, each only when there are any. */
function withNotes(
  doc: ConfigDocument,
  warnings: string[],
  deprecated: NonNullable<ConfigDocument['deprecated']>,
): ConfigDocument {
  return { ...doc, ...(warnings.length ? { warnings } : {}), ...(deprecated.length ? { deprecated } : {}) };
}

/** The merge patch that turns a two-level document (`permissions`, `permissions_until`) from `before` into `after`. */
function replaceDoc(before: unknown, after: unknown): JsonObject {
  const b = (before ?? {}) as Record<string, Record<string, unknown>>;
  const a = (after ?? {}) as Record<string, Record<string, unknown>>;
  const out: JsonObject = {};
  for (const role of new Set([...Object.keys(b), ...Object.keys(a)])) {
    if (!(role in a)) {
      out[role] = null;
      continue;
    }
    const inner: JsonObject = {};
    for (const k of Object.keys(b[role] ?? {})) if (!(k in a[role]!)) inner[k] = null;
    Object.assign(inner, structuredClone(a[role]));
    out[role] = inner;
  }
  return out;
}

function withActor([patch, change]: [JsonObject, DangerChange]) {
  return [patch, 'system', undefined, {}, { owner: true }, change] as const;
}
