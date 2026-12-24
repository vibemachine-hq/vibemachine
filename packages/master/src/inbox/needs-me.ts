/**
 * The 'Needs me' queue (task VM-1752, `GET /needs-me`): every open owner action of every project in one list — the
 * inbox items that wait for the owner and the pending chat requests the owner answers — with what each blocks, the
 * recommended answer and whether *Accept all recommended* takes it. Read-only: answers go through the inbox and chat
 * request routes as before (accept-all = `POST /inbox/bulk` `accept_recommended`).
 */
import {
  chatRequestNeedsMe,
  loginTitle,
  type ChatRequestLoginSpec,
  compareNeedsMe,
  inboxAccept,
  inboxNeedsMe,
  inboxRecommended,
  type ChatRequest,
  type InboxItem,
  type NeedsMeBlock,
  type NeedsMeItem,
  type NeedsMeList,
  type Project,
  type Run,
} from '@vibem/shared';
import { TERMINAL_RUN_STATUSES } from '../auth/tokens.js';
import type { Repositories } from '../db/index.js';
import { inboxContext } from './context.js';

export interface NeedsMeDeps {
  repos: Pick<Repositories, 'projects' | 'tasks' | 'inbox' | 'runs' | 'nodes'>;
  /** Open inbox items of every project (the inbox service's list for the owner). */
  openInbox: () => InboxItem[];
  /** Pending chat requests the owner answers, with their sessions; absent = none (a master without chat requests). */
  pendingRequests?: () => { req: ChatRequest; run: Run }[];
  now?: () => number;
}

const ENDED_TASK = new Set(['done', 'cancelled']);

/** "Controller chat", "Chat", "dev run". */
export function runLabel(mode: Run['mode']): string {
  if (mode === 'controller') return 'Controller chat';
  if (mode === 'chat') return 'Chat';
  return `${mode} run`;
}

function runBlock(run: Run): NeedsMeBlock {
  const session = run.mode === 'controller' || run.mode === 'chat';
  return {
    type: session ? 'session' : 'run',
    id: run.id,
    label: runLabel(run.mode),
    status: run.status,
    mode: run.mode,
  };
}

export function needsMe(deps: NeedsMeDeps): NeedsMeList {
  const now = deps.now?.() ?? Date.now();
  const { repos } = deps;
  const projects = new Map<string, NeedsMeItem['project']>();
  const projectOf = (id: string | null): NeedsMeItem['project'] => {
    if (!id) return null;
    if (!projects.has(id)) {
      const p = repos.projects.get(id) as Project | undefined;
      projects.set(id, p ? { id: p.id, slug: p.slug, name: p.name, internal: p.internal === true } : null);
    }
    return projects.get(id) ?? null;
  };
  const liveRun = (id: string | null): Run | null => {
    if (!id) return null;
    const run = repos.runs.get(id) as Run | undefined;
    return run && !TERMINAL_RUN_STATUSES.has(run.status) ? run : null;
  };

  const items: NeedsMeItem[] = [];
  const context = inboxContext(repos, null);
  for (const raw of deps.openInbox()) {
    if (!inboxNeedsMe(raw, now)) continue;
    const item = context(raw);
    const project = projectOf(item.project_id);
    const blocks: NeedsMeBlock[] = [];
    for (const t of item.tasks ?? []) {
      if (ENDED_TASK.has(t.status)) continue;
      blocks.push({ type: 'task', id: t.id, label: `${t.key} ${t.title}`, status: t.status, mode: null });
    }
    const run = liveRun(item.run_id);
    if (run) blocks.push(runBlock(run));
    if (item.node_id) {
      const node = repos.nodes.get(item.node_id) as { name: string } | undefined;
      blocks.push({
        type: 'node',
        id: item.node_id,
        label: `node ${node?.name ?? item.node_id}`,
        status: null,
        mode: null,
      });
    }
    // A blocking item with nothing named holds up its project's work (health: placement, secrets, a limit).
    if (!blocks.length && project && (item.blocking || item.type === 'health' || item.type === 'limit')) {
      blocks.push({ type: 'project', id: project.id, label: `work of ${project.name}`, status: null, mode: null });
    }
    const { accept, skip } = inboxAccept(item);
    items.push({
      source: 'inbox',
      id: item.id,
      project,
      kind: item.type,
      title: item.title,
      urgency: item.urgency,
      blocking: item.blocking || (run !== null && run.mode !== 'controller' && run.mode !== 'chat'),
      created_at: item.created_at,
      blocks,
      recommended: inboxRecommended(item),
      accept,
      accept_skip: skip,
      inbox: item,
    });
  }

  for (const { req, run } of deps.pendingRequests?.() ?? []) {
    if (!chatRequestNeedsMe(req)) continue;
    const title = typeof req.spec['title'] === 'string' && req.spec['title'] ? req.spec['title'] : titleOf(req);
    items.push({
      source: 'chat_request',
      id: req.id,
      project: projectOf(req.project_id),
      kind: `chat:${req.kind}`,
      title,
      urgency: 'normal',
      blocking: false,
      created_at: req.created_at,
      blocks: [runBlock(run)],
      recommended: null,
      accept: false,
      accept_skip: 'chat requests are answered in their window',
      request: req,
    });
  }

  items.sort(compareNeedsMe);
  return { items, count: items.length, acceptable: items.filter((i) => i.accept).length };
}

/** A fallback title for requests whose spec has none. */
function titleOf(req: ChatRequest): string {
  const spec = req.spec;
  if (req.kind === 'secret' && typeof spec['name'] === 'string') return `Secret ${spec['name']}`;
  if (req.kind === 'login') return loginTitle(spec as ChatRequestLoginSpec);
  return `${req.kind.replace(/_/g, ' ')} request`;
}
