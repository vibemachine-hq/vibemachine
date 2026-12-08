/**
 * A scripted Plane instance (task VM-847) as a {@link FetchLike}: the REST API v1 answers the `plane` adapter uses, as
 * Plane documents them (cursor pages `{results, next_cursor, next_page_results}`, `X-API-Key`), over one workspace with
 * one project and Plane's default states (Backlog, Todo, In Progress, Done, Cancelled) plus "In Review". Used by the
 * tracker contract (to generate its synthetic fixtures) and the status-sync tests. Unknown calls answer a loud 599.
 */
import type { FetchLike } from '../src/git/fetch.js';

export const PLANE_STATES = [
  { id: 'a1b2c3d4-0000-4000-8000-000000000001', name: 'Backlog', group: 'backlog' },
  { id: 'a1b2c3d4-0000-4000-8000-000000000002', name: 'Todo', group: 'unstarted' },
  { id: 'a1b2c3d4-0000-4000-8000-000000000003', name: 'In Progress', group: 'started' },
  { id: 'a1b2c3d4-0000-4000-8000-000000000004', name: 'In Review', group: 'started' },
  { id: 'a1b2c3d4-0000-4000-8000-000000000005', name: 'Done', group: 'completed' },
  { id: 'a1b2c3d4-0000-4000-8000-000000000006', name: 'Cancelled', group: 'cancelled' },
] as const;
const LABELS = [
  { id: 'b0000000-0000-4000-8000-00000000000b', name: 'bug' },
  { id: 'b0000000-0000-4000-8000-00000000000c', name: 'checkout' },
];
export const PLANE_ME = { id: 'c0000000-0000-4000-8000-000000000001', display_name: 'vibem-bot' };
export const PLANE_DEV = { id: 'c0000000-0000-4000-8000-000000000002', display_name: 'alice' };
export const PLANE_GUEST = { id: 'c0000000-0000-4000-8000-000000000003', display_name: 'gus-guest' };
const MEMBERS = [
  { member: PLANE_ME, role: 20 },
  { member: PLANE_DEV, role: 15 },
  { member: PLANE_GUEST, role: 5 },
];

export interface FakePlaneIssue {
  id: string;
  sequence_id: number;
  name: string;
  description_html: string;
  state: string;
  priority: string;
  labels: string[];
  created_by: string;
  updated_at: string;
  comments: { id: string; comment_html: string; actor: string; created_at: string; external_source: string | null }[];
}

export class FakePlane {
  readonly issues = new Map<number, FakePlaneIssue>();
  readonly projectId = 'd0000000-0000-4000-8000-0000000000aa';
  private clock = Date.parse('2026-12-08T06:00:00Z');
  private n = 0;

  constructor(
    readonly base = 'https://plane.example.com',
    readonly workspace = 'acme',
    readonly identifier = 'SHOP',
  ) {}

  private tick(): string {
    this.clock += 60_000;
    return new Date(this.clock).toISOString();
  }

  stateId(name: string): string {
    return PLANE_STATES.find((s) => s.name === name)!.id;
  }

  stateName(issue: number): string {
    const id = this.issues.get(issue)!.state;
    return PLANE_STATES.find((s) => s.id === id)!.name;
  }

