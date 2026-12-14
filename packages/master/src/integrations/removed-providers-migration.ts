/**
 * Gemini and OpenRouter removed (VM-1726, owner decision 2026-12-13): their accounts and integration rows go.
 *
 * VibeMachine runs Claude and Codex only; a `gemini` or `openrouter` account can no longer be selected, tested or
 * placed, and its integration row (mirrored from the account, VM-819, or a row of that provider) has no adapter. This
 * data migration deletes both — run history keeps its rows (a run's `account_id` turns null, its provider stays) —
 * removes their names from the stored config layers that list accounts or ai integrations (the pre-VM-1728 `limits.account_order`,
 * `limits.reserved_accounts`, `limits.accounts.*`, design variant `accounts` (`task_types.design` or legacy `modes.design`), `integrations.roles.ai`) and tells the
 * owner in one notice which records went and which vault secrets held their keys (the secrets stay: the owner deletes
 * them). The config sweep then drops the settings that name the providers (`migrateConfigLayer`) with its own notice.
 * Idempotent: once no such account or row is left it changes nothing.
 */
import { NOTICE_TTL_DAYS, REMOVED_PROVIDERS, type JsonObject } from '@vibem/shared';
import { eq } from 'drizzle-orm';
import type { MasterDatabase } from '../db/index.js';
import { integrationLegacyState } from '../db/schema.js';
import { NOTICE_OK } from '../inbox/notice.js';

/** Id of the data migration (`vibem-master migrate status`). */
export const REMOVED_PROVIDERS_MIGRATION_ID = 'VM-1726-removed-providers';

const ACTOR = 'system:config-migration';
const removed = (provider: string) => (REMOVED_PROVIDERS as readonly string[]).includes(provider);
const isObj = (v: unknown): v is JsonObject => typeof v === 'object' && v !== null && !Array.isArray(v);

export interface RemovedProvidersReport {
  /** Names of the deleted accounts. */
  accounts: string[];
  /** Names of the deleted integration rows (an account's mirrored row included). */
  integrations: string[];
  /** Vault secrets that held their keys (kept). */
  secrets: string[];
  /** Stored layers whose account or ai role lists lost a name: `global` or `project <name>`. */
  layers: string[];
  /** The owner's notice; null when nothing was removed. */
  notice_id: string | null;
}

/** Whether an account or integration row of a removed provider is left. */
export function removedProvidersNeeded(db: MasterDatabase): boolean {
  return (
    db.repos.accounts.list().some((a) => removed(a.provider)) ||
    db.repos.integrations.list().some((r) => removed(r.provider))
  );
}

/** `list` without `gone` names; undefined when nothing changes. */
function pruned(list: unknown, gone: ReadonlySet<string>): unknown[] | undefined {
  if (!Array.isArray(list)) return undefined;
  const kept = list.filter((n) => !(typeof n === 'string' && gone.has(n)));
  return kept.length === list.length ? undefined : kept;
}

/** A stored layer without the removed account and integration names; null when it names none. */
export function withoutRemovedNames(
  layer: unknown,
  accounts: ReadonlySet<string>,
  integrations: ReadonlySet<string>,
): JsonObject | null {
  if (!isObj(layer)) return null;
  let changed = false;
  const out: JsonObject = { ...layer };
  if (isObj(layer.limits)) {
    const limits: JsonObject = { ...layer.limits };
    for (const key of ['account_order', 'reserved_accounts'] as const) {
      const next = pruned(limits[key], accounts);
      if (next) [limits[key], changed] = [next as JsonObject[string], true];
    }
    if (isObj(limits.accounts)) {
      const per: JsonObject = { ...limits.accounts };
      for (const [mode, list] of Object.entries(per)) {
        const next = pruned(list, accounts);
        if (next) [per[mode], changed] = [next as JsonObject[string], true];
      }
      limits.accounts = per;
    }
    out.limits = limits;
  }
  // Design variants: the legacy `modes.design` and `task_types.design` (VM-1840) both list accounts.
  for (const section of ['modes', 'task_types'] as const) {
    const parent = out[section];
    const design = isObj(parent) && isObj(parent.design) ? parent.design : null;
    if (!design || !Array.isArray(design.variants)) continue;
    let touched = false;
    const variants = design.variants.map((v) => {
      if (!isObj(v)) return v;
      const next = pruned(v.accounts, accounts);
      if (!next) return v;
      touched = true;
      return { ...v, accounts: next as JsonObject[string] };
    });
    if (!touched) continue;
    changed = true;
    out[section] = { ...(parent as JsonObject), design: { ...design, variants } };
  }
  if (isObj(layer.integrations) && isObj(layer.integrations.roles)) {
    const next = pruned(layer.integrations.roles.ai, integrations);
    if (next) {
      changed = true;
      out.integrations = {
        ...layer.integrations,
        roles: { ...layer.integrations.roles, ai: next as JsonObject[string] },
      };
    }
  }
  return changed ? out : null;
}

