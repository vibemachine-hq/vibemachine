/**
 * Run summaries and handoff enforcement (SPEC §16, task 54). A run ends with `vibem summary "<text>"` (memory entry
 * `run_summary`, tagged `run:<id>`) and a handoff on every task it leaves unfinished. When it does not, the master
 * fills the gaps after the run from the transcript tail — no model call: the final result text or the last assistant
 * messages, plus outcome, commits and tasks — so every run that started has a summary and no task loses its context.
 */
import type { InboxItem, Memory, Project, Run, Task, TranscriptEntry } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import { HttpError } from '../errors.js';
import type { MemoryService } from '../memory/service.js';
import type { TaskActor, TaskService } from '../tasks/service.js';
import { NO_BROWSER_PREFIX, uiReason } from '../tasks/browser-gate.js';

const SYSTEM: TaskActor = { kind: 'controller', actor: 'system' };
/** Characters of agent output a generated summary/handoff quotes. */
const OUTPUT_MAX = 1500;
const UNFINISHED = new Set<Task['status']>(['ready', 'in_progress', 'blocked']);

export interface RunSummaryOptions {
  repos: Pick<Repositories, 'runs' | 'projects' | 'tasks' | 'memory' | 'events'> &
    Partial<Pick<Repositories, 'inbox' | 'milestones' | 'artifacts'>>;
  memory: Pick<MemoryService, 'create'>;
  tasks: Pick<TaskService, 'handoff'>;
  /** The last transcript entries of a run (oldest first). */
  transcriptTail?: (runId: string, entries: number) => TranscriptEntry[];
  /** More tags for a run's summary (a runbook run: `runbook`, `runbook:<name>`; task 456). */
  extraTags?: (run: Run) => string[];
  /** `inbox.created` of the "needs you" items (task VM-245). */
  events?: Pick<EventBus, 'publish'>;
}

/** Modes whose "Needs you" sections the master files when the run did not (task VM-245); chats talk to the owner. */
const NEEDS_YOU_MODES = new Set<Run['mode']>(['dev', 'test', 'merge', 'research']);
/** Inbox types that count as the run having asked (assumptions are its own decisions, not requests). */
const ASKING_TYPES = new Set(['question', 'decision', 'approval', 'blocked', 'owner_task']);
/**
 * A "Needs you" / "Needs the owner" / "Needs the controller" / "Needs owner action" line: a heading, a bold label or a
 * list item; the section runs to the next heading, bold label or blank line before one.
 */
