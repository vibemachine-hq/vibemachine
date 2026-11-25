/**
 * MCP catalog (SPEC §13): reads and per-run selection (task 40), owner-defined servers and import (task 136). Which
 * servers a run gets is the effective config `mcp.<mode>` of its project (global defaults + project overrides), looked
 * up in the catalog; names that are not in the catalog are reported, not guessed; disabled entries and project-only
 * entries of another project are reported as `disabled`. The node renders the entries for the provider at run start
 * (`renderMcpConfig` in `@vibem/agent-adapters`). Checks on nodes are task 137.
 *
 * Secrets: env/header values are literals, `${VAR}` run-env references or `{{secret:NAME}}` vault references. Literal
 * secret-looking values are refused (they would be stored and shown in plain text); `{{secret:NAME}}` must name an
 * existing vault secret and is delivered only into the session env of runs that get the server (task 214 channel).
 */
import {
  MCP_SECRET_REF,
  Redactor,
  resolveConfig,
  type ConfigOverrides,
  type McpImportRequest,
  type McpImportResult,
  type McpServer,
  type McpServerCreate,
  type McpServerPatch,
  type Project,
  type Provider,
  type WorkMode,
  WORK_MODES,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { McpServerInput } from '../db/repositories/schedules.js';
import { checkVersion, HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import type { SecretVault } from '../secrets/index.js';
import { parseMcpImport } from './import.js';

export interface ProjectMcp {
  project_id: string;
  mode: WorkMode;
  provider: Provider | null;
  /** Catalog entries enabled for the mode (and the provider, when given), in config order. */
  servers: McpServer[];
  /** Enabled names that are not in the catalog. */
  missing: string[];
  /** Enabled entries left out because they are not for the provider. */
  not_for_provider: string[];
  /** Enabled names whose entry is disabled or project-only for another project. */
  disabled: string[];
}

export interface McpServiceDeps {
  repos: Pick<Repositories, 'mcpCatalog' | 'config' | 'projects'>;
  /** Needed for writes: `{{secret:…}}` must exist; import stores detected secrets. */
  vault?: SecretVault;
  events?: EventBus;
}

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

/** Vault secret names referenced by `{{secret:NAME}}` in env and header values. */
export function mcpSecretRefs(servers: readonly Pick<McpServer, 'env' | 'headers'>[]): string[] {
  const names = new Set<string>();
  for (const s of servers) {
    for (const v of [...Object.values(s.env), ...Object.values(s.headers)]) {
      for (const m of v.matchAll(MCP_SECRET_REF)) names.add(m[1]!);
    }
  }
  return [...names].sort();
}

/** Fields a built-in entry keeps (they describe what the run image ships). */
const BUILTIN_FIXED = ['transport', 'command', 'args', 'url', 'install'] as const;

export class McpService {
  private readonly repos: McpServiceDeps['repos'];

  constructor(private readonly deps: McpServiceDeps) {
    this.repos = deps.repos;
  }

  list(): McpServer[] {
    return this.repos.mcpCatalog.list();
  }

  get(name: string): McpServer {
    const entry = this.repos.mcpCatalog.get(name);
    if (!entry) throw HttpError.notFound('MCP server not found');
    return entry;
  }

  /** `POST /mcp` — an owner-defined server. */
  create(input: McpServerCreate): McpServer {
    if (this.repos.mcpCatalog.get(input.name)) throw HttpError.conflict(`MCP server ${input.name} already exists`);
    const { project, ...rest } = input;
    const projectId = project !== undefined ? this.projectId(project) : null;
    const entry: McpServerInput = {
      ...rest,
      builtin: false,
      scope: projectId ? 'project' : 'global',
      project_id: projectId,
    };
    this.validate(entry);
    const created = this.repos.mcpCatalog.upsert(entry);
    this.audit('mcp.created', created);
    return created;
  }

  /** `PATCH /mcp/:name` (If-Match). */
  patch(name: string, patch: McpServerPatch, ifMatch?: number[]): McpServer {
    const current = checkVersion(this.get(name), ifMatch);
    if (current.builtin) {
      const fixed = BUILTIN_FIXED.find(
        (k) => patch[k] !== undefined && JSON.stringify(patch[k]) !== JSON.stringify(current[k]),
      );
      if (fixed)
        throw HttpError.badRequest(`${fixed} of a built-in MCP server cannot change (it ships in the run image)`);
    }
    const next = { ...current, ...stripUndefined(patch) } as McpServer;
    this.validate(next);
    const updated = this.repos.mcpCatalog.update(name, stripUndefined(patch) as Partial<McpServer>) ?? next;
    this.audit('mcp.updated', updated);
    return updated;
  }

  /** `DELETE /mcp/:name` — built-ins can only be disabled (the master would seed them again). */
  delete(name: string): { ok: true } {
    const current = this.get(name);
    if (current.builtin) throw HttpError.conflict('built-in MCP servers cannot be removed; disable them instead');
    this.repos.mcpCatalog.delete(name);
    this.audit('mcp.deleted', current);
    return { ok: true };
  }

  /**
   * `POST /mcp/import`: parses the snippet, moves literal secrets into `{{secret:MCP_<NAME>_<KEY>}}` (stored in the
   * vault unless `dry_run`; global secrets, delivered only to runs that get the server) and creates the entries.
   */
  import(req: McpImportRequest): McpImportResult {
    const dryRun = req.dry_run ?? true;
    const parsed = parseMcpImport(req.text, req.format);
    const projectId = req.project !== undefined ? this.projectId(req.project) : null;
    const secrets: McpImportResult['secrets'] = [];
    const values = new Map<string, string>();
    const skipped = [...parsed.skipped];
    const servers: McpServerCreate[] = [];
    for (const raw of parsed.servers) {
      const server: McpServerCreate = { ...raw, ...(req.project !== undefined ? { project: req.project } : {}) };
      for (const field of ['env', 'headers'] as const) {
        const map = server[field];
        if (!map) continue;
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(map)) {
          out[k] = this.importValue(server.name, field, k, v, secrets, values);
        }
        server[field] = out;
      }
      servers.push(server);
    }
    const created: string[] = [];
    const accepted: McpServerCreate[] = [];
    for (const server of servers) {
      const existing = this.repos.mcpCatalog.get(server.name);
      if (existing?.builtin) {
        skipped.push({ name: server.name, reason: 'a built-in server has this name' });
        continue;
      }
      if (existing && !req.replace) {
        skipped.push({ name: server.name, reason: 'exists (import with replace to overwrite)' });
        continue;
      }
      try {
        const { project: _p, ...rest } = server;
        this.validate(
          { ...rest, builtin: false, scope: projectId ? 'project' : 'global', project_id: projectId },
          new Set(values.keys()),
        );
      } catch (err) {
        skipped.push({ name: server.name, reason: err instanceof HttpError ? err.message : String(err) });
        continue;
      }
      accepted.push(server);
    }
    if (!dryRun) {
      if (values.size > 0 && !this.deps.vault) throw new HttpError(500, 'internal', 'no vault to store secrets');
      for (const [name, value] of values) {
        this.deps.vault!.put({ name, value, project_ids: projectId ? [projectId] : [] });
      }
      for (const server of accepted) {
        if (this.repos.mcpCatalog.get(server.name)) this.repos.mcpCatalog.delete(server.name);
        this.create(server);
        created.push(server.name);
      }
    }
    return { format: parsed.format, dry_run: dryRun, servers: accepted, secrets, created, skipped };
  }

  /** The servers a run of `project` in `mode` gets (optionally only those rendered for `provider`). */
  forProject(project: Pick<Project, 'id' | 'config_overrides'>, mode: WorkMode, provider?: Provider): ProjectMcp {
    const config = resolveConfig({
      global: (this.repos.config.get()?.data ?? {}) as ConfigOverrides,
      project: project.config_overrides as ConfigOverrides,
    }).config;
    const names = [...new Set(config.mcp[mode])];
    const servers: McpServer[] = [];
    const missing: string[] = [];
    const notForProvider: string[] = [];
    const disabled: string[] = [];
    for (const name of names) {
      const entry = this.repos.mcpCatalog.get(name);
      if (!entry) missing.push(name);
      else if (!entry.enabled || (entry.scope === 'project' && entry.project_id !== project.id)) disabled.push(name);
      else if (provider && !entry.providers.includes(provider)) notForProvider.push(name);
      else servers.push(entry);
    }
    return {
      project_id: project.id,
      mode,
      provider: provider ?? null,
      servers,
      missing,
      not_for_provider: notForProvider,
      disabled,
    };
  }

  /**
   * Session env of the vault secrets the run's MCP servers reference (a {@link SessionSecretSource} for task 214).
   * Unreadable or deleted secrets are left out: the renderer then skips that server with a reason.
   */
  sessionSecrets(run: { project_id: string; mode: string; provider: Provider }): Record<string, string> {
    // Controller/chat sessions have no `mcp.<mode>` selection (yet).
    if (!this.deps.vault || !(WORK_MODES as readonly string[]).includes(run.mode)) return {};
    const mode = run.mode as WorkMode;
    const project = this.repos.projects.resolve(run.project_id);
    if (!project) return {};
    const env: Record<string, string> = {};
    for (const name of mcpSecretRefs(this.forProject(project, mode, run.provider).servers)) {
      try {
        env[name] = this.deps.vault.reveal(name);
      } catch {
        // missing or unreadable: the server is skipped at render time
      }
    }
    return env;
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
      if (!e.install.version && e.install.kind !== 'binary') problems.push('install needs a pinned version');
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
      if (!this.deps.vault?.get(ref)) problems.push(`secret ${ref} is not in the vault`);
    }
    if (problems.length > 0) throw HttpError.badRequest(problems.join('; '), { problems });
  }

  /** One imported env/header value: literal secrets become `{{secret:MCP_<SERVER>_<KEY>}}`. */
  private importValue(
    server: string,
    field: 'env' | 'headers',
    key: string,
    value: string,
    found: McpImportResult['secrets'],
    values: Map<string, string>,
  ): string {
    // `${VAR}` naming a vault secret becomes a vault reference; other run-env references stay.
    const withRefs = value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (m, name: string) =>
      this.deps.vault?.get(name) ? `{{secret:${name}}}` : m,
    );
    if (!looksSecret(key, withRefs)) return withRefs;
    const secret = `MCP_${server}_${key}`
      .toUpperCase()
      .replace(/[^A-Z0-9_]/g, '_')
      .slice(0, 128);
    // Keep an auth scheme in the header and move only the credential.
    const scheme = /^(Bearer|Basic|Token)\s+(\S.*)$/i.exec(withRefs);
    values.set(secret, scheme ? scheme[2]! : withRefs);
    found.push({ server, field: `${field}.${key}`, secret });
    return scheme ? `${scheme[1]} {{secret:${secret}}}` : `{{secret:${secret}}}`;
  }

  private audit(type: string, entry: McpServer): void {
    this.deps.events?.publish({
      type,
      actor: 'owner',
      ...(entry.project_id ? { project_id: entry.project_id } : {}),
      summary: `${type.replace('mcp.', 'MCP server ')} ${entry.name}`,
      data: { name: entry.name, scope: entry.scope, enabled: entry.enabled },
    });
  }
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}
