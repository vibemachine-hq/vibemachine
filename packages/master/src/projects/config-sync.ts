/**
 * Config as code (SPEC §17.25, task VM-24): optional two-way sync between the DB and `.vibemachine/project.yaml` in
 * the project's workspace repo (on its merge branch).
 *
 * The DB stays the source of truth. Each sync compares three canonical documents — the DB's, the file's and the
 * `base` both sides last agreed on (table `config_sync`):
 * - only the file changed → validated and applied as new versions (config patch, automation/environment/milestone
 *   changes; history and audit as for any edit) — with the rights of a project controller, since runs commit to the
 *   repo too: a change that touches owner-only parts (automations, environments, security settings) waits for the
 *   owner's answer on an inbox item;
 * - only the DB changed → the master commits the rendered file;
 * - both changed differently → an inbox conflict item (keep VibeMachine's / apply the repo's / leave it);
 * - the file is invalid → an inbox item; nothing is applied or committed until it is fixed or overwritten.
 * Secrets are never synced: the file holds secret names only, a secret value at a secret setting is refused and a
 * rendered file in which the vault's redactor finds a registered secret value is not committed.
 */
import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import YAML from 'yaml';
import {
  CONFIG_SYNC_FORMAT_VERSION,
  CONFIG_SYNC_PATH,
  ProjectYaml,
  changedConfigPaths,
  resolveConfig,
  validateConfigOverrides,
  type ConfigOverrides,
  type ConfigSyncStatus,
  type InboxItem,
  type JsonObject,
  type Project,
} from '@vibem/shared';
import type { MasterDatabase } from '../db/index.js';
import * as t from '../db/schema.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/bus.js';
import type { GitProvider } from '../git/provider.js';
import { providerRepoName } from '../git/protect.js';
import { withCorrelation } from '../observability/context.js';
import { secretSettingPaths } from '../secrets/inline.js';

/** Actor of applies from git (and of the master's commits). */
export const CONFIG_SYNC_ACTOR = 'config-sync';

/** Inbox answers of the sync's items. */
export const SYNC_KEEP_DB = 'db';
export const SYNC_APPLY_GIT = 'git';
export const SYNC_WAIT = 'wait';

const AUTHOR = { name: 'VibeMachine', email: 'vibemachine@vibemachine.invalid' };
const COMMIT_MESSAGE = 'chore(config): sync .vibemachine/project.yaml from VibeMachine';
const HEADER =
  '# VibeMachine project config (config as code, SPEC §17.25) — synced both ways while config_sync.enabled is on.\n' +
  '# Edits pushed to this file are applied as new versions; changes made in VibeMachine are committed here.\n' +
  '# Automations, environments and security settings change only with the owner’s approval. Never put secret\n' +
  '# values here: settings take secret names, other fields {{secret:NAME}} references.\n';

type Row = typeof t.configSync.$inferSelect;
type SyncState = Row['status'];
type Action = NonNullable<ConfigSyncStatus['action']>;
type Doc = ProjectYaml;

/** Rights an apply runs with: a project controller's (git edits) or the owner's (an approved item). */
interface Rights {
  owner: boolean;
  actor: string;
}

/** The item the sync opens (the app maps it onto `InboxService.create`); returns the item id. */
export interface ConfigSyncItem {
  project_id: string;
  kind: 'conflict' | 'approval' | 'invalid';
  title: string;
  context: string;
  options: { key: string; label: string }[];
}

export interface ConfigSyncDeps {
  db: Pick<MasterDatabase, 'db' | 'repos'>;
  events?: Pick<EventBus, 'atomic' | 'publish'>;
  config: {
    patchProject(
      project: Project,
      patch: JsonObject,
      actor: string,
      ifMatch?: number[],
      view?: object,
      writer?: { owner: boolean },
    ): unknown;
  };
  automations: {
    create(body: never, actor: string): unknown;
    patch(id: string, body: never, ifMatch: number[] | undefined, actor: string): unknown;
    delete(id: string, actor: string): unknown;
  };
  /** Environment CRUD (`DeploymentService`); absent = environments are rendered but edits from git are refused. */
  environments?: {
    create(projectRef: string, body: never, actor: string): unknown;
    patch(id: string, body: never, ifMatch: number[] | undefined, actor: string): unknown;
    delete(id: string, actor: string): unknown;
  };
  milestones: {
    create(project: Project, input: never, actor: string): unknown;
    update(m: never, patch: never, actor: string): unknown;
  };
  /** The project's git provider (`ProjectGit.forProject`). */
  gitFor: (projectId: string) => Pick<GitProvider, 'getRepo' | 'commitFiles' | 'readFile'>;
  /** Opens an inbox item; returns its id. */
  openItem: (item: ConfigSyncItem) => string;
  /** Resolves an item the sync opened (with a note), if it is still open. */
  closeItem: (itemId: string, note: string) => void;
  /** The vault's redactor: a rendered file it changes holds a secret value and is never committed. */
  redactor?: { redactValues<T>(input: T): T };
  now?: () => string;
  log?: (msg: string) => void;
}

