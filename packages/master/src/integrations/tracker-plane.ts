/**
 * Plane (cloud or self-hosted) as an issue tracker (SPEC §17.13, task VM-847): the `plane` adapter of kind `tracker`,
 * the second {@link TrackerSource} after Jira (VM-846), read by the provider sync for the project's `issue_sync` repos
 * when its `issue_sources` role names it.
 *
 * Auth: `token` = a Plane API key (`X-API-Key`). URL: the API host (`https://api.plane.so` for Plane Cloud, the
 * instance's URL when self-hosted); `web_url` setting = where issues are opened in a browser (default: the URL, or
 * `https://app.plane.so` for Plane Cloud). REST API v1.
 * Settings:
 * - `workspace`: the workspace slug; `project`: the project identifier the issues come from (`SHOP`); `projects`:
 *   per-repo identifiers (`{ "app": "APP" }`).
 * - `state_map`: Plane state name → task status, used both ways. Unmapped states go by their group: backlog → backlog,
 *   unstarted → ready, started → in_progress, completed → done, cancelled → cancelled; a task status moves the issue to
 *   a state mapped to it, else to the first state of its group no entry maps elsewhere (Plane has no workflow:
 *   any state may follow any other).
 *
 * An issue is number `<sequence_id>` of scope `<IDENTIFIER>` (`SHOP-12` = 12 in SHOP). Descriptions and comments are
 * HTML, read as plain text; comments VibeMachine writes carry `external_source: vibemachine` and are read back as the
 * provider sync's own mark. Comment ids are UUIDs: a comment's number is its creation time (ms), which orders them.
 * Author trust: the API key's own user is the owner, a project member (role member or admin) a collaborator, everyone
 * else (guests, intake submitters) anyone. Plane's own priorities map to `priority:` labels; labels named `bug`,
 * `feature`, … give the task type as for git issues.
 */
import { createHash } from 'node:crypto';
import {
  TASK_STATUSES,
  type IntegrationAdapter,
  type IntegrationCapability,
  type IntegrationConfig,
  type IntegrationHealthOutcome,
  type IntegrationKind,
  type IntegrationOpDef,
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

const TIMEOUT_MS = 15_000;
const MAX_ISSUES = 1000;
const MAX_COMMENTS = 500;
const PAGE = 100;
/** `external_source` of the comments VibeMachine writes. */
export const PLANE_MARK_SOURCE = 'vibemachine';

const IDENTIFIER = /^[A-Z0-9]{1,12}$/;
const SLUG = /^[a-z0-9][a-z0-9_-]{0,47}$/;

type Group = 'backlog' | 'unstarted' | 'started' | 'completed' | 'cancelled';
const FROM_GROUP: Record<Group, TaskStatus> = {
  backlog: 'backlog',
  unstarted: 'ready',
  started: 'in_progress',
  completed: 'done',
  cancelled: 'cancelled',
};
const TO_GROUP: Partial<Record<TaskStatus, Group>> = {
  backlog: 'backlog',
  ready: 'unstarted',
  in_progress: 'started',
  review: 'started',
  verified: 'started',
  done: 'completed',
  cancelled: 'cancelled',
};
const PRIORITY_LABELS: Record<string, string> = {
  urgent: 'priority:urgent',
  high: 'priority:high',
  medium: 'priority:medium',
  low: 'priority:low',
};

export const PlaneSettings = z
  .object({
    workspace: z.string().regex(SLUG, 'a workspace slug (acme)').optional(),
    project: z.string().regex(IDENTIFIER, 'a project identifier (SHOP)').optional(),
    projects: z.record(z.string().min(1).max(100), z.string().regex(IDENTIFIER)).optional(),
    state_map: z.record(z.string().min(1).max(100), z.enum(TASK_STATUSES)).optional(),
    web_url: z.url({ protocol: /^https?$/ }).optional(),
  })
  .passthrough();
type Settings = z.infer<typeof PlaneSettings>;

export interface PlaneAdapterOptions {
  fetch?: FetchLike;
  timeoutMs?: number;
}

type Json = Record<string, unknown>;
type Answer = { status: number; body: unknown } | { error: string };
interface State {
  id: string;
  name: string;
  group: Group;
}
interface ProjectInfo {
  id: string;
  identifier: string;
  states: State[];
  labels: Map<string, string>;
  /** Members by user id: display name and role (20 admin, 15 member, 5 guest). */
  members: Map<string, { name: string; role: number }>;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const list = (v: unknown): Json[] => {
  const items = Array.isArray(v) ? v : Array.isArray(obj(v).results) ? (obj(v).results as unknown[]) : [];
  return items.map(obj);
};
const lower = (s: string) => s.trim().toLowerCase();

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", apos: "'", nbsp: ' ' };

/** Plain text of Plane's HTML (descriptions, comments): blocks and breaks as lines, tags dropped, entities decoded. */
export function htmlText(html: unknown): string {
  if (typeof html !== 'string') return '';
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<\/(p|h[1-6]|li|ul|ol|pre|blockquote|div)>/gi, '\n\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&(#\d+|#x[0-9a-f]+|\w+);/gi, (m, e: string) => {
      if (ENTITIES[e.toLowerCase()] !== undefined) return ENTITIES[e.toLowerCase()]!;
      if (e.startsWith('#x') || e.startsWith('#X')) return String.fromCodePoint(parseInt(e.slice(2), 16));
      if (e.startsWith('#')) return String.fromCodePoint(Number(e.slice(1)));
      return m;
    })
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** HTML of plain text: paragraphs at blank lines, `<br>` within, everything escaped. */
export function textHtml(text: string): string {
  const esc = (s: string) =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  return text
    .replace(/\r\n/g, '\n')
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => `<p>${p.split('\n').map(esc).join('<br>')}</p>`)
    .join('');
}

