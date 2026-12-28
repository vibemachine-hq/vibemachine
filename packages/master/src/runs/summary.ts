/**
 * Run summaries and handoff enforcement (SPEC §16, task 54). A run ends with `vibem summary "<text>"` (stored on the
 * run for dev, test, merge, research and design runs, VM-1925; memory `run_summary` tagged `run:<id>` for controller
 * sessions and chats) and a handoff on every task it leaves unfinished. When it does not, the master
 * fills the gaps after the run from the transcript tail — no model call: the final result text or the last assistant
 * messages, plus outcome, commits and tasks — so every run that started has a summary and no task loses its context.
 */
import {
  JOBS_STOPPED_NOTE,
  LEFTOVERS_STOPPED_NOTE,
  type InboxItem,
  type Memory,
  type Project,
  type Run,
  type Task,
  type TranscriptEntry,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import { HttpError } from '../errors.js';
import type { MemoryService } from '../memory/service.js';
import type { TaskActor, TaskService } from '../tasks/service.js';
import { NO_BROWSER_PREFIX, uiReason } from '../tasks/browser-gate.js';
import { activeHolders, claimIds } from '../tasks/claims.js';
import { testContinuation, type TestContinuation } from './test-continuation.js';

const SYSTEM: TaskActor = { kind: 'controller', actor: 'system' };
/** Characters of agent output a generated summary/handoff quotes. */
const OUTPUT_MAX = 1500;
const UNFINISHED = new Set<Task['status']>(['ready', 'in_progress', 'blocked']);

export interface RunSummaryOptions {
  repos: Pick<Repositories, 'runs' | 'projects' | 'tasks' | 'memory' | 'events' | 'config'> &
    Partial<Pick<Repositories, 'inbox' | 'milestones' | 'artifacts'>>;
  memory: Pick<MemoryService, 'create'>;
  /** `testBacklog` enables the test-run continuation nudge (task VM-511). */
  tasks: Pick<TaskService, 'handoff'> & Partial<Pick<TaskService, 'testBacklog'>>;
  /** The last transcript entries of a run (oldest first). */
  transcriptTail?: (runId: string, entries: number) => TranscriptEntry[];
  /** More tags for a run's summary (a runbook run: `runbook`, `runbook:<name>`; task 456). */
  extraTags?: (run: Run) => string[];
  /** `inbox.created` of the "needs you" items (task VM-245). */
  events?: Pick<EventBus, 'publish'>;
  /** The paths the run changed per repo, from the node's `run.exit` (task VM-170); unknown when absent. */
  changedPaths?: (runId: string) => Record<string, string[]> | undefined;
}

/** Modes whose "Needs you" sections the master files when the run did not (task VM-245); chats talk to the owner. */
const NEEDS_YOU_MODES = new Set<Run['mode']>(['dev', 'test', 'merge', 'research', 'design']);
/** Inbox types that count as the run having asked (assumptions are its own decisions, not requests). */
const ASKING_TYPES = new Set(['question', 'decision', 'approval', 'blocked', 'owner_task']);
/**
 * A "Needs you" / "Needs the owner" / "Needs the controller" / "Needs owner action" line: a heading, a bold label or a
 * list item; the section runs to the next heading, bold label or blank line before one. The phrase must be a label
 * (task VM-754): followed by a colon or a dash, or alone on its line (a parenthetical may come between) — "- Needs you
 * pills: …" names the UI's section and is no request, nor is a phrase in a code span.
 */
const NEEDS_YOU =
  /^[ \t]*(?:#{1,6}[ \t]*|[-*][ \t]+)?(?:\*\*|__)?needs?[ \t]+(?:you|the[ \t]+owner|owner(?:[ \t]+action)?|the[ \t]+controller)(?:\*\*|__)?(?:[ \t]*\([^)\n]*\))?(?:\*\*|__)?[ \t]*(?::|—|–|-[ \t]|(?:\*\*|__)?[ \t]*$)/im;

/** A fence line of a Markdown code block: its marker (``` or ~~~, 3 or more) or null. */
const fenceOf = (line: string): string | null => /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line)?.[1] ?? null;
/** Whether a line closes the block opened by `open`: the same character, at least as long, nothing after it. */
const closes = (open: string, line: string): boolean => {
  const f = fenceOf(line);
  return !!f && f[0] === open[0] && f.length >= open.length && line.trim() === f;
};

/**
 * An empty "Needs you" body (tasks VM-245, VM-251): "nothing", "none", "n/a", "no", optionally qualified ("nothing
 * new", "none right now") and followed by a remark after a separator ("nothing — all good", "None (all green)"),
 * unless the remark carries a request after all ("nothing, but approve the deploy").
 */
const EMPTY_BODY =
  /^(?:nothing|none|n\/a|no)(?:[ \t]+(?:new|urgent|pending|open|yet|today|now|right[ \t]+now|for[ \t]+now|at[ \t]+the[ \t]+moment|this[ \t]+run|from[ \t]+you|for[ \t]+you|needed|required))*(?:[ \t]*(?:[.,;:!—–(]|[ \t]-[ \t])(.*))?$/i;

function emptyBody(firstLine: string): boolean {
  const m = EMPTY_BODY.exec(firstLine.replace(/[.*_]+$/g, '').trim());
  return !!m && !/\b(?:but|except|however|unless|though|although|please)\b/i.test(m[1] ?? '');
}

/**
 * The "Needs you" section of a text (task VM-245): from its line to the next heading (or bold label at a line start)
 * or the end, at most 2000 characters; null when there is none or it is empty ("Needs you: nothing — all good").
 * Lines inside fenced code blocks never start a section (quoted examples, logs; task VM-251); a fenced block inside the
 * section belongs to it, headings in it do not end it.
 */
export function needsYouSection(text: string): string | null {
  const lines = text.split('\n');
  let fence: string | null = null;
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (fence) {
      if (closes(fence, lines[i]!)) fence = null;
      continue;
    }
    fence = fenceOf(lines[i]!);
    if (fence) continue;
    if (NEEDS_YOU.test(lines[i]!)) {
      start = i;
      break;
    }
  }
  if (start < 0) return null;
  const out = [lines[start]!];
  fence = null;
  for (const l of lines.slice(start + 1)) {
    if (fence) {
      if (closes(fence, l)) fence = null;
    } else if (fenceOf(l)) {
      fence = fenceOf(l);
    } else if (/^[ \t]*#{1,6}[ \t]/.test(l) || /^[ \t]*(?:\*\*|__)[^*_]+(?:\*\*|__)[ \t]*:?[ \t]*$/.test(l)) break;
    out.push(l);
  }
  const section = out.join('\n').trim().slice(0, 2000);
  const body = section
    .replace(NEEDS_YOU, '')
    .replace(/^[\s:*_—–-]+/, '')
    .trim();
  if (!body || emptyBody(body.split('\n')[0]!)) return null;
  return section;
}

/** The background jobs the node stopped with a succeeded run (VM-3090), as a summary line; null when none. */
function stoppedJobsLine(run: Pick<Run, 'reason'>): string | null {
  const reason = run.reason ?? '';
  if (!reason.includes(JOBS_STOPPED_NOTE) && !reason.includes(LEFTOVERS_STOPPED_NOTE)) return null;
  return `**Not finished:** ${reason}.`;
}

export const runTag = (runId: string) => `run:${runId.toLowerCase()}`;

/**
 * Worker runs (VM-1925): their summary lives on the run (`runs.summary`), not in memory, where 50 a day crowded out the
 * decisions. Controller sessions and chats keep memory `run_summary` (the next session starts from it).
 */
const ON_RUN = new Set<Run['mode']>(['dev', 'test', 'merge', 'research', 'design']);
export const summaryOnRun = (run: Pick<Run, 'mode'>): boolean => ON_RUN.has(run.mode);

/** The marker that starts a summary VibeMachine generated because the run wrote none. */
export const GENERATED_MARK = '_Generated by VibeMachine: the run wrote no summary._';

/** A run's summary wherever it is kept (VM-1925): on the run (`id` = the run's) or as memory. */
export interface StoredSummary {
  id: string;
  title: string;
  body: string;
  tags: string[];
  on: 'run' | 'memory';
}

const fromMemory = (m: Memory): StoredSummary => ({
  id: m.id,
  title: m.title,
  body: m.body,
  tags: m.tags,
  on: 'memory',
});

/**
 * The summary of the project's last earlier run of the same mode (VM-1925: "Last <mode> run summary" of a worker run's
 * prompt), from the runs; pipeline agent steps' runs do not count (VM-1190). Null when none of the last 20 has one.
 */
export function lastRunSummary(
  repos: Pick<Repositories, 'runs'>,
  run: Pick<Run, 'id' | 'mode' | 'project_id'>,
): StoredSummary | null {
  for (const r of repos.runs.list({ project_id: run.project_id, mode: run.mode, limit: 20 })) {
    if (r.id === run.id || r.pipeline_step) continue;
    const body = repos.runs.summary(r.id);
    if (body?.trim()) return { id: r.id, title: summaryTitle(r, body), body, tags: [runTag(r.id), r.mode], on: 'run' };
  }
  return null;
}

/** A run's current summary text: on the run for worker runs, else its current memory `run_summary`; null when none. */
export function runSummaryText(
  repos: Pick<Repositories, 'runs'> & Partial<Pick<Repositories, 'memory'>>,
  run: Pick<Run, 'id' | 'mode' | 'project_id'>,
): string | null {
  if (summaryOnRun(run)) return repos.runs.summary(run.id);
  return (
    repos.memory?.list(run.project_id, { kind: 'run_summary', tag: runTag(run.id), current_only: true }).at(0)?.body ??
    null
  );
}

/**
 * The mode tag of a run's summary: a pipeline agent step's run (VM-1190) is tagged `pipeline`, so its summary is never
 * the next work run's "Last <mode> run summary".
 */
const modeTag = (run: Pick<Run, 'mode' | 'pipeline_step'>) => (run.pipeline_step ? 'pipeline' : run.mode);

/**
 * The tag of a global controller chat's summaries (VM-2120): `chat:<id>`; none for the main chat. The next session of
 * that chat starts from its own chat's summary, not another chat's.
 */
export const controllerChatTag = (chat: string) => `chat:${chat}`;
const chatTags = (run: Pick<Run, 'mode' | 'chat_id'>): string[] =>
  run.mode === 'controller' && run.chat_id ? [controllerChatTag(run.chat_id)] : [];

/** Title prefix of the inbox items the post-run "Needs you" check files (task VM-245). */
export const NEEDS_YOU_TITLE = 'Needs you (from';

/** `dev run 4F2K9Q)` — the end of the title prefix. */
const runLabelOf = (run: Pick<Run, 'id' | 'mode'>) => `${run.mode} run ${run.id.slice(-6).toUpperCase()})`;

/**
 * When a controller or chat session began: `started_at` is only its last wake-up, a session that slept gets a new one
 * each time (VM-2492).
 */
export const sessionStart = (run: Pick<Run, 'stamps' | 'created_at'>): string =>
  run.stamps?.first_started_at ?? run.created_at;

export class RunSummaries {
  constructor(private readonly opts: RunSummaryOptions) {}

  /** `POST /runs/:id/summary` by the run itself; a rewrite replaces (on the run) or supersedes (memory) the earlier one. */
  write(run: Run, text: string, who: TaskActor): StoredSummary {
    if (summaryOnRun(run)) return this.onRun(run, text);
    const project = this.project(run);
    const previous = this.find(run);
    return fromMemory(
      this.opts.memory.create(
        project,
        {
          kind: 'run_summary',
          title: summaryTitle(run, text),
          body: text,
          tags: [runTag(run.id), modeTag(run), ...this.extra(run)],
          task_ids: run.task_ids,
          ...(previous ? { supersedes: previous.id } : {}),
        },
        who,
      ),
    );
  }

  /** Stores a worker run's summary on the run (VM-1925). */
  private onRun(run: Run, text: string): StoredSummary {
    this.opts.repos.runs.setSummary(run.id, text);
    return this.stored(run, text);
  }

  private stored(run: Run, body: string): StoredSummary {
    const generated = body.startsWith(GENERATED_MARK) ? ['generated'] : [];
    return {
      id: run.id,
      title: summaryTitle(run, body.replace(GENERATED_MARK, '')),
      body,
      tags: [runTag(run.id), modeTag(run), ...generated, ...this.extra(run)],
      on: 'run',
    };
  }

  /** The continuation nudge of a test run that writes its summary too early (task VM-511), or null. */
  continuation(run: Run): TestContinuation | null {
    const testBacklog = this.opts.tasks.testBacklog?.bind(this.opts.tasks);
    // A pipeline agent step's run (VM-1190) has no review queue to go on with.
    if (!testBacklog || run.pipeline_step) return null;
    return testContinuation(
      { repos: this.opts.repos, tasks: { testBacklog }, ...(this.opts.events ? { events: this.opts.events } : {}) },
      run,
    );
  }

  private extra(run: Run): string[] {
    try {
      return [...chatTags(run), ...(this.opts.extraTags?.(run) ?? [])];
    } catch {
      return chatTags(run);
    }
  }

  /** The out-of-lane warning of a lane run (its `run.lane_warning` event), as a summary line. */
  private laneWarning(run: Run): string | null {
    if (!run.lane_id) return null;
    const event = this.opts.repos.events
      .list({ project_id: run.project_id, type: 'run.lane_warning', run_id: run.id, limit: 1 })
      .at(0);
    return event ? `**Warning:** ${event.summary}.` : null;
  }

  /**
   * The "UI checks" line of a test run (task VM-161): the tasks it verified or rejected, split into checked in a
   * browser (a screenshot of the run linked to the task), skipped (verified with `no_browser`, with the reason) and
   * not UI. Null for other modes and when the run settled no task.
   */
  uiChecksLine(run: Run): string | null {
    if (run.mode !== 'test') return null;
    const actor = `run:${run.id}`;
    const settled = new Map<string, { action: string; note?: string }>();
    for (const e of this.opts.repos.events.list({
      project_id: run.project_id,
      type: 'task.updated',
      since: run.created_at,
      limit: 2000,
    })) {
      const data = e.data as { task?: { id?: string }; action?: string; note?: string };
      if (e.actor !== actor || !data.task?.id || (data.action !== 'verify' && data.action !== 'reject')) continue;
      settled.set(data.task.id, { action: data.action, ...(data.note ? { note: data.note } : {}) });
    }
    if (settled.size === 0) return null;
    const shots = new Set(
      (this.opts.repos.artifacts?.list({ run_id: run.id }) ?? [])
        .filter((a) => a.kind === 'screenshot')
        .flatMap((a) => a.task_ids),
    );
    // The project's recent dev runs: their commit scopes mark UI tasks (`feat(web): … (KEY)`).
    const devRuns = this.opts.repos.runs.list({ project_id: run.project_id, mode: 'dev', limit: 500 });
    const checked: string[] = [];
    const skipped: string[] = [];
    const other: string[] = [];
    for (const [id, act] of settled) {
      const task = this.opts.repos.tasks.get(id);
      if (!task) continue;
      if (shots.has(id)) checked.push(task.key);
      else if (act.note?.startsWith(NO_BROWSER_PREFIX)) {
        skipped.push(`${task.key} (${oneLine(act.note.slice(NO_BROWSER_PREFIX.length), 120)})`);
      } else if (uiReason(task, devRuns)) skipped.push(`${task.key} (no screenshot)`);
      else other.push(task.key);
    }
    const parts = [
      `in a browser ${checked.length ? checked.join(', ') : 'none'}`,
      ...(skipped.length ? [`skipped ${skipped.join(', ')}`] : []),
      ...(other.length ? [`not UI ${other.join(', ')}`] : []),
    ];
    return `**UI checks:** ${parts.join(' · ')}.`;
  }

  /**
   * Post-run check (task VM-245): a "Needs you" section in the run's own summary or in a handoff it wrote, while the
   * run filed no inbox item or request, becomes one `owner_task` inbox item (scripted, no LLM) linked to the run and
   * its tasks — a request never lives only in prose. Once per run.
   */
  fileNeedsYou(run: Run): InboxItem | null {
    const inbox = this.opts.repos.inbox;
    if (!inbox || !NEEDS_YOU_MODES.has(run.mode)) return null;
    // Nothing is left to ask about when every task of the run is finished already (task VM-754).
    const finished = run.task_ids.map((id) => this.opts.repos.tasks.get(id)?.status);
    if (finished.length > 0 && finished.every((st) => st === 'done' || st === 'cancelled')) return null;
    const texts: { where: string; text: string }[] = [];
    const own = this.find(run);
    if (own) texts.push({ where: 'run summary', text: own.body });
    const actor = `run:${run.id}`;
    for (const id of run.task_ids) {
      const task = this.opts.repos.tasks.get(id);
      if (!task?.handoff) continue;
      const wrote = this.opts.repos.events
        .list({ project_id: run.project_id, type: 'task.updated', task_id: id, limit: 200 })
        .some((e) => e.actor === actor && ((e.data as { fields?: string[] }).fields ?? []).includes('handoff'));
      if (wrote) texts.push({ where: `handoff of ${task.key}`, text: task.handoff });
    }
    const found = texts
      .map((t) => ({ ...t, section: needsYouSection(t.text) }))
      .filter((t): t is { where: string; text: string; section: string } => t.section !== null);
    if (found.length === 0) return null;
    const items = inbox.list({ project_id: run.project_id });
    const asked = items.some(
      (i) =>
        (i.run_id === run.id || i.created_by === actor) &&
        (ASKING_TYPES.has(i.type) || (i.created_by === 'system' && i.title.startsWith(NEEDS_YOU_TITLE))),
    );
    const requested = this.opts.repos.tasks
      .list(run.project_id)
      .some((t) => t.created_by === actor && t.type === 'request');
    if (asked || requested) return null;
    const first =
      found[0]!.section
        .replace(NEEDS_YOU, '')
        .replace(/^[\s:*_—–-]+/, '')
        .split('\n')
        .find((l) => l.trim())
        ?.trim() ?? '';
    const title = `${NEEDS_YOU_TITLE} ${runLabelOf(run)}: ${first}`.slice(0, 200);
    const context = [
      `The run wrote this but filed no inbox item or request for it, so VibeMachine filed it:`,
      ...found.map((f) => `\nFrom the ${f.where}:\n\n${f.section}`),
    ].join('\n');
    const item = inbox.create({
      project_id: run.project_id,
      type: 'owner_task',
      title,
      context: context.slice(0, 20_000),
      urgency: 'normal',
      task_ids: run.task_ids,
      run_id: run.id,
      created_by: 'system',
    });
    this.opts.events?.publish({
      type: 'inbox.created',
      actor: 'system',
      project_id: run.project_id,
      run_id: run.id,
      summary: title,
      data: item as unknown as Record<string, unknown>,
    } as never);
    return item;
  }

  /** The run's current summary, if any: on the run for worker runs (VM-1925), else its memory entry. */
  find(run: Run): StoredSummary | undefined {
    if (summaryOnRun(run)) {
      const text = this.opts.repos.runs.summary(run.id);
      return text === null ? undefined : this.stored(run, text);
    }
    const m = this.opts.repos.memory
      .list(run.project_id, { kind: 'run_summary', tag: runTag(run.id), current_only: true })
      .at(0);
    return m ? fromMemory(m) : undefined;
  }

  /**
   * After a run ended: a generated summary when the run wrote none, and a handoff on each task it touched and left
   * unfinished without writing one. Runs that never started (dispatch failures) get nothing.
   */
  afterRun(ended: Run): { summary: StoredSummary | null; handoffs: string[] } {
    const run = (this.opts.repos.runs.get(ended.id) as Run | undefined) ?? ended;
    if (!run.started_at) return { summary: null, handoffs: [] };
    // Before the generated handoffs: only what the run wrote itself counts (task VM-245).
    this.fileNeedsYou(run);
    const output = this.lastOutput(run.id);
    const handoffs = this.enforceHandoffs(run, output);
    const laneWarning = this.laneWarning(run);
    const uiChecks = this.uiChecksLine(run);
    const own = this.find(run);
    if (own) {
      // The run's own summary gets the out-of-lane warning (SPEC §17.35, task 475) and a test run's UI checks line
      // (task VM-161) appended, and the background jobs that were stopped with it (VM-3090): the next run reads it.
      const add = [laneWarning, uiChecks, stoppedJobsLine(run)].filter(
        (l): l is string => !!l && !own.body.includes(l),
      );
      if (add.length) {
        const body = [own.body, ...add].join('\n\n');
        if (own.on === 'run') this.opts.repos.runs.setSummary(run.id, body);
        else this.opts.repos.memory.update(own.id, { body });
      }
      return { summary: null, handoffs };
    }
    if (run.mode === 'chat' && this.opts.repos.projects.get(run.project_id)?.kind === 'workshop') {
      return { summary: fromMemory(this.workshopChat(run)), handoffs };
    }
    // A controller session that ended any other way than a refresh (error, lost, owner stop) gets the same summary
    // a refresh writes, so the next session carries its context (task VM-87).
    if (run.mode === 'controller') {
      const reason = `${run.status}${run.reason ? `: ${run.reason}` : ''}`;
      return { summary: fromMemory(this.refresh(run, reason, 'ended')), handoffs };
    }
    const keys = run.task_ids.map((id) => this.opts.repos.tasks.get(id)?.key).filter(Boolean);
    const repos = [...new Set((run.commits ?? []).map((c) => c.repo))];
    const body = [
      GENERATED_MARK,
      '',
      `Outcome: ${run.status}${run.reason ? ` — ${run.reason}` : ''}.`,
      `Commits: ${(run.commits ?? []).length}${repos.length ? ` (${repos.join(', ')})` : ''}.`,
      ...(keys.length ? [`Tasks: ${keys.join(', ')}.`] : []),
      ...(handoffs.length ? [`Handoffs written by VibeMachine: ${handoffs.join(', ')}.`] : []),
      ...(uiChecks ? [uiChecks] : []),
      ...(laneWarning ? ['', laneWarning] : []),
      '',
      output ? `Last output of the agent:\n\n${output}` : 'The agent left no output.',
    ].join('\n');
    if (summaryOnRun(run)) {
      this.opts.repos.runs.setSummary(run.id, body);
      return {
        summary: { ...this.stored(run, body), title: summaryTitle(run, output ?? run.reason ?? run.status) },
        handoffs,
      };
    }
    const summary = this.opts.memory.create(
      this.project(run),
      {
        kind: 'run_summary',
        title: summaryTitle(run, output ?? run.reason ?? run.status),
        body,
        tags: [runTag(run.id), modeTag(run), 'generated', ...this.extra(run)],
        task_ids: run.task_ids,
      },
      SYSTEM,
    );
    return { summary: fromMemory(summary), handoffs };
  }

  /**
   * Controller refresh (SPEC §10, task 78): before a controller session is ended for a fresh one (or after it ended
   * any other way, `why: ended`, task VM-87), a summary of it
   * from the DB and its transcript — no model call: the owner's last messages and the controller's last answers, the
   * open items (inbox, unfinished tasks and milestones) and the recent decisions. Stored as the run's `run_summary`
   * (tags `controller`, `refresh`), so the next controller session gets it in its prompt ("Last controller run
   * summary") next to the project state and memory. Supersedes a summary the session wrote itself.
   */
  refresh(run: Run, reason: string, why: 'refresh' | 'ended' = 'refresh'): Memory {
    const project = this.project(run);
    const lines: string[] = [
      why === 'refresh'
        ? `_Controller refresh (${reason}): VibeMachine ended the previous session ${run.id}._`
        : `_Controller session ${run.id} ended (${reason}); summary generated by VibeMachine._`,
    ];
    const section = (title: string, items: string[]) => {
      if (items.length) lines.push('', `### ${title}`, ...items);
    };
    const asked = this.opts.repos.events
      .list({ project_id: run.project_id, type: 'run.input', run_id: run.id, limit: REFRESH_MESSAGES })
      .map((e) => (e.data as { text?: unknown }).text)
      .filter((t): t is string => typeof t === 'string' && t.trim() !== '')
      .reverse();
    section(
      "Owner's last messages",
      asked.map((t) => `- ${oneLine(t, 300)}`),
    );
    section(
      'Your last answers',
      this.lastResults(run.id).map((t) => `- ${oneLine(t, 500)}`),
    );
    const inbox = this.opts.repos.inbox
      ?.list({ project_id: run.project_id, status: 'open' })
      .slice(0, REFRESH_ITEMS)
      .map((i) => `- inbox ${i.type}: ${oneLine(i.title, 160)}`);
    const tasks = this.opts.repos.tasks
      .list(run.project_id)
      .filter((t) => ['in_progress', 'blocked', 'review', 'ready'].includes(t.status))
      .sort((a, b) => TASK_ORDER.indexOf(a.status) - TASK_ORDER.indexOf(b.status) || a.key.localeCompare(b.key))
      .slice(0, REFRESH_ITEMS)
      .map((t) => `- ${t.key} [${t.status}] ${oneLine(t.title, 160)}`);
    const milestones = this.opts.repos.milestones
      ?.list(run.project_id)
      .filter((m) => m.status !== 'done')
      .map((m) => `- milestone ${oneLine(m.title, 160)}`);
    section('Open items', [...(inbox ?? []), ...tasks, ...(milestones ?? [])]);
    section('Changed in this session', this.sessionChanges(run, project));
    if (project.internal) {
      // The global controller manages every project: list them so a fresh session knows the slugs (task 524).
      section(
        'Projects',
        this.opts.repos.projects
          .list()
          .filter((p) => !p.internal && (p.status === 'active' || p.status === 'paused'))
          .slice(0, REFRESH_ITEMS)
          .map((p) => `- ${p.slug} — ${oneLine(p.name, 120)}${p.status === 'active' ? '' : ` [${p.status}]`}`),
      );
    }
    section(
      'Recent decisions',
      this.opts.repos.memory
        .list(run.project_id, { kind: 'decision', current_only: true })
        .slice(0, REFRESH_ITEMS)
        .map((m) => `- ${oneLine(m.title, 160)}${m.body.trim() ? `: ${oneLine(m.body, 240)}` : ''}`),
    );
    lines.push('', 'More: `vibem inbox ls`, `vibem task ls`, `vibem memory search <words>`.');
    const previous = this.find(run);
    return this.opts.memory.create(
      project,
      {
        kind: 'run_summary',
        title: controllerSummaryTitle(run.id, reason, why),
        body: lines.join('\n'),
        tags: [
          runTag(run.id),
          modeTag(run),
          ...(why === 'refresh' ? ['refresh'] : ['ended', 'generated']),
          ...chatTags(run),
        ],
        task_ids: run.task_ids,
        ...(previous ? { supersedes: previous.id } : {}),
      },
      SYSTEM,
    );
  }

  /**
   * What the controller session changed (task 524): projects, milestones and tasks it created or updated since it
   * started, grouped by project — from the activity log (actor `controller:global` / `controller:<project>` or the
   * run itself), so a refresh keeps them even when the session's last answers do not name them. The newest come first:
   * a session lives for days, and what does not fit is its oldest work.
   */
  private sessionChanges(run: Run, own: Project): string[] {
    const since = sessionStart(run);
    const actors = [own.internal ? 'controller:global' : `controller:${own.id}`, `run:${run.id}`];
    const byProject = new Map<string, { created: boolean; milestones: Set<string>; tasks: Set<string> }>();
    const seen = new Set<number>();
    for (const actor of actors) {
      for (const e of this.opts.repos.events.list({
        actor,
        since,
        types: ['project', 'milestone', 'task'],
        limit: 2000,
      })) {
        if (!e.project_id || seen.has(e.seq)) continue;
        if (e.actor !== actor) continue; // the filter also matches `<actor>:…`
        seen.add(e.seq);
        const entry = byProject.get(e.project_id) ?? { created: false, milestones: new Set(), tasks: new Set() };
        byProject.set(e.project_id, entry);
        const data = (e.data ?? {}) as { task?: { key?: unknown }; milestone?: { key?: unknown } };
        if (e.type === 'project.created') entry.created = true;
        if (e.type.startsWith('task.') && typeof data.task?.key === 'string') entry.tasks.add(data.task.key);
        if (e.type.startsWith('milestone.') && typeof data.milestone?.key === 'string') {
          entry.milestones.add(data.milestone.key);
        }
      }
    }
    const lines: string[] = [];
    for (const [projectId, entry] of byProject) {
      const p = this.opts.repos.projects.get(projectId);
      if (!p || (p.internal && !entry.tasks.size && !entry.milestones.size)) continue;
      const parts = [
        entry.created ? 'created' : 'changed',
        ...(entry.milestones.size ? [`milestones ${list(entry.milestones)}`] : []),
        ...(entry.tasks.size ? [`tasks ${list(entry.tasks)}`] : []),
      ];
      lines.push(
        `- project ${p.slug} (${oneLine(p.name, 80)}${p.status === 'active' ? '' : `, ${p.status}`}): ${parts.join('; ')}`,
      );
      if (lines.length >= REFRESH_ITEMS) break;
    }
    return lines;
  }

  /**
   * Workshop chats (SPEC §17.34, task 440): a summary for a visit months later — what the owner asked, what the agent
   * answered (the last answer = where it stopped), what it committed. From the DB and transcript, no model call;
   * workshop chat prompts carry the last few of them.
   */
  private workshopChat(run: Run): Memory {
    const asked = this.opts.repos.events
      .list({ project_id: run.project_id, type: 'run.input', run_id: run.id, limit: CHAT_MESSAGES })
      .map((e) => (e.data as { text?: unknown }).text)
      .filter((t): t is string => typeof t === 'string' && t.trim() !== '')
      .reverse();
    const answers = this.lastResults(run.id);
    const commits = run.commits ?? [];
    const lines = [
      `_Workshop chat ${run.id}, ${run.status}${run.reason ? ` (${run.reason})` : ''}; summary by VibeMachine._`,
    ];
    const section = (title: string, items: string[]) => {
      if (items.length) lines.push('', `### ${title}`, ...items);
    };
    section(
      'Asked',
      asked.map((t) => `- ${oneLine(t, 300)}`),
    );
    section(
      'Done (answers)',
      answers.slice(0, -1).map((t) => `- ${oneLine(t, 400)}`),
    );
    section('Where it stopped (last answer)', answers.length ? [clip(answers.at(-1)!)] : []);
    section(
      'Commits',
      commits.length
        ? [
            `${commits.length} on \`vibem/chat-${run.id}\``,
            ...[...new Set(commits.map((c) => c.message ?? c.sha.slice(0, 10)))]
              .slice(0, 10)
              .map((m) => `- ${oneLine(m, 160)}`),
          ]
        : ['none'],
    );
    return this.opts.memory.create(
      this.project(run),
      {
        kind: 'run_summary',
        title: `chat ${run.id.slice(-6)}: ${asked[0] ? oneLine(asked[0], 80) : 'workshop chat'}`,
        body: lines.join('\n'),
        tags: [runTag(run.id), run.mode, 'workshop', 'generated', ...this.extra(run)],
        task_ids: run.task_ids,
      },
      SYSTEM,
    );
  }

  /** The run's last result texts (oldest first). */
  private lastResults(runId: string): string[] {
    const events = (this.opts.transcriptTail?.(runId, 400) ?? []).flatMap((e) => e.events);
    // The result's summary (Claude), else the turn's own text before it (Codex reports no result text; task 450).
    const answers: string[] = [];
    let texts: string[] = [];
    // A turn that failed on a usage limit answered nothing: its limit message is no answer (task VM-645).
    let limited = false;
    for (const ev of events) {
      if (ev.kind === 'text' && typeof ev.text === 'string') texts.push(ev.text);
      if (ev.kind === 'limit') limited = true;
      if (ev.kind !== 'result') continue;
      const answer = typeof ev.summary === 'string' && ev.summary.trim() ? ev.summary : texts.join('\n');
      if (answer.trim() && !(limited && ev.ok === false)) answers.push(answer.trim());
      texts = [];
      limited = false;
    }
    return answers.slice(-REFRESH_ANSWERS);
  }

  /**
   * Tasks of the run (its tasks + those it changed) still unfinished without a handoff since the run started. With
   * parallel runs (VM-2490) a task another active run works on is that run's to hand over, and on a task this run was
   * working on when it ended only its own, the owner's or a controller's handoff counts, not one about another run.
   */
  private enforceHandoffs(run: Run, output: string | null): string[] {
    const actor = `run:${run.id}`;
    const touched = new Set(run.task_ids);
    const wroteHandoff = new Set<string>();
    /** Of those, not written by another run or the master (its text may be about another run, or a CI note). */
    const wroteForIt = new Set<string>();
    const released = new Set<string>();
    for (const e of this.opts.repos.events.list({
      project_id: run.project_id,
      type: 'task.updated',
      since: run.created_at,
      limit: 2000,
    })) {
      const data = e.data as { task?: { id?: string }; fields?: string[]; action?: string; run?: string };
      if (!data.task?.id) continue;
      if (data.fields?.includes('handoff')) {
        wroteHandoff.add(data.task.id);
        if (e.actor === actor || !(e.actor === SYSTEM.actor || e.actor.startsWith('run:')))
          wroteForIt.add(data.task.id);
      }
      // The run's end put it back to ready: it was working on it, also when an OOM retry holds it by now (VM-322).
      if (data.action === 'released' && data.run === run.id) released.add(data.task.id);
      if (e.actor === actor) touched.add(data.task.id);
    }
    const written: string[] = [];
    let facts: RunFacts | undefined;
    for (const id of touched) {
      const task = this.opts.repos.tasks.get(id);
      if (!task || !UNFINISHED.has(task.status)) continue;
      const heldByOther = activeHolders(this.opts.repos, task).some((r) => r.id !== run.id);
      const leftByRun =
        released.has(id) || (task.status === 'in_progress' && !heldByOther && claimIds(run).includes(id));
      if (heldByOther && !leftByRun) continue;
      const has = leftByRun
        ? wroteForIt.has(id) || !!task.handoff?.includes(automaticHandoffHead(run))
        : wroteHandoff.has(id);
      if (has) continue;
      facts ??= this.runFacts(run);
      this.opts.tasks.handoff(task, automaticHandoff(run, task, facts, output), SYSTEM);
      written.push(task.key);
    }
    return written;
  }

  /** What an automatic handoff reports beyond the run itself (task VM-170): files, gate, the agent's last messages. */
  private runFacts(run: Run): RunFacts {
    const events = (this.opts.transcriptTail?.(run.id, 1000) ?? []).flatMap((e) => e.events);
    const changed = this.opts.changedPaths?.(run.id);
    return {
      changed: changed ?? null,
      edited: editedFiles(events),
      gate: gateState(events),
      messages: lastMessages(events, HANDOFF_MESSAGES),
    };
  }

  /** The final result text of the run, else its last assistant messages (≤ OUTPUT_MAX characters). */
  private lastOutput(runId: string): string | null {
    const tail = this.opts.transcriptTail?.(runId, 200) ?? [];
    const events = tail.flatMap((e) => e.events);
    const result = [...events]
      .reverse()
      .find((ev) => ev.kind === 'result' && typeof ev.summary === 'string' && ev.summary.trim());
    if (result) return clip((result.summary as string).trim());
    const texts = events
      .filter((ev) => ev.kind === 'text' && typeof ev.text === 'string' && ev.text.trim())
      .map((ev) => (ev.text as string).trim());
    return texts.length ? clip(texts.slice(-3).join('\n\n')) : null;
  }

  private project(run: Run): Project {
    const project = this.opts.repos.projects.get(run.project_id);
    if (!project) throw HttpError.notFound('project not found');
    return project;
  }
}

/** Agent messages an automatic handoff quotes (task VM-170). */
const HANDOFF_MESSAGES = 5;
/** Characters of each quoted message, and the most files listed. */
const HANDOFF_MESSAGE_MAX = 600;
const HANDOFF_FILES = 30;

export interface RunFacts {
  /** repo → paths the run changed (the node's `run.exit`); null when unknown. */
  changed: Record<string, string[]> | null;
  /** Files the agent edited per the transcript (Edit/Write tool calls), newest last. */
  edited: string[];
  gate: string | null;
  messages: string[];
}

/** Files of edit tool calls (`file_path`/`path`/`notebook_path` of Edit, MultiEdit, Write, NotebookEdit), unique. */
export function editedFiles(events: readonly { kind: string; name?: unknown; input?: unknown }[]): string[] {
  const out: string[] = [];
  for (const ev of events) {
    if (ev.kind !== 'tool' || typeof ev.name !== 'string' || !/^(Edit|MultiEdit|Write|NotebookEdit)$/.test(ev.name))
      continue;
    const i = (ev.input ?? {}) as Record<string, unknown>;
    const path = [i.file_path, i.notebook_path, i.path].find((p): p is string => typeof p === 'string' && !!p);
    if (path && !out.includes(path)) out.push(path);
  }
  return out;
}

const GATE = /\bgate(?:\.sh)?\b/;

/**
 * The state of the project's quality gate as far as the transcript tells (task VM-170): the last command that ran a
 * `gate` script — in the background with its status and exit code, or in the foreground (result not in the
 * transcript). Null when the run never ran one.
 */
export function gateState(
  events: readonly { kind: string; name?: unknown; input?: unknown; [k: string]: unknown }[],
): string | null {
  let state: string | null = null;
  /** Background gate commands by task id (their completion events carry no command). */
  const gates = new Map<string, string>();
  for (const ev of events) {
    if (ev.kind === 'tool' && ev.name === 'Bash') {
      const input = (ev.input ?? {}) as { command?: unknown; run_in_background?: unknown };
      const cmd = typeof input.command === 'string' ? input.command : '';
      if (!GATE.test(cmd)) continue;
      const shown = oneLine(cmd, 120);
      state = input.run_in_background
        ? `started in the background (\`${shown}\`), no result reported`
        : `last run in the foreground (\`${shown}\`); its result is in the transcript, not summarised here`;
    }
    if (ev.kind === 'background_task' && typeof ev.id === 'string') {
      const cmd = [ev.command, ev.description].find((c): c is string => typeof c === 'string' && GATE.test(c));
      if (cmd) gates.set(ev.id, cmd);
      const known = gates.get(ev.id);
      if (!known) continue;
      const shown = oneLine(known, 120);
      const exit = typeof ev.exitCode === 'number' ? `, exit ${ev.exitCode}` : '';
      state =
        ev.status === 'started' || ev.status === 'running'
          ? `still running in the background when the run ended (\`${shown}\`)`
          : `${String(ev.status)}${exit} (\`${shown}\`)`;
    }
  }
  return state;
}

/** The agent's last `n` text messages (oldest first), each clipped. */
export function lastMessages(events: readonly { kind: string; text?: unknown }[], n: number): string[] {
  return events
    .filter((ev) => ev.kind === 'text' && typeof ev.text === 'string' && ev.text.trim())
    .slice(-n)
    .map((ev) => {
      const t = (ev.text as string).trim();
      return t.length > HANDOFF_MESSAGE_MAX ? `${t.slice(0, HANDOFF_MESSAGE_MAX - 1)}…` : t;
    });
}

/** How the automatic handoff of a run begins; tells it from one about another run (VM-2490). */
const automaticHandoffHead = (run: Pick<Run, 'id' | 'mode'>) => `Run ${run.id} (${run.mode}) ended `;

/**
 * The automatic handoff of a task its run left without one (tasks 54, VM-170): end reason, the run branch, the
 * run's commits that name the task, the files changed, the gate state and the agent's last messages.
 */
export function automaticHandoff(
  run: Run,
  task: Pick<Task, 'key' | 'handoff'>,
  f: RunFacts,
  output: string | null,
): string {
  const lines = [
    `${automaticHandoffHead(run)}${run.status}${run.reason ? ` (${run.reason})` : ''} without a handoff for ` +
      `this task (written by VibeMachine).`,
    '',
  ];
  const branches = Object.entries(run.branches ?? {});
  lines.push(
    `Branch: ${branches.length ? branches.map(([repo, b]) => `${b} (${repo})`).join(', ') : `vibem/run-${run.id} (not pushed)`}`,
  );
  const commits = run.commits ?? [];
  const key = new RegExp(`(^|[^A-Za-z0-9-])${task.key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![0-9])`);
  const mine = commits.filter((c) => c.message && key.test(c.message));
  const shown = mine.length ? mine : commits;
  lines.push(
    commits.length === 0
      ? 'Commits: none.'
      : mine.length
        ? `Commits for ${task.key} (${mine.length} of ${commits.length} in the run):`
        : `Commits: none names ${task.key}; the run's ${commits.length}:`,
    ...shown
      .slice(-10)
      .map(
        (c) => `- ${c.sha.slice(0, 8)} ${oneLine(c.message ?? '', 140)}${branches.length > 1 ? ` (${c.repo})` : ''}`,
      ),
  );
  const files = f.changed
    ? Object.entries(f.changed).flatMap(([repo, paths]) =>
        paths.map((p) => (Object.keys(f.changed!).length > 1 ? `${repo}: ${p}` : p)),
      )
    : f.edited;
  if (files.length) {
    lines.push(
      `${f.changed ? 'Files changed' : 'Files edited (transcript)'} (${files.length}): ` +
        files.slice(0, HANDOFF_FILES).join(', ') +
        (files.length > HANDOFF_FILES ? `, … ${files.length - HANDOFF_FILES} more` : ''),
    );
  } else {
    lines.push(f.changed ? 'Files changed: none.' : 'Files changed: unknown.');
  }
  lines.push(`Gate: ${f.gate ?? 'not run in this run (as far as the transcript shows).'}`);
  if (task.handoff) lines.push('', `Previous handoff:\n${task.handoff}`);
  if (f.messages.length) {
    lines.push('', `Last messages of the agent (oldest first):`, ...f.messages.map((m, i) => `${i + 1}. ${m}`));
  } else if (output) {
    lines.push('', `Last output of the run:\n${output}`);
  }
  return lines.join('\n');
}

/** Owner messages, answers and items a controller refresh summary lists. */
const REFRESH_MESSAGES = 6;
const REFRESH_ANSWERS = 3;
const REFRESH_ITEMS = 15;
/** Owner messages a workshop chat summary lists. */
const CHAT_MESSAGES = 10;
const TASK_ORDER: readonly string[] = ['in_progress', 'blocked', 'review', 'ready'];

function oneLine(text: string, max: number): string {
  const s = text.trim().replace(/\s+/g, ' ');
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** Up to 20 keys, comma-separated. */
function list(keys: Set<string>): string {
  const all = [...keys];
  return all.length > 20 ? `${all.slice(0, 20).join(', ')} (+${all.length - 20})` : all.join(', ');
}

function clip(text: string): string {
  return text.length > OUTPUT_MAX ? `…${text.slice(-OUTPUT_MAX)}` : text;
}

function summaryTitle(run: Run, text: string): string {
  const first = text.split('\n').find((l) => l.trim()) ?? '';
  const short = first.replace(/^#+\s*/, '').trim();
  return `${run.mode} run ${run.id.slice(-6)}: ${short.length > 80 ? `${short.slice(0, 79)}…` : short || 'no summary'}`;
}

/**
 * Title of a controller run summary: `controller run 164667: refreshed (by owner)`. A reason that already reads
 * `refreshed (…)` (the run's own stop reason) is not wrapped twice (VM-378).
 */
export function controllerSummaryTitle(runId: string, reason: string, why: 'refresh' | 'ended'): string {
  const inner = why === 'refresh' ? reason.replace(/^refreshed \((.*)\)$/s, '$1') : reason;
  return `controller run ${runId.slice(-6)}: ${why === 'refresh' ? 'refreshed' : 'ended'} (${oneLine(inner, 120)})`;
}
