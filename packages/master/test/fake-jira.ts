/**
 * A scripted Jira Cloud site (task VM-846) as a {@link FetchLike}: the REST API v3 answers the `jira` adapter uses, as
 * Atlassian documents them, over a small in-memory project with the default software workflow (To Do, Selected for
 * Development, In Progress, In Review, Done, Won't Do; every status reachable from every other, like a simplified Jira workflow). Used by the
 * tracker contract (to generate its synthetic fixtures) and the status-sync tests. Unknown calls answer a loud 599.
 */
import type { FetchLike } from '../src/git/fetch.js';

export interface FakeJiraIssue {
  key: string;
  summary: string;
  description: string;
  status: string;
  type: string;
  priority: string;
  labels: string[];
  reporter: { accountId: string; displayName: string; accountType: string };
  /** Who filed it, when that is not the reporter. */
  creator?: FakeJiraIssue['reporter'];
  updated: string;
  comments: { id: string; author: string; text: string; created: string; ours: boolean }[];
}

export const JIRA_STATUSES: Record<string, { id: string; category: 'new' | 'indeterminate' | 'done' }> = {
  'To Do': { id: '10000', category: 'new' },
  'Selected for Development': { id: '10004', category: 'new' },
  'In Progress': { id: '3', category: 'indeterminate' },
  'In Review': { id: '10001', category: 'indeterminate' },
  Done: { id: '10002', category: 'done' },
  "Won't Do": { id: '10003', category: 'done' },
};
const CATEGORY_IDS = { new: 2, indeterminate: 4, done: 3 } as const;

export const JIRA_ME = {
  accountId: '5b10a2844c20165700ede21g',
  displayName: 'VibeMachine bot',
  accountType: 'atlassian',
};
export const JIRA_DEV = { accountId: '5b10ac8d82e05b22cc7d4ef5', displayName: 'Alice Dev', accountType: 'atlassian' };
export const JIRA_CUSTOMER = { accountId: 'qm:1a2b3c:customer-7', displayName: 'Drive By', accountType: 'customer' };
export const JIRA_GUEST = { accountId: '70121:guest-0042', displayName: 'Gus Guest', accountType: 'atlassian' };

const adf = (text: string) => ({
  type: 'doc',
  version: 1,
  content: text
    ? text.split('\n\n').map((p) => ({
        type: 'paragraph',
        content: p.split('\n').flatMap((l, i) => [...(i ? [{ type: 'hardBreak' }] : []), { type: 'text', text: l }]),
      }))
    : [],
});
const plain = (doc: unknown): string => {
  const o = doc as { content?: { content?: { type: string; text?: string }[] }[] };
  return (o.content ?? [])
    .map((p) => (p.content ?? []).map((n) => (n.type === 'hardBreak' ? '\n' : (n.text ?? ''))).join(''))
    .join('\n\n');
};

export class FakeJira {
  readonly issues = new Map<string, FakeJiraIssue>();
  /** Accounts that may edit the project's issues. */
  readonly editors = new Set<string>([JIRA_ME.accountId, JIRA_DEV.accountId]);
  /** Every write: `POST <path>` with its JSON body. */
  readonly writes: { path: string; body: unknown }[] = [];
  private clock = Date.parse('2026-12-08T06:00:00Z');
  private commentId = 10_100;

  constructor(
    readonly base = 'https://example.atlassian.net',
    readonly project = 'SHOP',
  ) {}

  private tick(): string {
    this.clock += 60_000;
    return new Date(this.clock).toISOString().replace('Z', '+0000');
  }

  add(n: number, fields: Partial<Omit<FakeJiraIssue, 'key'>> & { summary: string }): FakeJiraIssue {
    const issue: FakeJiraIssue = {
      key: `${this.project}-${n}`,
      description: '',
      status: 'To Do',
      type: 'Story',
      priority: 'Medium',
      labels: [],
      reporter: JIRA_DEV,
      comments: [],
      ...fields,
      updated: this.tick(),
    };
    this.issues.set(issue.key, issue);
    return issue;
  }

  comment(key: string, author: string, text: string): void {
    const issue = this.issues.get(key)!;
    issue.comments.push({ id: String(++this.commentId), author, text, created: this.tick(), ours: false });
    issue.updated = this.tick();
  }

  move(key: string, status: string): void {
    const issue = this.issues.get(key)!;
    issue.status = status;
    issue.updated = this.tick();
  }

  private status(name: string) {
    const s = JIRA_STATUSES[name]!;
    return {
      name,
      id: s.id,
      statusCategory: { id: CATEGORY_IDS[s.category], key: s.category, name: s.category },
    };
  }