export class PlaneIntegrationAdapter implements IntegrationAdapter {
  readonly name = 'plane';
  readonly kinds: readonly IntegrationKind[] = ['tracker'];
  readonly authMethods = ['token'] as const;
  readonly capabilities = { dryRun: true };
  readonly needsUrl = true;
  readonly presets = [{ id: 'plane-cloud', label: 'Plane Cloud', url: 'https://api.plane.so' }];
  readonly settingsSchema = PlaneSettings;
  readonly settingsFields = [
    { key: 'workspace', label: 'Workspace', help: 'The workspace slug (in the Plane URL).', placeholder: 'acme' },
    {
      key: 'project',
      label: 'Project identifier',
      help: 'The project the synced repos take their issues from (per repo: the projects setting).',
      placeholder: 'SHOP',
    },
    {
      key: 'web_url',
      label: 'Web URL',
      help: 'Where issues open in a browser; empty = the URL (app.plane.so for Plane Cloud).',
      placeholder: 'https://app.plane.so',
    },
  ] as const;
  readonly facets = {
    tracker: (cfg: IntegrationConfig): TrackerSource => this.tracker(cfg),
  };
  readonly ops: readonly IntegrationOpDef[];
  /** Project, states, labels and members per integration and identifier, for one sync pass's worth of calls. */
  private readonly projects = new Map<string, { at: number; info: Promise<ProjectInfo> }>();
  private readonly myself = new Map<string, string | null>();
  /** Issue authors seen in listings: display name → user id (per integration and scope). */
  private readonly authors = new Map<string, string>();

  constructor(private readonly opts: PlaneAdapterOptions = {}) {
    this.ops = planeOps((cfg) => this.tracker(cfg));
  }

  private get timeoutMs(): number {
    return this.opts.timeoutMs ?? TIMEOUT_MS;
  }

  private base(cfg: IntegrationConfig): string {
    return (cfg.url ?? '').replace(/\/+$/, '');
  }

  private web(cfg: IntegrationConfig, settings: Settings): string {
    if (settings.web_url) return settings.web_url.replace(/\/+$/, '');
    const base = this.base(cfg);
    return base === 'https://api.plane.so' ? 'https://app.plane.so' : base;
  }

  private settings(cfg: IntegrationConfig): Settings {
    const parsed = PlaneSettings.safeParse(cfg.settings);
    return parsed.success ? parsed.data : {};
  }

  private workspace(cfg: IntegrationConfig, settings: Settings): string {
    if (!settings.workspace) throw new Error(`the Plane integration ${cfg.name} has no workspace (setting workspace)`);
    return settings.workspace;
  }

