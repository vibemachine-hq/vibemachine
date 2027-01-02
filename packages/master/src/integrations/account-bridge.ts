/**
 * Writes on AI account integrations (`claude`, `codex`) reach the account records (task VM-819, SPEC §17.44.8): state,
 * usage and priority live in the account table, so the integrations API translates a write into the account service's
 * call and the mirror ({@link syncLegacyIntegrations}) brings the row in step. `/integrations` and the account routes
 * then describe the same account. No other integration has a second record: git hosts left this bridge with their
 * table (VM-3179), notification channels and registries before (VM-1693, VM-1695).
 */
import type {
  IntegrationCreate,
  IntegrationPatch,
  Provider,
  SecretInput,
  UnusedSecrets,
} from '@vibem/shared';
import type { AccountService } from '../accounts/service.js';
import type { MasterDatabase } from '../db/index.js';
import type { IntegrationRow } from '../db/repositories/integrations.js';
import { HttpError } from '../errors.js';
import { syncLegacyIntegrations } from './legacy.js';

export interface AccountBridge {
  /** Creates the account of an AI provider and answers the mirrored row's id; undefined = not one. */
  create(body: IntegrationCreate, actor: string): string | undefined;
  /** Whether writes on this row go through its account. */
  handles(row: IntegrationRow): boolean;
  /** Applies the account's part of a patch (name, credential, enabled, allowed projects). */
  patch(row: IntegrationRow, body: IntegrationPatch, actor: string): void;
  delete(row: IntegrationRow, actor: string): UnusedSecrets & { ok: true };
}

export interface AccountBridgeDeps {
  db: MasterDatabase;
  accounts?: AccountService;
  now?: () => number;
}

/** Providers whose integrations are accounts. */
export const ACCOUNT_PROVIDERS: ReadonlySet<string> = new Set(['claude', 'codex']);

const secretName = (s: SecretInput): string | undefined =>
  typeof s === 'string' ? s : 'secret' in s ? s.secret : undefined;
const secretValue = (s: SecretInput): string | undefined =>
  typeof s === 'object' && 'value' in s ? s.value : undefined;

export function accountBridge(deps: AccountBridgeDeps): AccountBridge {
  const { db } = deps;
  const repos = db.repos;
  const sync = () => syncLegacyIntegrations(db, deps.now ? { now: deps.now } : {});

  return {
    create(body, actor) {
      const kindsOk = (k: string) => !body.kinds || body.kinds.includes(k as never);
      if (ACCOUNT_PROVIDERS.has(body.provider) && kindsOk('ai') && deps.accounts) {
        const s = body.auth?.secret ?? null;
        const kind =
          body.settings?.account_kind === 'api_key' || body.settings?.account_kind === 'subscription'
            ? body.settings.account_kind
            : s
              ? 'api_key'
              : 'subscription';
        const account = deps.accounts.create(
          {
            provider: body.provider as Provider,
            name: body.name,
            kind,
            ...(body.allowed_projects ? { allowed_projects: body.allowed_projects } : {}),
            ...(s && secretName(s) ? { secret: secretName(s) } : {}),
            ...(s && secretValue(s) ? { credential: secretValue(s) } : {}),
          },
          actor,
        );
        if (body.enabled === false) deps.accounts.update(account, { enabled: false }, actor);
        sync();
        return account.id;
      }
      return undefined;
    },

    handles(row) {
      return row.migrated_table === 'accounts' && !!deps.accounts;
    },

    patch(row, body, actor) {
      if (row.migrated_table === 'accounts' && deps.accounts) {
        const account = repos.accounts.get(row.migrated_key ?? '');
        if (!account) throw HttpError.notFound(`account of integration ${row.name} not found`);
        const s = body.auth === undefined ? undefined : (body.auth.secret ?? null);
        const patch = {
          ...(body.name !== undefined && body.name !== account.name ? { name: body.name } : {}),
          ...(body.allowed_projects !== undefined ? { allowed_projects: body.allowed_projects } : {}),
          ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
          ...(s === null ? { secret: null } : {}),
          ...(s && secretName(s) ? { secret: secretName(s)! } : {}),
          ...(s && secretValue(s) ? { credential: secretValue(s)! } : {}),
        };
        if (Object.keys(patch).length) deps.accounts.update(account, patch, actor);
      }
      sync();
    },

    delete(row, actor) {
      const result: UnusedSecrets & { ok: true } = { ok: true, unused_secrets: [], deleted_secrets: [] };
      if (row.migrated_table === 'accounts' && deps.accounts) {
        const account = repos.accounts.get(row.migrated_key ?? '');
        // The credential the account keeps for itself always goes with it, asked for or not.
        if (account) result.deleted_secrets = deps.accounts.delete(account, actor);
      }
      sync();
      return result;
    },
  };
}