  add(
    seq: number,
    f: { name: string; html?: string; state?: string; priority?: string; labels?: string[]; by?: { id: string } },
  ): FakePlaneIssue {
    const issue: FakePlaneIssue = {
      id: `e0000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
      sequence_id: seq,
      name: f.name,
      description_html: f.html ?? '',
      state: this.stateId(f.state ?? 'Backlog'),
      priority: f.priority ?? 'none',
      labels: (f.labels ?? []).map((l) => LABELS.find((x) => x.name === l)!.id),
      created_by: (f.by ?? PLANE_DEV).id,
      updated_at: this.tick(),
      comments: [],
    };
    this.issues.set(seq, issue);
    return issue;
  }

  comment(seq: number, by: { id: string }, html: string): void {
    const issue = this.issues.get(seq)!;
    issue.comments.push({
      id: `f0000000-0000-4000-8000-${String(++this.n).padStart(12, '0')}`,
      comment_html: html,
      actor: by.id,
      created_at: this.tick(),
      external_source: null,
    });
  }

  move(seq: number, state: string): void {
    const issue = this.issues.get(seq)!;
    issue.state = this.stateId(state);
    issue.updated_at = this.tick();
  }

  readonly fetch: FetchLike = (url, init) => {
    const method = (init.method ?? 'GET').toUpperCase();
    const u = new URL(url);
    const path = u.pathname;
    const body = typeof init.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    const reply = (status: number, json?: unknown) =>
      Promise.resolve(json === undefined ? new Response(null, { status }) : Response.json(json, { status }));
    const page = (results: unknown[]) =>
      reply(200, {
        results,
        next_cursor: `${results.length}:1:0`,
        next_page_results: false,
        total_count: results.length,
      });
    if (!url.startsWith(this.base)) return reply(599, { error: `not this instance: ${url}` });
    if (!(init.headers as Record<string, string> | undefined)?.['x-api-key']) {
      return reply(401, { detail: 'Authentication credentials were not provided.' });
    }
    const ws = `/api/v1/workspaces/${this.workspace}`;
    const proj = `${ws}/projects/${this.projectId}`;
    if (method === 'GET' && path === '/api/v1/users/me/') return reply(200, { ...PLANE_ME, email: 'bot@example.com' });
    if (method === 'GET' && path === `${ws}/projects/`) {
      return page([{ id: this.projectId, identifier: this.identifier, name: 'Shop' }]);
    }
    if (method === 'GET' && path === `${proj}/states/`) return page([...PLANE_STATES]);
    if (method === 'GET' && path === `${proj}/labels/`) return page(LABELS);
    if (method === 'GET' && path === `${proj}/members/`) return reply(200, MEMBERS);
    if (method === 'GET' && path === `${proj}/issues/`) {
      const all = [...this.issues.values()].sort((a, b) => b.updated_at.localeCompare(a.updated_at));
      return page(all.map(({ comments: _c, ...i }) => ({ ...i, project: this.projectId })));
    }
    const bySeq = new RegExp(`^${ws}/issues/${this.identifier}-(\\d+)/$`).exec(path);
    if (method === 'GET' && bySeq) {
      const issue = this.issues.get(Number(bySeq[1]));
      if (!issue) return reply(404, { error: 'Issue not found' });
      const { comments: _c, ...rest } = issue;
      return reply(200, { ...rest, project: this.projectId });
    }
    const m = new RegExp(`^${proj}/issues/([0-9a-f-]+)/(comments/)?$`).exec(path);
    const issue = m ? [...this.issues.values()].find((i) => i.id === m[1]) : undefined;
    if (m && !issue) return reply(404, { error: 'Issue not found' });
    if (issue && !m![2] && method === 'PATCH') {
      if (typeof body?.state === 'string') {
        if (!PLANE_STATES.some((s) => s.id === body.state)) return reply(400, { error: 'invalid state' });
        issue.state = body.state;
        issue.updated_at = this.tick();
      }
      return reply(200, { id: issue.id, state: issue.state });
    }
    if (issue && m![2] && method === 'GET') return page(issue.comments);
    if (issue && m![2] && method === 'POST') {
      const c = {
        id: `f0000000-0000-4000-8000-${String(++this.n).padStart(12, '0')}`,
        comment_html: String(body?.comment_html ?? ''),
        actor: PLANE_ME.id,
        created_at: this.tick(),
        external_source: typeof body?.external_source === 'string' ? body.external_source : null,
      };
      issue.comments.push(c);
      return reply(201, c);
    }
    return reply(599, { error: `not scripted: ${method} ${path}` });
  };
}
