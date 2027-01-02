/**
 * "Needs secrets" (task VM-1517, part of VM-1483): a project whose secrets or git provider are missing on this master —
 * typically right after a project import on a fresh master — is held: the scheduler starts nothing and a manual start
 * answers 409 `needs_secrets` naming each missing name and where it is used, until all exist again; then the hold
 * clears by itself. One inbox item per project names them (dedup key `needs-secrets:<project id>`), resolved when the
 * list is empty. Interactive sessions (controller, chats) still start: they help to fix it.
 *
 * What a project needs: its repos' credentials and mirror credentials, secret settings of its config layer and
 * `{{secret:NAME}}` references in it, its MCP servers and automations, and its git provider. Not counted (VM-2438): a
 * switched-off server or automation, which nothing uses, and a global automation, whose own delivery fails and reports
 * it. External refs (`<integration>:<path>#<key>`) are the integration's business and not counted either.
 */
import { parseExternalSecretRef, type InboxCreate, type InboxItem, type Project } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { secretSettingPaths } from '../secrets/inline.js';

/** `{{secret:NAME}}` references. */
const SECRET_REF = /\{\{secret:([A-Za-z0-9_.:/#-]+)\}\}/g;

export interface SecretNeed {
  /** A vault secret name, or the git provider's name for `kind: git_provider`. */
  name: string;
  kind: 'secret' | 'git_provider';
  /** Where it is used: `repo app`, `mirror gh of repo app`, `setting gate_hooks.deploy.secret`, … */
  where: string[];
}

export interface ProjectSecretNeedsDeps {
  repos: Pick<Repositories, 'repos' | 'projects' | 'mcpCatalog' | 'automations' | 'inbox'>;
  secrets: { get(name: string): unknown };
  /**
   * This master's git providers (`get`) and everything a repo's `host` may name (`hostNamed`: git integrations without a
   * provider record too, Forgejo or Bitbucket, VM-3176); absent = neither is checked.
   */
  gitProviders?: { get(name: string): unknown; hostNamed(name: string): unknown } | undefined;
  /** Creates the inbox item (InboxService.create as the system); set once the inbox exists. */
  createItem?: (input: InboxCreate) => InboxItem;
  /** Resolves an open item (InboxService.resolve as the system). */
  resolveItem?: (item: InboxItem) => void;
}

export const NEEDS_SECRETS_KEY = 'needs-secrets:';

export class ProjectSecretNeeds {
  constructor(private readonly deps: ProjectSecretNeedsDeps) {}

  /** What the project needs and this master lacks (empty = nothing). */
  missing(project: Pick<Project, 'id' | 'git_provider' | 'config_overrides'>): SecretNeed[] {
    const needs = new Map<string, SecretNeed>();
    const add = (name: unknown, where: string, kind: SecretNeed['kind'] = 'secret') => {
      if (typeof name !== 'string' || !name || parseExternalSecretRef(name)) return;
      if (kind === 'secret' && this.deps.secrets.get(name)) return;
      const key = `${kind}:${name}`;
      const need = needs.get(key) ?? { name, kind, where: [] };
      if (!need.where.includes(where)) need.where.push(where);
      needs.set(key, need);
    };
    const refsIn = (value: unknown, where: string) => {
      for (const m of JSON.stringify(value ?? null).matchAll(SECRET_REF)) add(m[1], where);
    };
    const { repos, mcpCatalog, automations } = this.deps.repos;
    for (const repo of repos.list(project.id)) {
      add(repo.credential, `repo ${repo.name}`);
      if (this.deps.gitProviders && repo.host && !this.deps.gitProviders.hostNamed(repo.host)) {
        add(repo.host, `repo ${repo.name}`, 'git_provider');
      }
      for (const m of repo.mirrors ?? []) add(m.credential, `mirror ${m.name} of repo ${repo.name}`);
    }
    const config = project.config_overrides ?? {};
    for (const path of secretSettingPaths(config)) {
      let node: unknown = config;
      for (const key of path.split('.')) node = (node as Record<string, unknown> | undefined)?.[key];
      add(node, `setting ${path}`);
    }
    refsIn(config, 'project config');
    const servers = mcpCatalog.list().filter((s) => s.scope === 'project' && s.project_id === project.id && s.enabled);
    for (const server of servers) {
      refsIn({ env: server.env, headers: server.headers }, `MCP server ${server.name}`);
    }
    // The list has the global rules too.
    const rules = automations
      .list({ project_id: project.id, enabled: true })
      .filter((r) => r.project_id === project.id);
    for (const rule of rules) {
      const then = rule.then as { secret?: unknown } | undefined;
      add(then?.secret, `automation ${rule.name}`);
      refsIn(rule.then, `automation ${rule.name}`);
    }
    const provider = project.git_provider;
    if (this.deps.gitProviders && provider && provider !== 'none' && !this.deps.gitProviders.get(provider)) {
      add(provider, 'the project’s git provider', 'git_provider');
    }
    return [...needs.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Why the project's runs are held (null = not held). */
  holdMessage(project: Project): string | null {
    const missing = this.missing(project);
    if (!missing.length) return null;
    return `project ${project.slug} needs secrets: ${describe(missing)} — add them (Settings › Secrets, vibem secret set or vibem secret import); runs start again by themselves`;
  }

  /** Raises, refreshes or resolves the project's inbox item to match {@link missing}. */
  reconcile(project: Project): SecretNeed[] {
    const missing = project.internal || project.status === 'deleted' ? [] : this.missing(project);
    const key = `${NEEDS_SECRETS_KEY}${project.id}`;
    const last = this.deps.repos.inbox.byDedupKey(key);
    const open = last && last.status !== 'resolved' && last.status !== 'expired' ? last : undefined;
    // The title names every missing name: a changed list replaces the item.
    const title = `${project.name} needs secrets: ${missing.map((m) => m.name).join(', ')}`.slice(0, 200);
    if (open && (!missing.length || open.title !== title)) {
      try {
        this.deps.resolveItem?.(open);
      } catch {
        // Already resolved elsewhere.
      }
    }
    if (missing.length && (!open || open.title !== title)) {
      try {
        const item = this.deps.createItem?.({
          type: 'blocked',
          project_id: project.id,
          title,
          context: itemContext(project, missing),
          blocking: false,
          urgency: 'normal',
        });
        if (item) this.deps.repos.inbox.update(item.id, { dedup_key: key });
      } catch {
        // The inbox is not ready yet: the next change raises it.
      }
    }
    return missing;
  }

  /** {@link reconcile} for every project. */
  reconcileAll(): void {
    for (const p of this.deps.repos.projects.list()) this.reconcile(p);
  }
}

/** `NAME (repo app, setting x), git provider gh (the project’s git provider)` */
export function describe(missing: readonly SecretNeed[]): string {
  return missing
    .map((m) => `${m.kind === 'git_provider' ? 'git provider ' : ''}${m.name} (${m.where.join(', ')})`)
    .join(', ');
}

function itemContext(project: Project, missing: readonly SecretNeed[]): string {
  const lines = missing.map(
    (m) => `- ${m.kind === 'git_provider' ? 'git provider ' : ''}${m.name}: ${m.where.join(', ')}`,
  );
  return (
    `This master lacks what ${project.name} uses, so its runs are held (the scheduler starts none; a manual start ` +
    `is refused with this list):\n\n${lines.join('\n')}\n\nAdd the secrets in Settings › Secrets ` +
    '(`vibem secret set <NAME>`, or `vibem secret import` with a file of the old master; they are used by name, so ' +
    'they need no project scope) and ' +
    'the git provider in Settings › Integrations. The hold and this item clear by themselves once everything exists.'
  );
}