/** Keys of objects sorted, undefined dropped: equal documents give equal strings. */
export function canonical(value: unknown): string {
  const norm = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(norm);
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(v).sort()) {
        const x = (v as Record<string, unknown>)[k];
        if (x !== undefined) out[k] = norm(x);
      }
      return out;
    }
    return v;
  };
  return JSON.stringify(norm(value));
}

/** The git blob sha of a text (what `git hash-object` prints). */
export function blobSha(text: string): string {
  const body = Buffer.from(text, 'utf8');
  return createHash('sha1')
    .update(Buffer.concat([Buffer.from(`blob ${body.length}\0`), body]))
    .digest('hex');
}

const short = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 16);

/** The file's text for a document. */
export function renderProjectYaml(doc: Doc): string {
  return HEADER + YAML.stringify(doc, { lineWidth: 0 });
}

export type ParsedYaml = { ok: true; doc: Doc } | { ok: false; errors: string[] };

/**
 * Parses and validates the file: YAML, the document shape, the config overrides and the no-secrets rule. Without
 * `milestones` the file's milestones are ignored.
 */
export function parseProjectYaml(text: string, milestones: boolean): ParsedYaml {
  let raw: unknown;
  try {
    raw = YAML.parse(text);
  } catch (err) {
    return {
      ok: false,
      errors: [`not valid YAML: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`],
    };
  }
  if (raw === null || raw === undefined) return { ok: false, errors: ['the file is empty'] };
  const parsed = ProjectYaml.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.slice(0, 20).map((i) => `${i.path.join('.') || '(file)'}: ${i.message}`),
    };
  }
  const doc = parsed.data;
  const errors: string[] = [];
  errors.push(...configProblems(doc.config));
  if (Object.hasOwn(doc.config, 'config_sync')) errors.push('config.config_sync: set in VibeMachine only, not synced');
  if (errors.length) return { ok: false, errors };
  if (!milestones) delete doc.milestones;
  return { ok: true, doc };
}

/**
 * Problems of config overrides that come from a file or a template: validation errors and secret values at secret
 * settings (only secret names may stand there).
 */
export function configProblems(config: Record<string, unknown>): string[] {
  const errors: string[] = [];
  const checked = validateConfigOverrides(config);
  if (!checked.ok) errors.push(...checked.errors.slice(0, 20).map((e) => `config.${e.path}: ${e.message}`));
  for (const path of secretSettingPaths(config)) {
    const value = path.split('.').reduce<unknown>((n, k) => (n as Record<string, unknown> | undefined)?.[k], config);
    if (value !== null && typeof value !== 'string') {
      errors.push(`config.${path}: secret values are never synced — give the secret's name`);
    }
  }
  return errors;
}

/**
 * A project's own automations. The repository's project filter also returns global rules (project_id null); those
 * belong to no project file or template (VM-789).
 */
export function projectAutomations(repos: Pick<MasterDatabase['repos'], 'automations'>, projectId: string) {
  return repos.automations.list({ project_id: projectId }).filter((a) => a.project_id === projectId);
}

/** A project's automations and environments in the file's shapes (sorted by name). */
export function projectSections(
  repos: Pick<MasterDatabase['repos'], 'automations' | 'environments'>,
  projectId: string,
): Pick<Doc, 'automations' | 'environments'> {
  return {
    automations: projectAutomations(repos, projectId)
      .sort(byName)
      .map((a) => ({ name: a.name, enabled: a.enabled, when: a.when, then: a.then, max_per_hour: a.max_per_hour })),
    environments: repos.environments
      .list(projectId)
      .sort(byName)
      .map((e) => ({
        name: e.name,
        url: e.url,
        gate: e.gate,
        deploy: e.deploy,
        health: e.health,
        vars: e.vars,
        runs_may_deploy: e.runs_may_deploy,
      })),
  };
}

/** Normalises a document through the file schema (defaults filled in), so DB and file compare equal. */
function normalised(doc: Doc): Doc {
  const parsed = ProjectYaml.safeParse(doc);
  return parsed.success ? parsed.data : doc;
}

const byName = <T extends { name: string; created_at?: string }>(a: T, b: T) =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : (a.created_at ?? '').localeCompare(b.created_at ?? '');

export class ConfigSync {
  private readonly chains = new Map<string, Promise<unknown>>();
  private readonly soon = new Map<string, ReturnType<typeof setTimeout>>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private lastPoll = 0;