/**
 * Deletes the accounts and integration rows of the removed providers, prunes their names from the stored layers and
 * leaves the owner a notice. Synchronous; the data migration wraps it in a transaction.
 */
export function migrateRemovedProviders(db: MasterDatabase, now: () => number = Date.now): RemovedProvidersReport {
  const { repos } = db;
  const report: RemovedProvidersReport = { accounts: [], integrations: [], secrets: [], layers: [], notice_id: null };
  const accounts = repos.accounts.list().filter((a) => removed(a.provider));
  const rows = repos.integrations.list().filter((r) => removed(r.provider) || accounts.some((a) => a.id === r.id));
  const describe: string[] = [];
  for (const a of accounts) {
    if (a.secret) report.secrets.push(a.secret);
    repos.accounts.delete(a.id);
    report.accounts.push(a.name);
    describe.push(`- account \`${a.name}\` (${a.provider}${a.secret ? `, key in vault secret \`${a.secret}\`` : ''})`);
  }
  for (const r of rows) {
    if (r.auth.secret && !report.secrets.includes(r.auth.secret)) report.secrets.push(r.auth.secret);
    repos.integrations.delete(r.id);
    if (r.migrated_table && r.migrated_key) {
      db.db
        .delete(integrationLegacyState)
        .where(eq(integrationLegacyState.key, `row:${r.migrated_table}:${r.migrated_key}`))
        .run();
    }
    report.integrations.push(r.name);
    if (!accounts.some((a) => a.id === r.id)) describe.push(`- integration \`${r.name}\` (${r.provider})`);
  }
  if (accounts.length === 0 && rows.length === 0) return report;

  const accountNames = new Set(report.accounts);
  const rowNames = new Set(report.integrations);
  const global = withoutRemovedNames(repos.config.get()?.data, accountNames, rowNames);
  if (global) {
    repos.config.put(global);
    report.layers.push('global');
  }
  for (const p of repos.projects.list()) {
    const next = withoutRemovedNames(p.config_overrides, accountNames, rowNames);
    if (!next) continue;
    repos.projects.update(p.id, { config_overrides: next });
    report.layers.push(`project ${p.name}`);
  }

  const n = accounts.length + rows.filter((r) => !accounts.some((a) => a.id === r.id)).length;
  const item = repos.inbox.create({
    project_id: null,
    type: 'notice',
    urgency: 'low',
    blocking: false,
    title: `Gemini and OpenRouter were removed: ${n} record${n === 1 ? '' : 's'} deleted`,
    context: [
      'VibeMachine no longer runs Gemini or OpenRouter (VM-1726; the opencode harness went with them). These ' +
        'accounts and integrations were deleted; their past runs stay in the history:',
      '',
      ...describe,
      ...(report.layers.length
        ? ['', `Their names were removed from the account and ai role lists of: ${report.layers.join(', ')}.`]
        : []),
      ...(report.secrets.length
        ? [
            '',
            `The vault secrets that held their keys were kept: ${report.secrets.map((s) => `\`${s}\``).join(', ')}. ` +
              'Delete them with `vibem secret rm <name>` once nothing else uses them.',
          ]
        : []),
      '',
      'Settings that named the providers are migrated in their own notice. A backup was taken before this change.',
    ].join('\n'),
    options: [{ key: NOTICE_OK, label: 'OK' }],
    default_option: NOTICE_OK,
    auto_resolve_at: new Date(now() + NOTICE_TTL_DAYS * 86_400_000).toISOString(),
    created_by: ACTOR,
  });
  report.notice_id = item.id;
  return report;
}
