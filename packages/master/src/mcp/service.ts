/**
 * MCP catalog (SPEC §13): reads and per-run selection (task 40), owner-defined servers and import (task 136). Which
 * servers a run gets is the effective config `mcp.<mode>` of its project (global defaults + project overrides), looked
 * up in the catalog; names that are not in the catalog are reported, not guessed; disabled entries and project-only
 * entries of another project are reported as `disabled`. The node renders the entries for the provider at run start
 * (`renderMcpConfig` in `@vibem/agent-adapters`). Checks on nodes (task 137): {@link McpService.check}.
 *
 * Secrets: env/header values are literals, `${VAR}` run-env references or `{{secret:NAME}}` vault references. Literal
 * secret-looking values are refused (they would be stored and shown in plain text); `{{secret:NAME}}` must name an
 * existing vault secret and is delivered only into the session env of runs that get the server (task 214 channel).
 * NAME may also be an external ref `<integration>:<mount>/<path>#<key>` into a `secrets` integration (VM-1217): it must
 * name an existing one on write, is read (async, project-scoped) before a run's session env is answered and reaches the
 * node as `{{secret:VIBEM_EXT_…}}` (`secretEnvName`); a backend that is down leaves it out, never a stale value.
 */
import {
  DEFAULT_CONFIG,
  MCP_SECRET_REF,
  parseExternalSecretRef,
  REDACTED,
  Redactor,
  secretEnvName,
  resolveConfig,
  type ConfigOverrides,
  type JsonObject,
  type McpCheckList,
  type McpCheckRequest,
  type McpImportRequest,
  type Node,
  type NodeMcpCheckMessage,
  type McpImportResult,
  type McpServer,
  type McpServerCreate,
  type McpServerPatch,
  type McpValueInput,
  type UnusedSecrets,
  type Project,
  type Provider,
  type RunMode,
  configModeOf,
  mcpServesProvider,
  mcpTools,
  parseToolFilter,
  PROJECT_IMAGE_PREFIX,
  RUN_MODES,
  toolsContextCost,
  allMcpTools,
  type McpCaller,
} from '@vibem/shared';
import { VIBEM_MCP } from './catalog.js';
import type { Repositories } from '../db/index.js';
import type { McpServerInput } from '../db/repositories/schedules.js';
import { checkVersion, HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import { HealthItems } from '../inbox/health.js';
import type { JobRunner } from '../jobs/index.js';
import { ownerKey, type InlineSecrets, type SecretVault } from '../secrets/index.js';
import { parseMcpImport } from './import.js';
import { clearDeletedRefs } from '../config/cleanup.js';
import { renameInConfig, swapInModeLists } from '../config/rename-refs.js';
import type { NodeMcpCheckResult } from '../nodes/service.js';

/** How old a node's latest check of a server in use may get before the daily re-check runs it again (VM-2193). */
export const MCP_RECHECK_AFTER_MS = 24 * 3_600_000;

/** Key of an MCP server's "fails its check" health item on one node (task VM-166). */
export const mcpCheckKey = (name: string, nodeId: string) => `mcp:${name}@${nodeId}`;

export interface ProjectMcp {
  project_id: string;
  mode: RunMode;
  provider: Provider | null;
  /** Catalog entries enabled for the mode (and the provider, when given), in config order. */
  servers: McpServer[];
  /** Enabled names that are not in the catalog. */
  missing: string[];
  /** Enabled entries left out because they are not for the provider. */
  not_for_provider: string[];
  /** Enabled names whose entry is disabled or project-only for another project. */
  disabled: string[];
  /** Enabled entries whose latest check failed (on the given node, else on every node that checked them). */
  failing: string[];
  /** Estimated tool-schema tokens of `servers` (largest successful check each). */
  schema_tokens: number;
  /** Servers without a successful check. */
  unchecked: string[];
}

/** The node side of MCP checks (NodeService; task 137). */
export interface McpCheckNodes {
  connectedNodes(): Node[];
  channelSecure(nodeId: string): boolean;
  mcpCheck(nodeId: string, server: NodeMcpCheckMessage['server']): Promise<NodeMcpCheckResult>;
  /** Task 257 (protocol 9). */
  mcpInstall?(
    nodeId: string,
    server: { name: string; command: string | null; install: McpServer['install'] },
  ): Promise<{ tool: string; version: string; installed: boolean }>;
}

/** Entry fields that decide how the server starts; changing one forgets its checks. */
const CHECK_FIELDS = ['transport', 'command', 'args', 'url', 'env', 'headers', 'install'] as const;

export interface McpServiceDeps {
  repos: Pick<Repositories, 'mcpCatalog' | 'mcpChecks' | 'config' | 'projects' | 'nodes'> &
    Partial<Pick<Repositories, 'inbox'>> &
    Partial<Pick<Repositories, 'inbox' | 'events' | 'secrets' | 'runs'>>;
  /** Send secrets for checks over plain ws:// too (`VIBEM_NODE_SECRETS_INSECURE`, task 214). */
  allowInsecureSecrets?: boolean;
  now?: () => number;
  /** Needed for writes: `{{secret:…}}` must exist; import stores detected secrets. */
  vault?: SecretVault;
  /** Turns `{"value"}` env/header inputs into auto-created vault secrets (inline secrets, task VM-67). */
  inline?: InlineSecrets;
  events?: EventBus;
  /** Entries generated from integrations' "MCP for agents" toggle (VM-821): read-only, changed on the integration. */
  generated?: {
    entries(projectId: string, mode: RunMode): McpServer[];
    catalogEntries(): McpServer[];
  };
  /** The project's repo host (its git provider: `gitea`, `github`, `gitlab`, `builtin`, …; VM-1666). */
  repoHost?: (projectId: string) => string | undefined;
}

/** Who writes an entry: the audit actor, and whether it may paste secret values (owner only, task VM-67). */
export interface McpWriter {
  actor: string;
  owner: boolean;
}
const OWNER: McpWriter = { actor: 'owner', owner: true };

/** A header's auth scheme (`Bearer `, `Basic `, `Token `) stays in the header; only the credential is a secret. */
function splitScheme(field: 'env' | 'headers', value: string): { scheme: string; credential: string } {
  const m = field === 'headers' ? /^(Bearer|Basic|Token)\s+(\S.*)$/i.exec(value) : null;
  return m ? { scheme: `${m[1]} `, credential: m[2]! } : { scheme: '', credential: value };
}

/** Whose secret a pasted env/header value is: its suggested name and the secret the key references now. */
const secretOwner = (server: string, key: string, current: Record<string, string>, projectIds?: string[]) => ({
  kind: 'mcp_server',
  id: server,
  suggest: `MCP_${server}_${key}`,
  current: SECRET_REF_ONE.exec(current[key] ?? '')?.[1] ?? null,
  ...(projectIds ? { projectIds } : {}),
});

/** `{{secret:NAME}}` anywhere in a stored value → NAME (the first one). */
const SECRET_REF_ONE = /\{\{secret:([A-Za-z_][A-Za-z0-9_]*)\}\}/;

/** Env/header keys whose literal values are secrets. */
const SECRET_KEY =
  /(?:token|secret|passw(?:or)?d|api[_-]?key|access[_-]?key|private[_-]?key|credential|^authorization$|^cookie$)/i;
/** Pattern-only redactor: a literal that it changes contains a well-known secret shape. */
const patterns = new Redactor();

/** Does a literal (no references) value look like a secret? */
export function looksSecret(key: string, value: string): boolean {
  if (value === '' || hasRef(value)) return false;
  return SECRET_KEY.test(key) || patterns.redactString(value) !== value;
}

const hasRef = (v: string) => v.includes('${') || v.includes('{{secret:');

/** Vault secret names and external refs (VM-1217) referenced by `{{secret:…}}` in env and header values. */
export function mcpSecretRefs(servers: readonly Pick<McpServer, 'env' | 'headers'>[]): string[] {
  const names = new Set<string>();
  for (const s of servers) {
    for (const v of [...Object.values(s.env), ...Object.values(s.headers)]) {
      for (const m of v.matchAll(MCP_SECRET_REF)) names.add(m[1]!);
    }
  }
  return [...names].sort();
}

/** `values` with every `{{secret:from}}` reference pointing at `to` (secret rename, task VM-105). */
export function renameMcpSecretRefs(values: Record<string, string>, from: string, to: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, v] of Object.entries(values)) {
    out[key] = v.replace(MCP_SECRET_REF, (ref: string, name: string) => (name === from ? `{{secret:${to}}}` : ref));
  }
  return out;
}