  constructor(private readonly deps: ConfigSyncDeps) {}

  private get repos() {
    return this.deps.db.repos;
  }

  private now(): string {
    return (this.deps.now ?? (() => new Date().toISOString()))();
  }

  // ── Settings and state ─────────────────────────────────────────────────────────────────────────────────────────

  private settings(project: Project): { enabled: boolean; milestones: boolean } {
    try {
      return resolveConfig({
        global: (this.repos.config.get()?.data ?? {}) as ConfigOverrides,
        project: project.config_overrides as ConfigOverrides,
      }).config.config_sync;
    } catch {
      return { enabled: false, milestones: false };
    }
  }

  private row(projectId: string): Row | undefined {
    return this.deps.db.db.select().from(t.configSync).where(eq(t.configSync.project_id, projectId)).get();
  }

  private save(projectId: string, patch: Partial<Omit<Row, 'project_id'>>): Row {
    const at = this.now();
    const current = this.row(projectId);
    if (current) {
      this.deps.db.db
        .update(t.configSync)
        .set({ ...patch, updated_at: at })
        .where(eq(t.configSync.project_id, projectId))
        .run();
    } else {
      this.deps.db.db
        .insert(t.configSync)
        .values({ project_id: projectId, ...patch, updated_at: at })
        .run();
    }
    return this.row(projectId)!;
  }

  /** Where the file lives: the workspace repo on the project's provider, its merge branch. */
  private async target(project: Project): Promise<{
    git: ReturnType<ConfigSyncDeps['gitFor']>;
    repo: string;
    branch: string;
  }> {
    const ws = this.repos.repos.list(project.id).find((r) => r.role === 'workspace');
    if (!ws) throw new SyncError('the project has no workspace repo');
    const git = this.deps.gitFor(project.id);
    if (!git.readFile) throw new SyncError('the project’s git provider cannot read files');
    const repo = await providerRepoName(git, ws.remote).catch(() => null);
    if (!repo) throw new SyncError(`workspace repo ${ws.name} is not hosted on the project’s git provider`);
    return { git, repo, branch: ws.merge_to };
  }

  status(projectRef: string, action?: Action): ConfigSyncStatus {
    const project = this.repos.projects.resolve(projectRef);
    if (!project) throw HttpError.notFound('project not found');
    const row = this.row(project.id);
    const ws = this.repos.repos.list(project.id).find((r) => r.role === 'workspace');
    const enabled = this.settings(project).enabled;
    return {
      project_id: project.id,
      enabled,
      path: CONFIG_SYNC_PATH,
      repo: ws?.name ?? null,
      branch: ws?.merge_to ?? null,
      status: enabled ? (row?.status ?? 'ok') : 'off',
      error: row?.error ?? null,
      item_id: row?.item_id ?? null,
      git_sha: row?.git_sha ?? null,
      synced_at: row?.synced_at ?? null,
      ...(action ? { action } : {}),
    };
  }

  // ── The DB side ────────────────────────────────────────────────────────────────────────────────────────────────

  /** The project's document as the DB has it. */
  dbDocument(project: Project, milestones: boolean): Doc {
    const { config_sync: _sync, ...config } = (project.config_overrides ?? {}) as Record<string, unknown>;
    const doc: Doc = {
      version: CONFIG_SYNC_FORMAT_VERSION,
      config,
      ...projectSections(this.repos, project.id),
    };
    if (milestones) {
      doc.milestones = this.repos.milestones
        .list(project.id)
        .sort((a, b) => a.order - b.order || a.key.localeCompare(b.key, 'en', { numeric: true }))
        .map((m) => ({ key: m.key, title: m.title, acceptance: m.acceptance, order: m.order }));
    }
    return normalised(doc);
  }

  // ── Sync ───────────────────────────────────────────────────────────────────────────────────────────────────────

  /** One sync of a project (serialised per project); the status after it. */
  sync(projectRef: string): Promise<ConfigSyncStatus> {
    const project = this.repos.projects.resolve(projectRef);
    if (!project) return Promise.reject(HttpError.notFound('project not found'));
    return this.serial(project.id, async () => {
      const action = await this.syncNow(project.id);
      return this.status(project.id, action);
    });
  }

  private serial<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(projectId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const settled = next.catch(() => undefined);
    this.chains.set(projectId, settled);
    void settled.then(() => {
      if (this.chains.get(projectId) === settled) this.chains.delete(projectId);
    });
    return next;
  }

