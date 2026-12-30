/**
 * Writes through `/integrations` reach the legacy records (task VM-819, SPEC §17.44.8). Until the adapters move
 * (M14–M17) the platform runs on git providers, accounts and the registry/notification settings, so the integrations
 * API translates a write on a legacy-backed integration into the old service call and lets the mirror
 * ({@link syncLegacyIntegrations}) bring the row in step. That keeps `/integrations` and the old routes (now aliases)
 * describing the same records.
 *
 * - `claude`/`codex` → accounts (same id); `gitea`/`github`/`gitlab` git integrations → git providers.
 * - No row is mirrored from a setting any more: the notification channels' and the registry's settings live on their
 *   rows (VM-1693, VM-1695).
 * - The global `repo_host` role written by the owner goes back to the default git provider; a cleared one means the
 *   default this master started with (VM-3100); one naming an integration that cannot host new projects
 *   ({@link hostsNewProjects}) never applied, so it goes back to the default as it is (VM-3101). Project roles stay
 *   integration-side; projects keep their provider (decision 59). The `registry` role is read as it is (VM-1695). The
 *   `notify` role is no legacy mapping any more: a config patch setting it rewrites the layer's notification table
 *   (`notifications.routes`, VM-1734) itself, added integrations by name (VM-1354, `notify-role.ts`).
 */
import type {
  IntegrationCreate,
  IntegrationPatch,
  JsonObject,
  Provider,
  SecretInput,
  UnusedSecrets,
} from '@vibem/shared';
import { resolveConfig } from '@vibem/shared';
import type { AccountService } from '../accounts/service.js';
import type { MasterDatabase } from '../db/index.js';
import type { IntegrationRow } from '../db/repositories/integrations.js';
import { HttpError } from '../errors.js';
import type { GitProviderService } from '../git/providers.js';
import { forgetGlobalRole, roleMatchesLegacy, syncLegacyIntegrations } from './legacy.js';

export interface LegacyBridge {
  /** Creates the legacy record for a legacy-backed provider and answers the mirrored row's id; undefined = not one. */
  create(body: IntegrationCreate, actor: string): string | undefined;
  /** Whether writes on this row go through the legacy records. */
  handles(row: IntegrationRow): boolean;
  /** Applies the legacy-backed part of a patch (name, url, credential, owner, enabled; an account's allowed projects). */
  patch(row: IntegrationRow, body: IntegrationPatch, actor: string): void;
  delete(row: IntegrationRow, actor: string, opts: { deleteSecret?: boolean }): UnusedSecrets & { ok: true };
  /** Global roles the owner changed → the legacy settings (called after a config write). */
  rolesToLegacy(actor: string): void;
}

export interface LegacyBridgeDeps {
  db: MasterDatabase;
  accounts?: AccountService;
  git?: GitProviderService;
  now?: () => number;
}

const ACCOUNT_PROVIDERS = new Set(['claude', 'codex']);
const GIT_PROVIDERS = new Set(['gitea', 'github', 'gitlab']);
/** Providers whose integrations may be created as legacy records (accounts, git providers; VM-819). */
export const LEGACY_CREATE_PROVIDERS: ReadonlySet<string> = new Set([...ACCOUNT_PROVIDERS, ...GIT_PROVIDERS]);

/**
 * Whether the global `repo_host` role can name this integration: new projects get a git provider (or the built-in
 * server), so a git integration without one (Forgejo, Bitbucket) cannot host them yet (VM-3101).
 */
export const hostsNewProjects = (row: Pick<IntegrationRow, 'migrated_table' | 'migrated_key'>): boolean =>
  row.migrated_table === 'git_providers' || (row.migrated_table === 'builtin' && row.migrated_key === 'builtin');

/**
 * What `repos.host` and `projects.git_provider` call this integration (VM-3117): the name of the git provider it
 * mirrors, else its own; null when it hosts no repos.
 */
export function gitHostName(
  row: Pick<IntegrationRow, 'name' | 'kinds' | 'migrated_table' | 'migrated_key'>,
): string | null {
  if (hostsNewProjects(row)) return row.migrated_key;
  return !row.migrated_table && row.kinds.includes('git') ? row.name : null;
}

const secretName = (s: SecretInput): string | undefined =>
  typeof s === 'string' ? s : 'secret' in s ? s.secret : undefined;
const secretValue = (s: SecretInput): string | undefined =>
  typeof s === 'object' && 'value' in s ? s.value : undefined;

