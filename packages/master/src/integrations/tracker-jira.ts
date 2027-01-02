/**
 * Jira Cloud as an issue tracker (SPEC §17.13, task VM-846): the `jira` adapter of kind `tracker`. A project names it
 * in its `issue_sources` role; its repos with issue sync then take their issues from a Jira project instead of the
 * repo host, through the same provider sync and intake rules (VM-843) as git issues.
 *
 * Auth: `basic` (Atlassian account email as `auth.username`, an API token as `auth.secret`; Jira Cloud) or `token`
 * (a bearer token: an OAuth access token, or a Data Center personal access token). REST API v3.
 * Settings:
 * - `project`: the Jira project key the issues come from (`SHOP`); `projects`: per-repo keys (`{ "app": "APP" }`).
 * - `jql`: an extra filter (`issuetype != Epic`), ANDed with the project.
 * - `status_map`: Jira status name → task status, used both ways. Unmapped statuses go by their category: To Do
 *   (`new`) → backlog, In Progress (`indeterminate`) → in_progress, Done (`done`) → done; a task status no entry maps
 *   to moves the issue to the first transition into the matching category.
 * - `issue_types`: Jira issue type → task type (default Bug → bug, Spike → research, everything else feature).
 *
 * An issue is number `<n>` of scope `<KEY>` (`SHOP-12` = 12 in SHOP). Descriptions and comments are Atlassian
 * Document Format, turned into plain text; comments VibeMachine writes carry the comment property `vibemachine`, read
 * back as the provider sync's own mark. Author trust: the integration's own account is the owner, someone who may edit
 * the project's issues a collaborator, everyone else (and service desk customers) anyone. The reporter can be set to
 * someone else, the creator cannot: an issue has the weaker trust of the two.
 */
import {
  TASK_STATUSES,
  TASK_TYPES,
  type IntegrationAdapter,
  type IntegrationCapability,
  type IntegrationConfig,
  type IntegrationHealthOutcome,
  type IntegrationKind,
  type IntegrationOpDef,
  type IntegrationOpTarget,
  type IntegrationTestOutcome,
  type IssueAuthorInfo,
  type ProviderComment,
  type ProviderIssue,
  type TaskStatus,
  type TrackerSource,
} from '@vibem/shared';
import { z } from 'zod';
import { fetchFailure, type FetchLike } from '../git/fetch.js';
import { VIBEM_MARK } from '../runs/merge.js';
import { OwnAccounts } from './own-account.js';
import { TRACKER_KEY_MAX, trackerScope } from './tracker-scope.js';

const TIMEOUT_MS = 15_000;
/** At most this many issues per listing (pages of 100). */
const MAX_ISSUES = 1000;
const MAX_COMMENTS = 500;
const FIELDS = 'summary,description,status,labels,issuetype,priority,reporter,creator,updated';
/** Comment property of the comments VibeMachine writes. */
export const JIRA_MARK_PROPERTY = 'vibemachine';

const PROJECT_KEY = /^[A-Z][A-Z0-9_]{0,49}$/;

type Category = 'new' | 'indeterminate' | 'done';
/** Unmapped statuses by category, and the category a task status moves an issue into. */
const FROM_CATEGORY: Record<Category, TaskStatus> = { new: 'backlog', indeterminate: 'in_progress', done: 'done' };
const TO_CATEGORY: Partial<Record<TaskStatus, Category>> = {
  backlog: 'new',
  ready: 'new',
  in_progress: 'indeterminate',
  review: 'indeterminate',
  verified: 'indeterminate',
  done: 'done',
  cancelled: 'done',
};
const DEFAULT_TYPES: Record<string, (typeof TASK_TYPES)[number]> = { bug: 'bug', spike: 'research' };
const PRIORITY_LABELS: Record<string, string> = {
  highest: 'priority:urgent',
  blocker: 'priority:urgent',
  critical: 'priority:urgent',
  high: 'priority:high',
  major: 'priority:high',
  medium: 'priority:medium',
  low: 'priority:low',
  lowest: 'priority:low',
  minor: 'priority:low',
  trivial: 'priority:low',
};