  private async syncNow(projectId: string): Promise<Action> {
    const project = this.repos.projects.get(projectId);
    if (!project || project.internal || project.status === 'deleted') return 'none';
    const settings = this.settings(project);
    if (!settings.enabled) return 'none';
    try {
      const target = await this.target(project);
      const file = await target.git.readFile!({ repo: target.repo, path: CONFIG_SYNC_PATH, branch: target.branch });
      const dbDoc = this.dbDocument(project, settings.milestones);
      const dbCanon = canonical(dbDoc);
      const state = this.row(project.id);
      const base = state?.base ?? null;

      if (!file) {
        // No file (new sync, or deleted in git): the DB's document is written.
        await this.commit(project, target, dbDoc, null);
        this.settle(project.id, dbCanon, 'the file is back in sync');
        return 'committed';
      }
      const parsed = parseProjectYaml(file.content, settings.milestones);
      if (!parsed.ok) {
        this.raise(project, state, `invalid:${short(file.content)}`, 'invalid', file.sha, parsed.errors.join('; '), {
          title: `${project.name}: ${CONFIG_SYNC_PATH} in git was refused`,
          context:
            `The file on \`${target.branch}\` of the workspace repo is not valid, so VibeMachine applies nothing from ` +
            `it and commits nothing to it until it is fixed:\n\n${parsed.errors.map((e) => `- ${e}`).join('\n')}\n\n` +
            'Fix the file in git, or overwrite it with VibeMachine’s current config.',
          options: [
            { key: SYNC_KEEP_DB, label: 'Overwrite the file with VibeMachine’s config' },
            { key: SYNC_WAIT, label: 'I will fix it in git' },
          ],
        });
        return 'waiting';
      }
      const gitCanon = canonical(parsed.doc);
      if (gitCanon === dbCanon) {
        this.settle(project.id, dbCanon, 'both sides agree now', file.sha);
        return 'none';
      }
      const gitChanged = base === null || gitCanon !== base;
      const dbChanged = base === null || dbCanon !== base;
      if (gitChanged && dbChanged) {
        this.raise(project, state, `conflict:${short(gitCanon)}`, 'conflict', file.sha, null, {
          title: `${project.name}: config changed in VibeMachine and in ${CONFIG_SYNC_PATH}`,
          context:
            `Both the project config in VibeMachine and \`${CONFIG_SYNC_PATH}\` on \`${target.branch}\` changed since ` +
            `the last sync${base === null ? ' (the first sync found a file that differs)' : ''}:\n\n` +
            `${describeDiff(base === null ? dbDoc : parseBase(base), parsed.doc, 'repo')}\n\n` +
            'Keep VibeMachine’s version (the file is overwritten) or apply the repo’s (as a new version).',
          options: [
            { key: SYNC_KEEP_DB, label: 'Keep VibeMachine’s (overwrite the file)' },
            { key: SYNC_APPLY_GIT, label: 'Apply the repo’s file' },
            { key: SYNC_WAIT, label: 'Leave it; I will reconcile' },
          ],
        });
        return 'waiting';
      }
      if (!gitChanged) {
        await this.commit(project, target, dbDoc, file.sha);
        this.settle(project.id, dbCanon, 'VibeMachine’s config was committed');
        return 'committed';
      }
      // Only the file changed.
      if (this.ownerOnlyChange(dbDoc, parsed.doc)) {
        this.askOwner(project, state, gitCanon, file.sha, target.branch, dbDoc, parsed.doc);
        return 'waiting';
      }
      try {
        this.apply(project, parsed.doc, { owner: false, actor: CONFIG_SYNC_ACTOR }, file.sha);
      } catch (err) {
        if (err instanceof HttpError && err.statusCode === 403) {
          this.askOwner(project, state, gitCanon, file.sha, target.branch, dbDoc, parsed.doc);
          return 'waiting';
        }
        if (err instanceof HttpError) {
          this.refuseApply(project, state, gitCanon, file.sha, target.branch, err);
          return 'waiting';
        }
        throw err;
      }
      await this.afterApply(project, target, file.sha, settings.milestones);
      return 'applied';
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.save(project.id, { status: 'error', error: message.slice(0, 1000) });
      if (!(err instanceof SyncError)) this.deps.log?.(`config sync of ${project.name} failed: ${message}`);
      return 'none';
    }
  }

  /** After an apply: the DB's (normalised) document is the new base, committed when it differs from the file. */
  private async afterApply(
    project: Project,
    target: Awaited<ReturnType<ConfigSync['target']>>,
    fileSha: string,
    milestones: boolean,
  ): Promise<void> {
    const fresh = this.repos.projects.get(project.id) ?? project;
    const after = this.dbDocument(fresh, milestones);
    const file = await target.git.readFile!({ repo: target.repo, path: CONFIG_SYNC_PATH, branch: target.branch });
    const parsed = file ? parseProjectYaml(file.content, milestones) : null;
    if (!parsed?.ok || canonical(parsed.doc) !== canonical(after)) await this.commit(fresh, target, after, fileSha);
    this.settle(project.id, canonical(after), `applied from ${CONFIG_SYNC_PATH}`, file?.sha);
  }