export function legacyBridge(deps: LegacyBridgeDeps): LegacyBridge {
  const { db } = deps;
  const repos = db.repos;
  const sync = () => syncLegacyIntegrations(db, deps.now ? { now: deps.now } : {});
  const migrated = (table: string, key: string) =>
    repos.integrations.list().find((r) => r.migrated_table === table && r.migrated_key === key);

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
      if (GIT_PROVIDERS.has(body.provider) && kindsOk('git') && deps.git) {
        const s = body.auth?.secret;
        if (!s)
          throw HttpError.badRequest(`a ${body.provider} integration needs auth.secret (its token)`, {
            field: 'auth.secret',
          });
        if (!body.url) throw HttpError.badRequest(`a ${body.provider} integration needs a url`, { field: 'url' });
        const owner = typeof body.settings?.owner === 'string' ? body.settings.owner : null;
        deps.git.create(
          {
            name: body.name,
            kind: body.provider as 'gitea' | 'github' | 'gitlab',
            url: body.url,
            owner,
            token_secret: s,
          },
          actor,
        );
        sync();
        return migrated('git_providers', body.name)?.id;
      }
      return undefined;
    },

    handles(row) {
      if (row.migrated_table === 'accounts') return !!deps.accounts;
      return row.migrated_table === 'git_providers' && !!deps.git;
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
      } else if (row.migrated_table === 'git_providers' && deps.git) {
        const owner = body.settings !== undefined ? (body.settings.owner ?? null) : undefined;
        const s = body.auth?.secret;
        const patch = {
          ...(body.name !== undefined && body.name !== row.migrated_key ? { name: body.name } : {}),
          ...(body.url !== undefined && body.url !== null ? { url: body.url } : {}),
          ...(owner !== undefined ? { owner: typeof owner === 'string' ? owner : null } : {}),
          ...(s ? { token_secret: s } : {}),
        };
        if (Object.keys(patch).length) deps.git.patch(row.migrated_key!, patch, undefined, actor);
      }
      sync();
    },

    delete(row, actor, opts) {
      let result: UnusedSecrets & { ok: true } = { ok: true, unused_secrets: [], deleted_secrets: [] };
      if (row.migrated_table === 'accounts' && deps.accounts) {
        const account = repos.accounts.get(row.migrated_key ?? '');
        // The credential the account keeps for itself always goes with it, asked for or not.
        if (account) result.deleted_secrets = deps.accounts.delete(account, actor);
      } else if (row.migrated_table === 'git_providers' && deps.git) {
        result = deps.git.delete(row.migrated_key!, actor, opts);
      }
      sync();
      return result;
    },

    rolesToLegacy(actor) {
      const global = (repos.config.get()?.data ?? {}) as JsonObject;
      let cfg: ReturnType<typeof resolveConfig>['config'];
      try {
        cfg = resolveConfig({ global } as Parameters<typeof resolveConfig>[0]).config;
      } catch {
        return;
      }
      const roles = cfg.integrations.roles;
      const rowNamed = (name: string | null) => (name ? repos.integrations.byName(name) : undefined);

      // repo_host → the default git provider (for new projects).
      if (!deps.git || roleMatchesLegacy(db, 'repo_host', roles.repo_host)) return;
      const git = deps.git;
      const setDefault = (name: string | null | undefined) => {
        const current = repos.gitProviders.list().find((p) => p.is_default)?.name;
        if (name && name !== current && git.get(name)) git.setDefault(name, actor);
      };
      if (roles.repo_host === null) {
        // Cleared (the switch on a card, a reset, a revert to a version without it) = the default this master started
        // with, never a choice of `none` (VM-3100): that one is made on the provider itself and matches above. The
        // role then names the default again.
        db.transaction(() => {
          setDefault(git.initialName());
          forgetGlobalRole(db, 'repo_host');
          sync();
        });
        return;
      }
      const row = rowNamed(roles.repo_host);
      if (row && !hostsNewProjects(row)) {
        // Stored before the config refused it (VM-3101): the default never followed, so the role names it again.
        // Otherwise clearing the role later would look like giving up that default.
        db.transaction(() => {
          forgetGlobalRole(db, 'repo_host');
          sync();
        });
        return;
      }
      if (row?.migrated_table === 'git_providers') setDefault(row.migrated_key);
      else if (row?.migrated_key === 'builtin' && row.source === 'builtin') setDefault('builtin');
    },
  };
}