/** Fields a built-in entry keeps (they describe what the run image ships). */
const BUILTIN_FIXED = ['transport', 'command', 'args', 'url', 'install'] as const;

export class McpService {
  private readonly repos: McpServiceDeps['repos'];
  /** Set by the app once the node service exists (task 137). */
  nodes: McpCheckNodes | undefined;

  constructor(private readonly deps: McpServiceDeps) {
    this.repos = deps.repos;
  }

  list(): McpServer[] {
    return [...this.repos.mcpCatalog.list(), ...(this.deps.generated?.catalogEntries() ?? [])];
  }

  /** A generated integration entry by name (VM-821). */
  private generatedEntry(name: string): McpServer | undefined {
    return this.deps.generated?.catalogEntries().find((e) => e.name === name);
  }

  /** 409 for a generated entry: it is changed through its integration. */
  private writable(ref: string): void {
    const g = !this.repos.mcpCatalog.get(ref) ? this.generatedEntry(ref) : undefined;
    if (g) {
      throw HttpError.conflict(
        `MCP server ${g.name} comes from ${g.source}: change it with the integration's "MCP for agents" toggle`,
        { reason: 'generated' },
      );
    }
  }

  /**
   * By name; a former name (newest `mcp.renamed` from it, task VM-104) still finds the entry — callers see the new
   * `name` in the result. 404 otherwise.
   */
  get(name: string): McpServer {
    const entry = this.repos.mcpCatalog.get(name) ?? this.byFormerName(name) ?? this.generatedEntry(name);
    if (!entry) throw HttpError.notFound('MCP server not found');
    return entry;
  }

  private byFormerName(name: string): McpServer | undefined {
    let current = name;
    const seen = new Set<string>();
    while (!seen.has(current)) {
      seen.add(current);
      const from = current;
      const hit = this.repos.events
        ?.list({ type: 'mcp.renamed', limit: 200 })
        .find((e) => (e.data as { from?: unknown }).from === from);
      const to = (hit?.data as { name?: unknown } | undefined)?.name;
      if (typeof to !== 'string') return undefined;
      const entry = this.repos.mcpCatalog.get(to);
      if (entry) return entry;
      current = to;
    }
    return undefined;
  }

  /**
   * Renames an owner-defined entry (task VM-104): built-ins keep their name (the master seeds them by it); a taken
   * name is 409. The `mcp.<mode>` lists of the global config and every project's overrides follow, and secrets
   * auto-created for it (`created_for mcp_server:<name>`) move with it; `mcp.renamed` names the config layers changed.
   */
  private rename(current: McpServer, to: string, actor: string): McpServer {
    if (current.builtin) {
      throw HttpError.conflict(`built-in MCP server ${current.name} keeps its name (it ships in the run image)`, {
        reason: 'builtin',
        field: 'name',
      });
    }
    if (this.repos.mcpCatalog.get(to)) {
      throw HttpError.conflict(`MCP server ${to} already exists`, { reason: 'exists', field: 'name' });
    }
    const from = current.name;
    const renamed = this.repos.mcpCatalog.rename(from, to)!;
    const config = renameInConfig(this.repos, swapInModeLists('mcp', from, to));
    this.repos.secrets?.renameOwner(ownerKey('mcp_server', from), ownerKey('mcp_server', to));
    this.deps.events?.publish({
      type: 'mcp.renamed',
      actor,
      ...(renamed.project_id ? { project_id: renamed.project_id } : {}),
      summary: `MCP server renamed ${from} → ${to}${config.length ? ` (mcp lists in ${config.join(', ')})` : ''}`,
      data: { from, name: to, scope: renamed.scope, config },
    });
    return renamed;
  }

  /** `POST /mcp` — an owner-defined server. */
  create(input: McpServerCreate, writer: McpWriter = OWNER): McpServer {
    if (this.repos.mcpCatalog.get(input.name)) throw HttpError.conflict(`MCP server ${input.name} already exists`);
    // Pasted secrets and the entry commit together: a refused entry leaves no stray vault secret.
    return this.atomic(() => this.createNow(input, writer));
  }