  /** In sync: the base is `canon`, an open item is closed. */
  private settle(projectId: string, canon: string, note: string, sha?: string): void {
    const state = this.row(projectId);
    if (state?.item_id) this.close(state.item_id, `Closed: ${note}.`);
    this.save(projectId, {
      base: canon,
      status: 'ok',
      error: null,
      item_id: null,
      item_git: null,
      synced_at: this.now(),
      ...(sha ? { git_sha: sha } : {}),
    });
  }

  /** Opens an item for this git content (once: the same content does not raise it again). */
  private raise(
    project: Project,
    state: Row | undefined,
    key: string,
    status: Exclude<SyncState, 'ok' | 'error'>,
    sha: string,
    error: string | null,
    item: Omit<ConfigSyncItem, 'project_id' | 'kind'>,
  ): void {
    if (state?.item_git === key) {
      this.save(project.id, { status, error, git_sha: sha });
      return;
    }
    if (state?.item_id) this.close(state.item_id, 'Closed: the file changed again; see the newer item.');
    const kind = status === 'approval' ? 'approval' : status;
    let itemId: string | null = null;
    try {
      itemId = this.deps.openItem({ project_id: project.id, kind, ...item });
    } catch (err) {
      this.deps.log?.(`config sync item for ${project.name} not created: ${String(err)}`);
    }
    this.save(project.id, { status, error, git_sha: sha, item_id: itemId, item_git: key });
    this.deps.events?.publish({
      type: 'config.sync_blocked',
      project_id: project.id,
      actor: CONFIG_SYNC_ACTOR,
      summary: `${CONFIG_SYNC_PATH} of ${project.name}: ${status}${error ? ` — ${error.slice(0, 200)}` : ''}`,
      data: { status, item_id: itemId, sha },
    });
  }

  private close(itemId: string, note: string): void {
    try {
      this.deps.closeItem(itemId, note);
    } catch (err) {
      this.deps.log?.(`config sync item ${itemId} not closed: ${String(err)}`);
    }
  }

  private askOwner(
    project: Project,
    state: Row | undefined,
    gitCanon: string,
    sha: string,
    branch: string,
    dbDoc: Doc,
    gitDoc: Doc,
  ): void {
    this.raise(project, state, `approval:${short(gitCanon)}`, 'approval', sha, null, {
      title: `${project.name}: approve the config change from ${CONFIG_SYNC_PATH}`,
      context:
        `\`${CONFIG_SYNC_PATH}\` on \`${branch}\` changed parts only the owner may change (automations, ` +
        `environments or security settings), so it is applied only with your approval:\n\n` +
        `${describeDiff(dbDoc, gitDoc, 'repo')}\n\nApply it as a new version, or overwrite the file with ` +
        'VibeMachine’s current config.',
      options: [
        { key: SYNC_APPLY_GIT, label: 'Apply the repo’s file' },
        { key: SYNC_KEEP_DB, label: 'Keep VibeMachine’s (overwrite the file)' },
        { key: SYNC_WAIT, label: 'Leave it for now' },
      ],
    });
  }

  private refuseApply(
    project: Project,
    state: Row | undefined,
    gitCanon: string,
    sha: string,
    branch: string,
    err: HttpError,
  ): void {
    const details = Array.isArray(err.details)
      ? (err.details as { path?: string; message?: string }[]).map((d) => `${d.path ?? ''}: ${d.message ?? ''}`)
      : [];
    const why = [err.message, ...details].join('; ');
    this.raise(project, state, `invalid:${short(gitCanon)}`, 'invalid', sha, why, {
      title: `${project.name}: ${CONFIG_SYNC_PATH} in git could not be applied`,
      context:
        `VibeMachine refused the change in \`${CONFIG_SYNC_PATH}\` on \`${branch}\`: ${why}\n\nNothing was applied. ` +
        'Fix the file in git, or overwrite it with VibeMachine’s current config.',
      options: [
        { key: SYNC_KEEP_DB, label: 'Overwrite the file with VibeMachine’s config' },
        { key: SYNC_WAIT, label: 'I will fix it in git' },
      ],
    });
  }

  /** Automations and environments are owner-only through the API too (decision 60, SPEC §17.12). */
  private ownerOnlyChange(dbDoc: Doc, gitDoc: Doc): boolean {
    return (
      canonical(dbDoc.automations) !== canonical(gitDoc.automations) ||
      canonical(dbDoc.environments) !== canonical(gitDoc.environments)
    );
  }

