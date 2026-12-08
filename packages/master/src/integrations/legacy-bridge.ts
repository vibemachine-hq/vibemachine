/**
 * Writes through `/integrations` reach the legacy records (task VM-819, SPEC §17.44.8). Until the adapters move
 * (M14–M17) the platform runs on git providers, accounts and the registry/notification settings, so the integrations
 * API translates a write on a legacy-backed integration into the old service call and lets the mirror
 * ({@link syncLegacyIntegrations}) bring the row in step. That keeps `/integrations` and the old routes (now aliases)
 * describing the same records.
 *
 * - `claude`/`codex` → accounts (same id); `gitea`/`github`/`gitlab` git integrations → git providers.
 * - Rows mirrored from settings (ntfy, telegram, an external registry) change through those settings until their
 *   provider milestone: patching or deleting them answers 409 `legacy_setting` naming the setting.
 * - Global roles written by the owner go back to the legacy settings: `repo_host` → the default git provider,
 *   `notify` → `notifications.channels`, `registry` → `registry.*` (project roles stay integration-side; projects keep
 *   their provider, decision 59).
 */
import type {
  IntegrationCreate,
  IntegrationPatch,
  JsonObject,
  Provider,
  SecretInput,
  UnusedSecrets,
} from '@vibem/shared';
import { NOTIFICATION_CHANNELS, resolveConfig } from '@vibem/shared';
import type { AccountService } from '../accounts/service.js';
import type { MasterDatabase } from '../db/index.js';
import type { IntegrationRow } from '../db/repositories/integrations.js';
import { HttpError } from '../errors.js';
import { gitlabRegistryNamespace, gitlabRegistryOrigin } from '../git/gitlab-registry.js';
import type { GitProviderService } from '../git/providers.js';
import { roleMatchesLegacy, syncLegacyIntegrations } from './legacy.js';

export interface LegacyBridge {
  /** Creates the legacy record for a legacy-backed provider and answers the mirrored row's id; undefined = not one. */
  create(body: IntegrationCreate, actor: string): string | undefined;
  /** Whether writes on this row go through the legacy records. */
  handles(row: IntegrationRow): boolean;
  /** Applies the legacy-backed part of a patch (name, url, credential, owner, allowed projects, enabled). */
  patch(row: IntegrationRow, body: IntegrationPatch, actor: string): void;
  delete(row: IntegrationRow, actor: string, opts: { deleteSecret?: boolean }): UnusedSecrets & { ok: true };
  /** Global roles the owner changed → the legacy settings (called after a config write). */
  rolesToLegacy(actor: string): void;
}

export interface LegacyBridgeDeps {
  db: MasterDatabase;
  accounts?: AccountService;
  git?: GitProviderService;
  /** `ConfigService.patchGlobal` as the owner. */
  patchGlobal?: (patch: JsonObject, actor: string) => void;
  now?: () => number;
}