  private async call(
    cfg: IntegrationConfig,
    path: string,
    init: { method?: string; body?: object } = {},
  ): Promise<Answer> {
    try {
      const res = await (this.opts.fetch ?? fetch)(`${this.base(cfg)}${path}`, {
        method: init.method ?? 'GET',
        headers: {
          accept: 'application/json',
          ...(init.body ? { 'content-type': 'application/json' } : {}),
          ...(cfg.auth.secret ? { 'x-api-key': cfg.auth.secret } : {}),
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
      return { error: `Plane at ${this.base(cfg)} is unreachable (${fetchFailure(err, this.timeoutMs)})` };
    }
  }

  private async ok(cfg: IntegrationConfig, what: string, path: string, init?: { method?: string; body?: object }) {
    const a = await this.call(cfg, path, init);
    if ('error' in a) throw new Error(a.error);
    if (a.status >= 200 && a.status < 300) return a.body;
    const detail = str(obj(a.body).error) ?? str(obj(a.body).detail);
    throw new Error(`Plane answered ${a.status} for ${what}${detail ? `: ${detail.slice(0, 200)}` : ''}`);
  }

  /** Every page of a cursor-paginated list (`per_page`, `cursor`, `next_page_results`). */
  private async pages(cfg: IntegrationConfig, what: string, path: string, max: number): Promise<Json[]> {
    const out: Json[] = [];
    let cursor: string | null = null;
    while (out.length < max) {
      const sep = path.includes('?') ? '&' : '?';
      const page = await this.ok(cfg, what, `${path}${sep}per_page=${PAGE}${cursor ? `&cursor=${cursor}` : ''}`);
      out.push(...list(page));
      const o = obj(page);
      cursor = str(o.next_cursor);
      if (!Array.isArray(o.results) || o.next_page_results !== true || !cursor) break;
    }
    return out.slice(0, max);
  }

  private tracker(cfg: IntegrationConfig): TrackerSource {
    const settings = this.settings(cfg);
    return {
      name: cfg.name,
      scope: (repo) => settings.projects?.[repo.name] ?? settings.project ?? null,
      listIssues: (scope, o) => this.listIssues(cfg, settings, scope, o?.since),
      getIssue: (scope, n) => this.getIssue(cfg, settings, scope, n),
      listComments: (scope, n) => this.listComments(cfg, settings, scope, n),
      commentIssue: (scope, n, body, o) => this.commentIssue(cfg, settings, scope, n, body, o),
      issueAuthor: (scope, login) => this.issueAuthor(cfg, settings, scope, login),
      setTaskStatus: (scope, n, status) => this.setTaskStatus(cfg, settings, scope, n, status),
    };
  }

  /** The project with its states, labels and members (fetched once a minute at most). */
  private project(cfg: IntegrationConfig, settings: Settings, scope: string): Promise<ProjectInfo> {
    if (!IDENTIFIER.test(scope)) return Promise.reject(new Error(`${scope} is not a Plane project identifier`));
    const ws = this.workspace(cfg, settings);
    const key = `${cfg.id}\n${ws}\n${scope}`;
    const cached = this.projects.get(key);
    if (cached && Date.now() - cached.at < 60_000) return cached.info;
    const info = (async (): Promise<ProjectInfo> => {
      const all = await this.pages(cfg, 'the projects', `/api/v1/workspaces/${ws}/projects/`, 1000);
      const p = all.find((x) => str(x.identifier) === scope);
      const id = p ? str(p.id) : null;
      if (!id) throw new Error(`Plane workspace ${ws} has no project ${scope} (or the API key cannot see it)`);
      const at = `/api/v1/workspaces/${ws}/projects/${id}`;
      const [states, labels, members] = await Promise.all([
        this.pages(cfg, `the states of ${scope}`, `${at}/states/`, 500),
        this.pages(cfg, `the labels of ${scope}`, `${at}/labels/`, 1000),
        this.pages(cfg, `the members of ${scope}`, `${at}/members/`, 1000),
      ]);
      return {
        id,
        identifier: scope,
        states: states
          .map((s) => ({ id: str(s.id) ?? '', name: str(s.name) ?? '', group: str(s.group) as Group }))
          .filter((s) => s.id && FROM_GROUP[s.group]),
        labels: new Map(labels.map((l) => [str(l.id) ?? '', str(l.name) ?? ''])),
        members: new Map(
          members.map((m) => {
            const member = obj(m.member);
            const id = str(m.member_id) ?? str(member.id) ?? str(m.id) ?? '';
            const name = str(m.display_name) ?? str(member.display_name) ?? id;
            return [id, { name, role: typeof m.role === 'number' ? m.role : 15 }];
          }),
        ),
      };
    })();
    this.projects.set(key, { at: Date.now(), info });
    info.catch(() => this.projects.delete(key));
    return info;
  }

  private stateOf(settings: Settings, state: State | undefined): TaskStatus | null {
    if (!state) return null;
    const explicit = Object.entries(settings.state_map ?? {}).find(([n]) => lower(n) === lower(state.name))?.[1];
    return explicit ?? FROM_GROUP[state.group] ?? null;
  }

  private issue(cfg: IntegrationConfig, settings: Settings, p: ProjectInfo, raw: Json): ProviderIssue | null {
    const n = typeof raw.sequence_id === 'number' ? raw.sequence_id : Number(raw.sequence_id);
    if (!Number.isInteger(n) || n <= 0) return null;
    const stateId = str(raw.state) ?? str(obj(raw.state).id);
    const state = p.states.find((s) => s.id === stateId);
    const authorId = str(raw.created_by) ?? '';
    const author = p.members.get(authorId)?.name ?? authorId;
    if (author && authorId) this.authors.set(`${cfg.id}\n${p.identifier}\n${lower(author)}`, authorId);
    const labels = (Array.isArray(raw.labels) ? (raw.labels as unknown[]) : [])
      .map((l) => (typeof l === 'string' ? p.labels.get(l) : str(obj(l).name)))
      .filter((l): l is string => !!l);
    const priority = PRIORITY_LABELS[lower(str(raw.priority) ?? '')];
    const ws = this.workspace(cfg, settings);
    return {
      number: n,
      title: str(raw.name) ?? `${p.identifier}-${n}`,
      body: htmlText(raw.description_html),
      state: state && (state.group === 'completed' || state.group === 'cancelled') ? 'closed' : 'open',
      labels: [...labels, ...(priority ? [priority] : [])],
      url: `${this.web(cfg, settings)}/${ws}/browse/${p.identifier}-${n}/`,
      author,
      updatedAt: str(raw.updated_at) ?? '',
      taskStatus: this.stateOf(settings, state),
    };
  }

  async listIssues(
    cfg: IntegrationConfig,
    settings: Settings,
    scope: string,
    since?: string,
  ): Promise<ProviderIssue[]> {
    const p = await this.project(cfg, settings, scope);
    const ws = this.workspace(cfg, settings);
    const raw = await this.pages(
      cfg,
      `the issues of ${scope}`,
      `/api/v1/workspaces/${ws}/projects/${p.id}/issues/?order_by=-updated_at`,
      MAX_ISSUES,
    );
    const after = since ? Date.parse(since) : NaN;
    return raw
      .map((i) => this.issue(cfg, settings, p, i))
      .filter((i): i is ProviderIssue => !!i && (Number.isNaN(after) || Date.parse(i.updatedAt) >= after));
  }

  /** The raw issue by sequence number (its UUID is what the other endpoints take); null when it does not exist. */
  private async raw(cfg: IntegrationConfig, settings: Settings, scope: string, n: number): Promise<Json | null> {
    if (!Number.isInteger(n) || n <= 0) throw new Error(`${n} is not an issue number`);
    await this.project(cfg, settings, scope);
    const ws = this.workspace(cfg, settings);
    const a = await this.call(cfg, `/api/v1/workspaces/${ws}/issues/${scope}-${n}/`);
    if ('error' in a) throw new Error(a.error);
    if (a.status === 404) return null;
    if (a.status !== 200) throw new Error(`Plane answered ${a.status} for issue ${scope}-${n}`);
    return obj(a.body);
  }

  async getIssue(cfg: IntegrationConfig, settings: Settings, scope: string, n: number): Promise<ProviderIssue | null> {
    const raw = await this.raw(cfg, settings, scope, n);
    return raw ? this.issue(cfg, settings, await this.project(cfg, settings, scope), raw) : null;
  }

  private async issuePath(cfg: IntegrationConfig, settings: Settings, scope: string, n: number): Promise<string> {
    const raw = await this.raw(cfg, settings, scope, n);
    const id = raw ? str(raw.id) : null;
    if (!id) throw new Error(`Plane has no issue ${scope}-${n}`);
    const p = await this.project(cfg, settings, scope);
    return `/api/v1/workspaces/${this.workspace(cfg, settings)}/projects/${p.id}/issues/${id}`;
  }

  async listComments(cfg: IntegrationConfig, settings: Settings, scope: string, n: number): Promise<ProviderComment[]> {
    const path = await this.issuePath(cfg, settings, scope, n);
    const p = await this.project(cfg, settings, scope);
    const raw = await this.pages(cfg, `the comments of ${scope}-${n}`, `${path}/comments/`, MAX_COMMENTS);
    return raw
      .map((c): ProviderComment | null => {
        const created = str(c.created_at) ?? '';
        const id = Date.parse(created);
        if (Number.isNaN(id)) return null;
        const ours = c.external_source === PLANE_MARK_SOURCE;
        const body = htmlText(c.comment_html);
        const actor = str(c.actor) ?? str(c.created_by) ?? '';
        return {
          id,
          kind: 'comment',
          author: p.members.get(actor)?.name ?? actor,
          body: ours ? `${VIBEM_MARK}${body}` : body,
          path: null,
          state: null,
          url: `${this.web(cfg, settings)}/${this.workspace(cfg, settings)}/browse/${scope}-${n}/`,
          createdAt: created,
        };
      })
      .filter((c): c is ProviderComment => !!c)
      .sort((a, b) => a.id - b.id);
  }

  async commentIssue(
    cfg: IntegrationConfig,
    settings: Settings,
    scope: string,
    n: number,
    body: string,
    o?: { close?: boolean; status?: TaskStatus },
  ): Promise<void> {
    const path = await this.issuePath(cfg, settings, scope, n);
    const ours = body.startsWith(VIBEM_MARK);
    const text = ours ? body.slice(VIBEM_MARK.length) : body;
    await this.ok(cfg, `a comment on ${scope}-${n}`, `${path}/comments/`, {
      method: 'POST',
      body: {
        comment_html: textHtml(text),
        ...(ours
          ? {
              external_source: PLANE_MARK_SOURCE,
              external_id: `${scope}-${n}-${createHash('sha256').update(text).digest('hex').slice(0, 16)}`,
            }
          : {}),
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
    const p = await this.project(cfg, settings, scope);
    const explicit = (s: State) =>
      Object.entries(settings.state_map ?? {}).find(([name]) => lower(name) === lower(s.name))?.[1];
    const group = TO_GROUP[status];
    const exact = p.states.filter((s) => this.stateOf(settings, s) === status);
    const fallback = group ? p.states.filter((s) => s.group === group && !explicit(s)) : [];
    const targets = exact.length ? exact : fallback;
    if (!targets.length) return false;
    const raw = await this.raw(cfg, settings, scope, n);
    if (!raw) throw new Error(`Plane has no issue ${scope}-${n}`);
    const current = str(raw.state) ?? str(obj(raw.state).id);
    if (targets.some((s) => s.id === current)) return true;
    await this.ok(
      cfg,
      `the state of ${scope}-${n}`,
      `/api/v1/workspaces/${this.workspace(cfg, settings)}/projects/${p.id}/issues/${str(raw.id)}/`,
      { method: 'PATCH', body: { state: targets[0]!.id } },
    );
    return true;
  }

  private async ownUser(cfg: IntegrationConfig): Promise<string | null> {
    const k = `${cfg.id}\n${(cfg.auth.secret ?? '').length}`;
    if (this.myself.has(k)) return this.myself.get(k)!;
    const me = await this.call(cfg, '/api/v1/users/me/');
    const id = !('error' in me) && me.status === 200 ? str(obj(me.body).id) : null;
    if (id) this.myself.set(k, id);
    return id;
  }

  async issueAuthor(
    cfg: IntegrationConfig,
    settings: Settings,
    scope: string,
    login: string,
  ): Promise<IssueAuthorInfo> {
    const id = this.authors.get(`${cfg.id}\n${scope}\n${lower(login)}`);
    if (!id) return { trust: null, merged_prs: null };
    if (id === (await this.ownUser(cfg))) return { trust: 'owner', merged_prs: null };
    const member = (await this.project(cfg, settings, scope)).members.get(id);
    return { trust: member && member.role >= 15 ? 'collaborator' : null, merged_prs: null };
  }

  // ── test, detect, health ─────────────────────────────────────────────────────

  private async probe(
    cfg: IntegrationConfig,
  ): Promise<
    | { ok: true; identity: string | null; caps: IntegrationCapability[] }
    | { ok: false; reachable: boolean; revoked: boolean; error: string }
  > {
    if (!cfg.auth.secret) {
      return { ok: false, reachable: true, revoked: false, error: `the Plane integration ${cfg.name} has no API key` };
    }
    const me = await this.call(cfg, '/api/v1/users/me/');
    if ('error' in me) return { ok: false, reachable: false, revoked: false, error: me.error };
    if (me.status === 401 || me.status === 403) {
      return { ok: false, reachable: true, revoked: true, error: `Plane refused the API key (${me.status})` };
    }
    if (me.status !== 200 || !str(obj(me.body).id)) {
      return { ok: false, reachable: true, revoked: false, error: `the URL answered ${me.status}: not a Plane API` };
    }
    const identity = str(obj(me.body).display_name) ?? str(obj(me.body).email);
    const settings = this.settings(cfg);
    const caps: IntegrationCapability[] = [];
    const scope = settings.project ?? Object.values(settings.projects ?? {})[0];
    if (!settings.workspace || !scope) {
      caps.push({ name: 'issues.read', ok: false, missing_scopes: [], detail: 'set the workspace and the project' });
    } else {
      let detail = `issues of ${scope} in ${settings.workspace}`;
      let ok = true;
      try {
        await this.project(cfg, settings, scope);
      } catch (err) {
        ok = false;
        detail = err instanceof Error ? err.message : String(err);
      }
      caps.push(
        { name: 'issues.read', ok, missing_scopes: [], detail },
        { name: 'issues.write', ok, missing_scopes: [], detail: 'status sync: sets the issue state' },
        { name: 'comments', ok, missing_scopes: [], detail: 'task keys and results as comments' },
      );
    }
    caps.push(
      { name: 'labels', ok: false, missing_scopes: [], detail: 'not used: labels are read, never written' },
      { name: 'webhooks', ok: false, missing_scopes: [], detail: 'not used: the issues are polled' },
    );
    return { ok: true, identity, caps };
  }

  async test(cfg: IntegrationConfig): Promise<IntegrationTestOutcome> {
    const r = await this.probe(cfg);
    if (!r.ok) return { ok: false, reachable: r.reachable, capabilities: [], error: r.error };
    return { ok: true, reachable: true, version: null, identity: r.identity, capabilities: r.caps, error: null };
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

/** The issue ops of the Plane tracker (`vibem issue …` through the `issue_sources` role), as Jira's. */
export function planeOps(tracker: (cfg: IntegrationConfig) => TrackerSource): IntegrationOpDef[] {
  const repoArg = {
    name: 'repo',
    type: 'string' as const,
    required: false,
    description: "the project's repo whose Plane project to use (default: the integration's project)",
  };
  const numberArg = {
    name: 'number',
    type: 'integer' as const,
    required: true,
    description: 'issue number (12 of SHOP-12)',
  };
  const scope = (cfg: IntegrationConfig, args: Readonly<Record<string, unknown>>): string => {
    const s = tracker(cfg).scope({ name: typeof args.repo === 'string' ? args.repo : '', remote: '' });
    if (!s) throw new Error(`the Plane integration ${cfg.name} has no project (setting project)`);
    return s;
  };
  return [
    {
      name: 'issue.list',
      kind: 'tracker',
      summary: 'Issues of the Plane project (newest activity first)',
      write: false,
      target: 'none',
      args: [repoArg, { name: 'since', type: 'string', required: false, description: 'ISO time: changed since' }],
      run: (cfg, args) =>
        tracker(cfg).listIssues(scope(cfg, args), typeof args.since === 'string' ? { since: args.since } : {}),
    },
    {
      name: 'issue.get',
      kind: 'tracker',
      summary: 'One issue: title, state, labels, description',
      write: false,
      target: 'none',
      args: [repoArg, numberArg],
      run: async (cfg, args) => (await tracker(cfg).getIssue(scope(cfg, args), args.number as number)) ?? null,
    },
    {
      name: 'issue.comments',
      kind: 'tracker',
      summary: 'Comments of an issue',
      write: false,
      target: 'none',
      args: [repoArg, numberArg],
      run: (cfg, args) => tracker(cfg).listComments(scope(cfg, args), args.number as number),
    },
    {
      name: 'issue.comment',
      kind: 'tracker',
      summary: 'Comment on an issue',
      write: true,
      target: 'none',
      args: [repoArg, numberArg, { name: 'body', type: 'string', required: true, description: 'plain text' }],
      run: async (cfg, args) => {
        await tracker(cfg).commentIssue(scope(cfg, args), args.number as number, String(args.body));
        return { ok: true };
      },
    },
  ];
}