  /** Commits the document (when a file was read, only if it still is that version). */
  private async commit(
    project: Project,
    target: Awaited<ReturnType<ConfigSync['target']>>,
    doc: Doc,
    expectedSha: string | null,
  ): Promise<void> {
    const text = renderProjectYaml(doc);
    if (this.deps.redactor && this.deps.redactor.redactValues(text) !== text) {
      throw new SyncError(
        'a secret value appears in the project config (an environment variable or setting holds it); move it into ' +
          'a secret and use {{secret:NAME}} — nothing is committed until then',
      );
    }
    if (expectedSha) {
      const now = await target.git.readFile!({ repo: target.repo, path: CONFIG_SYNC_PATH, branch: target.branch });
      if (now && now.sha !== expectedSha)
        throw new SyncError('the file changed in git during the sync; retrying later');
    }
    const res = await target.git.commitFiles({
      repo: target.repo,
      branch: target.branch,
      files: [{ path: CONFIG_SYNC_PATH, content: text }],
      message: COMMIT_MESSAGE,
      author: AUTHOR,
    });
    this.save(project.id, { git_sha: blobSha(text) });
    if (res.commit) {
      this.deps.events?.publish({
        type: 'config.synced',
        project_id: project.id,
        actor: CONFIG_SYNC_ACTOR,
        summary: `committed ${CONFIG_SYNC_PATH} of ${project.name} to ${target.repo}@${target.branch}`,
        data: { direction: 'to_git', repo: target.repo, branch: target.branch, commit: res.commit },
      });
    }
  }

  /**
   * Applies a document to the DB in one transaction: config patch, environments (before automations: deploy rules
   * name them), automations, milestones. Throws the services' HttpErrors (403 = owner-only).
   */
  apply(project: Project, doc: Doc, rights: Rights, sha: string): void {
    const run = () => {
      this.pendingEnvDeletes = [];
      const current = this.repos.projects.get(project.id) ?? project;
      const settings = this.settings(current);
      const before = this.dbDocument(current, settings.milestones);
      const changed: string[] = [];
      // Config: a merge patch from the current overrides (config_sync stays) to the file's.
      const patch = mergePatchBetween(before.config, doc.config);
      if (Object.keys(patch).length) {
        this.deps.config.patchProject(current, patch, rights.actor, undefined, {}, { owner: rights.owner });
        changed.push(`config (${changedConfigPaths(before.config, doc.config).slice(0, 10).join(', ')})`);
      }
      if (canonical(before.environments) !== canonical(doc.environments)) {
        if (!rights.owner) throw new HttpError(403, 'forbidden', 'environments change only with the owner’s approval');
        this.applyEnvironments(current, doc, rights.actor);
        changed.push('environments');
      }
      if (canonical(before.automations) !== canonical(doc.automations)) {
        if (!rights.owner) throw new HttpError(403, 'forbidden', 'automations change only with the owner’s approval');
        this.applyAutomations(current, doc, rights.actor);
        changed.push('automations');
      }
      this.flushEnvDeletes(rights.actor);
      if (doc.milestones && canonical(before.milestones) !== canonical(doc.milestones)) {
        this.applyMilestones(current, doc, rights.actor);
        changed.push('milestones');
      }
      if (changed.length) {
        this.deps.events?.publish({
          type: 'config.synced',
          project_id: project.id,
          actor: rights.actor,
          summary: `applied ${CONFIG_SYNC_PATH} of ${project.name}: ${changed.join(', ')}`,
          data: { direction: 'from_git', sha, changed, approved: rights.owner && rights.actor !== CONFIG_SYNC_ACTOR },
        });
      }
    };
    // Entity history records the context's actor: the sync (or the approving owner), not the request's caller.
    withCorrelation({ actor: rights.actor }, () => (this.deps.events ? this.deps.events.atomic(run) : run()));
  }

  private applyEnvironments(project: Project, doc: Doc, actor: string): void {
    const svc = this.deps.environments;
    if (!svc) throw new HttpError(503, 'unavailable', 'environments are not available on this master');
    const existing = new Map(this.repos.environments.list(project.id).map((e) => [e.name, e]));
    for (const env of doc.environments) {
      const have = existing.get(env.name);
      existing.delete(env.name);
      if (!have) {
        svc.create(project.id, env as never, actor);
        continue;
      }
      const { name: _name, ...body } = env;
      const same =
        canonical(body) ===
        canonical({
          url: have.url,
          gate: have.gate,
          deploy: have.deploy,
          health: have.health,
          vars: have.vars,
          runs_may_deploy: have.runs_may_deploy,
        });
      if (!same) svc.patch(have.id, body as never, undefined, actor);
    }
    // Rules that deploy to a removed environment are updated first by the automations step; delete afterwards.
    this.pendingEnvDeletes = [...existing.values()].map((e) => e.id);
  }