  /** Stores a new entry; `was` = the entry it replaces (its own secrets rotate), `secretProjects` scopes new secrets. */
  private createNow(
    input: McpServerCreate,
    writer: McpWriter,
    opts: { was?: McpServer; secretProjects?: string[] } = {},
  ): McpServer {
    const { project, env, headers, ...rest } = input;
    const projectId = project !== undefined ? this.projectId(project) : null;
    const { was, secretProjects } = opts;
    const values = (field: 'env' | 'headers', map: Record<string, McpValueInput>) =>
      this.resolveValues(input.name, field, map, was?.[field] ?? {}, writer, secretProjects);
    const entry: McpServerInput = {
      ...rest,
      ...(env !== undefined ? { env: values('env', env) } : {}),
      ...(headers !== undefined ? { headers: values('headers', headers) } : {}),
      builtin: false,
      scope: projectId ? 'project' : 'global',
      project_id: projectId,
    };
    this.validate(entry);
    const created = this.repos.mcpCatalog.upsert(entry);
    this.audit('mcp.created', created, writer.actor);
    return created;
  }

  private atomic<T>(fn: () => T): T {
    return this.deps.events ? this.deps.events.atomic(fn) : fn();
  }

  /**
   * Env/header inputs → stored text (task VM-67): `{"secret"}` becomes `{{secret:NAME}}`; `{"value"}` (owner only)
   * becomes the auto-created vault secret `MCP_<SERVER>_<KEY>` — rotated when the key already references a secret
   * created for this server — with an auth scheme (`Bearer `, `Basic `, `Token `) kept in a header.
   */
  private resolveValues(
    server: string,
    field: 'env' | 'headers',
    input: Record<string, McpValueInput>,
    current: Record<string, string>,
    writer: McpWriter,
    secretProjects?: string[],
  ): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [key, v] of Object.entries(input)) {
      if (typeof v === 'string') out[key] = v;
      else if ('secret' in v) out[key] = `{{secret:${v.secret}}}`;
      else {
        if (!writer.owner)
          throw new HttpError(403, 'forbidden', `only the owner can store a secret value (${field}.${key})`);
        if (!this.deps.inline) throw new HttpError(503, 'unavailable', 'no secret vault on this master');
        const { scheme, credential } = splitScheme(field, v.value);
        const name = this.deps.inline.resolve(
          { value: credential },
          { ...secretOwner(server, key, current, secretProjects), actor: writer.actor },
        );
        out[key] = `${scheme}{{secret:${name}}}`;
      }
    }
    return out;
  }

  /** `PATCH /mcp/:name` (If-Match). */
  patch(name: string, input: McpServerPatch, ifMatch?: number[], writer: McpWriter = OWNER): McpServer {
    return this.atomic(() => this.patchNow(name, input, ifMatch, writer));
  }

  private patchNow(ref: string, input: McpServerPatch, ifMatch: number[] | undefined, writer: McpWriter): McpServer {
    this.writable(ref);
    let current = checkVersion(this.get(ref), ifMatch);
    const { env, headers, name: newName, ...plain } = input;
    if (newName !== undefined && newName !== current.name) {
      current = this.rename(current, newName, writer.actor);
      if (Object.values(input).filter((v) => v !== undefined).length === 1) return current;
    }
    const name = current.name;
    const patch: Partial<McpServer> = {
      ...plain,
      ...(env !== undefined ? { env: this.resolveValues(name, 'env', env, current.env, writer) } : {}),
      ...(headers !== undefined
        ? { headers: this.resolveValues(name, 'headers', headers, current.headers, writer) }
        : {}),
    } as Partial<McpServer>;
    if (current.builtin) {
      const fixed = BUILTIN_FIXED.find(
        (k) => patch[k] !== undefined && JSON.stringify(patch[k]) !== JSON.stringify(current[k]),
      );
      if (fixed)
        throw HttpError.badRequest(`${fixed} of a built-in MCP server cannot change (it ships in the run image)`);
    }
    const next = { ...current, ...stripUndefined(patch) } as McpServer;
    // A server that misses a secret can be switched off (VM-2438): that is what ends the hold on its project's runs.
    // Switching it on again needs the secret, and so does a new reference.
    this.validate(next, next.enabled ? undefined : new Set(mcpSecretRefs([current])));
    const updated = this.repos.mcpCatalog.update(name, stripUndefined(patch) as Partial<McpServer>) ?? next;
    // How the server starts may have changed: its old checks say nothing about it any more (task 137).
    if (CHECK_FIELDS.some((k) => patch[k] !== undefined)) this.repos.mcpChecks.clear(name);
    this.audit('mcp.updated', updated, writer.actor);
    return updated;
  }

  /**
   * `DELETE /mcp/:name` — built-ins can only be disabled (the master would seed them again). Reports the vault
   * secrets auto-created for it that nothing else uses (`deleteSecrets` deletes them, task VM-67).
   */
  delete(
    ref: string,
    opts: { actor?: string; deleteSecrets?: boolean; ifMatch?: number[] | undefined } = {},
  ): UnusedSecrets & { ok: true } {
    this.writable(ref);
    const current = checkVersion(this.get(ref), opts.ifMatch);
    const name = current.name;
    if (current.builtin) throw HttpError.conflict('built-in MCP servers cannot be removed; disable them instead');
    const actor = opts.actor ?? 'owner';
    return this.atomic(() => {
      this.repos.mcpCatalog.delete(name);
      // Its name leaves every `mcp.<mode>` list (task VM-234); names are unique across scopes.
      const config = this.repos.inbox
        ? clearDeletedRefs({ repos: { ...this.repos, inbox: this.repos.inbox }, events: this.deps.events }, 'mcp', name)
            .changed
        : [];
      this.audit('mcp.deleted', current, actor, config);
      const inline = this.deps.inline;
      const unused = inline ? inline.unused(mcpSecretRefs([current])).filter((n) => this.createdFor(n, name)) : [];
      const deleted = opts.deleteSecrets && unused.length ? inline!.deleteUnused(unused, actor) : [];
      return {
        ok: true as const,
        unused_secrets: unused.filter((n) => !deleted.includes(n)),
        deleted_secrets: deleted,
      };
    });
  }

  private createdFor(secret: string, server: string): boolean {
    return this.deps.vault?.get(secret)?.created_for === ownerKey('mcp_server', server);
  }

  /**
   * `POST /mcp/import`: parses the snippet, decides per server whether it is imported, and creates the accepted ones in
   * one transaction. Their literal secrets are pasted values like in `POST /mcp` (owner only, own secret rotated on
   * `replace`, else a free `MCP_<NAME>_<KEY>`; scoped to `project`). A dry run stores nothing and names what would be.
   */
  import(req: McpImportRequest, writer: McpWriter = OWNER): McpImportResult {
    const dryRun = req.dry_run ?? true;
    const redactor = this.deps.vault?.redactor;
    const clean = <T>(value: T): T => (redactor ? redactor.redactValues(value) : value);
    const parsed = parseMcpImport(req.text, req.format, clean);
    const projectId = req.project !== undefined ? this.projectId(req.project) : null;
    const secretProjects = projectId ? [projectId] : [];
    const skipped = [...parsed.skipped];
    const names = new Set<string>();
    const taken = new Set<string>();
    const accepted: { input: McpServerCreate; preview: McpServerCreate; was: McpServer | undefined }[] = [];
    for (const raw of parsed.servers) {
      const was = this.repos.mcpCatalog.get(raw.name);
      const reason = was?.builtin
        ? 'a built-in server has this name'
        : was && !req.replace
          ? 'exists (import with replace to overwrite)'
          : names.has(raw.name)
            ? 'named twice in the snippet (the first one counts)'
            : undefined;
      if (reason) {
        skipped.push({ name: raw.name, reason });
        continue;
      }
      const lost = (['env', 'headers'] as const).flatMap((field) =>
        Object.entries((raw[field] ?? {}) as Record<string, string>)
          .filter(([, v]) => (hasRef(v) ? clean(v) : v).includes(REDACTED))
          .map(([key]) => `${field}.${key}`),
      );
      const reasons = lost.length
        ? [`${lost.join(', ')} would hold ${REDACTED}: give the value alone, or {{secret:NAME}} for a stored secret`]
        : [];
      // Everything else is stored as text without secret references, so a stored secret there cannot work (VM-2903).
      const plain = Object.entries({
        command: raw.command,
        args: raw.args,
        url: raw.url,
        tool_allowlist: raw.tool_allowlist,
        'an env name': Object.keys(raw.env ?? {}),
        'a header name': Object.keys(raw.headers ?? {}),
      })
        .filter(([, v]) => [v ?? []].flat().some((text) => text.includes(REDACTED)))
        .map(([field]) => field);
      if (plain.length)
        reasons.push(
          `${plain.join(', ')} would hold ${REDACTED}: a stored secret works only as an env or header value`,
        );
      if (reasons.length) {
        skipped.push({ name: raw.name, reason: reasons.join('; ') });
        continue;
      }
      const input: McpServerCreate = { ...raw, ...(req.project !== undefined ? { project: req.project } : {}) };
      const texts: Partial<Record<'env' | 'headers', Record<string, string>>> = {};
      const own = new Set<string>();
      for (const field of ['env', 'headers'] as const) {
        if (!raw[field]) continue;
        const values = this.importValues(raw[field] as Record<string, string>); // parsed text, never objects
        input[field] = values;
        texts[field] = this.previewValues(
          raw.name,
          field,
          values,
          was?.[field] ?? {},
          new Set([...taken, ...own]),
          own,
        );
      }
      const { project: _p, ...rest } = { ...input, ...texts };
      try {
        this.validate(
          {
            ...(rest as Omit<McpServerInput, 'builtin' | 'scope' | 'project_id'>),
            builtin: false,
            scope: projectId ? 'project' : 'global',
            project_id: projectId,
          },
          own,
        );
      } catch (err) {
        skipped.push({ name: raw.name, reason: err instanceof HttpError ? err.message : String(err) });
        continue;
      }
      names.add(raw.name);
      for (const n of own) taken.add(n);
      accepted.push({ input, preview: { ...input, ...texts }, was });
    }
    const created: string[] = [];
    if (!dryRun) {
      this.atomic(() => {
        for (const a of accepted) {
          if (a.was) this.repos.mcpCatalog.delete(a.was.name);
          const entry = this.createNow(a.input, writer, { ...(a.was ? { was: a.was } : {}), secretProjects });
          // What was stored, not what the preview expected.
          if (a.input.env) a.preview.env = entry.env;
          if (a.input.headers) a.preview.headers = entry.headers;
          created.push(entry.name);
        }
      });
    }
    const secrets: McpImportResult['secrets'] = accepted.flatMap(({ input, preview }) =>
      (['env', 'headers'] as const).flatMap((field) =>
        Object.entries(input[field] ?? {})
          .filter(([, v]) => typeof v === 'object')
          .map(([key]) => ({
            server: input.name,
            field: `${field}.${key}`,
            secret: SECRET_REF_ONE.exec(preview[field]![key] as string)![1]!,
          })),
      ),
    );
    return {
      format: parsed.format,
      dry_run: dryRun,
      servers: accepted.map((a) => a.preview),
      secrets,
      created,
      skipped,
    };
  }

  /** The servers a run of `project` in `mode` gets (optionally only those rendered for `provider`). */
  forProject(
    project: Pick<Project, 'id' | 'config_overrides'>,
    mode: RunMode,
    provider?: Provider,
    nodeRef?: string,
  ): ProjectMcp {
    const nodeId = nodeRef ? this.nodeId(nodeRef) : undefined;
    const config = resolveConfig({
      global: (this.repos.config.get()?.data ?? {}) as ConfigOverrides,
      project: project.config_overrides as ConfigOverrides,
    }).config;
    const host = repoHostMcp(mode, config.mcp[configModeOf(mode)], this.deps.repoHost?.(project.id));
    const names = [...new Set(host.names)];
    const servers: McpServer[] = [];
    const missing: string[] = [];
    const notForProvider: string[] = [];
    const disabled: string[] = [];
    const failing: string[] = [];
    for (const name of names) {
      const entry = this.repos.mcpCatalog.get(name);
      if (!entry) {
        if (!this.generatedEntry(name)) missing.push(name);
      } else if (!entry.enabled || (entry.scope === 'project' && entry.project_id !== project.id)) disabled.push(name);
      else if (provider && !mcpServesProvider(entry.providers, provider)) notForProvider.push(name);
      else if (this.failing(name, nodeId)) failing.push(name);
      else servers.push(entry);
    }
    // Integration servers whose toggle names this mode (VM-821), unless the mode's list already has them.
    for (const g of this.deps.generated?.entries(project.id, mode) ?? []) {
      if (servers.some((s) => s.name === g.name)) continue;
      if (provider && !mcpServesProvider(g.providers, provider)) notForProvider.push(g.name);
      else servers.push(g);
    }
    let tokens = 0;
    const unchecked: string[] = [];
    for (const s of servers) {
      // The built-in vibem server's cost is known on the master: the tools of the mode's allowlist (task 350).
      if (isVibemMcp(s)) {
        tokens += vibemMcpCost(config.vibem_mcp.tools[configModeOf(mode)], callerOf(mode));
        continue;
      }
      const best = this.repos.mcpChecks
        .list(s.name)
        .filter((c) => c.ok)
        .reduce<number | null>((m, c) => Math.max(m ?? 0, c.schema_tokens), null);
      if (best === null) unchecked.push(s.name);
      else tokens += best;
    }
    return {
      project_id: project.id,
      mode,
      provider: provider ?? null,
      servers,
      missing,
      not_for_provider: notForProvider,
      disabled,
      failing,
      schema_tokens: tokens,
      unchecked,
      ...(host.note ? { repo_host: host.note } : {}),
    };
  }

  /**
   * Latest check failed on `nodeId`, or (no node) on every node that checked it. "Not checkable here" is no failure
   * (VM-3083).
   */
  private failing(name: string, nodeId: string | undefined): boolean {
    const checks = nodeId ? [this.repos.mcpChecks.get(name, nodeId)] : this.repos.mcpChecks.list(name);
    return checks.length > 0 && checks.every((c) => c !== undefined && !c.ok && c.checkable);
  }

  private nodeId(ref: string): string {
    const node = this.repos.nodes.get(ref) ?? this.repos.nodes.getByName(ref);
    if (!node) throw HttpError.badRequest(`node ${ref} not found`);
    return node.id;
  }

  /** `GET /mcp/:name/checks` */
  checks(ref: string): McpCheckList {
    const name = this.get(ref).name;
    const names = new Map(this.repos.nodes.list().map((n) => [n.id, n.name]));
    return {
      name,
      checks: this.repos.mcpChecks.list(name).map((c) => ({ ...c, node_name: names.get(c.node_id) ?? c.node_id })),
    };
  }

  /**
   * `POST /mcp/:name/check` (task 137): checks the server on one node or every connected node and stores each
   * result. `${VAR}` run-env references cannot be resolved outside a run and `{{secret:…}}` values only travel over a
   * secure channel (task 214): such entries are left out and listed in `skipped_env`. A failing check of an enabled
   * server raises a `node` inbox item when the node's previous check was not failing already. A project-only server
   * is checked in its project's run image; where a node has none, a server that does not answer is stored as not
   * checkable instead of failed (VM-3083).
   */
  async check(ref: string, req: McpCheckRequest = {}, actor = 'owner'): Promise<McpCheckList> {
    const entry = this.get(ref);
    const name = entry.name;
    const nodes = this.nodes;
    if (!nodes) throw new HttpError(503, 'unavailable', 'MCP checks need nodes');
    const targets = req.node ? [this.repos.nodes.get(this.nodeId(req.node))!] : nodes.connectedNodes();
    if (targets.length === 0) throw HttpError.conflict('no node is connected', { reason: 'node_unavailable' });
    const now = this.deps.now ?? Date.now;
    if (isVibemMcp(entry)) {
      // Part of every node's session CLI bundle and generated from this master's routes (task 350): checked here,
      // without starting it on the node (it would need a session token). Reports every tool; sessions see their
      // mode's allowlist (`vibem_mcp.tools`), filtered by their token's scope.
      const tools = allMcpTools();
      for (const node of targets) {
        this.repos.mcpChecks.record({
          name,
          node_id: node.id,
          ok: true,
          checkable: true,
          tools: tools.map((t) => t.name),
          schema_tokens: toolsContextCost(tools),
          ms: 0,
          error: null,
          skipped_env: Object.keys(entry.env),
          checked_at: new Date(now()).toISOString(),
        });
      }
      return this.checks(name);
    }
    // External refs (VM-1217) are read first: the sync substitution below serves them from the resolver's cache.
    await this.warm(mcpSecretRefs([entry]));
    for (const node of targets) {
      const secure = this.deps.allowInsecureSecrets === true || nodes.channelSecure(node.id);
      const { server, skipped } = this.checkTarget(entry, secure);
      const res = await nodes.mcpCheck(node.id, server);
      const previous = this.repos.mcpChecks.get(name, node.id);
      const checkable = res.ok || res.project_image === true || !needsProjectImage(entry);
      const error = checkable
        ? res.error
        : `not checkable here: ${node.name} has no run image of the project yet (its next run there builds it). ` +
          `In the plain run image: ${res.error ?? 'the check failed'}`;
      this.repos.mcpChecks.record({
        name,
        node_id: node.id,
        ok: res.ok,
        checkable,
        tools: res.tools,
        schema_tokens: res.schema_tokens,
        ms: res.ms,
        error,
        skipped_env: skipped,
        checked_at: new Date(now()).toISOString(),
      });
      this.deps.events?.publish({
        type: 'mcp.checked',
        actor,
        node_id: node.id,
        summary: `MCP ${name} on ${node.name}: ${res.ok ? `${res.tools.length} tools, ~${res.schema_tokens} tokens` : checkable ? 'failed' : 'not checkable here'}`,
        data: {
          name,
          node_id: node.id,
          ok: res.ok,
          checkable,
          tools: res.tools.length,
          schema_tokens: res.schema_tokens,
        },
      });
      // A health item per server and node (task VM-166): raised when a check starts failing, resolved when one passes.
      if (this.repos.inbox) {
        const health = new HealthItems({ repos: { inbox: this.repos.inbox }, events: this.deps.events });
        const key = mcpCheckKey(name, node.id);
        if (res.ok) health.resolve(key, `the check passes again on ${node.name}`);
        else if (!checkable) health.resolve(key, `${node.name} cannot check it: runs there get the server`);
        else if (entry.enabled && (!previous || previous.ok || !previous.checkable)) {
          health.raise({
            key,
            project_id: entry.scope === 'project' ? entry.project_id : null,
            node_id: node.id,
            title: `MCP server ${name} fails its check on ${node.name}`,
            context:
              `${res.error ?? 'the check failed'}\n\nRuns on ${node.name} do not get this server until a check ` +
              `passes (\`vibem mcp check ${name} --node ${node.name}\`).` +
              (skipped.length ? `\n\nLeft out of the check: ${skipped.join(', ')}.` : '') +
              '\n\nThis item resolves itself when a check passes.',
          });
        }
      }
    }
    return this.checks(name);
  }

  /**
   * Catalog servers some run gets (VM-2193): enabled entries named by a mode's list of any active project — those runs
   * get or lose them by their checks — failing ones included, so a passing re-check brings them back. Not the built-in
   * `vibem` server (checked on the master) or integration entries (their integration has its own health).
   */
  serversInUse(): string[] {
    const names = new Set<string>();
    for (const project of this.repos.projects.list({ status: 'active' })) {
      for (const mode of RUN_MODES) {
        const p = this.forProject(project, mode);
        for (const name of [...p.servers.map((s) => s.name), ...p.failing]) {
          const entry = this.repos.mcpCatalog.get(name);
          if (entry?.enabled && !isVibemMcp(entry)) names.add(name);
        }
      }
    }
    return [...names].sort();
  }

  /**
   * The daily re-check (VM-2193): every server in use ({@link serversInUse}) on every connected node whose latest
   * check is older than {@link MCP_RECHECK_AFTER_MS} (or missing), one at a time. A failing one raises the server's
   * "fails its check" health item like a manual check, a passing one resolves it. Never throws; answers what ran.
   */
  async recheckDue(log?: (msg: string, err?: unknown) => void): Promise<{ name: string; node_id: string }[]> {
    const nodes = this.nodes;
    if (!nodes) return [];
    const connected = nodes.connectedNodes();
    if (connected.length === 0) return [];
    const now = (this.deps.now ?? Date.now)();
    const ran: { name: string; node_id: string }[] = [];
    for (const name of this.serversInUse()) {
      for (const node of connected) {
        const last = this.repos.mcpChecks.get(name, node.id);
        if (last && now - Date.parse(last.checked_at) < MCP_RECHECK_AFTER_MS) continue;
        try {
          await this.check(name, { node: node.id }, 'system');
          ran.push({ name, node_id: node.id });
        } catch (err) {
          // The node went away or timed out: the next tick tries again (nothing was recorded).
          log?.(`MCP re-check of ${name} on ${node.name} did not run`, err);
        }
      }
    }
    return ran;
  }

  /**
   * `POST /mcp/:name/install` as a job (task 257): installs the server's pinned version on one node or every connected
   * node of protocol ≥ 9, then checks it there. Returns per node the install outcome and the check.
   */
  async install(
    name: string,
    req: McpCheckRequest,
    log: (msg: string) => void = () => {},
  ): Promise<{ name: string; nodes: Record<string, JsonObject> }> {
    const entry = this.get(name);
    if (!nodeInstallable(entry)) {
      throw HttpError.badRequest(
        `${name} has no node install (install.kind npx, uvx, pip or binary with a package and a pinned version)`,
      );
    }
    const nodes = this.nodes;
    if (!nodes?.mcpInstall) throw new HttpError(503, 'unavailable', 'MCP installs need nodes');
    const targets = req.node ? [this.repos.nodes.get(this.nodeId(req.node))!] : nodes.connectedNodes();
    if (targets.length === 0) throw HttpError.conflict('no node is connected', { reason: 'node_unavailable' });
    const out: Record<string, JsonObject> = {};
    for (const node of targets) {
      try {
        log(`${node.name}: installing ${entry.install!.package}@${entry.install!.version}…`);
        const r = await nodes.mcpInstall(node.id, { name: entry.name, command: entry.command, install: entry.install });
        log(`${node.name}: ${r.installed ? 'installed' : 'already installed'} ${r.tool} ${r.version}`);
        const checked = (await this.check(name, { node: node.id })).checks.find((c) => c.node_id === node.id);
        log(
          `${node.name}: check ${checked?.ok ? `ok, ${checked.tools.length} tools` : `failed: ${checked?.error ?? '?'}`}`,
        );
        out[node.name] = {
          ok: checked?.ok === true,
          tool: r.tool,
          version: r.version,
          installed: r.installed,
          tools: checked?.tools.length ?? 0,
          schema_tokens: checked?.schema_tokens ?? 0,
          ...(checked?.error ? { error: checked.error } : {}),
        };
      } catch (err) {
        const message = (err as Error).message;
        log(`${node.name}: failed: ${message}`);
        out[node.name] = { ok: false, error: message.slice(0, 1500) };
      }
    }
    return { name, nodes: out };
  }

  /** The server as the node starts it for a check, and what had to be left out. */
  private checkTarget(entry: McpServer, secure: boolean): { server: NodeMcpCheckMessage['server']; skipped: string[] } {
    const skipped: string[] = [];
    const resolve = (field: 'env' | 'headers') => {
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(entry[field])) {
        if (v.includes('${')) {
          skipped.push(`${field}.${k}`);
          continue;
        }
        let ok = true;
        // A function, in one pass: `$$` or `$&` in a secret is text, not a replacement pattern (VM-2325).
        const value = v.replace(MCP_SECRET_REF, (ref, name: string) => {
          const secret = ok && secure && this.deps.vault ? this.reveal(name) : undefined;
          if (secret === undefined) ok = false;
          return secret ?? ref;
        });
        if (ok) out[k] = value;
        else skipped.push(`${field}.${k}`);
      }
      return out;
    };
    const env = resolve('env');
    const headers = resolve('headers');
    const project =
      entry.scope === 'project' && entry.project_id && entry.transport === 'stdio'
        ? this.repos.projects.get(entry.project_id)
        : undefined;
    return {
      server: {
        name: entry.name,
        transport: entry.transport,
        command: entry.command,
        args: entry.args,
        url: entry.url,
        env,
        headers,
        // Installed servers are checked against their installed version on the node (task 257).
        ...(nodeInstallable(entry) ? { install: entry.install } : {}),
        // A project-only server may exist only in its project's run image (VM-3083).
        ...(project
          ? {
              project: {
                id: project.id,
                slug: project.slug,
                // A node that only saw the project on the plain image cannot tell that it has its own (VM-3107).
                ...(this.repos.runs?.lastWorkImage(project.id)?.startsWith(PROJECT_IMAGE_PREFIX)
                  ? { own_image: true as const }
                  : {}),
              },
            }
          : {}),
      },
      skipped,
    };
  }

  private reveal(name: string): string | undefined {
    try {
      return this.deps.vault?.reveal(name);
    } catch {
      return undefined;
    }
  }

  /**
   * Session env of the vault secrets the run's MCP servers reference (a {@link SessionSecretSource} for task 214).
   * Unreadable or deleted secrets are left out: the renderer then skips that server with a reason.
   */
  sessionSecrets(run: { project_id: string; mode: string; provider: Provider }): Record<string, string> {
    if (!this.deps.vault || !(RUN_MODES as readonly string[]).includes(run.mode)) return {};
    const mode = run.mode as RunMode;
    const project = this.repos.projects.resolve(run.project_id);
    if (!project) return {};
    const env: Record<string, string> = {};
    for (const ref of mcpSecretRefs(this.forProject(project, mode, run.provider).servers)) {
      try {
        // An external ref (VM-1217): the value {@link warmSessionSecrets} read, scoped to the run's project.
        env[secretEnvName(ref)] = parseExternalSecretRef(ref)
          ? this.deps.vault.reveal(ref, { projectId: project.id })
          : this.deps.vault.reveal(ref);
      } catch {
        // missing or unreadable (a backend down: no stale value): the server is skipped at render time
      }
    }
    return env;
  }

  /**
   * Reads the external refs (VM-1217) of the run's MCP servers before its session env is built, so the sync
   * {@link sessionSecrets} finds them fresh. Answers the refs that could not be read with the reason (the server is
   * then skipped on the node); never throws.
   */
  async warmSessionSecrets(run: {
    project_id: string;
    mode: string;
    provider: Provider;
  }): Promise<{ ref: string; error: string }[]> {
    if (!this.deps.vault || !(RUN_MODES as readonly string[]).includes(run.mode)) return [];
    const project = this.repos.projects.resolve(run.project_id);
    if (!project) return [];
    const refs = mcpSecretRefs(this.forProject(project, run.mode as RunMode, run.provider).servers);
    return this.warm(refs, project.id);
  }

  /** Resolves the external refs among `refs` (cached by the resolver); the failures with their reason. */
  private async warm(refs: readonly string[], projectId?: string): Promise<{ ref: string; error: string }[]> {
    const vault = this.deps.vault;
    if (!vault) return [];
    const failed: { ref: string; error: string }[] = [];
    await Promise.all(
      refs
        .filter((r) => parseExternalSecretRef(r))
        .map((ref) =>
          vault.resolve(ref, projectId ? { projectId } : {}).then(
            () => undefined,
            (err: unknown) => void failed.push({ ref, error: err instanceof Error ? err.message : String(err) }),
          ),
        ),
    );
    return failed.sort((a, b) => a.ref.localeCompare(b.ref));
  }

  private projectId(ref: string): string {
    const project = this.repos.projects.resolve(ref);
    if (!project) throw HttpError.badRequest(`project ${ref} not found`);
    return project.id;
  }

  /** Transport-specific fields, no literal secrets, `{{secret:…}}` names that exist (or are about to). */
  private validate(e: McpServerInput, pendingSecrets: ReadonlySet<string> = new Set()): void {
    const problems: string[] = [];
    if (e.transport === 'stdio') {
      if (!e.command) problems.push('stdio servers need a command');
      if (e.url) problems.push('stdio servers have no url');
      if (e.headers && Object.keys(e.headers).length > 0) problems.push('stdio servers have no headers');
    } else {
      if (!e.url) problems.push(`${e.transport} servers need an http(s) url`);
      if (e.command || (e.args?.length ?? 0) > 0) problems.push(`${e.transport} servers have no command or args`);
      if (e.install) problems.push(`${e.transport} servers need no install`);
    }
    if (e.install && e.install.kind !== 'preinstalled') {
      if (!e.install.package) problems.push(`install ${e.install.kind} needs a package`);
      if (!e.install.version) problems.push('install needs a pinned version');
      if (e.install.kind === 'binary') problems.push(...binaryInstallProblems(e.install));
    }
    for (const field of ['env', 'headers'] as const) {
      for (const [k, v] of Object.entries(e[field] ?? {})) {
        if (looksSecret(k, v)) {
          problems.push(`${field}.${k} looks like a secret: store it in the vault and use {{secret:NAME}}`);
        }
      }
    }
    for (const ref of mcpSecretRefs([{ env: e.env ?? {}, headers: e.headers ?? {} }])) {
      if (pendingSecrets.has(ref)) continue;
      // A vault secret must exist; an external ref (VM-1217) must name an existing secrets integration.
      const problem = this.deps.vault ? this.deps.vault.refProblem(ref) : `secret ${ref} is not in the vault`;
      if (problem) problems.push(problem);
    }
    if (problems.length > 0) throw HttpError.badRequest(problems.join('; '), { problems });
  }

  /**
   * Imported env/header values as inputs: literal secrets become pasted values (`{value}`), the rest stays text. A value
   * the vault knows is a secret whatever its key says (VM-2870).
   */
  private importValues(map: Record<string, string>): Record<string, McpValueInput> {
    const out: Record<string, McpValueInput> = {};
    const redactor = this.deps.vault?.redactor;
    for (const [key, value] of Object.entries(map)) {
      // `${VAR}` naming a vault secret becomes a vault reference; other run-env references stay.
      const text = value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (m, name: string) =>
        this.deps.vault?.get(name) ? `{{secret:${name}}}` : m,
      );
      const known = !hasRef(text) && !!redactor && redactor.redactValues(text) !== text;
      out[key] = known || looksSecret(key, text) ? { value: text } : text;
    }
    return out;
  }

  /** The texts {@link resolveValues} would store, without storing a secret; adds the names to `names`. */
  private previewValues(
    server: string,
    field: 'env' | 'headers',
    input: Record<string, McpValueInput>,
    current: Record<string, string>,
    taken: Set<string>,
    names: Set<string>,
  ): Record<string, string> {
    if (!this.deps.inline && Object.values(input).some((v) => typeof v === 'object'))
      throw new HttpError(503, 'unavailable', 'no secret vault on this master');
    const out: Record<string, string> = {};
    for (const [key, v] of Object.entries(input)) {
      if (typeof v === 'string') out[key] = v;
      else if ('secret' in v) out[key] = `{{secret:${v.secret}}}`;
      else {
        const name = this.deps.inline!.nameFor(secretOwner(server, key, current), taken);
        taken.add(name);
        names.add(name);
        out[key] = `${splitScheme(field, v.value).scheme}{{secret:${name}}}`;
      }
    }
    return out;
  }

  private audit(type: string, entry: McpServer, actor = 'owner', config?: string[]): void {
    this.deps.events?.publish({
      type,
      actor,
      ...(entry.project_id ? { project_id: entry.project_id } : {}),
      summary:
        `${type.replace('mcp.', 'MCP server ')} ${entry.name}` +
        `${config?.length ? ` (removed from mcp lists in ${config.join(', ')})` : ''}`,
      data: { name: entry.name, scope: entry.scope, enabled: entry.enabled, ...(config ? { config } : {}) },
    });
  }
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/**
 * Kinds a node installs into its `tools/` (tasks 257, 291); `docker` is not supported (it would need Docker inside
 * runs, task 97), `preinstalled` is in the image.
 */
