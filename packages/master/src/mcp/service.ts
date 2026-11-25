/**
 * MCP catalog reads and per-run selection (SPEC §13, task 40). Which servers a run gets is the effective config
 * `mcp.<mode>` of its project (global defaults + project overrides), looked up in the catalog; names that are not in
 * the catalog are reported, not guessed. The node renders the entries for the provider at run start
 * (`renderMcpConfig` in `@vibem/agent-adapters`). Writes (owner-defined servers, import) and checks on nodes are
 * tasks 136/137.
 */
import {
  resolveConfig,
  type ConfigOverrides,
  type McpServer,
  type Project,
  type Provider,
  type WorkMode,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';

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
}

export class McpService {
  constructor(private readonly repos: Pick<Repositories, 'mcpCatalog' | 'config'>) {}

  list(): McpServer[] {
    return this.repos.mcpCatalog.list();
  }

  get(name: string): McpServer {
    const entry = this.repos.mcpCatalog.get(name);
    if (!entry) throw HttpError.notFound('MCP server not found');
    return entry;
  }

  /** The servers a run of `project` in `mode` gets (optionally only those rendered for `provider`). */
  forProject(project: Project, mode: WorkMode, provider?: Provider): ProjectMcp {
    const config = resolveConfig({
      global: (this.repos.config.get()?.data ?? {}) as ConfigOverrides,
      project: project.config_overrides as ConfigOverrides,
    }).config;
    const names = [...new Set(config.mcp[mode])];
    const servers: McpServer[] = [];
    const missing: string[] = [];
    const notForProvider: string[] = [];
    for (const name of names) {
      const entry = this.repos.mcpCatalog.get(name);
      if (!entry) missing.push(name);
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
    };
  }
}