const NEEDS_YOU =
  /^[ \t]*(?:#{1,6}[ \t]*|[-*][ \t]+)?(?:\*\*|__)?needs?[ \t]+(?:you|the[ \t]+owner|owner(?:[ \t]+action)?|the[ \t]+controller)\b/im;

/**
 * The "Needs you" section of a text (task VM-245): from its line to the next heading (or bold label at a line start)
 * or the end, at most 2000 characters; null when there is none or it is empty ("Needs you: nothing").
 */
export function needsYouSection(text: string): string | null {
  const m = NEEDS_YOU.exec(text);
  if (!m) return null;
  const rest = text.slice(m.index);
  const lines = rest.split('\n');
  const out = [lines[0]!];
  for (const l of lines.slice(1)) {
    if (/^[ \t]*#{1,6}[ \t]/.test(l) || /^[ \t]*(?:\*\*|__)[^*_]+(?:\*\*|__)[ \t]*:?[ \t]*$/.test(l)) break;
    out.push(l);
  }
  const section = out.join('\n').trim().slice(0, 2000);
  const body = section
    .replace(NEEDS_YOU, '')
    .replace(/^[\s:*_—–-]+/, '')
    .trim();
  if (
    !body ||
    /^(?:nothing|none|n\/a|no(?:thing)?\.?)$/i.test(
      body
        .split('\n')[0]!
        .replace(/[.*_]+$/g, '')
        .trim(),
    )
  )
    return null;
  return section;
}

export const runTag = (runId: string) => `run:${runId.toLowerCase()}`;

/** Title prefix of the inbox items the post-run "Needs you" check files (task VM-245). */
export const NEEDS_YOU_TITLE = 'Needs you (from';

/** `dev run 4F2K9Q)` — the end of the title prefix. */
const runLabelOf = (run: Pick<Run, 'id' | 'mode'>) => `${run.mode} run ${run.id.slice(-6).toUpperCase()})`;

export class RunSummaries {
  constructor(private readonly opts: RunSummaryOptions) {}

  /** `POST /runs/:id/summary` by the run itself; a rewrite supersedes its earlier summary. */
  write(run: Run, text: string, who: TaskActor): Memory {
    const project = this.project(run);
    const previous = this.find(run);
    return this.opts.memory.create(
      project,
      {
        kind: 'run_summary',
        title: summaryTitle(run, text),
        body: text,
        tags: [runTag(run.id), run.mode, ...this.extra(run)],
        task_ids: run.task_ids,
        ...(previous ? { supersedes: previous.id } : {}),
      },
      who,
    );
  }

  private extra(run: Run): string[] {
    try {
      return this.opts.extraTags?.(run) ?? [];
    } catch {
      return [];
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
      `The run wrote this but filed no inbox item or request for it, so VibeMachine filed it (task VM-245):`,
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

  /** The run's current summary, if any. */
  find(run: Run): Memory | undefined {
    return this.opts.repos.memory
      .list(run.project_id, { kind: 'run_summary', tag: runTag(run.id), current_only: true })
      .at(0);
  }

  /**
   * After a run ended: a generated summary when the run wrote none, and a handoff on each task it touched and left
   * unfinished without writing one. Runs that never started (dispatch failures) get nothing.
   */
  afterRun(ended: Run): { summary: Memory | null; handoffs: string[] } {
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
      // (task VM-161) appended.
      const add = [laneWarning, uiChecks].filter((l): l is string => !!l && !own.body.includes(l));
      if (add.length) this.opts.repos.memory.update(own.id, { body: [own.body, ...add].join('\n\n') });
      return { summary: null, handoffs };
    }
    if (run.mode === 'chat' && this.opts.repos.projects.get(run.project_id)?.kind === 'workshop') {
      return { summary: this.workshopChat(run), handoffs };
    }
    // A controller session that ended any other way than a refresh (error, lost, owner stop) gets the same summary
    // a refresh writes, so the next session carries its context (task VM-87).
    if (run.mode === 'controller') {
      return { summary: this.refresh(run, `${run.status}${run.reason ? `: ${run.reason}` : ''}`, 'ended'), handoffs };
    }
    const keys = run.task_ids.map((id) => this.opts.repos.tasks.get(id)?.key).filter(Boolean);
    const repos = [...new Set((run.commits ?? []).map((c) => c.repo))];
    const body = [
      `_Generated by VibeMachine: the run wrote no summary._`,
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
    const summary = this.opts.memory.create(
      this.project(run),
      {
        kind: 'run_summary',
        title: summaryTitle(run, output ?? run.reason ?? run.status),
        body,
        tags: [runTag(run.id), run.mode, 'generated', ...this.extra(run)],
        task_ids: run.task_ids,
      },
      SYSTEM,
    );
    return { summary, handoffs };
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
        title: `controller run ${run.id.slice(-6)}: ${why === 'refresh' ? 'refreshed' : 'ended'} (${oneLine(reason, 120)})`,
        body: lines.join('\n'),
        tags: [runTag(run.id), run.mode, ...(why === 'refresh' ? ['refresh'] : ['ended', 'generated'])],
        task_ids: run.task_ids,
        ...(previous ? { supersedes: previous.id } : {}),
      },
      SYSTEM,
    );
  }

  /**
   * What the controller session changed (task 524): projects, milestones and tasks it created or updated since it
   * started, grouped by project — from the activity log (actor `controller:global` / `controller:<project>` or the
   * run itself), so a refresh keeps them even when the session's last answers do not name them.
   */
  private sessionChanges(run: Run, own: Project): string[] {
    const since = run.started_at ?? run.created_at;
    const actors = [own.internal ? 'controller:global' : `controller:${own.id}`, `run:${run.id}`];
    const byProject = new Map<string, { created: boolean; milestones: Set<string>; tasks: Set<string> }>();
    const seen = new Set<number>();
    for (const actor of actors) {
      for (const e of this.opts.repos.events.list({
        actor,
        since,
        types: ['project', 'milestone', 'task'],
        order: 'asc',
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
    for (const ev of events) {
      if (ev.kind === 'text' && typeof ev.text === 'string') texts.push(ev.text);
      if (ev.kind !== 'result') continue;
      const answer = typeof ev.summary === 'string' && ev.summary.trim() ? ev.summary : texts.join('\n');
      if (answer.trim()) answers.push(answer.trim());
      texts = [];
    }
    return answers.slice(-REFRESH_ANSWERS);
  }

  /** Tasks of the run (its tasks + those it changed) still unfinished without a handoff since the run started. */
  private enforceHandoffs(run: Run, output: string | null): string[] {
    const actor = `run:${run.id}`;
    const touched = new Set(run.task_ids);
    const wroteHandoff = new Set<string>();
    for (const e of this.opts.repos.events.list({
      project_id: run.project_id,
      type: 'task.updated',
      since: run.created_at,
      limit: 2000,
    })) {
      const data = e.data as { task?: { id?: string }; fields?: string[] };
      if (!data.task?.id) continue;
      // Any handoff since the run started counts (the run's, the owner's, or one written here before).
      if (data.fields?.includes('handoff')) wroteHandoff.add(data.task.id);
      if (e.actor === actor) touched.add(data.task.id);
    }
    const written: string[] = [];
    for (const id of touched) {
      const task = this.opts.repos.tasks.get(id);
      if (!task || wroteHandoff.has(id) || !UNFINISHED.has(task.status)) continue;
      const note =
        `Run ${run.id} (${run.mode}) ended ${run.status}${run.reason ? ` (${run.reason})` : ''} without a handoff for ` +
        `this task (written by VibeMachine).` +
        (task.handoff ? `\n\nPrevious handoff:\n${task.handoff}` : '') +
        (output ? `\n\nLast output of the run:\n${output}` : '');
      this.opts.tasks.handoff(task, note, SYSTEM);
      written.push(task.key);
    }
    return written;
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