export const NODE_INSTALL_KINDS: readonly string[] = ['npx', 'uvx', 'pip', 'binary'];

/** Problems of a `binary` install (task 291): an https URL template, a pinned version and an integrity source. */
export function binaryInstallProblems(i: NonNullable<McpServer['install']>): string[] {
  const problems: string[] = [];
  const https = (v: string) => /^https:\/\/[^\s]+$/.test(v);
  if (i.package && !https(i.package)) problems.push('install binary: package must be an https URL template');
  if (i.checksums && !https(i.checksums)) problems.push('install binary: checksums must be an https URL template');
  if (!i.checksums && Object.keys(i.sha256 ?? {}).length === 0) {
    problems.push('install binary needs sha256 (per arch) or a checksums URL');
  }
  return problems;
}

/** The repo host server of the default `mcp.dev` / `mcp.test` lists (VM-1666). */
const REPO_HOST_MCP = 'gitea';
/** Repo hosts the `gitea` server works with. */
const GITEA_HOSTS = new Set(['gitea']);

/**
 * The default lists name the Gitea server (`mcp.dev`, `mcp.test`), which only fits a Gitea repo host (VM-1666): when a
 * mode's list is the default one, `gitea` stays for a Gitea repo host and is dropped otherwise — a GitHub or GitLab
 * host's server comes from its integration's "MCP for agents" toggle (VM-821), a project on the built-in git or
 * without a host gets none. A list the owner set (global or project, anything but the default) is kept as it is.
 * `note` says what happened, for the project's MCP view; null when nothing was resolved.
 */