  private json(issue: FakeJiraIssue) {
    return {
      id: String(10_000 + Number(issue.key.split('-')[1])),
      key: issue.key,
      self: `${this.base}/rest/api/3/issue/${issue.key}`,
      fields: {
        summary: issue.summary,
        description: issue.description ? adf(issue.description) : null,
        status: this.status(issue.status),
        labels: issue.labels,
        issuetype: { name: issue.type },
        priority: { name: issue.priority },
        reporter: issue.reporter,
        creator: issue.creator ?? issue.reporter,
        updated: issue.updated,
      },
    };
  }

  readonly fetch: FetchLike = (url, init) => {
    const method = (init.method ?? 'GET').toUpperCase();
    const u = new URL(url);
    const path = u.pathname;
    const body = typeof init.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    const reply = (status: number, json?: unknown) =>
      Promise.resolve(
        json === undefined
          ? new Response(null, { status })
          : Response.json(json, { status, headers: { 'content-type': 'application/json;charset=UTF-8' } }),
      );
    if (!url.startsWith(this.base)) return reply(599, { errorMessages: [`not this site: ${url}`] });
    const auth = (init.headers as Record<string, string> | undefined)?.authorization;
    if (path === '/rest/api/3/serverInfo') {
      return reply(200, { baseUrl: this.base, version: '1001.0.0-SNAPSHOT', deploymentType: 'Cloud' });
    }
    if (!auth) return reply(401, { errorMessages: ['You are not authenticated.'] });
    if (method !== 'GET') this.writes.push({ path: `${method} ${path}`, body });
    if (method === 'GET' && path === '/rest/api/3/myself') return reply(200, { ...JIRA_ME, active: true });
    if (method === 'GET' && path === '/rest/api/3/mypermissions') {
      const p = (key: string) => ({ key, havePermission: true });
      return reply(200, {
        permissions: Object.fromEntries(
          ['BROWSE_PROJECTS', 'ADD_COMMENTS', 'TRANSITION_ISSUES', 'EDIT_ISSUES'].map((k) => [k, p(k)]),
        ),
      });
    }
    if (method === 'GET' && path === '/rest/api/3/user/permission/search') {
      const id = u.searchParams.get('accountId') ?? '';
      return reply(200, this.editors.has(id) ? [{ accountId: id, accountType: 'atlassian', active: true }] : []);
    }
    if (method === 'GET' && path === '/rest/api/3/search/jql') {
      const jql = u.searchParams.get('jql') ?? '';
      if (!jql.startsWith(`project = "${this.project}"`)) return reply(400, { errorMessages: ['unexpected JQL'] });
      const all = [...this.issues.values()].sort((a, b) => b.updated.localeCompare(a.updated));
      return reply(200, { issues: all.map((i) => this.json(i)), isLast: true });
    }
    const m = /^\/rest\/api\/3\/issue\/([A-Z][A-Z0-9_]*-\d+)(\/comment|\/transitions)?$/.exec(path);
    const issue = m ? this.issues.get(m[1]!) : undefined;
    if (m && !issue)
      return reply(404, { errorMessages: ['Issue does not exist or you do not have permission to see it.'] });
    if (issue && !m![2] && method === 'GET') return reply(200, this.json(issue));
    if (issue && m![2] === '/comment' && method === 'GET') {
      return reply(200, {
        startAt: 0,
        maxResults: 100,
        total: issue.comments.length,
        comments: issue.comments.map((c) => ({
          id: c.id,
          author: { displayName: c.author },
          body: adf(c.text),
          created: c.created,
          properties: c.ours ? [{ key: 'vibemachine', value: { by: 'vibemachine' } }] : [],
        })),
      });
    }
    if (issue && m![2] === '/comment' && method === 'POST') {
      const id = String(++this.commentId);
      const ours =
        Array.isArray(body?.properties) && (body.properties as { key: string }[]).some((p) => p.key === 'vibemachine');
      issue.comments.push({ id, author: JIRA_ME.displayName, text: plain(body?.body), created: this.tick(), ours });
      return reply(201, { id, body: body?.body });
    }
    if (issue && m![2] === '/transitions' && method === 'GET') {
      return reply(200, {
        transitions: Object.keys(JIRA_STATUSES)
          .filter((s) => s !== issue.status)
          .map((s) => ({ id: `${JIRA_STATUSES[s]!.id}1`, name: s, to: this.status(s) })),
      });
    }
    if (issue && m![2] === '/transitions' && method === 'POST') {
      const id = (body?.transition as { id?: string } | undefined)?.id;
      const to = Object.keys(JIRA_STATUSES).find((s) => `${JIRA_STATUSES[s]!.id}1` === id && s !== issue.status);
      if (!to) return reply(400, { errorMessages: ['Transition id is not valid for this issue.'] });
      this.move(issue.key, to);
      return reply(204);
    }
    return reply(599, { errorMessages: [`not scripted: ${method} ${path}`] });
  };
}