const ACCOUNT_PROVIDERS = new Set(['claude', 'codex', 'gemini', 'openrouter']);
const GIT_PROVIDERS = new Set(['gitea', 'github', 'gitlab']);
/** Providers whose integrations may be created as legacy records (accounts, git providers; VM-819). */
export const LEGACY_CREATE_PROVIDERS: ReadonlySet<string> = new Set([...ACCOUNT_PROVIDERS, ...GIT_PROVIDERS]);
const SETTING_OF: Record<string, string> = {
  'notifications.ntfy': 'notifications.ntfy.*',
  'notifications.telegram': 'notifications.telegram.*',
  'notifications.discord': 'notifications.discord.*',
  'notifications.slack': 'notifications.slack.*',
  'notifications.matrix': 'notifications.matrix.*',
  'notifications.smtp': 'notifications.smtp.*',
  'notifications.webhook': 'notifications.webhook.*',
};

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

  const settingConflict = (row: IntegrationRow): never => {
    const key = row.migrated_key ?? '';
    const setting = SETTING_OF[key] ?? 'registry.*';
    throw HttpError.conflict(
      `integration ${row.name} mirrors the setting ${setting} until its provider gets an adapter: change it there ` +
        `(vibem config set ${setting.replace('.*', '.<key>')} …)`,
      { reason: 'legacy_setting', setting },
    );
  };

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
      if (row.migrated_table === 'git_providers') return !!deps.git;
      return row.migrated_table === 'config';
    },

    patch(row, body, actor) {
      if (row.migrated_table === 'config') {
        const touches = ['name', 'url', 'auth', 'settings', 'allowed_projects'].some(
          (k) => (body as Record<string, unknown>)[k] !== undefined,
        );
        if (touches) settingConflict(row);
        return;
      }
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
      if (row.migrated_table === 'config') return settingConflict(row);
      let result: UnusedSecrets & { ok: true } = { ok: true, unused_secrets: [] } as never;
      if (row.migrated_table === 'accounts' && deps.accounts) {
        const account = repos.accounts.get(row.migrated_key ?? '');
        if (account) deps.accounts.delete(account, actor);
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
      if (deps.git && !roleMatchesLegacy(db, 'repo_host', roles.repo_host)) {
        const row = roles.repo_host === null ? null : rowNamed(roles.repo_host);
        const legacy =
          row === null
            ? 'none'
            : row?.migrated_table === 'git_providers'
              ? row.migrated_key
              : row?.migrated_key === 'builtin' && row.source === 'builtin'
                ? 'builtin'
                : undefined;
        const current = repos.gitProviders.list().find((p) => p.is_default)?.name;
        if (legacy && legacy !== current && repos.gitProviders.get(legacy)) deps.git.setDefault(legacy, actor);
      }
      if (!deps.patchGlobal) return;
      const patch: JsonObject = {};
      // notify → notifications.channels (built-in and migrated channels only).
      const channels = roles.notify.map((n) => {
        const row = rowNamed(n);
        return row &&
          (row.source === 'builtin' || row.source === 'migrated') &&
          ['webpush', 'ntfy', 'telegram', 'discord', 'slack', 'matrix', 'smtp', 'webhook'].includes(row.provider)
          ? row.provider
          : undefined;
      });
      if (!roleMatchesLegacy(db, 'notify', roles.notify) && channels.every((c) => c !== undefined)) {
        // Added notify integrations routed by name (VM-1352) stay: the role speaks only for the built-in channels.
        const added = cfg.notifications.channels.filter(
          (c) => !(NOTIFICATION_CHANNELS as readonly string[]).includes(c),
        );
        const next = [...new Set([...(channels as string[]), ...added])];
        if (JSON.stringify(next) !== JSON.stringify(cfg.notifications.channels)) {
          patch.notifications = { channels: next };
        }
      }
      // registry → registry.*.
      const reg = cfg.registry as unknown as Record<string, unknown>;
      let want: Record<string, unknown> | undefined;
      if (roleMatchesLegacy(db, 'registry', roles.registry)) want = undefined;
      else if (roles.registry === null) want = { kind: 'none' };
      else {
        const row = rowNamed(roles.registry);
        if (row?.source === 'builtin' && row.provider === 'vibemachine') want = { kind: 'builtin' };
        else if (row?.migrated_table === 'git_providers' && row.provider === 'gitea') {
          want = { kind: 'gitea', provider: row.migrated_key };
        } else if (row?.provider === 'gitlab' && row.kinds.includes('registry')) {
          // GitLab's container registry (VM-837): its own address and the group's projects, the git token.
          const url = gitlabRegistryOrigin(row);
          if (url) {
            want = {
              kind: 'external',
              url,
              username: row.auth.username ?? 'vibemachine',
              secret: row.auth.secret ?? null,
              namespace: gitlabRegistryNamespace(row),
              ...(row.auth.extra.pull_secret ? { pull_secret: row.auth.extra.pull_secret } : {}),
            };
          }
        } else if (row && row.kinds.includes('registry') && row.url) {
          want = {
            kind: 'external',
            url: row.url,
            username: row.auth.username ?? null,
            secret: row.auth.secret ?? null,
            namespace: typeof row.settings.namespace === 'string' ? row.settings.namespace : null,
            ...(row.auth.extra.pull_secret ? { pull_secret: row.auth.extra.pull_secret } : {}),
          };
        }
      }
      if (want && Object.entries(want).some(([k, v]) => reg[k] !== v)) patch.registry = want as JsonObject;
      if (Object.keys(patch).length) deps.patchGlobal(patch, actor);
    },
  };
}