export function repoHostMcp(
  mode: RunMode,
  names: readonly string[],
  host: string | undefined,
): { names: readonly string[]; note: string | null } {
  const defaults = (DEFAULT_CONFIG.mcp as Record<string, readonly string[] | undefined>)[mode] ?? [];
  const isDefault = names.length === defaults.length && names.every((n, i) => n === defaults[i]);
  if (!isDefault || !names.includes(REPO_HOST_MCP)) return { names, note: null };
  if (host && GITEA_HOSTS.has(host)) {
    return { names, note: `${REPO_HOST_MCP}: the default list's repo host server (the repo host is ${host})` };
  }
  const why =
    !host || host === 'none'
      ? 'the project has no repo host'
      : host === 'builtin'
        ? 'the project uses the built-in git'
        : `the repo host is ${host}; its integration's MCP toggle adds its own server`;
  return {
    names: names.filter((n) => n !== REPO_HOST_MCP),
    note: `${REPO_HOST_MCP} left out of the default list: ${why}`,
  };
}

/** Is the entry a stdio server a node installs (pinned npx/uvx/pip package or binary release with a command)? */
/**
 * Whether a run on the given git provider gets this server: entries whose env references `${VIBEM_GITEA_URL}` only
 * exist with a gitea provider (task 327). The dispatcher and the run's version stamp share it (task 343).
 */
