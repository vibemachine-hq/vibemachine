/**
 * The resume block of a lost session (task VM-1771). When the provider no longer has a controller's or chat's
 * conversation (VM-252: `No conversation found`) or a sleeping session cannot wake where it slept (VM-959), the master
 * replays the owner's message into a fresh session. That session started without any of the old one's context, so the
 * owner's message landed in a blank conversation. The block puts the old session's context in front of the replayed
 * message — no model call, all from the database and the transcript tail:
 * - its last summary (one the session wrote itself, `vibem summary`),
 * - the last owner and assistant messages (the transcript tail: each turn's answer),
 * - its chat requests still waiting for the owner,
 * - the follow-ups it set that have not fired: its `follow_up` chat requests (VM-1002) and the follow-up tasks it filed
 *   (`vibem followup`, VM-887).
 */
import {
  followUpTitle,
  type ChatRequest,
  type ChatRequestFollowUpSpec,
  type Followup,
  type Run,
  type TranscriptEntry,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { runSummaryText } from './summary.js';

export interface ResumeBlockDeps {
  repos: Pick<Repositories, 'events' | 'runs' | 'projects'> &
    Partial<Pick<Repositories, 'memory' | 'chatRequests' | 'followups' | 'tasks'>>;
  /** The last transcript entries of a run (oldest first). */
  transcriptTail?: (runId: string, entries: number) => TranscriptEntry[];
}

/** First line of the block: the agent and the tests recognise a resumed session by it. */
export const RESUME_BLOCK_HEAD = '[VibeMachine] Resumed after a lost session.';
/** Messages (owner and assistant together) the block quotes, newest last. */
export const RESUME_MESSAGES = 10;
/** Characters per quoted message and of the quoted summary. */
const MESSAGE_MAX = 800;
const SUMMARY_MAX = 3000;
/** Transcript entries read for the assistant's answers. */
const TAIL_ENTRIES = 600;
/** Requests and follow-ups listed. */
const ITEMS_MAX = 15;

interface Said {
  at: string;
  who: 'owner' | 'you';
  text: string;
}

/**
 * The block for the fresh session that continues `run`: `cause` says why the old one could not go on (one clause:
 * "the provider lost its conversation"); `pending` is the message replayed after the block (left out of the quoted
 * messages, it follows anyway).
 */
export function resumeBlock(deps: ResumeBlockDeps, run: Run, cause: string, pending = ''): string {
  const kind = run.mode === 'controller' ? 'controller session' : 'chat session';
  const lines: string[] = [
    RESUME_BLOCK_HEAD,
    `The previous ${kind} (run ${run.id}) could not be resumed: ${cause}. You continue it in this new session. ` +
      'Below is what that session knew (built by VibeMachine from its record, not by a model); continue the ' +
      'conversation where it left off — do not start over or greet the owner — and check anything you are unsure ' +
      'of (`vibem run show`, `vibem inbox mine`, `vibem task ls`) before you act on it.',
  ];
  const section = (title: string, items: string[]) => {
    if (items.length) lines.push('', `### ${title}`, ...items);
  };
  const summary = ownSummary(deps, run);
  section('Its last summary', summary ? [summary] : []);
  section(
    'Last messages (oldest first)',
    lastMessages(deps, run, pending).map((m) => `- ${m.who === 'owner' ? 'Owner' : 'You'}: ${quote(m.text)}`),
  );
  const pending_ = deps.repos.chatRequests?.listByRun(run.id, ['pending']) ?? [];
  section(
    'Its chat requests still waiting for the owner (their answers come to this session)',
    openRequests(pending_.filter((r) => r.kind !== 'follow_up')),
  );
  section('Follow-ups it set (not fired yet)', [
    ...chatFollowUps(pending_.filter((r) => r.kind === 'follow_up')),
    ...openFollowups(deps, run),
  ]);
  if (lines.length === 2) lines.push('', 'Nothing of it was recorded beyond this note: ask the owner what you need.');
  lines.push('', "The owner's message, which the previous session never answered, follows.");
  return lines.join('\n');
}

/** The session's own summary (`vibem summary`); a summary VibeMachine generated says less than the messages do. */
function ownSummary(deps: ResumeBlockDeps, run: Run): string | null {
  let text: string | null;
  try {
    text = runSummaryText(deps.repos, run);
  } catch {
    return null;
  }
  if (!text?.trim() || /^_?(?:Controller (?:refresh|session)|Workshop chat)[^\n]*(?:VibeMachine)/.test(text.trim())) {
    return null;
  }
  const t = text.trim();
  return t.length > SUMMARY_MAX ? `${t.slice(0, SUMMARY_MAX - 1)}…` : t;
}

/** The owner's messages (`run.input`) and the session's answers (each turn's result), merged by time. */
function lastMessages(deps: ResumeBlockDeps, run: Run, pending: string): Said[] {
  const owner: Said[] = deps.repos.events
    .list({ run_id: run.id, types: ['run.input'], limit: 200 })
    .filter((e) => e.type === 'run.input')
    .map((e) => ({ at: e.ts, who: 'owner' as const, text: str((e.data as { text?: unknown }).text) }))
    .filter((m) => m.text.trim() !== '')
    .sort((a, b) => a.at.localeCompare(b.at));
  // The replayed message follows the block anyway: the owner's last messages it holds are not quoted twice.
  while (owner.length && owner.at(-1)!.text.trim() && pending.includes(owner.at(-1)!.text.trim())) owner.pop();
  const answers: Said[] = [];
  let texts: string[] = [];
  let last = '';
  for (const entry of deps.transcriptTail?.(run.id, TAIL_ENTRIES) ?? []) {
    last = entry.at;
    for (const ev of entry.events) {
      if (ev.kind === 'text' && typeof ev.text === 'string') texts.push(ev.text);
      if (ev.kind !== 'result') continue;
      // The result's summary (Claude), else the turn's own text (Codex reports no result text).
      const answer = typeof ev.summary === 'string' && ev.summary.trim() ? ev.summary : texts.join('\n');
      if (answer.trim() && ev.ok !== false) answers.push({ at: entry.at, who: 'you', text: answer.trim() });
      texts = [];
    }
  }
  // A turn cut off before its result still said something.
  if (texts.join('').trim()) answers.push({ at: last, who: 'you', text: `${texts.join('\n').trim()} (cut off)` });
  const all = [...owner, ...answers].sort((a, b) => a.at.localeCompare(b.at));
  return all.slice(-RESUME_MESSAGES);
}

function openRequests(list: readonly ChatRequest[]): string[] {
  return list.slice(0, ITEMS_MAX).map((r) => {
    const title = str((r.spec as { title?: unknown }).title) || r.kind;
    return `- ${r.kind} request ${r.id}: ${oneLine(title, 200)} (asked ${r.created_at})`;
  });
}

/** `follow_up` chat requests (VM-1002): the condition and what the session meant to do then. */
function chatFollowUps(list: readonly ChatRequest[]): string[] {
  return list.slice(0, ITEMS_MAX).map((r) => {
    const spec = r.spec as Partial<ChatRequestFollowUpSpec>;
    let title: string;
    try {
      title = spec.when ? followUpTitle(spec as ChatRequestFollowUpSpec) : str(spec.title) || 'Follow-up';
    } catch {
      title = str(spec.title) || 'Follow-up';
    }
    const then = str(spec.instruction);
    return `- ${oneLine(title, 200)} (follow-up ${r.id})${then ? ` — then: ${oneLine(then, 300)}` : ''}`;
  });
}

/** Waiting follow-ups the session set: as `run:<id>`, or a controller's own actor since the session started. */
function openFollowups(deps: ResumeBlockDeps, run: Run): string[] {
  const followups = deps.repos.followups;
  if (!followups) return [];
  const project = deps.repos.projects.get(run.project_id);
  const own = run.mode === 'controller' && project ? controllerActor(project) : null;
  const since = run.started_at ?? run.created_at;
  const mine = (f: Followup) =>
    f.created_by === `run:${run.id}` || (own !== null && f.created_by === own && f.created_at >= since);
  return followups
    .list({ project_id: run.project_id, status: 'waiting' })
    .filter(mine)
    .slice(0, ITEMS_MAX)
    .map((f) => {
      const task = deps.repos.tasks?.get(f.task_id);
      const what = task ? `${task.key} ${oneLine(task.title, 160)}` : f.task_id;
      return `- when ${f.when} (for ${f.for}): ${what}`;
    });
}

const controllerActor = (p: { id: string; internal?: boolean | null }) =>
  p.internal ? 'controller:global' : `controller:${p.id}`;

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function oneLine(text: string, max: number): string {
  const s = text.trim().replace(/\s+/g, ' ');
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** A message quoted as one list item: its lines indented, a long one cut at the end. */
function quote(text: string): string {
  const t = text.trim();
  const cut = t.length > MESSAGE_MAX ? `${t.slice(0, MESSAGE_MAX - 1)}…` : t;
  return cut.replace(/\n/g, '\n  ');
}