  private pendingEnvDeletes: string[] = [];

  private applyAutomations(project: Project, doc: Doc, actor: string): void {
    // Matched by name; duplicate names pair up in order.
    const existing = new Map<string, { id: string; rule: Doc['automations'][number] }[]>();
    // Only the project's own rules: global ones are neither the file's nor deleted by it (VM-789).
    for (const a of projectAutomations(this.repos, project.id).sort(byName)) {
      const list = existing.get(a.name) ?? [];
      list.push({
        id: a.id,
        rule: { name: a.name, enabled: a.enabled, when: a.when, then: a.then, max_per_hour: a.max_per_hour },
      });
      existing.set(a.name, list);
    }
    const toCreate: Doc['automations'] = [];
    for (const rule of doc.automations) {
      const have = existing.get(rule.name)?.shift();
      if (!have) {
        toCreate.push(rule);
        continue;
      }
      if (canonical(have.rule) !== canonical(rule)) {
        const { name: _name, ...body } = rule;
        this.deps.automations.patch(have.id, body as never, undefined, actor);
      }
    }
    for (const list of existing.values()) for (const left of list) this.deps.automations.delete(left.id, actor);
    for (const rule of toCreate) this.deps.automations.create({ project: project.id, ...rule } as never, actor);
  }

  private flushEnvDeletes(actor: string): void {
    const ids = this.pendingEnvDeletes;
    this.pendingEnvDeletes = [];
    for (const id of ids) this.deps.environments?.delete(id, actor);
  }

  private applyMilestones(project: Project, doc: Doc, actor: string): void {
    for (const m of doc.milestones ?? []) {
      const have = this.repos.milestones.getByKey(project.id, m.key);
      if (!have) {
        this.deps.milestones.create(
          project,
          {
            key: m.key,
            title: m.title,
            acceptance: m.acceptance,
            ...(m.order !== undefined ? { order: m.order } : {}),
          } as never,
          actor,
        );
        continue;
      }
      const patch: Record<string, unknown> = {};
      if (have.title !== m.title) patch.title = m.title;
      if (canonical(have.acceptance) !== canonical(m.acceptance)) patch.acceptance = m.acceptance;
      if (m.order !== undefined && have.order !== m.order) patch.order = m.order;
      if (Object.keys(patch).length) this.deps.milestones.update(have as never, patch as never, actor);
    }
  }

  // ── Inbox answers ──────────────────────────────────────────────────────────────────────────────────────────────

  /** `inbox.answered` of one of the sync's items: keep the DB's version, apply the file's, or leave it. */
  onAnswered(item: Pick<InboxItem, 'id' | 'project_id' | 'answer'>): Promise<void> | undefined {
    if (!item.project_id || !item.answer) return undefined;
    const projectId = item.project_id;
    const row = this.row(projectId);
    if (!row || row.item_id !== item.id) return undefined;
    const option = item.answer.option;
    const owner = item.answer.by === 'owner';
    return this.serial(projectId, async () => {
      const project = this.repos.projects.get(projectId);
      if (!project) return;
      if (option !== SYNC_KEEP_DB && option !== SYNC_APPLY_GIT) {
        // Leave it: the item is gone, the same file content does not raise it again.
        this.save(projectId, { item_id: null });
        return;
      }
      const settings = this.settings(project);
      try {
        const target = await this.target(project);
        if (option === SYNC_KEEP_DB) {
          const doc = this.dbDocument(project, settings.milestones);
          await this.commit(project, target, doc, null);
          this.save(projectId, { item_id: null });
          this.settle(projectId, canonical(doc), 'VibeMachine’s config was committed');
          return;
        }
        const file = await target.git.readFile!({ repo: target.repo, path: CONFIG_SYNC_PATH, branch: target.branch });
        const parsed = file ? parseProjectYaml(file.content, settings.milestones) : null;
        if (!file || !parsed?.ok) {
          this.save(projectId, {
            item_id: null,
            item_git: null,
            status: 'error',
            error: 'the file is gone or invalid now',
          });
          return;
        }
        const state = this.save(projectId, { item_id: null, item_git: null });
        try {
          this.apply(project, parsed.doc, { owner, actor: owner ? 'owner' : CONFIG_SYNC_ACTOR }, file.sha);
        } catch (err) {
          if (err instanceof HttpError) {
            this.refuseApply(project, state, canonical(parsed.doc), file.sha, target.branch, err);
            return;
          }
          throw err;
        }
        await this.afterApply(project, target, file.sha, settings.milestones);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.save(projectId, { status: 'error', error: message.slice(0, 1000) });
        this.deps.log?.(`config sync answer for ${project.name} failed: ${message}`);
      }
    });
  }