export function usableWithGit(e: Pick<McpServer, 'env'>, gitProvider: string | undefined): boolean {
  if (gitProvider === 'gitea') return true;
  return !Object.values(e.env ?? {}).some((v) => typeof v === 'string' && v.includes('${VIBEM_GITEA_URL}'));
}

export function nodeInstallable(entry: Pick<McpServer, 'transport' | 'command' | 'install'>): boolean {
  const i = entry.install;
  return (
    entry.transport === 'stdio' &&
    !!entry.command &&
    !!i &&
    NODE_INSTALL_KINDS.includes(i.kind) &&
    !!i.package &&
    !!i.version &&
    (i.kind !== 'binary' || binaryInstallProblems(i).length === 0)
  );
}

/**
 * A project-only stdio server without a node install (VM-3083): its command may come from the project's own run image
 * (`.vibemachine/Dockerfile`), so only a check in that image can prove it broken.
 */
function needsProjectImage(entry: Pick<McpServer, 'scope' | 'transport' | 'command' | 'install'>): boolean {
  return entry.scope === 'project' && entry.transport === 'stdio' && !nodeInstallable(entry);
}

export const MCP_INSTALL_JOB = 'mcp_install';

/** The `mcp_install` job: params `{name, node?}` (task 257). */
export function mcpInstallRunner(mcp: Pick<McpService, 'install'>): JobRunner {
  return async ({ params, log }) => {
    const node = typeof params.node === 'string' ? params.node : undefined;
    const result = await mcp.install(String(params.name), node ? { node } : {}, log);
    if (!Object.values(result.nodes).some((r) => r.ok === true)) {
      const why = Object.entries(result.nodes).map(([node, r]) => `${node}: ${String(r.error ?? 'the check failed')}`);
      throw new Error(`installing ${result.name} failed on every node: ${why.join('; ').slice(0, 1000)}`);
    }
    return result as unknown as JsonObject;
  };
}

/** The built-in vibem-mcp entry (task 350). */
function isVibemMcp(entry: Pick<McpServer, 'name' | 'builtin'>): boolean {
  return entry.name === VIBEM_MCP && entry.builtin;
}

/** Who a session of `mode` is to the API: project controllers hold a controller token; chats and runs a run token (VM-813). */
export function callerOf(mode: RunMode): McpCaller {
  return mode === 'controller' ? 'controller' : 'run';
}

/** Schema tokens of the vibem tools a session gets: the allowlist (`[]` = all), filtered by its token's scope. */
export function vibemMcpCost(allowlist: readonly string[], caller: McpCaller): number {
  return toolsContextCost(mcpTools({ ...parseToolFilter(allowlist.join(',')), caller }));
}