export const JiraSettings = z
  .object({
    project: z.string().regex(PROJECT_KEY, 'a Jira project key (SHOP)').optional(),
    projects: z.record(z.string().min(1).max(TRACKER_KEY_MAX), z.string().regex(PROJECT_KEY)).optional(),
    jql: z.string().max(1000).optional(),
    status_map: z.record(z.string().min(1).max(100), z.enum(TASK_STATUSES)).optional(),
    issue_types: z.record(z.string().min(1).max(100), z.enum(TASK_TYPES)).optional(),
  })
  .passthrough();
type Settings = z.infer<typeof JiraSettings>;

export interface JiraAdapterOptions {
  fetch?: FetchLike;
  timeoutMs?: number;
}

type Json = Record<string, unknown>;
type Answer = { status: number; body: unknown } | { error: string };

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const lower = (s: string) => s.trim().toLowerCase();

// ── Atlassian Document Format ────────────────────────────────────────────────

/** Plain text of an ADF document (or a plain string, as Data Center answers). */
export function adfText(node: unknown): string {
  if (typeof node === 'string') return node;
  const out: string[] = [];
  const walk = (n: unknown, prefix: string): void => {
    const o = obj(n);
    const kids = Array.isArray(o.content) ? (o.content as unknown[]) : [];
    const attrs = obj(o.attrs);
    switch (o.type) {
      case 'text':
        out.push(typeof o.text === 'string' ? o.text : '');
        return;
      case 'hardBreak':
        out.push(`\n${prefix}`);
        return;
      case 'mention':
      case 'emoji':
        out.push(str(attrs.text) ?? '');
        return;
      case 'inlineCard':
      case 'blockCard':
        out.push(str(attrs.url) ?? '');
        return;
      case 'codeBlock':
        out.push('```\n');
        kids.forEach((k) => walk(k, ''));
        out.push('\n```\n\n');
        return;
      case 'listItem':
        out.push(`${prefix}- `);
        kids.forEach((k) => walk(k, `${prefix}  `));
        return;
      case 'bulletList':
      case 'orderedList':
        kids.forEach((k) => walk(k, prefix));
        out.push('\n');
        return;
      case 'paragraph':
      case 'heading':
      case 'blockquote':
        kids.forEach((k) => walk(k, prefix));
        out.push('\n\n');
        return;
      default:
        kids.forEach((k) => walk(k, prefix));
    }
  };
  walk(node, '');
  return out
    .join('')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** An ADF document of plain text: paragraphs at blank lines, line breaks within. */
export function textAdf(text: string): Json {
  const paragraphs = text
    .replace(/\r\n/g, '\n')
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
  return {
    type: 'doc',
    version: 1,
    content: paragraphs.map((p) => ({
      type: 'paragraph',
      content: p
        .split('\n')
        .flatMap((line, i) => [...(i ? [{ type: 'hardBreak' }] : []), ...(line ? [{ type: 'text', text: line }] : [])]),
    })),
  };
}

// ── the adapter ──────────────────────────────────────────────────────────────

export class JiraIntegrationAdapter implements IntegrationAdapter {
  readonly name = 'jira';
  readonly kinds: readonly IntegrationKind[] = ['tracker'];
  readonly authMethods = ['basic', 'token'] as const;
  readonly capabilities = { dryRun: true };
  readonly needsUrl = true;
  readonly presets = [{ id: 'jira-cloud', label: 'Jira Cloud', url: 'https://your-site.atlassian.net' }];
  readonly settingsSchema = JiraSettings;
  readonly settingsFields = [
    {
      key: 'project',
      label: 'Project key',
      help: 'The Jira project the synced repos take their issues from (per repo: the projects setting).',
      placeholder: 'SHOP',
    },
    {
      key: 'jql',
      label: 'Extra JQL',
      help: 'Narrows the issues further, ANDed with the project (empty = every issue of the project).',
      placeholder: 'issuetype != Epic',
    },
  ] as const;
  readonly facets = {
    tracker: (cfg: IntegrationConfig): TrackerSource => this.tracker(cfg),
  };
  readonly ops: readonly IntegrationOpDef[];
  /** Account types of the reporters and creators read so far (per integration and account id). */
  private readonly accountTypes = new Map<string, string | null>();
  /** The integration's own account id (per integration and credential). */
  private readonly myself = new OwnAccounts();

  constructor(private readonly opts: JiraAdapterOptions = {}) {
    this.ops = jiraOps((cfg) => this.tracker(cfg));
  }

  private get timeoutMs(): number {
    return this.opts.timeoutMs ?? TIMEOUT_MS;
  }

  private base(cfg: IntegrationConfig): string {
    return (cfg.url ?? '').replace(/\/+$/, '');
  }

  private settings(cfg: IntegrationConfig): Settings {
    const parsed = JiraSettings.safeParse(cfg.settings);
    return parsed.success ? parsed.data : {};
  }

  private authHeader(cfg: IntegrationConfig): string | null {
    const secret = cfg.auth.secret;
    if (!secret) return null;
    if (cfg.auth.method === 'basic') {
      return `Basic ${Buffer.from(`${cfg.auth.username ?? ''}:${secret}`).toString('base64')}`;
    }
    return `Bearer ${secret}`;
  }

  private async call(
    cfg: IntegrationConfig,
    path: string,
    init: { method?: string; body?: object } = {},
  ): Promise<Answer> {
    const auth = this.authHeader(cfg);
    try {
      const res = await (this.opts.fetch ?? fetch)(`${this.base(cfg)}${path}`, {
        method: init.method ?? 'GET',
        headers: {
          accept: 'application/json',
          ...(init.body ? { 'content-type': 'application/json' } : {}),
          ...(auth ? { authorization: auth } : {}),
        },
        ...(init.body ? { body: JSON.stringify(init.body) } : {}),
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const text = await res.text();
      let body: unknown;
      try {
        body = text ? JSON.parse(text) : undefined;
      } catch {
        body = undefined;
      }
      return { status: res.status, body };
    } catch (err) {
      return { error: `Jira at ${this.base(cfg)} is unreachable (${fetchFailure(err, this.timeoutMs)})` };
    }
  }

  /** The answer's body on a 2xx, else a readable error (Jira's own messages, never request data). */
  private async ok(cfg: IntegrationConfig, what: string, path: string, init?: { method?: string; body?: object }) {
    const a = await this.call(cfg, path, init);
    if ('error' in a) throw new Error(a.error);
    if (a.status >= 200 && a.status < 300) return a.body;
    throw new Error(`Jira answered ${a.status} for ${what}${jiraErrors(a.body)}`);
  }

  private tracker(cfg: IntegrationConfig): TrackerSource {
    const settings = this.settings(cfg);
    return {
      name: cfg.name,
      scope: (repo) => trackerScope(settings, repo),
      listIssues: (scope, o) => this.listIssues(cfg, settings, scope, o?.since),
      getIssue: (scope, n) => this.getIssue(cfg, settings, scope, n),
      listComments: (scope, n) => this.listComments(cfg, scope, n),
      commentIssue: (scope, n, body, o) => this.commentIssue(cfg, settings, scope, n, body, o),
      issueAuthor: (scope, accountId) => this.issueAuthor(cfg, scope, accountId),
      setTaskStatus: (scope, n, status) => this.setTaskStatus(cfg, settings, scope, n, status),
    };
  }

  private key(scope: string, n: number): string {
    if (!PROJECT_KEY.test(scope)) throw new Error(`${scope} is not a Jira project key`);
    if (!Number.isInteger(n) || n <= 0) throw new Error(`${n} is not an issue number`);
    return `${scope}-${n}`;
  }

  private issue(cfg: IntegrationConfig, settings: Settings, scope: string, raw: unknown): ProviderIssue | null {
    const o = obj(raw);
    const key = str(o.key);
    const m = key ? /^([A-Z][A-Z0-9_]*)-(\d+)$/.exec(key) : null;
    // Moved to another project: no longer this scope's issue.
    if (!m || m[1] !== scope) return null;
    const f = obj(o.fields);
    const status = obj(f.status);
    const category = str(obj(status.statusCategory).key) as Category | null;
    const reporter = obj(f.reporter);
    const author = str(reporter.displayName) ?? str(reporter.accountId) ?? '';
    const accountId = str(reporter.accountId);
    const creator = obj(f.creator);
    for (const who of [reporter, creator]) {
      const id = str(who.accountId);
      if (id) this.accountTypes.set(`${cfg.id}\n${id}`, str(who.accountType));
    }
    const type = str(obj(f.issuetype).name);
    const types = settings.issue_types ?? DEFAULT_TYPES;
    const taskType = type
      ? (Object.entries(types).find(([name]) => lower(name) === lower(type))?.[1] ??
        (settings.issue_types ? undefined : 'feature'))
      : undefined;
    const priority = str(obj(f.priority).name);
    const labels = [
      ...(Array.isArray(f.labels) ? (f.labels as unknown[]).filter((l): l is string => typeof l === 'string') : []),
      ...(taskType ? [`type:${taskType}`] : []),
      ...(priority && PRIORITY_LABELS[lower(priority)] ? [PRIORITY_LABELS[lower(priority)]!] : []),
    ];
    return {
      number: Number(m[2]),
      title: str(f.summary) ?? key!,
      body: f.description == null ? '' : adfText(f.description),
      state: category === 'done' ? 'closed' : 'open',
      labels,
      url: `${this.base(cfg)}/browse/${key}`,
      author,
      authorId: accountId,
      creatorId: str(creator.accountId),
      updatedAt: str(f.updated) ?? '',
      taskStatus: mapStatus(settings, status),
    };
  }

  async listIssues(
    cfg: IntegrationConfig,
    settings: Settings,
    scope: string,
    since?: string,
  ): Promise<ProviderIssue[]> {
    this.key(scope, 1);
    const clauses = [`project = "${scope}"`];
    if (settings.jql?.trim()) clauses.push(`(${settings.jql.trim()})`);
    if (since) {
      const d = new Date(since);
      if (!Number.isNaN(d.getTime())) clauses.push(`updated >= "${jqlTime(d)}"`);
    }
    const jql = `${clauses.join(' AND ')} ORDER BY updated DESC`;
    const out: ProviderIssue[] = [];
    let token: string | null = null;
    while (out.length < MAX_ISSUES) {
      const q = new URLSearchParams({ jql, fields: FIELDS, maxResults: '100' });
      if (token) q.set('nextPageToken', token);
      const page = obj(await this.ok(cfg, `the issues of ${scope}`, `/rest/api/3/search/jql?${q}`));
      const issues = Array.isArray(page.issues) ? (page.issues as unknown[]) : [];
      for (const raw of issues) {
        const issue = this.issue(cfg, settings, scope, raw);
        if (issue) out.push(issue);
      }
      token = str(page.nextPageToken);
      if (!token || page.isLast === true || !issues.length) break;
    }
    return out.slice(0, MAX_ISSUES);
  }

  async getIssue(cfg: IntegrationConfig, settings: Settings, scope: string, n: number): Promise<ProviderIssue | null> {
    const key = this.key(scope, n);
    const a = await this.call(cfg, `/rest/api/3/issue/${key}?fields=${FIELDS}`);
    if ('error' in a) throw new Error(a.error);
    if (a.status === 404) return null;
    if (a.status !== 200) throw new Error(`Jira answered ${a.status} for issue ${key}${jiraErrors(a.body)}`);
    return this.issue(cfg, settings, scope, a.body);
  }

  async listComments(cfg: IntegrationConfig, scope: string, n: number): Promise<ProviderComment[]> {
    const key = this.key(scope, n);
    const out: ProviderComment[] = [];
    for (let start = 0; start < MAX_COMMENTS; start += 100) {
      const q = new URLSearchParams({
        startAt: String(start),
        maxResults: '100',
        orderBy: 'created',
        expand: 'properties',
      });
      const page = obj(await this.ok(cfg, `the comments of ${key}`, `/rest/api/3/issue/${key}/comment?${q}`));
      const comments = Array.isArray(page.comments) ? (page.comments as unknown[]) : [];
      for (const raw of comments) {
        const c = obj(raw);
        const id = Number(c.id);
        if (!Number.isFinite(id)) continue;
        const ours =
          Array.isArray(c.properties) && (c.properties as unknown[]).some((p) => obj(p).key === JIRA_MARK_PROPERTY);
        const body = c.body == null ? '' : adfText(c.body);
        out.push({
          id,
          kind: 'comment',
          author: str(obj(c.author).displayName) ?? '',
          body: ours ? `${VIBEM_MARK}${body}` : body,
          path: null,
          state: null,
          url: `${this.base(cfg)}/browse/${key}?focusedCommentId=${id}`,
          createdAt: str(c.created) ?? '',
        });
      }
      const total = typeof page.total === 'number' ? page.total : 0;
      if (!comments.length || start + comments.length >= total) break;
    }
    return out;
  }

  async commentIssue(
    cfg: IntegrationConfig,
    settings: Settings,
    scope: string,
    n: number,
    body: string,
    o?: { close?: boolean; status?: TaskStatus },
  ): Promise<void> {
    const key = this.key(scope, n);
    const ours = body.startsWith(VIBEM_MARK);
    const text = ours ? body.slice(VIBEM_MARK.length) : body;
    await this.ok(cfg, `a comment on ${key}`, `/rest/api/3/issue/${key}/comment`, {
      method: 'POST',
      body: {
        body: textAdf(text),
        ...(ours ? { properties: [{ key: JIRA_MARK_PROPERTY, value: { by: 'vibemachine' } }] } : {}),
      },
    });
    if (o?.close) await this.setTaskStatus(cfg, settings, scope, n, o.status ?? 'done');
  }

  async setTaskStatus(
    cfg: IntegrationConfig,
    settings: Settings,
    scope: string,
    n: number,
    status: TaskStatus,
  ): Promise<boolean> {
    const key = this.key(scope, n);
    const category = TO_CATEGORY[status] ?? null;
    // Some status maps to it exactly (the mapping, or a category's default): only those count as there.
    const exact =
      Object.values(settings.status_map ?? {}).includes(status) || Object.values(FROM_CATEGORY).includes(status);
    if (!exact && !category) return false;
    const there = (st: Json) =>
      mapStatus(settings, st) === status ||
      (!exact && !explicitStatus(settings, st) && str(obj(st.statusCategory).key) === category);
    const current = obj(
      obj(obj(await this.ok(cfg, `issue ${key}`, `/rest/api/3/issue/${key}?fields=status`)).fields).status,
    );
    if (there(current)) return true;
    const list = obj(await this.ok(cfg, `the transitions of ${key}`, `/rest/api/3/issue/${key}/transitions`));
    const transitions = (Array.isArray(list.transitions) ? (list.transitions as unknown[]) : []).map(obj);
    const pick =
      transitions.find((t) => mapStatus(settings, obj(t.to)) === status) ?? transitions.find((t) => there(obj(t.to)));
    if (!pick || !str(pick.id)) return false;
    await this.ok(cfg, `the transition of ${key}`, `/rest/api/3/issue/${key}/transitions`, {
      method: 'POST',
      body: { transition: { id: str(pick.id) } },
    });
    return true;
  }

  private ownAccount(cfg: IntegrationConfig): Promise<string | null> {
    return this.myself.of(cfg, async () => {
      const me = await this.call(cfg, '/rest/api/3/myself');
      return !('error' in me) && me.status === 200 ? str(obj(me.body).accountId) : null;
    });
  }

  /** Trust of a reporter or creator by account id (`ProviderIssue.authorId`). */
  async issueAuthor(cfg: IntegrationConfig, scope: string, accountId: string): Promise<IssueAuthorInfo> {
    const none: IssueAuthorInfo = { trust: null, merged_prs: null };
    const type = this.accountTypes.get(`${cfg.id}\n${accountId}`);
    // Service desk customers and apps have no standing on the project.
    if (type === undefined || (type && type !== 'atlassian')) return none;
    if (accountId === (await this.ownAccount(cfg))) return { trust: 'owner', merged_prs: null };
    const q = new URLSearchParams({
      projectKey: scope,
      permissions: 'EDIT_ISSUES',
      accountId,
      maxResults: '1',
    });
    const users = await this.ok(cfg, 'a permission check', `/rest/api/3/user/permission/search?${q}`);
    const editor = Array.isArray(users) && users.some((u) => obj(u).accountId === accountId);
    return { trust: editor ? 'collaborator' : null, merged_prs: null };
  }

  // ── test, detect, health ─────────────────────────────────────────────────────

  private async probe(
    cfg: IntegrationConfig,
  ): Promise<
    | { ok: true; version: string | null; identity: string | null; caps: IntegrationCapability[] }
    | { ok: false; reachable: boolean; revoked: boolean; error: string }
  > {
    const info = await this.call(cfg, '/rest/api/3/serverInfo');
    if ('error' in info) return { ok: false, reachable: false, revoked: false, error: info.error };
    const version = str(obj(info.body).version);
    if (info.status !== 200 && info.status !== 401 && info.status !== 403) {
      return { ok: false, reachable: true, revoked: false, error: `the URL answered ${info.status}: not a Jira site` };
    }
    if (!this.authHeader(cfg)) {
      return {
        ok: false,
        reachable: true,
        revoked: false,
        error: `the Jira integration ${cfg.name} has no credential`,
      };
    }
    const me = await this.call(cfg, '/rest/api/3/myself');
    if ('error' in me) return { ok: false, reachable: false, revoked: false, error: me.error };
    if (me.status === 401 || me.status === 403) {
      return {
        ok: false,
        reachable: true,
        revoked: true,
        error: `Jira refused the credential (${me.status}): wrong email or API token, revoked or expired`,
      };
    }
    if (me.status !== 200) {
      return { ok: false, reachable: true, revoked: false, error: `Jira answered ${me.status} for the account` };
    }
    const identity = str(obj(me.body).displayName) ?? str(obj(me.body).accountId);
    const settings = this.settings(cfg);
    const keys = [
      ...new Set([settings.project, ...Object.values(settings.projects ?? {})].filter((k): k is string => !!k)),
    ];
    const caps: IntegrationCapability[] = [];
    if (!keys.length) {
      caps.push({ name: 'issues.read', ok: false, missing_scopes: [], detail: 'no project key set (setting project)' });
    } else {
      const q = new URLSearchParams({
        projectKey: keys[0]!,
        permissions: 'BROWSE_PROJECTS,ADD_COMMENTS,TRANSITION_ISSUES,EDIT_ISSUES',
      });
      const perms = await this.call(cfg, `/rest/api/3/mypermissions?${q}`);
      const has = (p: string) =>
        !('error' in perms) && perms.status === 200 && obj(obj(obj(perms.body).permissions)[p]).havePermission === true;
      const where = keys.join(', ');
      caps.push(
        {
          name: 'issues.read',
          ok: has('BROWSE_PROJECTS'),
          missing_scopes: has('BROWSE_PROJECTS') ? [] : ['BROWSE_PROJECTS'],
          detail: `issues of ${where}`,
        },
        {
          name: 'issues.write',
          ok: has('TRANSITION_ISSUES'),
          missing_scopes: has('TRANSITION_ISSUES') ? [] : ['TRANSITION_ISSUES'],
          detail: 'status sync: moves issues along their workflow',
        },
        {
          name: 'comments',
          ok: has('ADD_COMMENTS'),
          missing_scopes: has('ADD_COMMENTS') ? [] : ['ADD_COMMENTS'],
          detail: 'task keys and results as comments',
        },
      );
    }
    caps.push(
      { name: 'labels', ok: false, missing_scopes: [], detail: 'not used: labels are read, never written' },
      { name: 'webhooks', ok: false, missing_scopes: [], detail: 'not used: the issues are polled' },
    );
    return { ok: true, version, identity, caps };
  }

  async test(cfg: IntegrationConfig): Promise<IntegrationTestOutcome> {
    const r = await this.probe(cfg);
    if (!r.ok) return { ok: false, reachable: r.reachable, capabilities: [], error: r.error };
    return { ok: true, reachable: true, version: r.version, identity: r.identity, capabilities: r.caps, error: null };
  }

  async detect(cfg: IntegrationConfig): Promise<readonly IntegrationCapability[]> {
    const r = await this.probe(cfg);
    if (!r.ok) {
      if (!r.reachable) throw new Error(r.error);
      return [];
    }
    return r.caps;
  }

  async health(cfg: IntegrationConfig): Promise<IntegrationHealthOutcome> {
    const r = await this.probe(cfg);
    if (r.ok) return { ok: true };
    return { ok: false, error: r.error, ...(r.revoked ? { revoked: true } : {}) };
  }
}

/** The task status a Jira status maps to explicitly (`status_map`, by name); undefined = none. */
function explicitStatus(settings: Settings, status: Json): TaskStatus | undefined {
  const name = lower(str(status.name) ?? '');
  return Object.entries(settings.status_map ?? {}).find(([n]) => lower(n) === name)?.[1];
}

/** The task status of a Jira status: the mapping, else its category's default; null = neither. */
function mapStatus(settings: Settings, status: Json): TaskStatus | null {
  const category = str(obj(status.statusCategory).key) as Category | null;
  return explicitStatus(settings, status) ?? (category ? (FROM_CATEGORY[category] ?? null) : null);
}

/** `yyyy/MM/dd HH:mm` in UTC (JQL date literal; Jira reads it in the account's zone, so a few hours early at most). */
function jqlTime(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  // A day early covers any account time zone; the sync dedups by issue anyway.
  const t = new Date(d.getTime() - 24 * 3600_000);
  return `${t.getUTCFullYear()}/${p(t.getUTCMonth() + 1)}/${p(t.getUTCDate())} ${p(t.getUTCHours())}:${p(t.getUTCMinutes())}`;
}

/** Jira's own error texts (`errorMessages`, `errors`), shortened. */
function jiraErrors(body: unknown): string {
  const o = obj(body);
  const messages = [
    ...(Array.isArray(o.errorMessages) ? (o.errorMessages as unknown[]) : []),
    ...Object.values(obj(o.errors)),
  ].filter((m): m is string => typeof m === 'string');
  return messages.length ? `: ${messages.join('; ').replace(/\s+/g, ' ').slice(0, 200)}` : '';
}

/**
 * The issue ops of a tracker (§17.44.6; `vibem issue …` through the `issue_sources` role): the scope is the repo's
 * Jira project (`repo`, as the integration's `projects` setting maps it) or the integration's project.
 */
export function jiraOps(tracker: (cfg: IntegrationConfig) => TrackerSource): IntegrationOpDef[] {
  const repoArg = {
    name: 'repo',
    type: 'string' as const,
    required: false,
    description: "the project's repo whose Jira project to use (default: the project's own repo)",
  };
  const numberArg = {
    name: 'number',
    type: 'integer' as const,
    required: true,
    description: 'issue number (12 of SHOP-12)',
  };
  // The master looked it up for the caller's own repo; `args.repo` is only a name the caller gave (VM-2272).
  const scope = (cfg: IntegrationConfig, target: IntegrationOpTarget): string => {
    if (!target.scope) throw new Error(`the Jira integration ${cfg.name} has no project key (setting project)`);
    return target.scope;
  };
  return [
    {
      name: 'issue.list',
      kind: 'tracker',
      summary: 'Issues of the Jira project (newest activity first)',
      write: false,
      target: 'none',
      args: [repoArg, { name: 'since', type: 'string', required: false, description: 'ISO time: changed since' }],
      run: (cfg, args, target) =>
        tracker(cfg).listIssues(scope(cfg, target), typeof args.since === 'string' ? { since: args.since } : {}),
    },
    {
      name: 'issue.get',
      kind: 'tracker',
      summary: 'One issue: title, status, labels, description',
      write: false,
      target: 'none',
      args: [repoArg, numberArg],
      run: async (cfg, args, target) =>
        (await tracker(cfg).getIssue(scope(cfg, target), args.number as number)) ?? null,
    },
    {
      name: 'issue.comments',
      kind: 'tracker',
      summary: 'Comments of an issue',
      write: false,
      target: 'none',
      args: [repoArg, numberArg],
      run: (cfg, args, target) => tracker(cfg).listComments(scope(cfg, target), args.number as number),
    },
    {
      name: 'issue.comment',
      kind: 'tracker',
      summary: 'Comment on an issue',
      write: true,
      target: 'none',
      args: [repoArg, numberArg, { name: 'body', type: 'string', required: true, description: 'plain text' }],
      run: async (cfg, args, target) => {
        await tracker(cfg).commentIssue(scope(cfg, target), args.number as number, String(args.body));
        return { ok: true };
      },
    },
  ];
}