  // ── Triggers ───────────────────────────────────────────────────────────────────────────────────────────────────

  /** Bus events: DB edits of a syncing project, merges into its repos, answers to the sync's items. */
  onEvent(event: { type: string; project_id?: string | undefined; data?: unknown }): void {
    if (event.type === 'inbox.answered') {
      void this.onAnswered(event.data as InboxItem)?.catch((err: unknown) => this.deps.log?.(String(err)));
      return;
    }
    const row =
      event.type === 'activity' ? (event.data as { type?: string; project_id?: string | null; actor?: string }) : null;
    const type = row?.type ?? event.type;
    const projectId = row?.project_id ?? event.project_id;
    if (!projectId || typeof type !== 'string') return;
    if (type === 'run.merged') this.later(projectId, 2_000);
    else if (
      type === 'config.changed' ||
      type.startsWith('automation.') ||
      (type.startsWith('environment.') && !type.startsWith('environment.deploy')) ||
      type === 'milestone.created' ||
      type === 'milestone.updated' ||
      type === 'milestone.deleted'
    ) {
      this.later(projectId, 3_000);
    }
  }

  /** A sync of the project soon (debounced). */
  private later(projectId: string, ms: number): void {
    if (this.soon.has(projectId)) return;
    const project = this.repos.projects.get(projectId);
    if (!project || !this.settings(project).enabled) return;
    const handle = setTimeout(() => {
      this.soon.delete(projectId);
      void this.sync(projectId).catch((err: unknown) => this.deps.log?.(String(err)));
    }, ms);
    handle.unref?.();
    this.soon.set(projectId, handle);
  }

  /** Every syncing project, one after another (the poll for edits pushed to the file). */
  async syncAll(): Promise<void> {
    for (const project of this.repos.projects.list()) {
      if (project.internal || !this.settings(project).enabled) continue;
      await this.sync(project.id).catch((err: unknown) => this.deps.log?.(String(err)));
    }
  }

  /** Polls every `git.poll_minutes` (0 = only on events and on demand). */
  start(tickMs = 60_000): void {
    this.timer = setInterval(() => {
      let minutes = 5;
      try {
        minutes = resolveConfig({ global: (this.repos.config.get()?.data ?? {}) as ConfigOverrides }).config.git
          .poll_minutes;
      } catch {
        // keep the default
      }
      if (minutes <= 0 || Date.now() - this.lastPoll < minutes * 60_000) return;
      this.lastPoll = Date.now();
      void this.syncAll();
    }, tickMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    for (const h of this.soon.values()) clearTimeout(h);
    this.soon.clear();
  }
}

/** A sync problem shown in the status (not logged as a failure). */
class SyncError extends Error {}

/** RFC 7386 merge patch turning `from` into `to`. */
export function mergePatchBetween(from: Record<string, unknown>, to: Record<string, unknown>): JsonObject {
  const out: Record<string, unknown> = {};
  const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
  for (const key of Object.keys(from)) if (!Object.hasOwn(to, key)) out[key] = null;
  for (const [key, value] of Object.entries(to)) {
    const was = from[key];
    if (isObj(was) && isObj(value)) {
      const sub = mergePatchBetween(was, value);
      if (Object.keys(sub).length) out[key] = sub;
    } else if (canonical(was) !== canonical(value)) {
      out[key] = value;
    }
  }
  return out as JsonObject;
}

function parseBase(base: string): Doc {
  return JSON.parse(base) as Doc;
}

/** Sections and config paths that differ between two documents, for item texts. */
export function describeDiff(a: Doc, b: Doc, bName: string): string {
  const lines: string[] = [];
  const paths = changedConfigPaths(a.config, b.config);
  if (paths.length) lines.push(`- settings: ${paths.slice(0, 15).join(', ')}${paths.length > 15 ? ', …' : ''}`);
  const names = (list: { name: string }[]) => list.map((x) => x.name);
  for (const section of ['automations', 'environments'] as const) {
    if (canonical(a[section]) === canonical(b[section])) continue;
    const before = new Set(names(a[section]));
    const after = new Set(names(b[section]));
    const added = [...after].filter((n) => !before.has(n));
    const removed = [...before].filter((n) => !after.has(n));
    const parts = [
      added.length ? `added in the ${bName}: ${added.join(', ')}` : '',
      removed.length ? `removed in the ${bName}: ${removed.join(', ')}` : '',
    ].filter(Boolean);
    lines.push(`- ${section}: ${parts.length ? parts.join('; ') : 'changed'}`);
  }
  if (b.milestones && canonical(a.milestones) !== canonical(b.milestones)) lines.push('- milestones changed');
  return lines.length ? lines.join('\n') : '- (no differences in content)';
}
